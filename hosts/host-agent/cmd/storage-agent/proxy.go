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
func (p *proxy) passThrough(w http.ResponseWriter, r *http.Request) {
	p.metrics.passThrough.Add(1)
	resp, err := p.forward(r, nil)
	if err != nil {
		p.metrics.upstreamFail.Add(1)
		s3Error(w, http.StatusBadGateway, "InternalError", "upstream request failed")
		return
	}
	defer resp.Body.Close()
	copyResponse(w, resp)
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

	entry, found := p.store.Lookup(key, generation)
	rangeHeader := r.Header.Get("Range")

	if found && p.store.Fresh(entry, p.cfg.revalidateTTL) {
		if p.serveFromCache(w, r, entry, rangeHeader) {
			p.metrics.hits.Add(1)
			return
		}
		// The body went missing between lookup and open. Fall through.
		found = false
	}

	if found {
		// Confirmation is older than the revalidation window, so the ETag has
		// to be re-proved before a byte of it is served. A 304 is the provider
		// stating that this exact ETag is still the object's; anything else is
		// a body this node has not confirmed and will not serve from disk.
		p.metrics.revalidations.Add(1)
		resp, err := p.forward(r, map[string]string{"If-None-Match": `"` + entry.ETag + `"`, "Range": ""})
		if err != nil {
			p.metrics.upstreamFail.Add(1)
			s3Error(w, http.StatusBadGateway, "InternalError", "upstream request failed")
			return
		}
		if resp.StatusCode == http.StatusNotModified {
			resp.Body.Close()
			p.store.Confirm(entry.hash, generation)
			entry.ConfirmedAt = p.now().Unix()
			if p.serveFromCache(w, r, entry, rangeHeader) {
				p.metrics.hits.Add(1)
				return
			}
			// Revalidated but unreadable: go get it again rather than error.
			p.store.Drop(entry.hash)
			p.metrics.misses.Add(1)
			p.fetchAndMaybeAdmit(w, r, key, generation, rangeHeader)
			return
		}
		p.metrics.misses.Add(1)
		p.streamAndMaybeAdmit(w, r, resp, key, generation, rangeHeader)
		return
	}

	p.metrics.misses.Add(1)
	p.fetchAndMaybeAdmit(w, r, key, generation, rangeHeader)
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
	admit := r.Method == http.MethodGet && resp.StatusCode == http.StatusOK && rangeHeader == "" && !p.draining.Load()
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

// serveFromCache answers from disk. It returns false without having written a
// single header when the body cannot be produced, so the caller is always free
// to fall back to the provider.
func (p *proxy) serveFromCache(w http.ResponseWriter, r *http.Request, entry *cacheEntry, rangeHeader string) bool {
	if r.Method == http.MethodHead {
		writeCachedHeaders(w, entry)
		w.Header().Set("Content-Length", strconv.FormatInt(entry.Size, 10))
		w.WriteHeader(http.StatusOK)
		return true
	}
	file, ok := p.store.Open(entry)
	if !ok {
		return false
	}
	defer file.Close()
	writeCachedHeaders(w, entry)
	if rangeHeader == "" {
		w.Header().Set("Content-Length", strconv.FormatInt(entry.Size, 10))
		w.WriteHeader(http.StatusOK)
		_, _ = io.Copy(w, file)
		return true
	}
	start, length, ok := parseSingleRange(rangeHeader, entry.Size)
	if !ok {
		// An unsatisfiable or multi-part range is not worth reproducing here.
		// Returning false sends it to the provider, which implements the whole
		// of RFC 7233 correctly.
		return false
	}
	if _, err := file.Seek(start, io.SeekStart); err != nil {
		return false
	}
	w.Header().Set("Content-Length", strconv.FormatInt(length, 10))
	w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, start+length-1, entry.Size))
	w.Header().Set("Accept-Ranges", "bytes")
	w.WriteHeader(http.StatusPartialContent)
	_, _ = io.CopyN(w, file, length)
	return true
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
