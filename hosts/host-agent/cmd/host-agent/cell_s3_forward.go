package main

// Cell storage gateway, forwarding half. Authentication and the prefix fence
// live in cell_s3_gateway.go; this is what happens to a request once it has an
// identity: its key is scoped, its signature is replaced with the host's, and
// the provider's answer is translated back into the namespace the guest thinks
// it has.
//
// TRANSLATION IS BIDIRECTIONAL, and forgetting the return direction is how this
// class of proxy leaks. A listing that scoped its request but not its response
// hands the guest keys spelled `orgs/<someone-else>/…` — or, more insidiously,
// its OWN keys spelled with a prefix it never asked for, so every path it
// stores comes back wrong. Both directions are rewritten here, and a key that
// comes back outside the prefix is treated as a bug rather than passed on.

import (
	"bytes"
	"crypto/md5"
	"encoding/base64"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
	"github.com/minio/minio-go/v7/pkg/signer"
)

// cellS3Config is the provider credential this gateway holds on behalf of every
// cell on the host. It never leaves the process.
type cellS3Config struct {
	Endpoint  string
	Region    string
	Bucket    string
	AccessKey string
	SecretKey string
}

type cellS3Gateway struct {
	config cellS3Config
	client *http.Client
	// now is injectable so a test can pin the signature window without
	// sleeping. Nil means time.Now().
	now func() time.Time
}

func (g *cellS3Gateway) clock() time.Time {
	if g.now != nil {
		return g.now()
	}
	return time.Now().UTC()
}

// Query parameters whose VALUE IS A KEY and must therefore be scoped on the way
// out. `continuation-token` is deliberately absent: it is opaque and
// provider-generated, so it already encodes a scoped position and re-scoping it
// would corrupt it.
var cellS3KeyValuedParams = []string{"prefix", "start-after", "marker", "key-marker"}

// Operations this gateway forwards. Anything else is refused rather than passed
// through blind — a request shape nobody has reasoned about is a request shape
// whose keys nobody has scoped.
//
// DeleteObjects (POST ?delete) carries its keys in the request BODY, so it is
// forwarded only through scopeCellS3DeleteBody, which rewrites every key the
// same way the path fence does. celld 0.6 cannot do without it: R2 delete() —
// one key or many — KV blob sweeps, facet deletes and LTX/node-log GC all send
// it, and refusing it made every native R2 delete throw "removed 0 of N keys"
// (measured on dev, 2026-10-19) while the GC paths left garbage behind.
// cellS3AllowedQuery is every query parameter the gateway forwards: what an
// object get/put/list/delete and a multipart upload need (celld's object_store
// client, and any S3 SDK doing the same operations: `x-id` is the AWS SDK v3's
// operation tag, `response-*` the standard GET overrides). Everything else is a
// sub-resource nobody has reasoned about here, and several are dangerous on a
// bucket every org shares: `?acl` (make an object public), `?retention` and
// `?legal-hold` (lock an object against deletion), `?tagging`, and on GET the
// bucket's `?policy`, `?acl`, `?lifecycle`, `?cors`. Refused before anything is
// forwarded.
var cellS3AllowedQuery = map[string]bool{
	"list-type": true, "prefix": true, "delimiter": true, "continuation-token": true,
	"start-after": true, "max-keys": true, "encoding-type": true, "fetch-owner": true,
	"marker": true, "key-marker": true, "upload-id-marker": true, "max-uploads": true,
	"uploads": true, "uploadId": true, "partNumber": true, "part-number-marker": true, "max-parts": true,
	"versionId": true, "delete": true, "x-id": true,
	"response-content-type": true, "response-content-disposition": true, "response-content-encoding": true,
	"response-content-language": true, "response-cache-control": true, "response-expires": true,
}

// cellS3QueryAllowed names the first query parameter the gateway does not
// forward, or "" when every one is allowed.
func cellS3QueryAllowed(q url.Values) string {
	for name := range q {
		if !cellS3AllowedQuery[name] {
			return name
		}
	}
	return ""
}

func cellS3OperationAllowed(r *http.Request, key string) (bool, string) {
	q := r.URL.Query()
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		return true, ""
	case http.MethodPut:
		if key == "" {
			return false, "bucket-level PUT is not forwarded"
		}
		return true, ""
	case http.MethodDelete:
		if key == "" {
			return false, "bucket-level DELETE is not forwarded"
		}
		return true, ""
	case http.MethodPost:
		if q.Has("delete") {
			if key != "" {
				return false, "DeleteObjects is a bucket-level request"
			}
			return true, ""
		}
		if q.Has("uploads") || q.Has("uploadId") {
			return true, ""
		}
		return false, "unsupported POST"
	}
	return false, "unsupported method"
}

// ── admission ───────────────────────────────────────────────────────────────
//
// ONE GATEWAY SERVES EVERY CELL ON THE HOST, and the guests behind it are
// untrusted and belong to different orgs. Nothing here bounded that: a guest
// could open as many concurrent requests as it liked, each holding a goroutine
// and an upstream connection to the provider for up to five minutes.
//
// The prefix fence stops one org READING another's data. It does nothing about
// one org exhausting the gateway for another — which is the same tenant-
// isolation failure wearing different clothes, and the more likely one, because
// it needs no malice at all. A cell in a hot loop is enough.
//
// Host-wide active uploads are bounded for exactly this reason. Two limits, because one is
// not enough: a per-sandbox cap keeps one cell from taking the host, and a
// host-wide cap keeps the sum of well-behaved cells from doing it between them.
const (
	// PER SANDBOX. Chosen from a measurement, not from intuition — the first
	// value here was 16 and it was wrong.
	//
	// A burst of 64 concurrent writers across 40 cells on one celld node peaks
	// at 46 concurrent storage requests. That is one SANDBOX, because a cell
	// runner hosts many cells and every cold activation is a bucket read on top
	// of every write's segment upload.
	//
	// With the cap at 16 that burst pinned it and 46 of 512 writes failed; with
	// the cap effectively removed the same burst peaked at 46 and 11 failed. A
	// cap that a legitimate burst reaches is worse than no cap, because it turns
	// a load problem into 503s the tenant did nothing to earn.
	//
	// 128 leaves ~2.7x headroom over measured demand and still stops one
	// sandbox taking more than half the host.
	cellS3MaxInFlightPerSandbox = 128
	// PER ORG. The scope that was missing, and its absence made the two above a
	// fence with a gap in the middle.
	//
	// Per-sandbox stops one CELL taking the host. Host-wide stops the fleet
	// taking it between them. Neither stops one ORG: two sandboxes at 128 reach
	// the host ceiling of 256 exactly, and nothing required those two to belong
	// to different tenants. One org with the smallest ensemble the peer
	// allowlist authorises took every slot, and the next org was refused its
	// first request — its LTX replication stalling because a neighbour was busy.
	// The cost of one tenant's hot loop was another tenant's DURABILITY.
	//
	// "The host is saturated so refusing is right" was true of the host and
	// false of the tenant: the host was saturated BY ONE ORG.
	//
	// 160 is the host ceiling minus a 96-slot reserve that no single org can
	// touch. It clears measured demand — 46 concurrent per sandbox, 2-3
	// sandboxes in a realistic ensemble, so ~138 for a busy org — while
	// guaranteeing that a neighbour always has somewhere to land. Orgs still
	// contend for the remainder first-come; what they cannot do is take it all.
	cellS3MaxInFlightPerOrg = 160
	// The host's last slots, kept for orgs holding fewer than this many: a
	// newcomer always lands, however many busy orgs share the host (admitCellS3).
	cellS3ReservedForSmallOrgs = 32
	// HOST-WIDE. Each in-flight request holds one upstream connection, so this
	// also bounds what the host opens to the provider.
	cellS3MaxInFlightPerHost = 256
)

var (
	cellS3AdmitMu     sync.Mutex
	cellS3InFlight    = map[string]int{}
	cellS3OrgFlight   = map[string]int{}
	cellS3TotalFlight int
)

// admitCellS3 reserves a slot, or reports which limit refused it. The caller
// MUST call the returned release exactly once when admitted.
func admitCellS3(sandboxID, orgID string) (release func(), why string) {
	cellS3AdmitMu.Lock()
	defer cellS3AdmitMu.Unlock()
	if cellS3TotalFlight >= cellS3MaxInFlightPerHost {
		return nil, "host"
	}
	if cellS3InFlight[sandboxID] >= cellS3MaxInFlightPerSandbox {
		return nil, "sandbox"
	}
	// Checked LAST of the three so the more specific refusals still name
	// themselves: a cell that is itself the problem should not be told the org
	// is. An empty orgID cannot happen for an admitted identity (the fence needs
	// it to build a prefix), but if it ever did, sharing one bucket is the safe
	// direction — it caps the anonymous pool rather than exempting it.
	if cellS3OrgFlight[orgID] >= cellS3MaxInFlightPerOrg {
		return nil, "org"
	}
	// The host's last slots are for an org that holds few. The per-org cap stops
	// ONE org taking the host, but 160 + 96 is 256: two busy orgs together
	// left a third org refused on its first request, and for a cell that is
	// stalled replication (2026-11-15 abuse audit). An org already holding
	// cellS3ReservedForSmallOrgs or more does not take the last that many; one
	// busy org alone still reaches its full cap.
	if cellS3TotalFlight >= cellS3MaxInFlightPerHost-cellS3ReservedForSmallOrgs &&
		cellS3OrgFlight[orgID] >= cellS3ReservedForSmallOrgs {
		return nil, "org share"
	}
	cellS3InFlight[sandboxID]++
	cellS3OrgFlight[orgID]++
	cellS3TotalFlight++
	var once sync.Once
	return func() {
		once.Do(func() {
			cellS3AdmitMu.Lock()
			defer cellS3AdmitMu.Unlock()
			if n := cellS3InFlight[sandboxID] - 1; n > 0 {
				cellS3InFlight[sandboxID] = n
			} else {
				delete(cellS3InFlight, sandboxID)
			}
			if n := cellS3OrgFlight[orgID] - 1; n > 0 {
				cellS3OrgFlight[orgID] = n
			} else {
				delete(cellS3OrgFlight, orgID)
			}
			cellS3TotalFlight--
		})
	}, ""
}

// Headers the gateway REFUSES outright, because each one reaches something the
// path fence cannot see.
//
// x-amz-copy-source is the dangerous one and it is a full cross-tenant read.
// The fence scopes the key in the PATH; this names a SECOND key, in a header:
//
//	PUT /bkt/mine
//	x-amz-copy-source: /bkt/orgs/OTHER_ORG/secret
//
// The destination is scoped to the caller's own prefix, the source is forwarded
// untouched and re-signed with the provider credential, and the store copies
// another org's object into the caller's namespace — which the caller then reads
// through a path that is perfectly in-bounds.
//
// The ACL headers are a different reach: they change WHO can read an object in
// the platform's bucket, up to and including everyone. A tenant may do as it
// likes with its own data, but not by widening access to a namespace it shares.
//
// REFUSED rather than scoped, for the reason batch DeleteObjects is refused: an
// operation whose keys this gateway cannot scope is one whose keys nobody has
// scoped. celld uses none of these — its client does GET, PUT, DELETE and
// ListObjectsV2 — so nothing is lost. Scoping copy-source is the change to make
// if that ever stops being true, and it means parsing a bucket-and-key out of a
// header with its own encoding rules, which is a fence in a second dialect.
var cellS3ForbiddenRequestHeaders = map[string]string{
	"x-amz-copy-source":        "server-side copy names a source key this gateway cannot scope",
	"x-amz-acl":                "object ACLs are not the guest's to set on a shared bucket",
	"x-amz-grant-read":         "object grants are not the guest's to set on a shared bucket",
	"x-amz-grant-write":        "object grants are not the guest's to set on a shared bucket",
	"x-amz-grant-read-acp":     "object grants are not the guest's to set on a shared bucket",
	"x-amz-grant-write-acp":    "object grants are not the guest's to set on a shared bucket",
	"x-amz-grant-full-control": "object grants are not the guest's to set on a shared bucket",
	// A retention or legal hold outlives the Worker and the org: neither
	// deleting the Worker nor closing the account could remove the object, and
	// its bytes would bill to nobody for good. The CP endpoint refused these
	// since the 2026-11-18 review (workerStorage.ts FORBIDDEN_REQUEST_HEADERS);
	// this gateway forwarded them, so a cell could do what its own API could not.
	"x-amz-object-lock-mode":              "object lock would keep the object past the Worker's and the org's deletion",
	"x-amz-object-lock-retain-until-date": "object lock would keep the object past the Worker's and the org's deletion",
	"x-amz-object-lock-legal-hold":        "a legal hold would keep the object past the Worker's and the org's deletion",
	"x-amz-bypass-governance-retention":   "retention on a shared bucket is not the guest's to bypass",
}

// forbiddenCellS3Header reports the first refused header present, if any. Header
// names are canonicalised by net/http, but the lookup is done on the lowercased
// name so a non-canonical spelling cannot slip past.
func forbiddenCellS3Header(h http.Header) (name, why string) {
	for k := range h {
		if reason, bad := cellS3ForbiddenRequestHeaders[strings.ToLower(k)]; bad {
			return k, reason
		}
	}
	return "", ""
}

// ServeHTTP is the whole request path.
func (g *cellS3Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	id, err := authenticateCellS3(r, g.config.Region, g.clock())
	if err != nil {
		// Deliberately the same answer for every rejection reason.
		s3GatewayError(w, http.StatusForbidden, "AccessDenied", "access denied")
		return
	}
	bucket, key := splitCellS3Path(r.URL.Path)
	if bucket != g.config.Bucket {
		// The guest is handed exactly one bucket name. Naming another is either
		// a misconfiguration or a probe, and both get the same answer as an
		// unknown key would.
		s3GatewayError(w, http.StatusForbidden, "AccessDenied", "access denied")
		return
	}
	if name := cellS3QueryAllowed(r.URL.Query()); name != "" {
		log.Printf("[cell-s3] refused %s %s for sandbox %s: query parameter %q is not forwarded", r.Method, key, id.SandboxID, name)
		s3GatewayError(w, http.StatusForbidden, "AccessDenied", "access denied")
		return
	}
	if ok, why := cellS3OperationAllowed(r, key); !ok {
		s3GatewayError(w, http.StatusNotImplemented, "NotImplemented", why)
		return
	}
	// Before anything is forwarded: a header can name a key the path fence never
	// sees. See cellS3ForbiddenRequestHeaders.
	if name, why := forbiddenCellS3Header(r.Header); name != "" {
		log.Printf("[cell-s3] refused %s %s for sandbox %s: header %s — %s", r.Method, key, id.SandboxID, name, why)
		s3GatewayError(w, http.StatusNotImplemented, "NotImplemented", why)
		return
	}
	release, refused := admitCellS3(id.SandboxID, id.OrgID)
	if release == nil {
		// 503 with Retry-After, not 429: this is the server declining to take
		// more work right now, and celld's S3 client already retries 5xx with
		// backoff. A 429 would be a statement about the caller's rate, which is
		// not what happened — the HOST is full, possibly because of someone else.
		w.Header().Set("Retry-After", "1")
		s3GatewayError(w, http.StatusServiceUnavailable, "SlowDown", "gateway is at capacity")
		log.Printf("[cell-s3] admission refused for sandbox %s (%s limit reached)", id.SandboxID, refused)
		return
	}
	defer release()
	out, err := g.buildProviderRequest(r, id, key)
	if err != nil {
		// Same split: opaque to the guest (this is where the prefix fence
		// refuses, and the refusal must not distinguish itself from any other),
		// but the operator gets the reason.
		log.Printf("[cell-s3] refused %s %s for sandbox %s: %v", r.Method, key, id.SandboxID, err)
		s3GatewayError(w, http.StatusForbidden, "AccessDenied", "access denied")
		return
	}
	resp, err := g.client.Do(out)
	if err != nil {
		// LOG THE CAUSE. The guest gets a deliberately opaque answer — it must
		// not learn the provider endpoint, and a transport error would name it —
		// but an operator staring at a cell that cannot replicate needs the
		// reason, and "upstream unavailable" with nothing behind it is
		// undiagnosable. Found the hard way: a live run failed with 502 and the
		// only way to learn why was to add this line.
		log.Printf("[cell-s3] WARN upstream %s %s failed for sandbox %s: %v",
			out.Method, out.URL.Path, id.SandboxID, err)
		s3GatewayError(w, http.StatusBadGateway, "InternalError", "upstream unavailable")
		return
	}
	defer resp.Body.Close()
	g.writeResponse(w, r, resp, id)
}

// buildProviderRequest is the outbound half: scope the key, scope the
// key-valued query parameters, drop the guest's signature, and sign as the host.
func (g *cellS3Gateway) buildProviderRequest(r *http.Request, id *cellS3Identity, key string) (*http.Request, error) {
	endpoint, err := canonicalS3Endpoint(g.config.Endpoint)
	if err != nil {
		return nil, err
	}
	u, err := url.Parse(endpoint)
	if err != nil {
		return nil, err
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/" + g.config.Bucket
	if key != "" {
		scoped, serr := cellS3ScopeKey(id.fleet(), key)
		if serr != nil {
			return nil, serr
		}
		u.Path += "/" + scoped
	}
	q := r.URL.Query()
	for _, name := range cellS3KeyValuedParams {
		if !q.Has(name) {
			continue
		}
		// `prefix` is the only one that may name a partial segment; the others
		// are whole keys, and scoping a whole key through the prefix cleaner is
		// still correct because a key has no trailing separator.
		scoped, serr := cellS3CleanPrefixArg(id.fleet(), q.Get(name))
		if serr != nil {
			return nil, serr
		}
		q.Set(name, scoped)
	}
	if r.Method == http.MethodGet && key == "" && !q.Has("prefix") {
		// A LIST with no prefix must still be scoped, or it enumerates the
		// bucket. The absence of the parameter is exactly the dangerous case,
		// so it is filled in rather than passed along — with the FLEET's
		// folder, not the org's, which would list every sibling Worker.
		q.Set("prefix", cellS3Prefix(id.fleet()))
	}
	u.RawQuery = q.Encode()

	out, err := http.NewRequestWithContext(r.Context(), r.Method, u.String(), r.Body)
	if err != nil {
		return nil, err
	}
	out.ContentLength = r.ContentLength
	copyCellS3RequestHeaders(r.Header, out.Header)
	if r.Method == http.MethodPost && q.Has("delete") {
		raw, rerr := io.ReadAll(io.LimitReader(r.Body, cellS3DeleteBodyMax+1))
		if rerr != nil {
			return nil, rerr
		}
		if len(raw) > cellS3DeleteBodyMax {
			return nil, fmt.Errorf("DeleteObjects body is over %d bytes", cellS3DeleteBodyMax)
		}
		scoped, serr := scopeCellS3DeleteBody(raw, id.fleet())
		if serr != nil {
			return nil, serr
		}
		out.Body = io.NopCloser(bytes.NewReader(scoped))
		out.GetBody = func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(scoped)), nil }
		out.ContentLength = int64(len(scoped))
		// The guest's integrity headers describe the body it SENT, and every key
		// in it just changed. Forwarding them would make the provider reject a
		// correct request (BadDigest) — so they go, and the one S3 requires for
		// this operation is recomputed over what is actually sent.
		for name := range out.Header {
			l := strings.ToLower(name)
			if l == "content-md5" || strings.HasPrefix(l, "x-amz-checksum-") || l == "x-amz-sdk-checksum-algorithm" {
				out.Header.Del(name)
			}
		}
		sum := md5.Sum(scoped)
		out.Header.Set("Content-MD5", base64.StdEncoding.EncodeToString(sum[:]))
	}
	// UNSIGNED-PAYLOAD rather than the guest's declared hash: the body streams
	// through, so recomputing it would mean buffering an LTX segment in host
	// memory for every write. The transport to the provider is TLS, which is
	// what the hash would otherwise be protecting, and the guest is the writer —
	// there is no integrity property here that the guest is not already free to
	// violate by sending different bytes.
	out.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	signer.SignV4(*out, g.config.AccessKey, g.config.SecretKey, "", g.config.Region)
	return out, nil
}

// Headers the guest signed that belong to ITS signature, not ours. Everything
// else is forwarded, which is what carries the conditional-write headers
// (If-Match / If-None-Match) that celld's bucket-as-coordinator design depends
// on — they are ordinary headers and are signed again as part of our request.
//
// Content-Length is stripped because the header map can only ever be WRONG
// about it: the transport writes the length from out.ContentLength and never
// from the map, but the signer signs whatever the map holds. A request that
// arrives through net/http keeps the guest's Content-Length in r.Header, so a
// body the gateway rewrites (DeleteObjects: every key grows by the org prefix)
// went out signed with the old length and sent with the new one. The provider
// verifies over what it received — SignatureDoesNotMatch on every R2 delete
// (dev, 2026-10-20). S3 does not require the length to be signed.
var cellS3StrippedRequestHeaders = map[string]bool{
	"authorization":        true,
	"x-amz-date":           true,
	"x-amz-content-sha256": true,
	"host":                 true,
	"connection":           true,
	"transfer-encoding":    true,
	"expect":               true,
	"content-length":       true,
}

func copyCellS3RequestHeaders(src, dst http.Header) {
	for name, values := range src {
		if cellS3StrippedRequestHeaders[strings.ToLower(name)] {
			continue
		}
		for _, v := range values {
			dst.Add(name, v)
		}
	}
}

// Response headers that describe OUR connection to the provider rather than the
// object, and must not be replayed onto a different connection.
var cellS3StrippedResponseHeaders = map[string]bool{
	"connection":          true,
	"transfer-encoding":   true,
	"keep-alive":          true,
	"proxy-authenticate":  true,
	"proxy-authorization": true,
	"te":                  true,
	"trailer":             true,
	"upgrade":             true,
	// The provider's own request id would let a guest correlate its traffic with
	// another tenant's in a support ticket. Not a leak of data, but not the
	// guest's to have either.
	"x-amz-request-id": true,
	"x-amz-id-2":       true,
}

func (g *cellS3Gateway) writeResponse(w http.ResponseWriter, r *http.Request, resp *http.Response, id *cellS3Identity) {
	body := io.Reader(resp.Body)
	rewritten := false
	if isCellS3XMLKeyResponse(r, resp) {
		// Only XML listings and multipart results carry keys, and they are all
		// small. Object bodies are never buffered.
		raw, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
		if err != nil {
			s3GatewayError(w, http.StatusBadGateway, "InternalError", "upstream truncated")
			return
		}
		// A response we cannot translate must not be forwarded: untranslated
		// keys are the leak. The backstop runs inside the rewrite (see
		// rewriteCellS3XMLKeys): it has to know which bytes are the guest's own
		// keys, and only the rewrite does.
		out, err := rewriteCellS3XMLKeys(raw, id.fleet())
		if err != nil {
			if errors.Is(err, errCellS3Untranslated) {
				log.Printf("[cell-s3] refusing a response for sandbox %s: an untranslated key survived the rewrite", id.SandboxID)
			}
			s3GatewayError(w, http.StatusBadGateway, "InternalError", "unreadable upstream listing")
			return
		}
		body = bytes.NewReader(out)
		rewritten = true
		resp.Header.Set("Content-Length", fmt.Sprintf("%d", len(out)))
	}
	ownObject := cellS3EchoesObjectMetadata(r, resp)
	for name, values := range resp.Header {
		if cellS3StrippedResponseHeaders[strings.ToLower(name)] {
			continue
		}
		if rewritten && strings.EqualFold(name, "Content-Length") {
			continue // set explicitly below; the upstream length no longer holds
		}
		for _, v := range values {
			// A key can ride back in a HEADER, which no amount of body rewriting
			// sees. Location is the obvious one — S3 puts the full object URL in
			// it on a redirect — but metadata the guest set is echoed too, so this
			// unscopes every value rather than a listed few.
			if cellS3LeaksScopedPrefix(v) {
				v = cellS3UnscopeEmbedded(id.fleet(), v)
				if cellS3LeaksScopedPrefix(v) && !(ownObject && cellS3OwnMetadataHeader(name)) {
					// What is left names a namespace that is not this guest's.
					// Same rule as the body: a response that cannot be translated
					// is not forwarded.
					log.Printf("[cell-s3] refusing a response for sandbox %s: header %s names a prefix outside its fleet", id.SandboxID, name)
					s3GatewayError(w, http.StatusBadGateway, "InternalError", "unreadable upstream listing")
					return
				}
			}
			w.Header().Add(name, v)
		}
	}
	if rewritten {
		w.Header().Set("Content-Length", resp.Header.Get("Content-Length"))
	}
	w.WriteHeader(resp.StatusCode)
	copyCellS3Body(w, body)
}

// cellS3WriteStall is how long one write of a response body may make no
// progress. The server has no WriteTimeout (an object download may rightly take
// minutes), and the admission slot is held until the handler returns, so a
// guest that stopped reading (a zero TCP window) held its slot for as long as
// it kept the connection: three orgs at the per-org and reserve caps took all
// 256 slots of the host and every other cell got 503 (2026-11-18 review).
var cellS3WriteStall = 30 * time.Second

// copyCellS3Body streams the body with a write deadline renewed on every
// chunk: a slow reader is fine, a stalled one ends the request.
func copyCellS3Body(w http.ResponseWriter, body io.Reader) {
	rc := http.NewResponseController(w)
	// The deadline is the connection's: clear it, or it would fire on the next
	// request this keep-alive connection carries.
	defer func() { _ = rc.SetWriteDeadline(time.Time{}) }()
	buf := make([]byte, 64<<10)
	for {
		n, rerr := body.Read(buf)
		if n > 0 {
			_ = rc.SetWriteDeadline(time.Now().Add(cellS3WriteStall))
			if _, werr := w.Write(buf[:n]); werr != nil {
				return
			}
		}
		if rerr != nil {
			return
		}
	}
}

// cellS3MaxConnsPerSource caps the connections one guest address holds open.
// A cell's celld needs at most what admission lets it have in flight (128 per
// sandbox) plus idle keep-alives; this is four times that.
var cellS3MaxConnsPerSource = 512

// cellS3SourceListener hands the HTTP server only connections from an address
// a cell holds, and at most cellS3MaxConnsPerSource of them per address.
//
// The guest-input chain admits port 18051 from every guest, microVMs included
// (l2iso/guestinput.go). A microVM gets a 403 for any request, but each
// connection it kept alive cost the agent a goroutine and ~17 KiB, with no cap:
// 64k connections per guest, and 16 guests reached the agent's LimitNOFILE,
// after which every file, socket and exec in the agent failed (2026-11-18
// review). A connection refused here is closed before any goroutine serves it.
type cellS3SourceListener struct {
	net.Listener
	perSource int
	mu        sync.Mutex
	open      map[string]int
}

func newCellS3SourceListener(ln net.Listener) *cellS3SourceListener {
	return &cellS3SourceListener{Listener: ln, perSource: cellS3MaxConnsPerSource, open: map[string]int{}}
}

func (l *cellS3SourceListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		ip := cellS3HostOnly(c.RemoteAddr().String())
		if !cellS3SourceIsCell(ip) {
			_ = c.Close()
			continue
		}
		l.mu.Lock()
		if l.open[ip] >= l.perSource {
			l.mu.Unlock()
			_ = c.Close()
			continue
		}
		l.open[ip]++
		l.mu.Unlock()
		return &cellS3SourceConn{Conn: c, release: func() {
			l.mu.Lock()
			if l.open[ip]--; l.open[ip] <= 0 {
				delete(l.open, ip)
			}
			l.mu.Unlock()
		}}, nil
	}
}

type cellS3SourceConn struct {
	net.Conn
	once    sync.Once
	release func()
}

func (c *cellS3SourceConn) Close() error {
	err := c.Conn.Close()
	c.once.Do(c.release)
	return err
}

func cellS3HostOnly(addr string) string {
	if h, _, err := net.SplitHostPort(addr); err == nil {
		return h
	}
	return addr
}

// cellS3SourceIsCell reports whether a cell on this host holds the address. An
// identity not yet bound (minted at sandbox.create, bound before its VM starts)
// admits any source, as authentication does for it.
func cellS3SourceIsCell(ip string) bool {
	cellS3Mu.RLock()
	defer cellS3Mu.RUnlock()
	for _, id := range cellS3BySandbox {
		if id.GuestIP == ip || id.GuestIP == "" {
			return true
		}
	}
	return false
}

// isCellS3XMLKeyResponse reports whether this body is S3 PROTOCOL XML — which
// the gateway is entitled to translate — as opposed to an object the guest
// stored, which it must hand back byte for byte.
//
// The Content-Type alone cannot tell them apart, because S3 echoes back the
// type an object was STORED with. Keying on it alone meant a guest that stored
// an XML document could not read it back: the rewriter found a <Key> outside
// the guest's prefix (the guest's own text, not a key at all) and refused the
// whole response as an untranslatable listing. A gateway may translate the
// protocol. It may not touch the tenant's data, and it may not fail a read of
// it either.
//
// So the question is asked of the REQUEST, which the gateway issued and
// therefore knows the meaning of, rather than of the response's content type,
// which the guest controls.
// cellS3OwnMetadataHeaders are where a provider echoes what the guest stored ON
// an object: the representation headers it sent with the PUT (or asked for with
// a response-* override), plus every x-amz-meta-* (cellS3OwnMetadataHeader).
// Their values are the guest's own text: `x-amz-meta-path: users/orgs/a.json`
// or `Content-Disposition: attachment; filename="orgs/q3.pdf"` is ordinary.
// The backstop read them for `orgs/` like any provider header, so such an
// object was stored and then answered 502 on every GET and HEAD after.
var cellS3OwnMetadataHeaders = map[string]bool{
	"cache-control":       true,
	"content-disposition": true,
	"content-encoding":    true,
	"content-language":    true,
	"content-type":        true,
	"expires":             true,
}

func cellS3OwnMetadataHeader(name string) bool {
	l := strings.ToLower(name)
	return strings.HasPrefix(l, "x-amz-meta-") || cellS3OwnMetadataHeaders[l]
}

// cellS3EchoesObjectMetadata reports a response that is one object's own: a GET
// or HEAD of a key, answered with the object (200, 206) or as unchanged (304),
// and not multipart. Its metadata headers hold what was stored on that object,
// and the object is under this fleet's fence, where nothing but this fleet
// writes: the path is fenced, and x-amz-copy-source (the one way to bring
// another object's metadata in) is refused (cellS3ForbiddenRequestHeaders). So
// those headers are the guest's own text and pass after the fence comes off.
// Every other header, and every header of every other response (an error, a
// listing, a redirect's Location), keeps the backstop.
func cellS3EchoesObjectMetadata(r *http.Request, resp *http.Response) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	switch resp.StatusCode {
	case http.StatusOK, http.StatusPartialContent, http.StatusNotModified:
	default:
		return false
	}
	if _, key := splitCellS3Path(r.URL.Path); key == "" {
		return false
	}
	q := r.URL.Query()
	return !q.Has("uploads") && !q.Has("uploadId")
}

func isCellS3XMLKeyResponse(r *http.Request, resp *http.Response) bool {
	if !strings.Contains(resp.Header.Get("Content-Type"), "xml") {
		return false
	}
	// An error is the protocol speaking, whatever was asked for — and error XML
	// names the object twice, so it is the case that most needs translating.
	if resp.StatusCode >= 400 {
		return true
	}
	// A bucket-level request: the key is empty and the answer describes keys.
	if _, key := splitCellS3Path(r.URL.Path); key == "" {
		return true
	}
	// An object-level request answers with protocol XML only for multipart:
	// CreateMultipartUpload (POST ?uploads), ListParts (GET ?uploadId) and
	// CompleteMultipartUpload (POST ?uploadId). Nothing else: S3 ignores
	// `list-type` on an object GET and hands back the object, so it once let a
	// guest have its OWN stored XML buffered and rewritten here, 8 MiB of nested
	// elements per request, 2.2 s of CPU and 1.5 GiB allocated each, at up to
	// 160 in flight (2026-11-18 review). `versions`, `acl` and `tagging` are not
	// forwarded at all (cellS3AllowedQuery).
	q := r.URL.Query()
	return q.Has("uploads") || q.Has("uploadId")
}

// splitCellS3Path takes `/bucket/some/key` apart. Path-style only: the guest is
// configured with this gateway's endpoint, so a virtual-host-style request would
// mean the guest resolved a name it was not given.
func splitCellS3Path(p string) (bucket, key string) {
	trimmed := strings.TrimPrefix(p, "/")
	bucket, key, _ = strings.Cut(trimmed, "/")
	return bucket, key
}

// ---------------------------------------------------------------------------
// Response translation
// ---------------------------------------------------------------------------

// Elements whose character data is a key or a key prefix. One list covers
// ListBucketResult (Contents/Key, Prefix, CommonPrefixes/Prefix),
// InitiateMultipartUploadResult (Key), CompleteMultipartUploadResult (Key,
// Location) and ListMultipartUploadsResult (Key, Prefix) — modelling each of
// those as a struct would be four chances to miss a field, and a missed field
// is a leaked key.
var cellS3KeyElements = map[string]bool{
	"Key":           true,
	"Prefix":        true,
	"KeyMarker":     true,
	"NextKeyMarker": true,
	"StartAfter":    true,
	// ListObjects **v1** pagination. celld's client uses v2 (`list-type=2` was
	// observed on the wire), so these are not on today's path — but they are
	// element names that CARRY A KEY, and an element carrying a key that this
	// map does not know is one that leaves the guest's namespace unrewritten.
	// Being complete costs a map entry; discovering the gap later costs a
	// pagination loop that silently returns nothing.
	"Marker":     true,
	"NextMarker": true,
}

// NOT rewritten, and each for a reason:
//
//	ContinuationToken / NextContinuationToken  opaque and provider-generated;
//	                                           they already encode a scoped
//	                                           position, so rewriting corrupts
//	Name                                       the bucket, not a key
//	Delimiter, EncodingType, MaxKeys           not keys
//	Location                                   a URL, handled separately below

// rewriteCellS3XMLKeys strips the org prefix from every key-bearing element,
// re-encoding through the XML tokenizer so escaping is the encoder's problem
// and not a string-replacement's.
//
// A key that is NOT under the org's prefix aborts the whole response. That is
// the strict choice on purpose: it can only happen if the forward path failed
// to scope something, and the alternative is handing the guest a neighbour's
// key while reporting success.
// Elements whose text EMBEDS a key inside a longer string rather than BEING a
// key. S3 error XML names the object twice — <Key>orgs/o/k</Key> alongside
// <Resource>/bucket/orgs/o/k</Resource> — and only the first was listed, so
// every error the guest ever saw carried its scoped path in the second.
//
// These cannot go through cellS3UnscopeKey, which requires the prefix at
// position 0 and would reject "/bucket/orgs/o/k" outright, turning an honest
// NoSuchKey into a 502. They go through cellS3UnscopeEmbeddedKey instead, and
// the backstop at the end of rewriteCellS3XMLKeys is what makes that safe: the
// part the provider wrote is checked, and a miss is caught rather than
// forwarded.
var cellS3EmbeddedKeyElements = map[string]bool{
	"Resource": true,
}

// cellS3UnscopeEmbedded translates the fleet's own fence wherever it appears in
// a longer string. Used for response HEADERS, where no part of a value is known
// to be a key; the XML elements above use cellS3UnscopeEmbeddedKey, and a bare
// key goes through the strict path, which refuses anything not under the fence.
//
// It replaces the whole FENCE (org root + the fleet's folder), never the org
// root alone. Stripping only `orgs/<org>/` would turn a sibling Worker's
// `orgs/<org>/workers/<other>/k` into `workers/<other>/k` — a string that no
// longer trips the backstop below and still names the neighbour. Replacing the
// fence leaves anything else under `orgs/` in place, where the backstop sees it.
func cellS3UnscopeEmbedded(f cellS3Fleet, v string) string {
	if f.validate() != nil {
		return v
	}
	return strings.ReplaceAll(v, cellS3Prefix(f), f.guestRoot())
}

// cellS3UnscopeEmbeddedKey translates an element that ENDS in one key: an
// error's <Resource> (`/bucket/<key>`) and a multipart result's <Location> (a
// URL whose path ends in the key). It returns the translated text and the part
// of it the provider wrote, which is what the backstop must read.
//
// Everything after the fleet's fence is the guest's own key, and a key may
// itself contain `orgs/`: a Worker can name an object `users/orgs/acme.json`.
// Everything before the fence is the provider's, and must not name the
// namespace at all. Replacing every occurrence of the fence (as
// cellS3UnscopeEmbedded does for headers) would also rewrite a guest key that
// spells the fence inside itself, so only the first one comes off.
//
// No fence at all: the text is the provider's throughout, and proven is false.
func cellS3UnscopeEmbeddedKey(f cellS3Fleet, v string) (out, provider string, proven bool) {
	fence := cellS3Prefix(f)
	i := strings.Index(v, fence)
	if f.validate() != nil || i < 0 {
		return v, v, false
	}
	return v[:i] + f.guestRoot() + v[i+len(fence):], v[:i], true
}

// errCellS3Untranslated is the backstop refusing a response: something the
// rewrite did not prove to be the guest's own key still names the namespace.
var errCellS3Untranslated = errors.New("an untranslated platform key survived the rewrite")

// cellS3ProvenKey stands in, in the backstop's copy of a response, for text
// that was proven to be the guest's own key. Any non-empty marker works: it
// only has to keep the text on either side of it from reading as one string.
const cellS3ProvenKey = "|"

// cellS3LeaksScopedPrefix reports whether a string bound for the GUEST still
// names the host's key namespace. This is the BACKSTOP, and it exists because
// of how the two bugs above were found.
//
// Every fence test asked "can a key escape the prefix?" and looked where keys
// were known to live. Both real holes were in a place no one had listed — a
// request header, and a second element in an error body. Enumeration is how
// they got there, so this stops enumerating: whatever the provider sent, and
// wherever it put it, nothing carrying `orgs/` reaches the guest.
//
// It matches the ROOT, not the caller's own prefix, so it catches another
// tenant's namespace as readily as an unscoped copy of the caller's own.
func cellS3LeaksScopedPrefix(v string) bool {
	return strings.Contains(v, cellS3OrgPrefixRoot+"/")
}

func rewriteCellS3XMLKeys(raw []byte, f cellS3Fleet) ([]byte, error) {
	if err := f.validate(); err != nil {
		return nil, err
	}
	dec := xml.NewDecoder(bytes.NewReader(raw))
	var out bytes.Buffer
	enc := xml.NewEncoder(&out)
	// The backstop's copy: the same tokens through an encoder of its own, with
	// each proven guest key replaced by cellS3ProvenKey. Asked of the OUTPUT
	// the guest would get, it used to refuse any listing that held a key like
	// `users/orgs/acme.json` (502 for every list over it, and for completing a
	// multipart upload of it, after the object was written). Asked of this copy
	// it still sees everything the rewrite did not prove: attributes, comments,
	// a directive, an element nobody listed, text split across CDATA sections,
	// an entity-encoded slash. Encoded rather than read token by token, so text
	// that reaches the guest as one string is checked as one string.
	var shadow bytes.Buffer
	senc := xml.NewEncoder(&shadow)
	// A key-bearing element's text must arrive as ONE piece. Real S3 never
	// splits it; a CDATA section or a comment does, and then the marker would
	// sit between two halves that reach the guest as one string
	// (`/bkt/or` + `gs/org_1/…`), and neither half alone names the namespace.
	keyText := 0
	var stack []string
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		// What the backstop's copy gets for this token: the token itself unless
		// part of it is proven to be the guest's key.
		var stok xml.Token
		switch t := tok.(type) {
		case xml.StartElement:
			keyText = 0
			stack = append(stack, t.Name.Local)
			// Go's decoder RESOLVES the namespace into Name.Space and ALSO keeps
			// the literal xmlns attribute. Re-encoding that token writes both, so
			// the document comes out with xmlns declared twice and every strict
			// parser rejects it.
			//
			// Found by the live probe, not by a unit test: real S3 sends
			// `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">`
			// and celld's Rust parser refused it with "duplicated attribute,
			// previous declaration at position 17" — which reads like a bucket
			// fault and is not one.
			//
			// Clearing Space and keeping the attribute preserves the namespace
			// exactly as it arrived, which is what a proxy owes its caller.
			t.Name.Space = ""
			for i := range t.Attr {
				if t.Attr[i].Name.Space == "xmlns" {
					continue // keep prefixed declarations spelled as they arrived
				}
				t.Attr[i].Name.Space = ""
			}
			tok = t
		case xml.EndElement:
			keyText = 0
			if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
			// Must match the start tag this encoder just wrote, or the document
			// closes an element it never opened.
			t.Name.Space = ""
			tok = t
		case xml.CharData:
			top := ""
			if len(stack) > 0 {
				top = stack[len(stack)-1]
			}
			if cellS3EmbeddedKeyElements[top] || top == "Location" {
				// <Location> is a full URL, not a key. Removing the prefix keeps it
				// consistent with the Key next to it; leaving it would hand back a
				// URL the guest cannot reproduce from the key it was given.
				//
				// The fence is matched WITHOUT a leading separator. Matching
				// "/"+prefix looked equivalent — a real S3 Location is an absolute
				// URL, so the prefix always follows a slash — and a fuzzer produced
				// `<Location>orgs/org_1/</Location>`, which that version passed
				// through untouched. Depending on a separator the document does not
				// have to contain is exactly the kind of assumption this translator
				// cannot afford.
				if keyText++; keyText > 1 {
					return nil, errCellS3Untranslated
				}
				if v, provider, proven := cellS3UnscopeEmbeddedKey(f, string(t)); proven {
					tok = xml.CharData([]byte(v))
					stok = xml.CharData([]byte(provider + cellS3ProvenKey))
				}
			} else if cellS3KeyElements[top] {
				if keyText++; keyText > 1 {
					return nil, errCellS3Untranslated
				}
				v := string(t)
				if trimmed := strings.TrimSpace(v); trimmed != "" {
					stripped, ok := cellS3UnscopeKey(f, trimmed)
					if !ok {
						return nil, fmt.Errorf("upstream returned a key outside the fleet's folder")
					}
					tok = xml.CharData([]byte(stripped))
					stok = xml.CharData([]byte(cellS3ProvenKey))
				}
			}
		}
		if err := enc.EncodeToken(tok); err != nil {
			return nil, err
		}
		if stok == nil {
			stok = tok
		}
		if err := senc.EncodeToken(stok); err != nil {
			return nil, err
		}
	}
	if err := enc.Flush(); err != nil {
		return nil, err
	}
	if err := senc.Flush(); err != nil {
		return nil, err
	}
	if cellS3LeaksScopedPrefix(shadow.String()) {
		return nil, errCellS3Untranslated
	}
	return out.Bytes(), nil
}

// ---------------------------------------------------------------------------
// Request translation: DeleteObjects
// ---------------------------------------------------------------------------

// S3 caps a DeleteObjects request at 1000 keys of at most 1024 bytes each, so a
// legitimate body is about 1 MiB of keys plus markup. Anything past this is not
// a delete this gateway has a reason to read into host memory.
const cellS3DeleteBodyMax = 2 << 20

// The whole DeleteObjects request vocabulary. An element outside it aborts the
// request instead of being forwarded: the response rewriter learned that an
// element nobody listed is where a key escapes, and on the REQUEST side an
// unlisted key-bearing element would name an object outside the org's prefix
// with the host's credential.
var cellS3DeleteElements = map[string]bool{
	"Delete": true, "Quiet": true, "Object": true,
	"Key": true, "VersionId": true, "ETag": true, "LastModifiedTime": true, "Size": true,
}

// scopeCellS3DeleteBody puts every <Delete><Object><Key> under the org's
// prefix with the same cellS3ScopeKey the path fence uses, so a key that a
// DELETE in the path would refuse (`..`, NUL, an empty result) is refused here
// too. Character data is collected per element before it is scoped: the
// decoder may hand one key back in pieces, and scoping a fragment would build a
// different key.
func scopeCellS3DeleteBody(raw []byte, f cellS3Fleet) ([]byte, error) {
	dec := xml.NewDecoder(bytes.NewReader(raw))
	var out bytes.Buffer
	enc := xml.NewEncoder(&out)
	var stack []string
	var key strings.Builder
	keys, roots := 0, 0
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		switch t := tok.(type) {
		case xml.StartElement:
			if !cellS3DeleteElements[t.Name.Local] {
				return nil, fmt.Errorf("DeleteObjects element <%s> is not one this gateway scopes", t.Name.Local)
			}
			if len(stack) == 0 {
				roots++
			}
			// Exactly one root, and it is <Delete>. A provider that reads a
			// second root is reading keys this loop scoped as an afterthought.
			if (len(stack) == 0) != (t.Name.Local == "Delete") || roots > 1 {
				return nil, fmt.Errorf("DeleteObjects body must be one <Delete> document")
			}
			if t.Name.Local == "Key" {
				if len(stack) != 2 || stack[1] != "Object" {
					return nil, fmt.Errorf("a <Key> outside <Delete><Object>")
				}
				key.Reset()
			}
			stack = append(stack, t.Name.Local)
			// Same namespace handling as rewriteCellS3XMLKeys: keep the xmlns
			// attribute as it arrived, never write it twice.
			t.Name.Space = ""
			for i := range t.Attr {
				if t.Attr[i].Name.Space != "xmlns" {
					t.Attr[i].Name.Space = ""
				}
			}
			tok = t
		case xml.CharData:
			if len(stack) > 0 && stack[len(stack)-1] == "Key" {
				key.Write(t)
				continue // emitted, scoped, at the end tag
			}
		case xml.EndElement:
			if len(stack) == 0 {
				return nil, fmt.Errorf("unbalanced DeleteObjects body")
			}
			if stack[len(stack)-1] == "Key" {
				scoped, serr := cellS3ScopeKey(f, key.String())
				if serr != nil {
					return nil, serr
				}
				if err := enc.EncodeToken(xml.CharData(scoped)); err != nil {
					return nil, err
				}
				keys++
			}
			stack = stack[:len(stack)-1]
			t.Name.Space = ""
			tok = t
		case xml.ProcInst, xml.Comment:
			// The XML declaration and comments carry no key and change nothing.
		default:
			return nil, fmt.Errorf("unexpected DeleteObjects token %T", t)
		}
		if err := enc.EncodeToken(tok); err != nil {
			return nil, err
		}
	}
	if err := enc.Flush(); err != nil {
		return nil, err
	}
	if keys == 0 {
		return nil, fmt.Errorf("DeleteObjects names no key")
	}
	return out.Bytes(), nil
}

// ---------------------------------------------------------------------------
// Listener
// ---------------------------------------------------------------------------

// cellS3Port is where a cell runner's S3 traffic lands. Fixed rather than
// negotiated, for the same reason proxyPort is: the guest is configured with it
// at spawn, and a port that moved between agent restarts would break every
// already-running cell.
const cellS3Port = 18051

var (
	cellS3StartMu    sync.Mutex
	cellS3Server     *http.Server
	cellS3InputAdded bool
	// The address the gateway binds. A variable, not a constant, for the same
	// reason brifDir is one in l2iso.go: the recovery path cannot be exercised
	// at all without it, and a path that cannot be tested is a path that was
	// not tested — this one had never run outside production.
	cellS3ListenAddr = net.JoinHostPort(hostGwIP, strconv.Itoa(cellS3Port))
)

// startCellS3Gateway binds the gateway to the BRIDGE address, not loopback and
// not 0.0.0.0.
//
// Loopback cannot work — the client is in a guest. 0.0.0.0 must not be used:
// together with the nft input rule below, binding to the bridge address makes
// the port unreachable from off-host for two independent reasons, which is the
// same belt-and-braces the egress proxy uses (see ensureProxyInput).
//
// Deliberately NOT a sync.Once, and only a SUCCESSFUL listen is recorded. A
// Once consumed by a failed bind would return nil forever afterwards while no
// listener existed, and every cell spawned after that would be handed an
// endpoint that silently refuses — replication would stop with the sandbox
// reporting healthy.
func startCellS3Gateway(cfg cellS3Config) error {
	cellS3StartMu.Lock()
	defer cellS3StartMu.Unlock()
	if cellS3Server != nil {
		return nil
	}
	if cfg.Bucket == "" || cfg.Endpoint == "" || cfg.AccessKey == "" || cfg.SecretKey == "" {
		return fmt.Errorf("cell s3 gateway: provider credentials are not configured")
	}
	addr := cellS3ListenAddr
	ln, err := net.Listen("tcp4", addr)
	if err != nil {
		return fmt.Errorf("cell s3 gateway listen %s: %w", addr, err)
	}
	g := &cellS3Gateway{
		config: cfg,
		client: &http.Client{Timeout: 5 * time.Minute, Transport: cellS3Transport()},
	}
	srv := &http.Server{
		Handler:           g,
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    32 << 10,
	}
	cellS3Server = srv
	sources := newCellS3SourceListener(ln)
	log.Printf("[cell-s3] gateway listening on %s (bucket=%s region=%s)", addr, cfg.Bucket, cfg.Region)
	go func() {
		if serr := srv.Serve(sources); serr != nil && serr != http.ErrServerClosed {
			log.Printf("[cell-s3] serve stopped: %v", serr)
		}
	}()
	return nil
}

// cellS3Transport is sized for the concurrency this gateway ADMITS.
//
// The default transport was the wrong shape here, and measurably so. Go's
// MaxIdleConnsPerHost is 0, which falls back to DefaultMaxIdleConnsPerHost = 2:
// active connections are unbounded, but only TWO are kept for reuse. Under the
// concurrency admitCellS3 explicitly permits, most requests therefore closed
// their connection and the next one handshook again.
//
// Measured against a local upstream: 96 requests at concurrency 8 opened 34
// connections. Against Scaleway each of those extra 26 pays the 8 ms TLS
// handshake decomposed in infra/celld/CREDENTIALS.md — roughly a tenth of a
// ~90 ms durable write, spent re-establishing a connection the process had just
// dropped.
//
// MaxConnsPerHost matches the host admission ceiling rather than exceeding it:
// admission already bounds in-flight requests, so a larger pool could only hold
// connections nothing is using, and a smaller one would queue behind itself.
func cellS3Transport() *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.DialContext = s3.DialContext
	t.MaxIdleConnsPerHost = cellS3MaxInFlightPerHost
	t.MaxConnsPerHost = cellS3MaxInFlightPerHost
	t.MaxIdleConns = cellS3MaxInFlightPerHost
	// Long enough to survive the gap between a cell's LTX segment uploads, short
	// enough that an idle host is not holding connections open to the provider
	// indefinitely.
	t.IdleConnTimeout = 90 * time.Second
	// The guest gets the bytes the provider stored. Left on, the transport asks
	// for gzip and gunzips any answer that says gzip — an R2 object stored with
	// contentEncoding "gzip" came back decoded, without its headers.
	t.DisableCompression = true
	return t
}

// ensureCellS3Input opens the port to the sandbox subnet on the bridge, and to
// nothing else. Mirrors ensureProxyInput deliberately: same chain, same shape,
// same self-healing story after an operator's `nft flush ruleset`.
//
// Not a sync.Once, for the reason stated there: a Once consumed by a failure
// would leave the port shut for the life of the process.
func ensureCellS3Input() error {
	// runNft, not exec.Command: l2iso.go already routes every nft call through
	// that hook so it can be swapped in tests, and this file bypassing it is why
	// ensureCellS3Input — and therefore the whole recovery path — could not be
	// exercised.
	listing, filtered := hostInputChain()
	if !filtered {
		return nil
	}
	for _, line := range strings.Split(listing, "\n") {
		if strings.Contains(line, "dport "+strconv.Itoa(cellS3Port)) && strings.Contains(line, "accept") {
			return nil
		}
	}
	// insert, not add: it has to precede the chain's terminal `ct state new drop`.
	args := []string{
		"nft",
		"insert", "rule", "inet", "platinum_filter", "input",
		"iifname", bridgeName,
		"ip", "saddr", bridgeSubnet,
		"tcp", "dport", strconv.Itoa(cellS3Port),
		"ct", "state", "new", "accept",
	}
	if o, e := runNft(args[1:]...); e != nil {
		return fmt.Errorf("cell s3 input rule: %w: %s", e, bytes.TrimSpace(o))
	}
	if !cellS3InputAdded {
		cellS3InputAdded = true
		log.Printf("[cell-s3] input rule installed (%s:%d from %s)", bridgeName, cellS3Port, bridgeSubnet)
	}
	return nil
}

// cellS3GuestEnv is what a cell runner is given at spawn. Note what is NOT here:
// any credential that works anywhere but this host's gateway, and any mention of
// the org's prefix. The guest addresses its own namespace from the root, and the
// prefix is applied on the way through.
// cellNodePrefix builds the celld node-id prefix for a sandbox.
//
// It exists because celld-boot.sh's fallback — the GUEST ADDRESS — is unique
// per HOST and the celld fleet registry is per ORG, spanning every host.
// allocIP draws from a per-agent in-process pool over 10.42.0.0/16 and
// ipOffset defaults to 0, so every host starts at 10.42.1.1 and hands out the
// same addresses in the same order: the first cell on host A and the first cell
// on host B are both 10.42.1.1, both derive node "10-42-1-1-0", and if they
// belong to one org they register the same id in the same fleet.
//
// The boot script names what happens next: nodes with a colliding id evict each
// other as gray followers, fleet acks collapse to bucket acks, and every
// durable write goes from ~4 ms to ~165 ms — with only a WARN. That is the 36x
// regression, reached by the scheduler simply doing its job and placing an
// org's two cells on two hosts.
//
// The sandbox id is the right source because the CONTROL PLANE guarantees it
// unique, which is exactly the scope the fleet registry spans.
//
// Sanitised because the value becomes a node id, and a node id ends up in
// bucket keys and log lines: anything outside [A-Za-z0-9-] becomes '-'. Bounded
// at 48 so the suffix celld-boot.sh appends ("-0", "-1") leaves a sane id.
func cellNodePrefix(sandboxID string) string {
	const maxLen = 48
	out := make([]rune, 0, maxLen)
	for _, r := range sandboxID {
		if len(out) == maxLen {
			break
		}
		switch {
		case (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-':
			out = append(out, r)
		default:
			out = append(out, '-')
		}
	}
	if len(out) == 0 {
		// Never empty: an empty prefix makes celld-boot.sh fall back to the
		// guest address, which is the collision this function exists to close.
		return "cell"
	}
	return string(out)
}

// A WORKER IS A FOLDER, AND THE FOLDER IS THE TRUST BOUNDARY. celld reads one
// deploy/current.json from its bucket root, so a Worker's cells are rooted at
// workers/<name> under the org prefix — its own deploy/, cells/ and fleet/.
//
// This used to say "the org stays the trust boundary, the folder is the
// deployment boundary", and the gateway fenced at the org. That made every
// cell a holder of every sibling Worker's fleet bucket, which celld names as
// control of that fleet (docs/security.md, "Protect the fleet bucket"). The
// gateway now fences at the folder (cellS3Prefix), so the folder is both.
// There is no worker-less cell any more: an empty name is refused.
func validCellWorkerName(name string) bool {
	if name == "" || len(name) > 63 {
		return false
	}
	for i, r := range name {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
		case r == '-' && i > 0:
		default:
			return false
		}
	}
	return true
}

// cellWorkerBucket is the guest's bucket URL: the bucket plus the fleet's folder
// (cellS3Fleet.guestRoot without its trailing separator). The gateway admits
// keys under exactly that folder, so this and the fence must agree.
func cellWorkerBucket(bucket string, f cellS3Fleet) string {
	return "s3://" + bucket + "/" + strings.TrimSuffix(f.guestRoot(), "/")
}

// cellS3GuestEnv takes the Worker from the IDENTITY, not from a separate
// argument, so the folder the guest is told to use and the folder the gateway
// admits cannot disagree.
func cellS3GuestEnv(id *cellS3Identity, cfg cellS3Config) map[string]string {
	endpoint := fmt.Sprintf("http://%s:%d", hostGwIP, cellS3Port)
	env := map[string]string{
		"CELLD_BUCKET": cellWorkerBucket(cfg.Bucket, id.fleet()),
		// BOTH spellings of the endpoint.
		//
		// celld's own `--help` lists `S3_ENDPOINT` as the variable it reads;
		// CELLD_ENDPOINT is a convention of celld-boot.sh, which turns it into an
		// --endpoint flag. Setting only the boot script's spelling works ONLY
		// while that script is in the picture — a template that runs celld
		// directly would read S3_ENDPOINT, find nothing, and fall through to the
		// real provider with a credential that is worthless there. Setting both
		// removes the dependency on how a template happens to start the binary.
		"CELLD_ENDPOINT":        endpoint,
		"S3_ENDPOINT":           endpoint,
		"CELLD_REGION":          cfg.Region,
		"AWS_ACCESS_KEY_ID":     id.AccessKey,
		"AWS_SECRET_ACCESS_KEY": id.SecretKey,
		"AWS_REGION":            cfg.Region,
		// Fleet-unique node id. Without this celld-boot.sh falls back to the
		// guest address, which repeats on every host — see cellNodePrefix.
		"CELLD_NODE_PREFIX": cellNodePrefix(id.SandboxID),
	}
	// The operator token a patched celld requires on its operator routes
	// (cell_operator.go). Absent only if the host secret is unreadable, and
	// then the mint above has already failed; prepareCellStorage refuses the
	// spawn rather than boot a node whose operator API is open.
	if tok, err := cellOperatorToken(id.SandboxID); err == nil {
		env["CELLD_OPERATOR_TOKEN"] = tok
	}
	// NO CELLD_VAR_* — not one. celld 0.5+ refuses to START while any is set
	// (`celld --version` included), and these used to carry this identity to
	// the retired R2 shim as env.PT_S3_*. celld 0.6 serves R2 natively through
	// its own bucket client — this same identity, the same gateway, under
	// r2/<bucket>/ in the worker folder — so the Worker needs no credential at
	// all, and a Worker deployed without the shim no longer gets handed one.
	return env
}

// ---------------------------------------------------------------------------
// Spawn-path wiring
// ---------------------------------------------------------------------------

// cellRuntimeManagesStorage mirrors storageIsHostManaged() in the CP
// (apps/api/src/cellStorage.ts). The agent does not have the runtime registry,
// so this is the one place the two are allowed to know the same fact — and it
// is a single string rather than a rule, so there is nothing to drift.
func cellRuntimeManagesStorage(runtime string) bool { return runtime == "cell" }

// prepareCellStorage brings the gateway up if it is not already, opens its port
// to the sandbox subnet, mints this sandbox's identity, and returns the
// environment the guest boots with.
//
// EVERY FAILURE HERE FAILS THE SPAWN. A cell that boots without its storage
// environment reads the ambient one instead — which on this host is nothing, so
// it would come up, report healthy, and silently never replicate. Refusing to
// start is the only outcome that surfaces the problem while it is still cheap.
func prepareCellStorage(sandboxID, orgID, worker string) (map[string]string, error) {
	if orgID == "" {
		// Without an org there is no prefix, and without a prefix the fence has
		// nothing to fence against. A CP too old to send it lands here.
		return nil, fmt.Errorf("no org on the payload — cannot scope this sandbox's storage")
	}
	if worker == "" {
		// The org root holds every Worker's folder, so a worker-less cell could
		// only be scoped to all of them. The CP refuses to create one
		// (worker_required); this refuses to START one, which is what an older
		// row or an older CP would ask for.
		return nil, fmt.Errorf("no worker on the payload — a cell's storage is its Worker's folder, and the org root would reach every other Worker's")
	}
	if !validCellWorkerName(worker) {
		return nil, fmt.Errorf("worker %q: a worker name is 1-63 of [a-z0-9-], not starting with '-'", worker)
	}
	cfg := cellS3ConfigFromEnv()
	if err := startCellS3Gateway(cfg); err != nil {
		return nil, err
	}
	if err := ensureCellS3Input(); err != nil {
		// The listener is up but nothing can reach it. Same reasoning: a guest
		// that cannot reach its gateway looks healthy and replicates nothing.
		return nil, err
	}
	// Minted WITHOUT a source binding: at create time the guest has no address
	// yet — allocIP runs later, in startVM. bindCellS3IdentityIP closes it the
	// moment the TAP exists, which is before cloud-hypervisor launches and
	// therefore before the guest could send anything.
	id, err := mintCellS3Identity(sandboxID, orgID, worker, "")
	if err != nil {
		return nil, err
	}
	// The record recovery reads after a restart: the FLEET and nothing else —
	// the credential is derived, so there is no secret material on disk per
	// sandbox. See cellFleetMarkerPath for why it is outside the jail.
	if err := writeCellFleetMarker(sandboxID, id.fleet()); err != nil {
		return nil, err
	}
	env := cellS3GuestEnv(id, cfg)
	if env["CELLD_OPERATOR_TOKEN"] == "" {
		return nil, fmt.Errorf("no celld operator token could be derived for %s", sandboxID)
	}
	return env, nil
}

// cellFleetMarkerDir holds one file per running cell naming its fleet.
//
// OUTSIDE THE JAIL, and that is the fix, not a tidy-up. It used to be
// <jail>/cell-org, and the per-VM uid allocator lchowns the WHOLE jail tree to
// that VM's cloud-hypervisor uid before every launch (ch_pervm_uid.go). So the
// file that decided which org a credential reaches was writable by the one
// process the per-VM uid exists to contain: a guest that escaped into its VMM
// could name any org, and the next agent restart (every deploy) re-minted the
// same derived credential inside that org's prefix. Root-owned, 0700, beside
// the host's other root-only state.
func cellFleetMarkerDir() string { return filepath.Join(dataRoot, "cell-fleet") }

// cellFleetMarkerPath maps a sandbox id onto its marker. The id names a file,
// so it must be one plain segment; sandbox ids are `sbx_` + a ULID.
func cellFleetMarkerPath(sandboxID string) (string, error) {
	if !validCellS3OrgID(sandboxID) {
		return "", fmt.Errorf("sandbox id %q is not usable as a file name", sandboxID)
	}
	return filepath.Join(cellFleetMarkerDir(), sandboxID), nil
}

// legacyCellOrgMarkerPath is where agents before the fleet fence recorded the
// org, inside the jail. Read only to say why such a cell is not recovered, and
// removed whenever this sandbox is prepared again.
func legacyCellOrgMarkerPath(sandboxID string) string {
	return filepath.Join(dataRoot, "vms", sandboxID, "cell-org")
}

type cellFleetMarker struct {
	Org    string `json:"org"`
	Worker string `json:"worker"`
}

func writeCellFleetMarker(sandboxID string, f cellS3Fleet) error {
	p, err := cellFleetMarkerPath(sandboxID)
	if err != nil {
		return err
	}
	if err := f.validate(); err != nil {
		return fmt.Errorf("cell fleet marker: %w", err)
	}
	dir := filepath.Dir(p)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("cell fleet marker dir: %w", err)
	}
	// MkdirAll leaves an existing directory's mode alone; this one must be
	// root-only whatever created it.
	if err := os.Chmod(dir, 0o700); err != nil {
		return fmt.Errorf("cell fleet marker dir: %w", err)
	}
	b, err := json.Marshal(cellFleetMarker{Org: f.Org, Worker: f.Worker})
	if err != nil {
		return err
	}
	// Write-then-rename: recovery must never read half a marker, because half a
	// marker is either a refusal (a cell that stops replicating) or, worse, a
	// shorter worker name that is somebody else's folder.
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return fmt.Errorf("cell fleet marker: %w", err)
	}
	if err := fsyncFileAndParent(tmp); err != nil {
		return fmt.Errorf("cell fleet marker sync: %w", err)
	}
	if err := os.Rename(tmp, p); err != nil {
		return fmt.Errorf("cell fleet marker: %w", err)
	}
	if err := fsyncFileAndParent(p); err != nil {
		return fmt.Errorf("cell fleet marker sync: %w", err)
	}
	// The pre-fence marker is not consulted any more; leaving it would only
	// mislead whoever reads the jail.
	_ = os.Remove(legacyCellOrgMarkerPath(sandboxID))
	return nil
}

// readCellFleetMarker returns the fleet a running cell was prepared for. A
// marker that does not parse into a valid fleet is an error, never a guess.
func readCellFleetMarker(sandboxID string) (cellS3Fleet, error) {
	p, err := cellFleetMarkerPath(sandboxID)
	if err != nil {
		return cellS3Fleet{}, err
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return cellS3Fleet{}, err
	}
	var m cellFleetMarker
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&m); err != nil {
		return cellS3Fleet{}, fmt.Errorf("cell fleet marker %s: %w", p, err)
	}
	f := cellS3Fleet{Org: m.Org, Worker: m.Worker}
	if err := f.validate(); err != nil {
		return cellS3Fleet{}, fmt.Errorf("cell fleet marker %s: %w", p, err)
	}
	return f, nil
}

func removeCellFleetMarker(sandboxID string) {
	p, err := cellFleetMarkerPath(sandboxID)
	if err != nil {
		return
	}
	if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
		log.Printf("[cell-s3] WARN could not remove the fleet marker for %s: %v", sandboxID, err)
	}
}

// recoverCellS3Identities re-registers every cell this host is still running.
//
// MUST RUN AFTER recoverRunningVMs, and the agent is useless to a cell without
// it. The registry is in memory; a restart empties it; and the guests are still
// alive holding credentials they were given at spawn. Before this existed, a
// deploy turned every running cell on the host into one that 403s every storage
// request forever — replication silently stopped while the cell kept serving
// reads from memory and reporting healthy.
//
// MUST RUN BEFORE the command loop: it removes the markers of sandboxes that
// are not running, and a create in flight would be one of those.
//
// It is safe to run when there are no cells: it starts nothing and touches
// nothing.
func recoverCellS3Identities() {
	vmsMu.Lock()
	type cell struct{ id, ip string }
	var found []cell
	running := map[string]bool{}
	for id, v := range vms {
		if v == nil {
			continue
		}
		found = append(found, cell{id: id, ip: v.ip})
		running[id] = true
	}
	vmsMu.Unlock()

	// A marker for a sandbox that is not running is a leftover — a stop or a
	// delete the agent did not live to finish. The next start writes a fresh
	// one, so removing it costs nothing, and keeping it is a fleet record for a
	// sandbox this host may never run again.
	if entries, err := os.ReadDir(cellFleetMarkerDir()); err == nil {
		for _, e := range entries {
			name := strings.TrimSuffix(e.Name(), ".tmp")
			if !running[name] || name != e.Name() {
				_ = os.Remove(filepath.Join(cellFleetMarkerDir(), e.Name()))
			}
		}
	}

	recovered := 0
	for _, c := range found {
		f, err := readCellFleetMarker(c.id)
		if err != nil {
			if !os.IsNotExist(err) {
				log.Printf("[cell-s3] ERROR %s: %v — its storage stays closed; restart the cell to re-scope it", c.id, err)
				continue
			}
			if _, lerr := os.Stat(legacyCellOrgMarkerPath(c.id)); lerr == nil {
				// Spawned by an agent that fenced at the ORG and recorded only
				// that, in a file its own VMM could rewrite. Neither half can be
				// trusted to rebuild a FLEET scope: the worker was never written
				// down, and the org came from a jail file. So its storage stays
				// closed — it keeps serving from memory and stops replicating —
				// until a stop/start, which re-mints from the sandbox row.
				log.Printf("[cell-s3] ERROR %s was spawned before the fleet fence and recorded only an org, inside its jail; "+
					"its storage stays closed until it is restarted (stop + start re-scopes it to its Worker)", c.id)
			}
			continue // not a cell; the overwhelmingly common case
		}
		if recovered == 0 {
			// This host HAS cells on disk. If the secret was minted by this
			// process rather than read, the bytes every one of those cells'
			// credentials was derived from are gone, and the credentials cannot
			// be reconstructed — the guests hold keys nothing can derive again.
			//
			// It is silent everywhere else by design: a guest reads AWS_* once
			// at startup and never refreshes, and the gateway answers every
			// rejection identically so it cannot be used as an oracle. So the
			// only symptom is that replication stops, which looks like celld
			// being slow. This log is the sole place the real cause appears.
			if cellS3SecretWasGenerated() {
				log.Printf("[cell-s3] ERROR the host secret was MISSING and has been regenerated, but this host "+
					"already has cell sandbox(es) on disk. Every credential is derived from that secret, so the "+
					"running guests now hold keys this gateway cannot derive: their storage requests will all be "+
					"refused and their replication has stopped. They must be recreated. If %s was lost by a restore, "+
					"a wipe of /var/platinum, or a crash before it reached disk, restoring it fixes this.",
					cellS3HostSecretPath)
			}
			// Only now, and only if this host actually runs a cell.
			cfg := cellS3ConfigFromEnv()
			if err := startCellS3Gateway(cfg); err != nil {
				// Correct to give up: without a gateway there is nothing for a
				// restored credential to authenticate against. The count is of
				// VMs INSPECTED, not cells — the earlier wording said "cell(s)"
				// over len(found) and would have told an operator this host runs
				// more cells than it does.
				log.Printf("[cell-s3] ERROR cannot restore cell storage (inspected %d VM(s)): %v", len(found), err)
				return
			}
			if err := ensureCellS3Input(); err != nil {
				log.Printf("[cell-s3] ERROR cannot reopen the gateway port: %v", err)
				return
			}
		}
		if _, err := mintCellS3Identity(c.id, f.Org, f.Worker, c.ip); err != nil {
			log.Printf("[cell-s3] WARN could not restore the credential for %s: %v", c.id, err)
			continue
		}
		recovered++
	}
	if recovered > 0 {
		log.Printf("[cell-s3] restored %d cell credential(s) after restart", recovered)
	}
}

// cellS3ConfigFromEnv reads the provider credential this host already holds for
// its own CAS traffic. Deliberately the SAME credential rather than a second
// one: a separate key would be a second thing to rotate and a second thing to
// leak, and the gateway is what makes it safe to share — the guest never sees
// it either way.
func cellS3ConfigFromEnv() cellS3Config {
	return cellS3Config{
		Endpoint:  os.Getenv("PT_S3_ENDPOINT"),
		Region:    os.Getenv("PT_S3_REGION"),
		Bucket:    os.Getenv("PT_S3_BUCKET"),
		AccessKey: os.Getenv("PT_S3_ACCESS_KEY"),
		SecretKey: os.Getenv("PT_S3_SECRET_KEY"),
	}
}

// bindCellS3IdentityIP pins a minted credential to the address the agent just
// allocated. Called from the spawn path once the TAP exists and BEFORE the VM
// is launched, so the window in which the credential is unbound never overlaps
// a running guest.
//
// A sandbox with no cell identity is the common case and a no-op.
func bindCellS3IdentityIP(sandboxID, ip string) {
	if sandboxID == "" || ip == "" {
		return
	}
	cellS3Mu.Lock()
	defer cellS3Mu.Unlock()
	if id, ok := cellS3BySandbox[sandboxID]; ok && id.GuestIP != ip {
		id.GuestIP = ip
	}
}

func cloneStringMap(in map[string]string) map[string]string {
	out := make(map[string]string, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}
