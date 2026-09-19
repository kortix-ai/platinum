package main

import (
	"encoding/xml"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/minio/minio-go/v7/pkg/signer"
)

// The proxy terminates an S3-compatible endpoint in front of the real bucket.
// It accelerates exactly one thing: reading an object that has not changed.
// Everything else is forwarded, byte for byte, to the provider — and a write's
// durability is therefore identical to talking to Scaleway directly, because it
// IS talking to Scaleway, through a socket this process owns.
//
// Two rules hold everywhere in this file:
//
//   - Nothing but the provider may acknowledge a write. There is no code path
//     that writes a response header for a mutating verb before the provider's
//     own response has arrived; passThrough is the only writer, and it copies a
//     response it already has.
//   - A local failure degrades to pass-through, never to an error. Corruption,
//     ENOSPC, EROFS, an unknown generation, a mismatched ETag: each of them
//     ends in the same place, which is the upstream request that would have
//     happened without this node at all.

type counters struct {
	hits          atomic.Uint64
	misses        atomic.Uint64
	bypass        atomic.Uint64
	passThrough   atomic.Uint64
	revalidations atomic.Uint64
	admitted      atomic.Uint64
	admitRefused  atomic.Uint64
	errors        atomic.Uint64
	unauthorized  atomic.Uint64
	upstreamFail  atomic.Uint64
	// A cached body whose content digest did not match on the way out. Not an
	// error the caller ever sees — the read falls through to the provider —
	// but the single most important number on a node that is rotting.
	integrityFail atomic.Uint64
	// A successful mutating verb whose key was dropped from the cache.
	invalidations atomic.Uint64
	// A read refused admission because the key is not an immutable object.
	notImmutable atomic.Uint64
	// A request carrying a client conditional header, which this node never
	// interprets and always forwards.
	conditional atomic.Uint64
	// A request refused because its path is outside the bucket and prefix this
	// node is pinned to.
	outOfScope atomic.Uint64
}

type proxy struct {
	cfg      *config
	store    *store
	upstream *url.URL
	client   *http.Client
	metrics  counters
	// drain means "stop being selected for reads and let placements move
	// away". It does NOT flush anything: this node has nothing un-shipped to
	// flush. It stops taking new cache entries and reports itself unready, and
	// it keeps proxying for as long as anything still points at it.
	draining atomic.Bool
	now      func() time.Time
}

func newProxy(cfg *config, s *store) (*proxy, error) {
	endpoint, err := url.Parse(cfg.upstreamEndpoint)
	if err != nil || endpoint.Host == "" || (endpoint.Scheme != "http" && endpoint.Scheme != "https") {
		return nil, fmt.Errorf("PT_STORAGE_UPSTREAM_ENDPOINT must be an http(s) origin")
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConnsPerHost = 128
	return &proxy{
		cfg: cfg, store: s, upstream: endpoint, now: time.Now,
		// No client-side timeout: a multi-gigabyte upload must not be severed
		// by a clock this node owns. Cancellation follows the caller's context,
		// which is exactly the lifetime the provider would have seen.
		client: &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}},
	}, nil
}

func (p *proxy) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/", p.serveHTTP)
	return mux
}

func (p *proxy) serveHTTP(w http.ResponseWriter, r *http.Request) {
	// Authentication is the one thing that fails closed. Fail-open is about
	// this node's own storage never breaking a read; it is not about letting an
	// unauthenticated caller reach a bucket through a credential it does not
	// hold.
	if err := p.verifySigV4(r); err != nil {
		p.metrics.unauthorized.Add(1)
		s3Error(w, http.StatusForbidden, "SignatureDoesNotMatch", "the request signature does not match")
		return
	}
	// The scope pin. A caller that authenticates here may reach exactly the
	// bucket and prefix this node was enrolled for, and nothing else.
	if refusal := p.outOfScope(r); refusal != "" {
		p.metrics.outOfScope.Add(1)
		s3Error(w, http.StatusForbidden, "AccessDenied", refusal)
		return
	}
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		p.serveRead(w, r)
	default:
		p.passThrough(w, r)
	}
}

// passThrough forwards a request to the provider and streams the provider's
// answer back verbatim. It writes nothing to disk and it writes no response
// header until the provider's status line is in hand, which is what makes an
// acknowledgement here mean the same thing it would mean without this node.
//
// It does one thing besides forwarding: a mutating verb the provider ACCEPTED
// drops whatever this node holds for that key. See invalidateOnMutation.
func (p *proxy) passThrough(w http.ResponseWriter, r *http.Request) {
	p.metrics.passThrough.Add(1)
	resp, err := p.forward(r, nil)
	if err != nil {
		p.metrics.upstreamFail.Add(1)
		s3Error(w, http.StatusBadGateway, "InternalError", "upstream request failed")
		return
	}
	defer resp.Body.Close()
	p.invalidateOnMutation(r, resp)
	copyResponse(w, resp)
}

// invalidateOnMutation drops the cached body for a key the provider has just
// accepted a write or a delete for. It runs BEFORE the response is copied to
// the client, so no caller can observe its own successful write and then read
// the pre-write body back through this node.
//
// This is belt-and-braces, and the braces are cacheableObjectKey: with
// admission restricted to write-once objects there is no mutable key in the
// cache for a PUT to invalidate. It is here anyway because the cost is one map
// lookup on a path that has already paid for a wide-area round trip, and the
// failure it prevents — a successful overwrite followed by a stale read for up
// to the whole revalidate TTL — is silent, data-shaped, and was real.
//
// WHAT ABOUT A MUTATION THAT DOES NOT COME THROUGH THIS NODE? A write landing
// at the provider directly, or through a second storage node, is invisible
// here and this hook cannot fire. That is precisely why the admission
// restriction, not this hook, is the load-bearing half: every key this node
// will cache is write-once by construction, so "the bytes behind this key
// changed" is not an event that happens. A JuiceFS slice block is named by a
// slice id the metadata engine never reuses and a CAS chunk is named by the
// SHA-256 of its own contents; neither can be given different bytes without
// being given a different key. The generation counter covers the one case that
// does invalidate that reasoning — a metadata restore that regresses the slice
// counter — by retiring the whole cache at once.
func (p *proxy) invalidateOnMutation(r *http.Request, resp *http.Response) {
	switch r.Method {
	case http.MethodPut, http.MethodPost, http.MethodDelete, http.MethodPatch:
	default:
		return
	}
	// Only a mutation the provider actually accepted. A 403 or a 412 changed
	// nothing upstream, and dropping a good entry for it would be a free
	// cache-miss channel for any caller that can reach this port.
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return
	}
	key := r.URL.EscapedPath()
	if key == "" || key == "/" {
		return
	}
	p.store.DropKey(key)
	p.metrics.invalidations.Add(1)
}

// cacheableObjectKey is the admission gate, and the reason the cache is safe
// without a coherence protocol: this node caches ONLY objects whose key can
// never be given different bytes.
//
// Two shapes qualify, and nothing else does:
//
//	<…>/chunks/<a>/<b>/<sliceid>_<index>_<length>   a JuiceFS slice block
//	<…>/chunks/<2 hex>/<64 hex>                     a Platinum CAS chunk
//
// A JuiceFS block is named by a slice id the metadata engine allocates once and
// never reuses, plus the block's offset and length inside that slice — writing
// different data produces a different slice id and therefore a different key.
// A CAS chunk is named by the SHA-256 of its own contents, which is the
// definition of write-once. Both are the bulk of the bytes on this bucket and
// the only reads worth accelerating.
//
// Everything else is forwarded uncached: the JuiceFS metadata objects, backups,
// manifests, templates, anything under a prefix this function has never seen.
// Unrecognised is deliberately NOT cacheable — a new mutable namespace added to
// this bucket must not become silently cacheable because nobody remembered to
// exclude it.
func cacheableObjectKey(key string) bool {
	segments := strings.Split(strings.Trim(key, "/"), "/")
	// A leaf and at least a bucket before it: <bucket>/…/chunks/<leaf>.
	if len(segments) < 3 {
		return false
	}
	chunksAt := -1
	for i := 0; i < len(segments)-1; i++ {
		if segments[i] == "chunks" {
			chunksAt = i
		}
	}
	if chunksAt < 0 {
		return false
	}
	leaf := segments[len(segments)-1]
	switch len(segments) - chunksAt - 1 {
	case 3:
		// chunks/<id/1000/1000>/<id/1000>/<id>_<index>_<length>
		return juicefsBlockLeaf(leaf) &&
			allDigits(segments[chunksAt+1]) && allDigits(segments[chunksAt+2])
	case 2:
		// chunks/<first two of the sha>/<sha>
		return len(segments[chunksAt+1]) == 2 && allHex(segments[chunksAt+1]) &&
			len(leaf) == 64 && allHex(leaf) && strings.HasPrefix(leaf, segments[chunksAt+1])
	default:
		return false
	}
}

func juicefsBlockLeaf(leaf string) bool {
	parts := strings.Split(leaf, "_")
	if len(parts) != 3 {
		return false
	}
	for _, part := range parts {
		if !allDigits(part) {
			return false
		}
	}
	return true
}

func allDigits(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

func allHex(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		switch {
		case r >= '0' && r <= '9', r >= 'a' && r <= 'f':
		default:
			return false
		}
	}
	return true
}

// outOfScope names why this request must not be re-signed with the provider
// credential, or "" when it may be.
//
// WHY THIS EXISTS. forward() drops the caller's own Authorization header and
// re-signs with the provider credential, so the authority a caller gets here is
// the authority of that credential — which, on a fleet that has not yet cut a
// prefix-scoped key, is the whole bucket and every other bucket the key can
// reach. Custody is not a boundary: a path-traversal bug, a signature-check
// mistake, or a leaked local credential would turn one node into fleet-wide
// object access.
//
// So the node pins itself. PT_STORAGE_UPSTREAM_BUCKET and
// PT_STORAGE_UPSTREAM_PREFIX come from the enrollment plan and are what this
// node was approved to serve; anything outside them is refused HERE, before a
// provider-signed request exists, whatever the credential could have done.
//
// This is defence in depth and NOT a substitute for the scoped key. The
// deployment concern is stated in docs/internal/storage-nodes.md: production
// issues a prefix-scoped, delete-less credential, and this check is what holds
// when that has not happened yet or when the scoping is wrong.
func (p *proxy) outOfScope(r *http.Request) string {
	if p.cfg.upstreamBucket == "" {
		return ""
	}
	segments := strings.Split(strings.Trim(r.URL.EscapedPath(), "/"), "/")
	if segments[0] != p.cfg.upstreamBucket {
		return "this node serves one bucket and that is not it"
	}
	if p.cfg.upstreamPrefix == "" {
		return ""
	}
	if len(segments) == 1 {
		// A bucket-level operation (a listing, a multipart enumeration). It
		// carries no object path, so the only thing that can be scoped is the
		// prefix it asks for — and an unscoped listing would enumerate keys
		// this node has no business knowing about.
		asked := r.URL.Query().Get("prefix")
		if asked == "" || !strings.HasPrefix(asked, p.cfg.upstreamPrefix) {
			return "this node serves one prefix and a bucket-level request must name it"
		}
		return ""
	}
	if strings.Join(segments[1:], "/")+"/" == p.cfg.upstreamPrefix+"/" {
		return ""
	}
	if !strings.HasPrefix(strings.Join(segments[1:], "/"), p.cfg.upstreamPrefix+"/") {
		return "this node serves one prefix and that key is outside it"
	}
	return ""
}

// hasClientConditional reports whether the caller supplied a precondition.
//
// A request that carries one is NEVER answered from this cache and never
// revalidated against it; it is forwarded to the provider untouched, and the
// provider's answer is returned verbatim. Two reasons, and the first is a bug
// this replaced:
//
//  1. The revalidation used to forward the caller's headers alongside the
//     node's own If-None-Match. Under S3's precedence rule (If-None-Match
//     false AND If-Modified-Since true => 304) a caller could hand the node a
//     future If-Modified-Since and make the provider vouch for an ETag it no
//     longer held — after which the node "confirmed" the entry and served the
//     pre-change body. A caller could make this node lie to itself.
//  2. Interpreting preconditions correctly means reimplementing RFC 9110's
//     precedence and S3's own deviations from it. The provider already does
//     that, exactly, and a conditional GET of an immutable chunk is rare
//     enough that the round trip is not worth a second implementation.
func hasClientConditional(r *http.Request) bool {
	for _, name := range []string{"If-None-Match", "If-Match", "If-Modified-Since", "If-Unmodified-Since", "If-Range"} {
		if r.Header.Get(name) != "" {
			return true
		}
	}
	return false
}

// forward re-signs the caller's request with the provider credential. The
// caller's own Authorization header is dropped here and nowhere else: this is
// the single point at which the local identity stops and the provider identity
// begins, and the provider credential exists only inside this process.
func (p *proxy) forward(r *http.Request, override map[string]string) (*http.Response, error) {
	target := *p.upstream
	target.Path = strings.TrimRight(target.Path, "/") + r.URL.Path
	target.RawPath = ""
	target.RawQuery = r.URL.RawQuery
	req, err := http.NewRequestWithContext(r.Context(), r.Method, target.String(), r.Body)
	if err != nil {
		return nil, err
	}
	req.ContentLength = r.ContentLength
	for name, values := range r.Header {
		switch strings.ToLower(name) {
		case "authorization", "host", "x-amz-date", "x-amz-security-token",
			"connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
			"te", "trailer", "transfer-encoding", "upgrade":
			continue
		}
		req.Header[http.CanonicalHeaderKey(name)] = append([]string(nil), values...)
	}
	// An empty override value DELETES the header. A revalidation must not
	// carry the caller's Range, and sending `Range:` with an empty value is a
	// different request from sending none at all.
	for name, value := range override {
		if value == "" {
			req.Header.Del(name)
			continue
		}
		req.Header.Set(name, value)
	}
	if req.Header.Get("X-Amz-Content-Sha256") == "" {
		req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	}
	req.Header.Set("X-Amz-Date", p.now().UTC().Format("20060102T150405Z"))
	signer.SignV4(*req, p.cfg.upstream.AccessKey, p.cfg.upstream.SecretKey, "", p.cfg.upstreamRegion)
	return p.client.Do(req)
}

// serveRead is the only accelerated path. Every branch that is not a confirmed
// hit ends in a request to the provider, so the worst this code can do to a
// reader is cost it the round trip it would have paid anyway.
func (p *proxy) serveRead(w http.ResponseWriter, r *http.Request) {
	generation := p.store.Generation()
	key := r.URL.EscapedPath()
	// A query string means this is a bucket or multipart operation
	// (?list-type, ?uploads, ?uploadId, ?acl …), not a plain object read. None
	// of those are cacheable and none of them are this node's business.
	if generation <= 0 || r.URL.RawQuery != "" || key == "" || key == "/" || strings.Count(strings.Trim(key, "/"), "/") < 1 {
		p.metrics.bypass.Add(1)
		p.passThrough(w, r)
		return
	}
	// Not an immutable object: this node has no way to know when its bytes
	// change, so it never holds them. Proxied, and counted separately from a
	// generation bypass so "this node caches nothing" can be told apart from
	// "this workload is not cacheable".
	if !cacheableObjectKey(key) {
		p.metrics.notImmutable.Add(1)
		p.passThrough(w, r)
		return
	}
	// A precondition is the provider's to evaluate. See hasClientConditional.
	if hasClientConditional(r) {
		p.metrics.conditional.Add(1)
		p.passThrough(w, r)
		return
	}

	entry, found := p.store.Lookup(key, generation)
	rangeHeader := r.Header.Get("Range")

	if found && p.store.Fresh(entry, p.cfg.revalidateTTL) {
		switch p.serveFromCache(w, r, entry, rangeHeader) {
		case servedFromCache:
			return
		case cacheRangeNotReproduced:
			// The entry is fine; this range shape is not one this node
			// reproduces. The provider implements the whole of RFC 9110 range
			// handling correctly, so the ORIGINAL request goes there — Range
			// header and all — and its answer is copied verbatim.
			p.metrics.bypass.Add(1)
			p.passThrough(w, r)
			return
		default:
			// The body went missing or failed its digest between lookup and
			// open, and has already been dropped. Fall through.
			found = false
		}
	}

	if found {
		// Confirmation is older than the revalidation window, so the ETag has
		// to be re-proved before a byte of it is served. A 304 is the provider
		// stating that this exact ETag is still the object's; anything else is
		// a body this node has not confirmed and will not serve from disk.
		p.metrics.revalidations.Add(1)
		resp, err := p.forward(r, revalidationOverrides(entry))
		if err != nil {
			p.metrics.upstreamFail.Add(1)
			s3Error(w, http.StatusBadGateway, "InternalError", "upstream request failed")
			return
		}
		if resp.StatusCode == http.StatusNotModified {
			resp.Body.Close()
			p.store.Confirm(entry.hash, generation)
			entry.ConfirmedAt = p.now().Unix()
			switch p.serveFromCache(w, r, entry, rangeHeader) {
			case servedFromCache:
				return
			case cacheRangeNotReproduced:
				// NOT a reason to drop a just-confirmed entry. This used to
				// delete it, so any client that asked for a multi-range — a
				// legitimate request shape — evicted a good body and forced a
				// refill for every later reader of that key.
				p.metrics.bypass.Add(1)
				p.passThrough(w, r)
				return
			default:
				// Revalidated but unreadable: go get it again rather than
				// error. OpenVerified has already dropped it.
				p.store.Drop(entry.hash)
				p.metrics.misses.Add(1)
				p.fetchAndMaybeAdmit(w, r, key, generation, rangeHeader)
				return
			}
		}
		p.metrics.misses.Add(1)
		if rangeHeader != "" {
			// The revalidation deliberately carried no Range, so this response
			// is the WHOLE object. Copying it to a caller that asked for bytes
			// 4-7 answers a Range request with a 200 and a full body — and a
			// client that assumes 206 semantics then reads at the wrong
			// offset, which is silent corruption rather than a cache miss.
			// Discard it and re-ask with the caller's own request.
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
			resp.Body.Close()
			p.passThrough(w, r)
			return
		}
		p.streamAndMaybeAdmit(w, r, resp, key, generation, rangeHeader)
		return
	}

	p.metrics.misses.Add(1)
	p.fetchAndMaybeAdmit(w, r, key, generation, rangeHeader)
}

// revalidationOverrides is what a revalidation sends INSTEAD of the caller's
// own conditional and range headers. An empty value deletes the header, and
// deleting is the point: sending `Range:` with an empty value is a different
// request from sending none at all, and forwarding a caller's precondition
// lets the caller decide what the provider says about this node's entry.
func revalidationOverrides(entry *cacheEntry) map[string]string {
	return map[string]string{
		"If-None-Match":       `"` + entry.ETag + `"`,
		"Range":               "",
		"If-Match":            "",
		"If-Modified-Since":   "",
		"If-Unmodified-Since": "",
		"If-Range":            "",
	}
}

func (p *proxy) fetchAndMaybeAdmit(w http.ResponseWriter, r *http.Request, key string, generation int64, rangeHeader string) {
	resp, err := p.forward(r, nil)
	if err != nil {
		p.metrics.upstreamFail.Add(1)
		s3Error(w, http.StatusBadGateway, "InternalError", "upstream request failed")
		return
	}
	p.streamAndMaybeAdmit(w, r, resp, key, generation, rangeHeader)
}

// streamAndMaybeAdmit sends the provider's response to the client and, when the
// response is a complete cacheable object, tees it to disk on the way past. The
// tee is never allowed to affect the client copy: Spooler.Write swallows its
// own errors, and a commit happens only after the client already has every
// byte.
func (p *proxy) streamAndMaybeAdmit(w http.ResponseWriter, r *http.Request, resp *http.Response, key string, generation int64, rangeHeader string) {
	defer resp.Body.Close()
	etag := resp.Header.Get("ETag")
	// cacheableObjectKey is re-asserted here and not only at the top of
	// serveRead: this is the only function that writes to the cache, so it is
	// the one place the restriction has to hold for it to hold at all.
	admit := r.Method == http.MethodGet && resp.StatusCode == http.StatusOK && rangeHeader == "" &&
		!p.draining.Load() && cacheableObjectKey(key)
	if admit {
		if refusal := p.store.AdmissionRefusal(generation, resp.ContentLength, etag); refusal != "" {
			p.metrics.admitRefused.Add(1)
			admit = false
		}
	}
	if !admit {
		copyResponse(w, resp)
		return
	}
	spool := p.store.Spool(generation)
	size := resp.ContentLength
	header := resp.Header.Clone()
	for name, values := range resp.Header {
		w.Header()[http.CanonicalHeaderKey(name)] = append([]string(nil), values...)
	}
	w.WriteHeader(resp.StatusCode)
	written, err := io.Copy(io.MultiWriter(w, spool), resp.Body)
	if err != nil || written != size {
		spool.Abort()
		return
	}
	if spool.Commit(key, etag, size, header) {
		p.metrics.admitted.Add(1)
	}
}

// cacheServeResult says what happened, and the three answers are NOT
// interchangeable: one of them means "drop this entry" and one very much does
// not. Collapsing them into a bool is what made a multi-range request evict a
// perfectly good body.
type cacheServeResult int

const (
	servedFromCache cacheServeResult = iota
	// The body is gone, truncated, or failed its content digest. OpenVerified
	// has already dropped it.
	cacheBodyUnusable
	// The entry is intact; this request shape is not one this node reproduces.
	// The caller re-asks the provider with the ORIGINAL request.
	cacheRangeNotReproduced
)

// serveFromCache answers from disk.
//
// The hit is counted HERE, at the moment this function commits to serving, and
// not by the caller once it returns. The caller's increment happened after the
// last byte had already reached the client, so a client could read a complete
// cached response and observe a counter that had not moved yet — which is a
// flake in a test and a lie on a dashboard.
//
// It writes NO header until it is certain it will produce the body. That
// ordering is load-bearing and it used to be the other way round: the cached
// ETag and `X-Platinum-Storage-Cache: hit` were written before the range parse
// decided it could not serve the request, so a response that came from the
// provider went out carrying a cached entry's headers and claiming to be a
// cache hit.
func (p *proxy) serveFromCache(w http.ResponseWriter, r *http.Request, entry *cacheEntry, rangeHeader string) cacheServeResult {
	if r.Method == http.MethodHead {
		if rangeHeader != "" {
			// A ranged HEAD answers with the range's Content-Range and length.
			// Reproducing that here buys nothing — there is no body to save —
			// and getting it wrong is a client reading the wrong length.
			return cacheRangeNotReproduced
		}
		p.metrics.hits.Add(1)
		writeCachedHeaders(w, entry)
		w.Header().Set("Content-Length", strconv.FormatInt(entry.Size, 10))
		w.WriteHeader(http.StatusOK)
		return servedFromCache
	}

	// Decide, then open, then write. In that order.
	var start, length int64
	if rangeHeader != "" {
		var ok bool
		start, length, ok = parseSingleRange(rangeHeader, entry.Size)
		if !ok {
			// An unsatisfiable or multi-part range is not worth reproducing
			// here; the provider implements the whole of RFC 9110 correctly.
			return cacheRangeNotReproduced
		}
	}
	file, ok := p.store.OpenVerified(entry)
	if !ok {
		return cacheBodyUnusable
	}
	defer file.Close()
	if rangeHeader != "" {
		if _, err := file.Seek(start, io.SeekStart); err != nil {
			return cacheBodyUnusable
		}
		p.metrics.hits.Add(1)
		writeCachedHeaders(w, entry)
		w.Header().Set("Content-Length", strconv.FormatInt(length, 10))
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, start+length-1, entry.Size))
		w.Header().Set("Accept-Ranges", "bytes")
		w.WriteHeader(http.StatusPartialContent)
		_, _ = io.CopyN(w, file, length)
		return servedFromCache
	}
	p.metrics.hits.Add(1)
	writeCachedHeaders(w, entry)
	w.Header().Set("Content-Length", strconv.FormatInt(entry.Size, 10))
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, file)
	return servedFromCache
}

func writeCachedHeaders(w http.ResponseWriter, entry *cacheEntry) {
	for name, values := range entry.Header {
		w.Header()[http.CanonicalHeaderKey(name)] = append([]string(nil), values...)
	}
	w.Header().Set("ETag", `"`+entry.ETag+`"`)
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("X-Platinum-Storage-Cache", "hit")
}

func parseSingleRange(value string, size int64) (int64, int64, bool) {
	value = strings.TrimSpace(value)
	if !strings.HasPrefix(value, "bytes=") || strings.Contains(value, ",") {
		return 0, 0, false
	}
	spec := strings.TrimPrefix(value, "bytes=")
	first, last, ok := strings.Cut(spec, "-")
	if !ok {
		return 0, 0, false
	}
	if first == "" {
		suffix, err := strconv.ParseInt(last, 10, 64)
		if err != nil || suffix <= 0 || suffix > size {
			return 0, 0, false
		}
		return size - suffix, suffix, true
	}
	start, err := strconv.ParseInt(first, 10, 64)
	if err != nil || start < 0 || start >= size {
		return 0, 0, false
	}
	end := size - 1
	if last != "" {
		if end, err = strconv.ParseInt(last, 10, 64); err != nil || end < start {
			return 0, 0, false
		}
		if end > size-1 {
			end = size - 1
		}
	}
	return start, end - start + 1, true
}

func copyResponse(w http.ResponseWriter, resp *http.Response) {
	for name, values := range resp.Header {
		switch strings.ToLower(name) {
		case "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
			"te", "trailer", "transfer-encoding", "upgrade":
			continue
		}
		w.Header()[http.CanonicalHeaderKey(name)] = append([]string(nil), values...)
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

type s3ErrorBody struct {
	XMLName xml.Name `xml:"Error"`
	Code    string   `xml:"Code"`
	Message string   `xml:"Message"`
}

func s3Error(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/xml")
	w.WriteHeader(status)
	_ = xml.NewEncoder(w).Encode(s3ErrorBody{Code: code, Message: message})
}

func (p *proxy) SetDraining(draining bool) {
	if p.draining.Swap(draining) != draining {
		log.Printf("storage-agent drain=%t", draining)
	}
}

func (p *proxy) Draining() bool { return p.draining.Load() }
