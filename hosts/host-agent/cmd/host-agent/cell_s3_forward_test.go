package main

import (
	"bytes"
	"compress/gzip"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/minio/minio-go/v7/pkg/signer"
	"net"
)

// End to end through a fake provider: what actually reaches the bucket, and
// what the guest sees coming back. The prefix fence is unit tested next door;
// these prove the fence is actually ON the request path, in both directions.

// fakeProvider records what reached it. The recorder fields are MUTEX-GUARDED
// because the gateway serves concurrently and CI runs -race: an unguarded
// recorder is a data race that only appears once someone writes a concurrent
// test, and then appears as a failure in the code under test rather than in the
// harness. Found exactly that way by the admission test below.
type fakeProvider struct {
	*httptest.Server
	mu        sync.Mutex
	lastPath  string
	lastQuery string
	lastAuth  string
	lastHdr   http.Header
	respond   func(w http.ResponseWriter, r *http.Request)
}

func (f *fakeProvider) seen() (path, query, auth string, hdr http.Header) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.lastPath, f.lastQuery, f.lastAuth, f.lastHdr
}

func (f *fakeProvider) reset() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lastPath, f.lastQuery, f.lastAuth, f.lastHdr = "", "", "", nil
}

func newFakeProvider(t *testing.T) *fakeProvider {
	t.Helper()
	fp := &fakeProvider{}
	fp.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fp.mu.Lock()
		fp.lastPath, fp.lastQuery = r.URL.Path, r.URL.RawQuery
		fp.lastAuth, fp.lastHdr = r.Header.Get("Authorization"), r.Header.Clone()
		fp.mu.Unlock()
		if fp.respond != nil {
			fp.respond(w, r)
			return
		}
		w.WriteHeader(200)
		_, _ = w.Write([]byte("ok"))
	}))
	t.Cleanup(fp.Close)
	return fp
}

func newTestCellGateway(t *testing.T, fp *fakeProvider) *cellS3Gateway {
	t.Helper()
	return &cellS3Gateway{
		config: cellS3Config{
			Endpoint: fp.URL, Region: cellS3TestRegion, Bucket: "bkt",
			AccessKey: "PROVIDERAK", SecretKey: "PROVIDERSK",
		},
		client: fp.Client(),
	}
}

func TestGatewayScopesTheKeyThatReachesTheProvider(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	now := time.Now().UTC()

	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, signCellS3(t, id, "GET", "/bkt/workers/w/log/node-a/000001.ltx", now, nil))

	if rec.Code != 200 {
		t.Fatalf("status %d body %q", rec.Code, rec.Body.String())
	}
	if fpPath(fp) != "/bkt/orgs/org_1/workers/w/log/node-a/000001.ltx" {
		t.Fatalf("provider saw %q — the key was not scoped", fpPath(fp))
	}
}

// The guest's credential must not reach the provider, and the provider's must
// not be derivable from anything the guest sent.
func TestGatewayReplacesTheGuestSignatureWithTheHostsOwn(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, signCellS3(t, id, "GET", "/bkt/workers/w/k", time.Now().UTC(), nil))

	if strings.Contains(fpAuth(fp), id.AccessKey) {
		t.Fatal("the guest's access key was forwarded to the provider")
	}
	if !strings.Contains(fpAuth(fp), "PROVIDERAK") {
		t.Fatalf("the request was not re-signed as the host: %q", fpAuth(fp))
	}
	if fpHdr(fp).Get("X-Amz-Content-Sha256") != "UNSIGNED-PAYLOAD" {
		t.Fatalf("payload hash not normalised: %q", fpHdr(fp).Get("X-Amz-Content-Sha256"))
	}
}

// The conditional writes celld's bucket-as-coordinator design depends on. If
// these were stripped, two nodes would both believe they won a formation.
func TestGatewayForwardsConditionalWriteHeaders(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, signCellS3(t, id, "PUT", "/bkt/workers/w/log/lease", time.Now().UTC(),
		map[string]string{"If-None-Match": "*", "X-Amz-Meta-Epoch": "1"}))

	if rec.Code != 200 {
		t.Fatalf("status %d", rec.Code)
	}
	if fpHdr(fp).Get("If-None-Match") != "*" {
		t.Fatal("If-None-Match was dropped — conditional writes are how celld elects a leader")
	}
	if fpHdr(fp).Get("X-Amz-Meta-Epoch") != "1" {
		t.Fatal("user metadata was dropped")
	}
}

// A LIST with no prefix is the dangerous case: absent means "the whole bucket".
func TestGatewayScopesAListThatAsksForNothing(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, signCellS3(t, id, "GET", "/bkt/?list-type=2", time.Now().UTC(), nil))

	if !strings.Contains(fpQuery(fp), "prefix=orgs%2Forg_1%2Fworkers%2Fw%2F") {
		t.Fatalf("an unprefixed LIST reached the provider unscoped to its fleet: %q", fpQuery(fp))
	}
}

func TestGatewayScopesAnExplicitListPrefix(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, signCellS3(t, id, "GET", "/bkt/?list-type=2&prefix=workers%2Fw%2Flog%2F", time.Now().UTC(), nil))
	if !strings.Contains(fpQuery(fp), "prefix=orgs%2Forg_1%2Fworkers%2Fw%2Flog%2F") {
		t.Fatalf("explicit prefix not scoped: %q", fpQuery(fp))
	}
}

// A guest that spells another org's prefix must not reach it, however it spells
// it. This is the fence on the live request path.
func TestGatewayRefusesToReachAnotherOrgHoweverItIsSpelled(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	now := time.Now().UTC()

	// Traversal: refused outright.
	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, signCellS3(t, id, "GET", "/bkt/../orgs/org_2/secret", now, nil))
	if rec.Code == 200 {
		t.Fatal("a traversing key was served")
	}

	// Naming it directly, from the bucket root: outside the fleet's folder, so
	// refused before anything reaches the provider.
	fp.reset()
	rec2 := httptest.NewRecorder()
	g.ServeHTTP(rec2, signCellS3(t, id, "GET", "/bkt/orgs/org_2/secret", now, nil))
	if rec2.Code != 403 || fpPath(fp) != "" {
		t.Fatalf("a key outside the fleet was forwarded (%d): %q", rec2.Code, fpPath(fp))
	}

	// Naming it from inside its own folder: an odd key NAME, served from there.
	fp.reset()
	rec3 := httptest.NewRecorder()
	g.ServeHTTP(rec3, signCellS3(t, id, "GET", "/bkt/workers/w/orgs/org_2/secret", now, nil))
	if !strings.HasPrefix(fpPath(fp), "/bkt/orgs/org_1/workers/w/") {
		t.Fatalf("request escaped org_1's fleet: %q", fpPath(fp))
	}
}

func TestGatewayRefusesAnotherBucket(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, signCellS3(t, id, "GET", "/other-bucket/k", time.Now().UTC(), nil))
	if rec.Code != 403 {
		t.Fatalf("naming another bucket returned %d, want 403", rec.Code)
	}
	if fpPath(fp) != "" {
		t.Fatalf("the request was forwarded anyway: %q", fpPath(fp))
	}
}

// The return direction. A listing that scoped its request but not its response
// hands the guest keys it cannot use — or worse, keys it should never see.
func TestGatewayUnscopesTheListingItReturns(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	fp.respond = func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(200)
		_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult><Name>bkt</Name><Prefix>orgs/org_1/workers/w/log/</Prefix>
<Contents><Key>orgs/org_1/workers/w/log/000001.ltx</Key><Size>12</Size></Contents>
<Contents><Key>orgs/org_1/workers/w/log/000002.ltx</Key><Size>34</Size></Contents>
<CommonPrefixes><Prefix>orgs/org_1/workers/w/log/node-a/</Prefix></CommonPrefixes>
</ListBucketResult>`))
	}
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, signCellS3(t, id, "GET", "/bkt/?list-type=2&prefix=workers%2Fw%2Flog%2F", time.Now().UTC(), nil))
	body := rec.Body.String()

	if strings.Contains(body, "orgs/org_1") {
		t.Fatalf("the org prefix leaked into the guest's listing:\n%s", body)
	}
	for _, want := range []string{"<Key>workers/w/log/000001.ltx", "<Key>workers/w/log/000002.ltx", "<Prefix>workers/w/log/node-a/"} {
		if !strings.Contains(body, want) {
			t.Fatalf("listing lost %q:\n%s", want, body)
		}
	}
	if !strings.Contains(body, "<Size>12</Size>") {
		t.Fatal("rewriting the keys destroyed the rest of the document")
	}
}

// If the forward path ever fails to scope something, the response must fail
// rather than hand a neighbour's key to the guest.
func TestGatewayRefusesToReturnAForeignKey(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	fp.respond = func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(200)
		_, _ = w.Write([]byte(`<ListBucketResult><Contents><Key>orgs/org_2/secret</Key></Contents></ListBucketResult>`))
	}
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, signCellS3(t, id, "GET", "/bkt/?list-type=2", time.Now().UTC(), nil))
	if rec.Code == 200 {
		t.Fatalf("a foreign key was returned to the guest: %s", rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "org_2") {
		t.Fatalf("the foreign key leaked in the error body: %s", rec.Body.String())
	}
}

// Object bodies are never buffered and never rewritten — only XML is.
func TestGatewayStreamsObjectBodiesUntouched(t *testing.T) {
	resetCellS3(t)
	payload := strings.Repeat("LTX", 100000) // ~300 KiB of non-XML
	fp := newFakeProvider(t)
	fp.respond = func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.WriteHeader(200)
		_, _ = io.WriteString(w, payload)
	}
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, signCellS3(t, id, "GET", "/bkt/workers/w/log/000001.ltx", time.Now().UTC(), nil))
	if rec.Body.String() != payload {
		t.Fatalf("object body altered (got %d bytes, want %d)", rec.Body.Len(), len(payload))
	}
}

// An R2 object stored with httpMetadata.contentEncoding "gzip" is stored by S3
// with Content-Encoding: gzip, and S3 hands back exactly those bytes. Go's
// transport, left to itself, asks for gzip and quietly gunzips any response
// that says gzip — so the guest got other bytes, no Content-Encoding and no
// Content-Length, and R2 get() of such an object returned the wrong body.
func TestGatewayReturnsAStoredContentEncodingAsStored(t *testing.T) {
	resetCellS3(t)
	var stored bytes.Buffer
	zw := gzip.NewWriter(&stored)
	_, _ = zw.Write([]byte(strings.Repeat("hello gz\n", 20)))
	_ = zw.Close()
	fp := newFakeProvider(t)
	fp.respond = func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("Content-Length", strconv.Itoa(stored.Len()))
		w.WriteHeader(200)
		_, _ = w.Write(stored.Bytes())
	}
	g := newTestCellGateway(t, fp)
	g.client = &http.Client{Timeout: 30 * time.Second, Transport: cellS3Transport()}
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, signCellS3(t, id, "GET", "/bkt/workers/w/r2/b/enc.gz", time.Now().UTC(), nil))
	if !bytes.Equal(rec.Body.Bytes(), stored.Bytes()) {
		t.Fatalf("the guest got %d bytes, not the %d stored", rec.Body.Len(), stored.Len())
	}
	if rec.Header().Get("Content-Encoding") != "gzip" || rec.Header().Get("Content-Length") != strconv.Itoa(stored.Len()) {
		t.Fatalf("stored headers lost: Content-Encoding %q Content-Length %q", rec.Header().Get("Content-Encoding"), rec.Header().Get("Content-Length"))
	}
	if ae := fpHdr(fp).Get("Accept-Encoding"); ae != "" {
		t.Fatalf("the gateway asked the provider for %q; the guest asked for nothing", ae)
	}
}

// The request body has to reach the provider — this is a write path.
func TestGatewayForwardsTheRequestBody(t *testing.T) {
	resetCellS3(t)
	var got string
	fp := newFakeProvider(t)
	fp.respond = func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got = string(b)
		w.WriteHeader(200)
	}
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	req := signCellS3(t, id, "PUT", "/bkt/workers/w/log/000001.ltx", time.Now().UTC(), nil)
	req.Body = io.NopCloser(strings.NewReader("segment-bytes"))
	req.ContentLength = int64(len("segment-bytes"))
	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, req)
	if got != "segment-bytes" {
		t.Fatalf("provider received %q", got)
	}
}

// Request shapes nobody has reasoned about are refused rather than forwarded
// blind. Batch delete is NOT among them any more — it is scoped, see the
// DeleteObjects tests below — but an object-level ?delete is.
func TestGatewayRefusesOperationsItCannotScope(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	now := time.Now().UTC()

	for _, tc := range []struct{ method, target string }{
		{"POST", "/bkt/workers/w/k?delete"},
		{"POST", "/bkt/workers/w/k"},
		{"PATCH", "/bkt/workers/w/k"},
		{"DELETE", "/bkt/"},
	} {
		fp.reset()
		rec := httptest.NewRecorder()
		g.ServeHTTP(rec, signCellS3(t, id, tc.method, tc.target, now, nil))
		if rec.Code != http.StatusNotImplemented {
			t.Fatalf("%s %s returned %d, want 501", tc.method, tc.target, rec.Code)
		}
		if fpPath(fp) != "" {
			t.Fatalf("%s %s was forwarded anyway", tc.method, tc.target)
		}
	}
}

// An unauthenticated guest learns nothing at all, and reaches nothing.
func TestGatewayRefusesAnUnsignedRequestWithoutForwarding(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	g := newTestCellGateway(t, fp)

	rec := httptest.NewRecorder()
	r := httptest.NewRequest("GET", "/bkt/workers/w/k", nil)
	r.RemoteAddr = "10.42.0.9:1"
	g.ServeHTTP(rec, r)
	if rec.Code != 403 {
		t.Fatalf("status %d, want 403", rec.Code)
	}
	if fpPath(fp) != "" {
		t.Fatal("an unauthenticated request reached the provider")
	}
	if strings.Contains(rec.Body.String(), "org") {
		t.Fatalf("the refusal leaked structure: %s", rec.Body.String())
	}
}

// The provider's request ids identify OUR account's request, not the guest's.
func TestGatewayDoesNotReplayProviderRequestIDs(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	fp.respond = func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("x-amz-request-id", "PROVIDER-REQ-1")
		w.Header().Set("ETag", `"abc"`)
		w.WriteHeader(200)
	}
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, signCellS3(t, id, "HEAD", "/bkt/workers/w/k", time.Now().UTC(), nil))
	if rec.Header().Get("x-amz-request-id") != "" {
		t.Fatal("the provider's request id was replayed to the guest")
	}
	if rec.Header().Get("ETag") != `"abc"` {
		t.Fatal("ETag must survive — conditional writes are built on it")
	}
}

// ── the guest's view ────────────────────────────────────────────────────────

// What a cell is handed at spawn, and — more importantly — what it is not.
func TestCellS3GuestEnvHandsOutNothingReusable(t *testing.T) {
	resetCellS3(t)
	cfg := cellS3Config{
		Endpoint: "https://s3.fr-par.scw.cloud", Region: "fr-par", Bucket: "bkt",
		AccessKey: "PROVIDERAK", SecretKey: "PROVIDERSK",
	}
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	env := cellS3GuestEnv(id, cfg)

	joined := strings.Join(append(cellEnvKeys(env), cellEnvValues(env)...), "\n")
	if strings.Contains(joined, cfg.AccessKey) || strings.Contains(joined, cfg.SecretKey) {
		t.Fatalf("the PROVIDER credential reached the guest:\n%s", joined)
	}
	if strings.Contains(joined, "scw.cloud") {
		t.Fatalf("the guest was told the provider endpoint, so it can try to use it directly:\n%s", joined)
	}
	if strings.Contains(joined, "org_1") || strings.Contains(joined, "orgs/") {
		t.Fatalf("the guest was told its prefix; the prefix is applied ON THE WAY THROUGH:\n%s", joined)
	}
	if env["AWS_ACCESS_KEY_ID"] != id.AccessKey || env["AWS_SECRET_ACCESS_KEY"] != id.SecretKey {
		t.Fatal("the guest must get its own minted identity")
	}
	// BOTH spellings, because celld reads S3_ENDPOINT while celld-boot.sh reads
	// CELLD_ENDPOINT and turns it into a flag. Setting only one makes the fence
	// depend on how the template happens to start the binary.
	for _, k := range []string{"CELLD_ENDPOINT", "S3_ENDPOINT"} {
		if !strings.Contains(env[k], hostGwIP) {
			t.Fatalf("%s must point at the host gateway, got %q", k, env[k])
		}
	}
	if env["CELLD_BUCKET"] != "s3://bkt/workers/"+testCellWorker {
		t.Fatalf("the guest addresses its namespace from its Worker's folder, got %q", env["CELLD_BUCKET"])
	}
}

func cellEnvKeys(m map[string]string) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}
func cellEnvValues(m map[string]string) []string {
	out := make([]string, 0, len(m))
	for _, v := range m {
		out = append(out, v)
	}
	return out
}

// The gateway must never come up without a provider credential: a listener that
// answers but cannot forward would look healthy while every write failed.
func TestStartCellS3GatewayRefusesAnIncompleteConfig(t *testing.T) {
	for name, cfg := range map[string]cellS3Config{
		"no bucket":   {Endpoint: "https://x", Region: "r", AccessKey: "a", SecretKey: "b"},
		"no endpoint": {Bucket: "b", Region: "r", AccessKey: "a", SecretKey: "b"},
		"no key":      {Bucket: "b", Endpoint: "https://x", Region: "r", SecretKey: "b"},
		"no secret":   {Bucket: "b", Endpoint: "https://x", Region: "r", AccessKey: "a"},
	} {
		if err := startCellS3Gateway(cfg); err == nil {
			t.Fatalf("%s: started anyway", name)
		}
	}
}

// Source fences on the two properties that cannot be unit tested without a
// bridge and root, and that would each be silent if they regressed.
func TestCellS3ListenerIsBridgeBoundAndFirewalled(t *testing.T) {
	src := srcOf(t, "cell_s3_forward.go")
	if !strings.Contains(src, "net.JoinHostPort(hostGwIP, strconv.Itoa(cellS3Port))") {
		t.Fatal("the gateway must bind the BRIDGE address — 0.0.0.0 would expose it off-host")
	}
	if !strings.Contains(src, `"ip", "saddr", bridgeSubnet,`) || !strings.Contains(src, `"iifname", bridgeName,`) {
		t.Fatal("the input rule must be scoped to the bridge interface AND the sandbox subnet")
	}
	if !strings.Contains(src, `"insert", "rule", "inet", "platinum_filter", "input"`) {
		t.Fatal("the accept must be INSERTed so it precedes the chain's terminal drop")
	}
	// A Once consumed by a failed bind or a failed nft call never retries, and
	// every later call returns nil while nothing is listening — see the egress
	// proxy's note. Matched on USE, not on the comment that explains the rule.
	if strings.Contains(src, "sync.Once{") || strings.Contains(src, "Once.Do(") ||
		strings.Contains(src, "cellS3Once") {
		t.Fatal("the gateway must retry a failed bind / nft call, so no sync.Once on these paths")
	}
	// The port must differ from the egress proxy's or one of them silently
	// fails to bind and the other serves its traffic.
	if cellS3Port == proxyPort {
		t.Fatal("cell gateway and egress proxy cannot share a port")
	}
}

// ── spawn-path wiring ───────────────────────────────────────────────────────

func TestCellRuntimeManagesStorageMatchesTheCP(t *testing.T) {
	// The agent has no runtime registry, so this one string is the only fact the
	// two sides share. storageIsHostManaged() in apps/api/src/cellStorage.ts
	// keys off runnerKind 'isolate', and 'cell' is its only member.
	if !cellRuntimeManagesStorage("cell") {
		t.Fatal("a cell must have host-managed storage")
	}
	for _, r := range []string{"", "microvm", "wasm", "container", "CELL"} {
		if cellRuntimeManagesStorage(r) {
			t.Fatalf("%q must not take the host-managed path", r)
		}
	}
}

// A cell that boots without its storage environment reads the ambient one,
// which on this host is nothing — so it comes up, reports healthy, and silently
// never replicates. Refusing to start is the only outcome that surfaces it.
func TestPrepareCellStorageRefusesWithoutAnOrg(t *testing.T) {
	resetCellS3(t)
	if _, err := prepareCellStorage("sbx_A", "", testCellWorker); err == nil {
		t.Fatal("no org means no prefix to fence against — the spawn must fail")
	}
	// And nothing was minted on the way to that refusal.
	cellS3Mu.RLock()
	n := len(cellS3BySandbox)
	cellS3Mu.RUnlock()
	if n != 0 {
		t.Fatalf("a refused prepare left %d identity/identities behind", n)
	}
}

// The credential is minted unbound because allocIP has not run at
// sandbox.create time, and bound the moment the TAP exists — before CH starts.
func TestBindCellS3IdentityIPClosesTheWindow(t *testing.T) {
	resetCellS3(t)
	id := mustMintCellS3(t, "sbx_A", "org_1", "")
	if id.GuestIP != "" {
		t.Fatal("mint at create time cannot know an address yet")
	}
	bindCellS3IdentityIP("sbx_A", "10.42.0.7")
	if lookupCellS3Identity(id.AccessKey).GuestIP != "10.42.0.7" {
		t.Fatal("the binding did not take")
	}
	// And an unbound identity really does accept before binding, so the window
	// is real and closing it is what makes it safe.
	now := time.Now().UTC()
	r := signCellS3(t, id, "GET", "/bkt/workers/w/k", now, nil)
	r.RemoteAddr = "10.42.0.99:1"
	if _, err := authenticateCellS3(r, cellS3TestRegion, now); err == nil {
		t.Fatal("after binding, a foreign source must be refused")
	}
}

func TestBindCellS3IdentityIPIsANoOpForEverythingElse(t *testing.T) {
	resetCellS3(t)
	bindCellS3IdentityIP("sbx_NONE", "10.42.0.7") // no identity: must not panic
	bindCellS3IdentityIP("", "10.42.0.7")
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	bindCellS3IdentityIP("sbx_A", "") // empty address must not clear a binding
	if lookupCellS3Identity(id.AccessKey).GuestIP != "10.42.0.5" {
		t.Fatal("an empty bind cleared a live binding")
	}
}

// Source fences on the two orderings that cannot be exercised without a host,
// and that would each be silent if they regressed.
func TestSpawnPathOrderingIsFenced(t *testing.T) {
	src := srcOf(t, "main.go")

	// The managed env must be folded in AFTER the caller's, or a caller-supplied
	// AWS_* wins and the gateway is bypassed.
	stash := strings.Index(src, "pendingEnvVars[p.SandboxID] = env")
	fold := strings.Index(src, "for k, v := range managed {")
	if stash < 0 || fold < 0 || fold > stash {
		t.Fatalf("managed storage env must be applied after the caller's and before the stash (fold=%d stash=%d)", fold, stash)
	}

	// The IP binding must land after the TAP is set up (there is no address
	// before it) and before the VM is launched (or a guest could send while
	// unbound).
	tap := strings.Index(src, "prepareTapNetwork(sandboxID, tapName, mac, ip, egress, false)")
	bind := strings.Index(src, "bindCellS3IdentityIP(sandboxID, ip)")
	launch := strings.Index(src, "tTap := time.Now()")
	if tap < 0 || bind < 0 || bind < tap || launch < bind {
		t.Fatalf("the credential must be bound after the TAP and before the launch (tap=%d bind=%d launch=%d)", tap, bind, launch)
	}

	// Revocation must be on the delete path, above the teardown that can fail.
	// Scoped to the delete case: stopVM is called from several handlers, and an
	// unscoped Index would compare against whichever came first in the file.
	del := strings.Index(src, `case "sandbox.delete":`)
	if del < 0 {
		t.Fatal("sandbox.delete handler not found")
	}
	block := src[del:]
	if end := strings.Index(block, "\n\tcase \""); end > 0 {
		block = block[:end]
	}
	rel := strings.Index(block, "releaseCellS3Identity(p.SandboxID)")
	stop := strings.Index(block, "stopVM(p.SandboxID)")
	if rel < 0 {
		t.Fatal("sandbox.delete must revoke this sandbox's storage credential")
	}
	if stop < 0 || rel > stop {
		t.Fatalf("revoke before the teardown, so a teardown failure cannot leave a live credential behind (rel=%d stop=%d)", rel, stop)
	}
}

// REAL S3 sends a namespace on the root element, and Go's decoder resolves it
// into Name.Space while ALSO keeping the literal xmlns attribute — so a naive
// re-encode declares it twice and every strict parser rejects the document.
//
// This test exists because the unit tests above did NOT catch that: their
// fixtures had no xmlns. The live probe did, and celld reported it as
// "bucket unavailable or inaccessible", which reads like a bucket fault and is
// not one.
func TestGatewayReencodesTheNamespaceExactlyOnce(t *testing.T) {
	resetCellS3(t)
	const real = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>bkt</Name><Prefix>orgs/org_1/workers/w/</Prefix><KeyCount>1</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated><Contents><Key>orgs/org_1/workers/w/log/1.ltx</Key><LastModified>2026-08-28T00:00:00.000Z</LastModified><ETag>&quot;abc&quot;</ETag><Size>9</Size><StorageClass>STANDARD</StorageClass></Contents></ListBucketResult>`

	fp := newFakeProvider(t)
	fp.respond = func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(200)
		_, _ = io.WriteString(w, real)
	}
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, signCellS3(t, id, "GET", "/bkt/?list-type=2", time.Now().UTC(), nil))
	body := rec.Body.String()

	if n := strings.Count(body, "xmlns="); n != 1 {
		t.Fatalf("xmlns declared %d times, want exactly 1:\n%s", n, body)
	}
	if !strings.Contains(body, `xmlns="http://s3.amazonaws.com/doc/2006-03-01/"`) {
		t.Fatalf("the namespace was lost:\n%s", body)
	}
	// It still has to be a VALID document, and the keys still have to be
	// unscoped — the fix must not have traded one for the other.
	var parsed struct {
		XMLName  xml.Name
		Prefix   string
		Contents []struct {
			Key  string
			ETag string
			Size int
		}
	}
	if err := xml.Unmarshal([]byte(body), &parsed); err != nil {
		t.Fatalf("the rewritten document does not parse: %v\n%s", err, body)
	}
	// The <Prefix> echo names the prefix the gateway SENT: an absent one is
	// filled with the fleet's folder, so it comes back as the folder in the
	// guest's spelling rather than "". celld's S3 client (object_store) reads
	// Contents, CommonPrefixes and the continuation token, never this echo.
	if parsed.Prefix != "workers/w/" || len(parsed.Contents) != 1 || parsed.Contents[0].Key != "workers/w/log/1.ltx" {
		t.Fatalf("keys not unscoped: prefix=%q contents=%+v", parsed.Prefix, parsed.Contents)
	}
	if parsed.Contents[0].ETag != `"abc"` || parsed.Contents[0].Size != 9 {
		t.Fatalf("neighbouring fields damaged: %+v", parsed.Contents[0])
	}
}

// What the gateway ITSELF costs: SigV4 verification, key scoping, re-signing
// and one loopback hop, with no provider in the path.
//
// Against a LOCAL fake upstream on purpose. A measurement that includes a real
// Scaleway PUT is dominated by that PUT's variance — measured from a laptop it
// read +16.7 ms p50 while the direct p90 itself moved 281 ms, which says
// nothing about the gateway and everything about the link. Isolating it gives a
// number that transfers to any host, and the provider cost applies separately:
// ~90 ms fixed durable-commit per PUT, measured earlier from a host in the same
// datacentre as the bucket.
func TestGatewayOverheadIsSmallEnoughToIgnore(t *testing.T) {
	resetCellS3(t)
	payload := make([]byte, 64<<10) // the size a celld LTX segment lands near
	fp := newFakeProvider(t)
	fp.respond = func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("ETag", `"x"`)
		w.WriteHeader(200)
	}
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_perf", "org_1", "")

	gwSrv := httptest.NewServer(g)
	t.Cleanup(gwSrv.Close)

	const n = 200
	sample := func(target, ak, sk string) float64 {
		ms := make([]float64, 0, n)
		for i := 0; i < n; i++ {
			req, err := http.NewRequest(http.MethodPut, target+fmt.Sprintf("/bkt/workers/w/log/%d.ltx", i), bytes.NewReader(payload))
			if err != nil {
				t.Fatal(err)
			}
			req.ContentLength = int64(len(payload))
			req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
			signer.SignV4(*req, ak, sk, "", cellS3TestRegion)
			start := time.Now()
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			if resp.StatusCode != 200 {
				t.Fatalf("status %d", resp.StatusCode)
			}
			ms = append(ms, float64(time.Since(start).Microseconds())/1000.0)
		}
		sort.Float64s(ms)
		return ms[len(ms)/2]
	}

	direct := sample(fp.URL, "PROVIDERAK", "PROVIDERSK")
	viaGw := sample(gwSrv.URL, id.AccessKey, id.SecretKey)
	added := viaGw - direct
	t.Logf("PUT 64 KiB x %d, local upstream — direct p50=%.2fms via-gateway p50=%.2fms ADDED=%+.2fms", n, direct, viaGw, added)
	t.Logf("  against the ~90ms Scaleway durable-commit cost that is %+.2f%% of a real PUT", 100*added/90.0)

	// Loose on purpose: a regression guard, not a benchmark. A gateway that
	// started buffering bodies or recomputing hashes would blow past this by an
	// order of magnitude; ordinary scheduler noise will not.
	if added > 5.0 {
		t.Fatalf("the gateway added %.2fms p50 to a loopback PUT — something is buffering or re-hashing", added)
	}
}

// A host advertises the isolate runner only when it can actually run one. The
// scheduler places on this answer, so advertising a runner this host cannot
// start turns a placement into a guaranteed spawn failure.
func TestIsolateIsAdvertisedOnlyWithAProviderCredential(t *testing.T) {
	full := map[string]string{
		"PT_S3_ENDPOINT":   "https://s3.fr-par.scw.cloud",
		"PT_S3_REGION":     "fr-par",
		"PT_S3_BUCKET":     "bkt",
		"PT_S3_ACCESS_KEY": "ak",
		"PT_S3_SECRET_KEY": "sk",
	}
	setEnv := func(m map[string]string) {
		for k := range full {
			if v, ok := m[k]; ok {
				t.Setenv(k, v)
			} else {
				t.Setenv(k, "")
			}
		}
	}

	setEnv(full)
	kinds := advertisedRunnerKinds()
	if !contains(kinds, "microvm") || !contains(kinds, "isolate") {
		t.Fatalf("a fully configured host must advertise both: %v", kinds)
	}

	// Each field individually missing must withdraw the isolate claim — a cell's
	// entire state lives in object storage, so any one of these missing means
	// the gateway cannot start and the spawn would fail.
	for k := range full {
		partial := map[string]string{}
		for kk, vv := range full {
			if kk != k {
				partial[kk] = vv
			}
		}
		setEnv(partial)
		got := advertisedRunnerKinds()
		if contains(got, "isolate") {
			t.Fatalf("advertised isolate with %s missing: %v", k, got)
		}
		// …and microvm is NEVER withdrawn. An array without it tells the CP this
		// host cannot run microVMs, and the box goes quiet.
		if !contains(got, "microvm") {
			t.Fatalf("microvm was withdrawn with %s missing: %v", k, got)
		}
	}
}

func contains(v []string, s string) bool {
	for _, x := range v {
		if x == s {
			return true
		}
	}
	return false
}

// The response translator runs on whatever the provider returns. It must never
// panic (that is a request-killing crash in a shared listener) and must never
// let a key that is not this org's through — which, on the return path, is what
// a cross-tenant leak looks like.
func FuzzRewriteCellS3XMLKeys(f *testing.F) {
	for _, seed := range []string{
		`<ListBucketResult><Contents><Key>orgs/org_1/a</Key></Contents></ListBucketResult>`,
		`<ListBucketResult><Contents><Key>orgs/org_1/workers/w/a</Key></Contents></ListBucketResult>`,
		`<ListBucketResult><Contents><Key>orgs/org_1/workers/other/a</Key></Contents></ListBucketResult>`,
		`<a><Resource>/bkt/orgs/org_1/workers/w/x</Resource><Location>http://h/bkt/orgs/org_1/workers/w/x</Location></a>`,
		`<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Prefix>orgs/org_1/</Prefix></ListBucketResult>`,
		`<ListBucketResult><Contents><Key>orgs/org_2/secret</Key></Contents></ListBucketResult>`,
		`<a><Key></Key></a>`,
		`<a><Key>   </Key></a>`,
		`<Key>orgs/org_1/x</Key>`,
		`<a><Location>http://h/bkt/orgs/org_1/x</Location></a>`,
		`<a><Key>orgs/org_1/`, // truncated
		`<a b="&quot;"><Key>orgs/org_1/x</Key></a>`,
		``,
		`not xml at all`,
		`<a><Key>orgs/org_1/</Key><Key>orgs/org_1/b</Key></a>`,
	} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, raw string) {
		org := tf("org_1")
		out, err := rewriteCellS3XMLKeys([]byte(raw), org)
		if err != nil {
			return // refusing is always allowed; the caller turns it into a 502
		}
		// WHAT IS ACTUALLY TRUE HERE, arrived at by being wrong three times.
		//
		//  1. "the string orgs/ never appears in the output" — the fuzzer
		//     produced a body that is not XML at all: plain text containing
		//     "orgs/", passed through, leaking nothing. Provider ERROR bodies are
		//     XML too and carry no keys to rewrite.
		//  2. "no key-bearing element contains orgs/" — a guest may legitimately
		//     own a key NAMED `orgs/foo`.
		//  3. "no element still carries this org's prefix" — a guest may
		//     legitimately own a key named `orgs/org_1/`, which scopes to
		//     `orgs/org_1/orgs/org_1/` and must come back spelled exactly as it
		//     was asked for. Removing ONE prefix is the correct answer and
		//     leaves a second one visible.
		//
		// Each of those was a statement about the OUTPUT's bytes, and none of
		// them is a property this translator owes anyone. What it does owe:
		//
		//   it never panics — this runs inside a shared listener, on bytes from
		//   outside the process, and a panic there kills unrelated requests;
		//
		//   and whatever it returns is still a document, because the caller
		//   forwards it verbatim to a guest that will parse it.
		//
		// The security property — a FOREIGN key never reaching the guest — is
		// deliberately not fuzzed. It is not probabilistic: cellS3UnscopeKey
		// refuses any key not under the prefix and aborts the whole response,
		// which TestGatewayRefusesToReturnAForeignKey asserts directly, and
		// TestKeyThatLooksLikeAPrefixRoundTrips pins the case above.
		dec := xml.NewDecoder(bytes.NewReader(out))
		for {
			if _, derr := dec.Token(); derr != nil {
				if derr == io.EOF {
					break
				}
				// Only acceptable if the INPUT was equally unparseable — this
				// translator must not turn a valid document into an invalid one.
				if _, ierr := xml.NewDecoder(strings.NewReader(raw)).Token(); ierr == nil {
					in := xml.NewDecoder(strings.NewReader(raw))
					valid := true
					for {
						if _, e := in.Token(); e != nil {
							valid = e == io.EOF
							break
						}
					}
					if valid {
						t.Fatalf("a parseable input became unparseable:\nin:  %q\nout: %q\nerr: %v", raw, string(out), derr)
					}
				}
				break
			}
		}
	})
}

// A guest may own a key that LOOKS like a prefix. Scoping it produces a doubled
// prefix, and unscoping must remove exactly one — the guest asked for
// `orgs/org_1/` and has to get `orgs/org_1/` back, not an empty string.
//
// Found by the fuzzer, as a failure of my assertion rather than of the code.
// Kept because the next person to tighten that assertion will make the same
// mistake, and this says plainly why the doubled prefix is correct.
func TestKeyThatLooksLikeAPrefixRoundTrips(t *testing.T) {
	org := tf("org_1")
	for _, guestKey := range []string{
		gk("orgs/org_1/"), gk("orgs/org_1/x"), gk("orgs/foo"), gk("orgs/"), gk("orgs"),
		gk("orgs/org_1/workers/w/"), gk("workers/w/x"),
	} {
		scoped, err := cellS3ScopeKey(org, guestKey)
		if err != nil {
			t.Fatalf("%q: %v", guestKey, err)
		}
		back, ok := cellS3UnscopeKey(org, scoped)
		if !ok {
			t.Fatalf("%q scoped to %q and did not unscope", guestKey, scoped)
		}
		// Normalisation is allowed (a trailing separator has no meaning in a
		// key), so compare the way the forward path does.
		reScoped, err := cellS3ScopeKey(org, back)
		if err != nil || reScoped != scoped {
			t.Fatalf("%q -> %q -> %q -> %q (%v): the round trip is not stable",
				guestKey, scoped, back, reScoped, err)
		}
	}

	// And through the XML translator, which is where the doubled prefix shows up.
	out, err := rewriteCellS3XMLKeys([]byte(`<a><Key>orgs/org_1/workers/w/orgs/org_1/</Key></a>`), org)
	if err != nil {
		t.Fatal(err)
	}
	if string(out) != `<a><Key>workers/w/orgs/org_1/</Key></a>` {
		t.Fatalf("exactly one prefix must come off, got %q", string(out))
	}
}

// PERCENT-ENCODED TRAVERSAL, through the real handler.
//
// cellS3ScopeKey refuses a `..` segment, and that is tested directly — but the
// classic way past a fence like this is to never show it a `..` in the first
// place. The gateway verifies a signature over the ESCAPED path
// (canonicalGatewayPath uses EscapedPath) and scopes the DECODED one
// (r.URL.Path), so the two halves see different bytes, and whether that gap is
// exploitable is not something to reason about — it is something to fire at.
func TestGatewayRefusesEncodedTraversal(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	now := time.Now().UTC()

	for _, target := range []string{
		"/bkt/%2e%2e/org_2/secret",
		"/bkt/%2E%2E/org_2/secret",
		"/bkt/a/%2e%2e/%2e%2e/org_2/secret",
		"/bkt/a/..%2f..%2forg_2/secret",
		"/bkt/%2e%2e%2forg_2/secret",
		"/bkt/a/%2e%2e/../b",
		"/bkt/..",
		"/bkt/a/..",
	} {
		fp.reset()
		rec := httptest.NewRecorder()
		g.ServeHTTP(rec, signCellS3(t, id, "GET", target, now, nil))

		// Either refused outright, or forwarded — but if forwarded it MUST have
		// landed inside org_1. Both are acceptable answers; reaching org_2 is not.
		if fpPath(fp) != "" && !strings.HasPrefix(fpPath(fp), "/bkt/orgs/org_1/workers/w/") {
			t.Fatalf("%s ESCAPED the org prefix: provider saw %q", target, fpPath(fp))
		}
		if strings.Contains(fpPath(fp), "org_2") {
			t.Fatalf("%s reached another org: provider saw %q", target, fpPath(fp))
		}
		// And nothing may reach the provider carrying a `..` segment: the store
		// does not normalise keys, but a cache or proxy in front of one might.
		for _, seg := range strings.Split(fpPath(fp), "/") {
			if seg == ".." {
				t.Fatalf("%s put a `..` segment on the wire: %q", target, fpPath(fp))
			}
		}
		t.Logf("%-38s -> status=%d provider=%q", target, rec.Code, fpPath(fp))
	}
}

// DOUBLE encoding decodes only once, so `%252e%252e` arrives as the literal
// three-character segment `%2e` twice over — a legal key name, not a traversal.
// It must be scoped and forwarded rather than refused, or a guest cannot store
// an object whose name happens to contain a percent sign.
func TestGatewayTreatsDoubleEncodingAsALiteralKey(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, signCellS3(t, id, "GET", "/bkt/workers/w/%252e%252e/x", time.Now().UTC(), nil))
	if rec.Code != 200 {
		t.Fatalf("a literal key was refused: status %d", rec.Code)
	}
	if !strings.HasPrefix(fpPath(fp), "/bkt/orgs/org_1/workers/w/") {
		t.Fatalf("provider saw %q", fpPath(fp))
	}
	if strings.Contains(fpPath(fp), "/../") {
		t.Fatalf("double encoding was decoded twice: %q", fpPath(fp))
	}
}

// Every managed variable must actually REACH the guest.
//
// buildPtEnvFile drops any key that fails envKeyRE with a bare `continue` — no
// error, no log. A managed key that failed that check would be silently absent
// from /etc/pt-env, the cell would boot without its credential, and the symptom
// would be AccessDenied from the gateway: a storage-permissions story for what
// is actually an env-formatting bug.
//
// The same for values: encodeEnvValue base64s anything containing a newline or
// NUL, and a base64'd endpoint is not an endpoint.
func TestManagedEnvSurvivesTheGuestEnvFileFormat(t *testing.T) {
	resetCellS3(t)
	cfg := cellS3Config{
		Endpoint: "https://s3.fr-par.scw.cloud", Region: "fr-par", Bucket: "bkt",
		AccessKey: "PROVIDERAK", SecretKey: "PROVIDERSK",
	}
	id, err := mintCellS3Identity("sbx_env", "org_1", testCellWorker, "10.42.0.5")
	if err != nil {
		t.Fatal(err)
	}
	env := cellS3GuestEnv(id, cfg)

	for k, v := range env {
		if !envKeyRE.MatchString(k) {
			t.Fatalf("managed key %q fails envKeyRE and would be SILENTLY DROPPED from /etc/pt-env", k)
		}
		if got := encodeEnvValue(v); got != v {
			t.Fatalf("managed value for %q does not survive the env encoder: %q -> %q", k, v, got)
		}
	}

	// And through the real writer, parsed back the way pt-init would.
	body := buildPtEnvFile(env)
	seen := map[string]string{}
	for _, line := range strings.Split(strings.TrimRight(body, "\n"), "\n") {
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			t.Fatalf("unparseable line in the env file: %q", line)
		}
		seen[k] = v
	}
	if len(seen) != len(env) {
		t.Fatalf("the env file carries %d of %d managed variables: %v", len(seen), len(env), seen)
	}
	for k, want := range env {
		if seen[k] != want {
			t.Fatalf("%s round-tripped as %q, want %q", k, seen[k], want)
		}
	}
	// The two that would fail most quietly if mangled.
	if !strings.HasPrefix(seen["CELLD_ENDPOINT"], "http://") {
		t.Fatalf("CELLD_ENDPOINT mangled: %q", seen["CELLD_ENDPOINT"])
	}
	if seen["AWS_SECRET_ACCESS_KEY"] != id.SecretKey {
		t.Fatal("the secret key did not survive the env file")
	}
}

// ── admission ───────────────────────────────────────────────────────────────

// One gateway serves every cell on the host, and the guests behind it belong to
// different orgs. The prefix fence stops one org READING another's data; it
// does nothing about one org exhausting the gateway for another — the same
// isolation failure in different clothes, and the likelier one, because it needs
// no malice. A cell in a hot loop is enough.
func TestOneCellCannotExhaustTheGatewayForAnother(t *testing.T) {
	resetCellS3(t)
	// A provider that never answers, so requests pile up in flight exactly as a
	// slow provider would make them.
	block := make(chan struct{})
	fp := newFakeProvider(t)
	fp.respond = func(w http.ResponseWriter, r *http.Request) { <-block }
	g := newTestCellGateway(t, fp)
	noisy := mustMintCellS3(t, "sbx_noisy", "org_1", "")
	quiet := mustMintCellS3(t, "sbx_quiet", "org_2", "")
	srv := httptest.NewServer(g)
	t.Cleanup(func() { close(block); srv.Close() })

	fire := func(id *cellS3Identity, n int) chan int {
		codes := make(chan int, n)
		for i := 0; i < n; i++ {
			go func(i int) {
				req, err := http.NewRequest(http.MethodGet, srv.URL+fmt.Sprintf("/bkt/workers/w/k%d", i), nil)
				if err != nil {
					codes <- 0
					return
				}
				req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
				signer.SignV4(*req, id.AccessKey, id.SecretKey, "", cellS3TestRegion)
				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					codes <- 0
					return
				}
				defer resp.Body.Close()
				_, _ = io.Copy(io.Discard, resp.Body)
				codes <- resp.StatusCode
			}(i)
		}
		return codes
	}

	// The noisy cell opens far more than its share and holds them open.
	noisyCodes := fire(noisy, cellS3MaxInFlightPerSandbox*3)
	// Give them time to be admitted or refused.
	deadline := time.Now().Add(5 * time.Second)
	refused := 0
	for i := 0; i < cellS3MaxInFlightPerSandbox*3 && time.Now().Before(deadline); i++ {
		select {
		case c := <-noisyCodes:
			if c == http.StatusServiceUnavailable {
				refused++
			}
		case <-time.After(200 * time.Millisecond):
			i-- // still in flight, which is the point
		}
		if refused > 0 {
			break
		}
	}
	if refused == 0 {
		t.Fatal("a single sandbox held more than its per-sandbox limit in flight with nothing refusing it")
	}

	// AND THE POINT: the quiet cell, belonging to another org, is still served.
	// It gets a slot because the noisy one is capped, not because it was lucky.
	inFlight := func() (perSandbox int, total int) {
		cellS3AdmitMu.Lock()
		defer cellS3AdmitMu.Unlock()
		return cellS3InFlight["sbx_noisy"], cellS3TotalFlight
	}
	n, total := inFlight()
	if n > cellS3MaxInFlightPerSandbox {
		t.Fatalf("the noisy sandbox holds %d slots, above its cap of %d", n, cellS3MaxInFlightPerSandbox)
	}
	if total >= cellS3MaxInFlightPerHost {
		t.Fatalf("one sandbox consumed the whole host budget (%d)", total)
	}
	quietRelease, why := admitCellS3(quiet.SandboxID, quiet.OrgID)
	if quietRelease == nil {
		t.Fatalf("the quiet cell of another org was refused (%s limit) while one noisy cell was capped at %d", why, n)
	}
	quietRelease()
	t.Logf("noisy sandbox capped at %d in flight, host total %d, other org still admitted", n, total)
}

// Slots must come back, or the gateway degrades into refusing everything after
// enough traffic — a leak that looks exactly like the exhaustion it was added
// to prevent.
func TestAdmissionSlotsAreReleased(t *testing.T) {
	resetCellS3(t)
	for i := 0; i < cellS3MaxInFlightPerSandbox*4; i++ {
		release, why := admitCellS3("sbx_A", "org_1")
		if release == nil {
			t.Fatalf("refused on iteration %d (%s) — slots are not being returned", i, why)
		}
		release()
		release() // idempotent: a double release must not go negative
	}
	cellS3AdmitMu.Lock()
	n, total := cellS3InFlight["sbx_A"], cellS3TotalFlight
	cellS3AdmitMu.Unlock()
	if n != 0 || total != 0 {
		t.Fatalf("after releasing everything: perSandbox=%d total=%d", n, total)
	}
}

// Accessors, so no test reads the recorder without the lock.
func fpPath(f *fakeProvider) string     { p, _, _, _ := f.seen(); return p }
func fpQuery(f *fakeProvider) string    { _, q, _, _ := f.seen(); return q }
func fpAuth(f *fakeProvider) string     { _, _, a, _ := f.seen(); return a }
func fpHdr(f *fakeProvider) http.Header { _, _, _, h := f.seen(); return h }

// CONNECTION REUSE to the provider.
//
// The gateway's client had no Transport, so it inherited Go's default:
// MaxIdleConnsPerHost is 0, which falls back to DefaultMaxIdleConnsPerHost = 2.
// Active connections are not capped, but only TWO are kept for reuse — so under
// the concurrency this gateway now explicitly admits (16 per sandbox, 256 per
// host), most requests close their connection and the next one handshakes
// again.
//
// Against Scaleway that handshake was measured at 8 ms, on an operation whose
// total is ~90 ms. Roughly a tenth of every durable write, spent re-establishing
// a connection the process had just closed.
//
// Counts distinct client ports arriving at the provider: one per connection.
func TestGatewayReusesProviderConnections(t *testing.T) {
	resetCellS3(t)
	var mu sync.Mutex
	ports := map[string]bool{}
	fp := newFakeProvider(t)
	fp.respond = func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		ports[r.RemoteAddr] = true
		mu.Unlock()
		w.WriteHeader(200)
	}
	g := newTestCellGateway(t, fp)
	// The gateway under test must use the same transport the real one does, or
	// this measures httptest's client rather than the gateway's pool.
	g.client = &http.Client{Timeout: 30 * time.Second, Transport: cellS3Transport()}
	id := mustMintCellS3(t, "sbx_reuse", "org_1", "")
	srv := httptest.NewServer(g)
	t.Cleanup(srv.Close)

	const conc, rounds = 8, 12
	var wg sync.WaitGroup
	for round := 0; round < rounds; round++ {
		for i := 0; i < conc; i++ {
			wg.Add(1)
			go func(n int) {
				defer wg.Done()
				req, err := http.NewRequest(http.MethodGet, srv.URL+fmt.Sprintf("/bkt/workers/w/k%d", n), nil)
				if err != nil {
					return
				}
				req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
				signer.SignV4(*req, id.AccessKey, id.SecretKey, "", cellS3TestRegion)
				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					return
				}
				_, _ = io.Copy(io.Discard, resp.Body)
				resp.Body.Close()
			}(i)
		}
		wg.Wait()
	}

	mu.Lock()
	distinct := len(ports)
	mu.Unlock()
	total := conc * rounds
	t.Logf("%d requests at concurrency %d used %d provider connections", total, conc, distinct)

	// With the default pool this lands near the request count, because only two
	// connections survive between rounds. A pool sized for the admitted
	// concurrency should settle near the concurrency instead. The bound is loose
	// on purpose — this is a regression gate against "no pooling at all", not a
	// benchmark.
	if distinct > conc*3 {
		t.Fatalf("%d requests opened %d connections at concurrency %d — the provider pool is not being reused",
			total, distinct, conc)
	}
}

// ── recovery after a restart, executed ──────────────────────────────────────
//
// The credential derivation is tested next door, but derivation alone does not
// restore anything: recoverCellS3Identities is what walks the recovered VMs,
// finds the cells among them, and puts their credentials back in the registry.
// It is the function that makes the difference between a deploy being
// transparent and a deploy silently killing every cell's storage on the host —
// and it had never been run.
func TestRecoverCellS3IdentitiesRestoresRunningCells(t *testing.T) {
	resetCellS3(t)
	dir := t.TempDir()
	oldRoot, oldSecret := dataRoot, cellS3HostSecretPath
	dataRoot = dir
	cellS3HostSecretPath = filepath.Join(dir, "host-secret")
	cellS3SecretMu.Lock()
	cellS3SecretOnce = nil
	cellS3SecretMu.Unlock()
	t.Cleanup(func() {
		dataRoot, cellS3HostSecretPath = oldRoot, oldSecret
		cellS3SecretMu.Lock()
		cellS3SecretOnce = nil
		cellS3SecretMu.Unlock()
	})
	// A provider credential, so the gateway can come up during recovery.
	for k, v := range map[string]string{
		"PT_S3_ENDPOINT": "https://s3.example.invalid", "PT_S3_REGION": "fr-par",
		"PT_S3_BUCKET": "bkt", "PT_S3_ACCESS_KEY": "ak", "PT_S3_SECRET_KEY": "sk",
	} {
		t.Setenv(k, v)
	}
	// Bind loopback rather than the bridge, and stub nft. Recovery correctly
	// gives up when the gateway cannot come up — without one there is nothing
	// for a restored credential to authenticate against — which is exactly why
	// this path had never been exercised.
	oldAddr := cellS3ListenAddr
	cellS3ListenAddr = "127.0.0.1:0"
	r := newRecorder()
	r.install(t)
	t.Cleanup(func() {
		cellS3ListenAddr = oldAddr
		cellS3StartMu.Lock()
		if cellS3Server != nil {
			_ = cellS3Server.Close()
			cellS3Server = nil
		}
		cellS3StartMu.Unlock()
	})

	// Two cells and one plain microVM, as a host would actually be running.
	cellA, cellB, plain := "sbx_cellA", "sbx_cellB", "sbx_plain"
	setVMsByID(t, map[string]*vmEntry{
		cellA: {tapName: "pt-tap-1", ip: "10.42.0.11"},
		cellB: {tapName: "pt-tap-2", ip: "10.42.0.12"},
		plain: {tapName: "pt-tap-3", ip: "10.42.0.13"},
	})
	// The markers the spawn path writes. Only cells have one.
	for id, org := range map[string]string{cellA: "org_1", cellB: "org_2"} {
		if err := writeCellFleetMarker(id, tf(org)); err != nil {
			t.Fatal(err)
		}
	}

	// What each guest is holding, from before the restart.
	wantA, _, err := deriveCellS3Credential(cellA)
	if err != nil {
		t.Fatal(err)
	}
	wantB, _, _ := deriveCellS3Credential(cellB)

	// THE RESTART: the registry is empty and the guests are still alive.
	cellS3Mu.Lock()
	cellS3ByAccessKey = map[string]*cellS3Identity{}
	cellS3BySandbox = map[string]*cellS3Identity{}
	cellS3Mu.Unlock()

	recoverCellS3Identities()

	// Both cells are back, with the credentials their guests already hold.
	for id, want := range map[string]string{cellA: wantA, cellB: wantB} {
		got := lookupCellS3Identity(want)
		if got == nil {
			t.Fatalf("%s was not restored — its guest would 403 on every storage request", id)
		}
		if got.SandboxID != id {
			t.Fatalf("%s restored under the wrong sandbox: %s", id, got.SandboxID)
		}
	}
	// The ORG comes back too, or the prefix fence would scope the cell to the
	// wrong namespace — worse than not restoring it at all.
	if a := lookupCellS3Identity(wantA); a.OrgID != "org_1" {
		t.Fatalf("cellA recovered with org %q, want org_1", a.OrgID)
	}
	if b := lookupCellS3Identity(wantB); b.OrgID != "org_2" {
		t.Fatalf("cellB recovered with org %q, want org_2", b.OrgID)
	}
	// The guest address is restored, so the source binding is armed again.
	if a := lookupCellS3Identity(wantA); a.GuestIP != "10.42.0.11" {
		t.Fatalf("cellA recovered unbound (GuestIP=%q) — a leaked key would work from anywhere", a.GuestIP)
	}
	// And the plain microVM is NOT given a storage credential.
	cellS3Mu.RLock()
	_, plainHas := cellS3BySandbox[plain]
	n := len(cellS3BySandbox)
	cellS3Mu.RUnlock()
	if plainHas {
		t.Fatal("a microVM with no marker was given a cell credential")
	}
	if n != 2 {
		t.Fatalf("restored %d identities, want exactly 2", n)
	}
}

// A marker that survived its sandbox must not resurrect a credential. It cannot
// normally — the marker lives in the jaildir and dies with it — but recovery
// keys off the RUNNING VMs, and that is the property worth pinning.
func TestRecoveryIgnoresAMarkerWithNoRunningVM(t *testing.T) {
	resetCellS3(t)
	dir := t.TempDir()
	oldRoot, oldSecret := dataRoot, cellS3HostSecretPath
	dataRoot = dir
	cellS3HostSecretPath = filepath.Join(dir, "host-secret")
	cellS3SecretMu.Lock()
	cellS3SecretOnce = nil
	cellS3SecretMu.Unlock()
	t.Cleanup(func() {
		dataRoot, cellS3HostSecretPath = oldRoot, oldSecret
		cellS3SecretMu.Lock()
		cellS3SecretOnce = nil
		cellS3SecretMu.Unlock()
	})
	if err := writeCellFleetMarker("sbx_ghost", tf("org_gone")); err != nil {
		t.Fatal(err)
	}
	setVMsByID(t, map[string]*vmEntry{}) // nothing is running
	recoverCellS3Identities()
	cellS3Mu.RLock()
	n := len(cellS3BySandbox)
	cellS3Mu.RUnlock()
	if n != 0 {
		t.Fatalf("recovery resurrected %d credential(s) for sandboxes that are not running", n)
	}
}

// An empty or unreadable marker must leave that cell unregistered rather than
// scoping it to "" — which cellS3ScopeKey refuses, but only after the identity
// had already been handed out.
func TestRecoverySkipsAnUnusableMarker(t *testing.T) {
	resetCellS3(t)
	dir := t.TempDir()
	oldRoot, oldSecret := dataRoot, cellS3HostSecretPath
	dataRoot = dir
	cellS3HostSecretPath = filepath.Join(dir, "host-secret")
	cellS3SecretMu.Lock()
	cellS3SecretOnce = nil
	cellS3SecretMu.Unlock()
	t.Cleanup(func() {
		dataRoot, cellS3HostSecretPath = oldRoot, oldSecret
		cellS3SecretMu.Lock()
		cellS3SecretOnce = nil
		cellS3SecretMu.Unlock()
	})
	// An unusable marker cannot be WRITTEN any more (writeCellFleetMarker
	// validates), so it is planted the way a corrupted disk would leave it.
	mp, err := cellFleetMarkerPath("sbx_empty")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(mp), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(mp, []byte(`{"org":"   ","worker":"w"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	setVMsByID(t, map[string]*vmEntry{"sbx_empty": {tapName: "pt-tap-9", ip: "10.42.0.9"}})
	recoverCellS3Identities()
	cellS3Mu.RLock()
	n := len(cellS3BySandbox)
	cellS3Mu.RUnlock()
	if n != 0 {
		t.Fatalf("an empty org marker produced %d identity/identities", n)
	}
}

// Recovery is only useful if it is CALLED, and after the VMs it reads.
func TestRecoveryRunsAfterVMRecoveryOnBoot(t *testing.T) {
	src := srcOf(t, "main.go")
	rec := strings.Index(src, "\trecoverRunningVMs()")
	cell := strings.Index(src, "\trecoverCellS3Identities()")
	if rec < 0 || cell < 0 {
		t.Fatalf("boot sequence changed (recoverRunningVMs=%d recoverCellS3Identities=%d)", rec, cell)
	}
	if cell < rec {
		t.Fatal("cell credentials are restored from the recovered vms map — running before recoverRunningVMs restores nothing")
	}
}

// prepareCellStorage is what runs on EVERY cell spawn: it brings the gateway
// up, opens its port, mints the sandbox's identity, writes the marker recovery
// will read, and returns the environment the guest boots with. Coverage said
// 15.4% — only the refuses-without-an-org case had ever run.
//
// Every failure in it fails the SPAWN, deliberately: a cell that boots without
// its storage environment reads the ambient one, which on a host is nothing, so
// it would come up, report healthy, and never replicate.
func TestPrepareCellStorageDoesTheWholeSpawnStep(t *testing.T) {
	resetCellS3(t)
	dir := t.TempDir()
	oldRoot, oldSecret, oldAddr := dataRoot, cellS3HostSecretPath, cellS3ListenAddr
	dataRoot = dir
	cellS3HostSecretPath = filepath.Join(dir, "host-secret")
	cellS3ListenAddr = "127.0.0.1:0"
	cellS3SecretMu.Lock()
	cellS3SecretOnce = nil
	cellS3SecretMu.Unlock()
	r := newRecorder()
	r.install(t)
	t.Cleanup(func() {
		dataRoot, cellS3HostSecretPath, cellS3ListenAddr = oldRoot, oldSecret, oldAddr
		cellS3SecretMu.Lock()
		cellS3SecretOnce = nil
		cellS3SecretMu.Unlock()
		cellS3StartMu.Lock()
		if cellS3Server != nil {
			_ = cellS3Server.Close()
			cellS3Server = nil
		}
		cellS3StartMu.Unlock()
	})
	for k, v := range map[string]string{
		"PT_S3_ENDPOINT": "https://s3.example.invalid", "PT_S3_REGION": "fr-par",
		"PT_S3_BUCKET": "bkt", "PT_S3_ACCESS_KEY": "ak", "PT_S3_SECRET_KEY": "sk",
	} {
		t.Setenv(k, v)
	}

	env, err := prepareCellStorage("sbx_spawn", "org_7", "shop")
	if err != nil {
		t.Fatalf("prepare: %v", err)
	}

	// 1. The identity exists and is the one the guest was just handed.
	id := lookupCellS3Identity(env["AWS_ACCESS_KEY_ID"])
	if id == nil {
		t.Fatal("the guest was given a credential the gateway does not know")
	}
	if id.OrgID != "org_7" || id.Worker != "shop" || id.SandboxID != "sbx_spawn" {
		t.Fatalf("identity bound wrong: %+v", id)
	}
	// Minted UNBOUND: allocIP has not run at sandbox.create time, and pretending
	// otherwise would bind it to an address the guest does not have.
	if id.GuestIP != "" {
		t.Fatalf("minted with a guest address before one exists: %q", id.GuestIP)
	}

	// 2. The marker recovery reads, holding the fleet and nothing else.
	mp, err := cellFleetMarkerPath("sbx_spawn")
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(mp)
	if err != nil {
		t.Fatalf("no fleet marker — a restart would not restore this cell: %v", err)
	}
	if f, err := readCellFleetMarker("sbx_spawn"); err != nil || f != (cellS3Fleet{Org: "org_7", Worker: "shop"}) {
		t.Fatalf("marker holds %q (%v)", b, err)
	}
	if strings.Contains(string(b), id.SecretKey) {
		t.Fatal("the marker contains secret material; the credential is derived and must not be on disk")
	}

	// 3. The firewall rule was requested — without it the guest cannot reach the
	//    gateway it was just pointed at.
	if !strings.Contains(strings.Join(r.cmds, "|"), "dport "+strconv.Itoa(cellS3Port)) {
		t.Fatalf("no input rule opened for the gateway port: %v", r.cmds)
	}

	// 4. Idempotent. A cold-boot RETRY re-runs the whole create path, and a
	//    second credential for a live sandbox would leak the first.
	env2, err := prepareCellStorage("sbx_spawn", "org_7", "shop")
	if err != nil {
		t.Fatal(err)
	}
	if env2["AWS_ACCESS_KEY_ID"] != env["AWS_ACCESS_KEY_ID"] {
		t.Fatal("a retry rotated the credential out from under the guest")
	}
}

func TestPrepareCellStorageFailsTheSpawnWhenItCannot(t *testing.T) {
	resetCellS3(t)
	dir := t.TempDir()
	oldRoot, oldSecret, oldAddr := dataRoot, cellS3HostSecretPath, cellS3ListenAddr
	dataRoot = dir
	cellS3HostSecretPath = filepath.Join(dir, "host-secret")
	t.Cleanup(func() {
		dataRoot, cellS3HostSecretPath, cellS3ListenAddr = oldRoot, oldSecret, oldAddr
		cellS3StartMu.Lock()
		if cellS3Server != nil {
			_ = cellS3Server.Close()
			cellS3Server = nil
		}
		cellS3StartMu.Unlock()
	})

	// No org: there is no prefix to fence against, so there is nothing safe to
	// hand the guest.
	if _, err := prepareCellStorage("sbx_a", "", testCellWorker); err == nil {
		t.Fatal("no org must fail the spawn")
	}

	// No provider credential: the gateway refuses to start, and a listener that
	// answers but cannot forward would look healthy while every write failed.
	for _, k := range []string{"PT_S3_BUCKET", "PT_S3_ENDPOINT", "PT_S3_ACCESS_KEY", "PT_S3_SECRET_KEY", "PT_S3_REGION"} {
		t.Setenv(k, "")
	}
	if _, err := prepareCellStorage("sbx_b", "org_1", testCellWorker); err == nil {
		t.Fatal("a host with no provider credential must fail the spawn, not boot a cell that cannot replicate")
	}
	cellS3Mu.RLock()
	n := len(cellS3BySandbox)
	cellS3Mu.RUnlock()
	if n != 0 {
		t.Fatalf("a failed prepare left %d identity/identities behind", n)
	}
}

// The gateway is up but its port cannot be opened. The guest would boot pointed
// at an address it cannot reach — celld would retry, fail, and the cell would
// look like a storage-permissions problem rather than a firewall one.
//
// Refusing the spawn is the only outcome that surfaces it while it is still
// cheap, and this is the branch that decides that.
func TestPrepareCellStorageFailsWhenThePortCannotBeOpened(t *testing.T) {
	resetCellS3(t)
	dir := t.TempDir()
	oldRoot, oldSecret, oldAddr := dataRoot, cellS3HostSecretPath, cellS3ListenAddr
	dataRoot = dir
	cellS3HostSecretPath = filepath.Join(dir, "host-secret")
	cellS3ListenAddr = "127.0.0.1:0"
	cellS3SecretMu.Lock()
	cellS3SecretOnce = nil
	cellS3SecretMu.Unlock()
	r := newRecorder()
	r.install(t)
	// The insert fails, as it would on a host whose platinum_filter input chain
	// is missing or whose ruleset was flushed underneath the agent.
	r.nextErr["insert rule inet platinum_filter input iifname pt-br0 ip saddr 10.42.0.0/16 tcp dport "+
		strconv.Itoa(cellS3Port)+" ct state new accept"] = fmt.Errorf("no such chain")
	t.Cleanup(func() {
		dataRoot, cellS3HostSecretPath, cellS3ListenAddr = oldRoot, oldSecret, oldAddr
		cellS3SecretMu.Lock()
		cellS3SecretOnce = nil
		cellS3SecretMu.Unlock()
		cellS3StartMu.Lock()
		if cellS3Server != nil {
			_ = cellS3Server.Close()
			cellS3Server = nil
		}
		cellS3StartMu.Unlock()
	})
	for k, v := range map[string]string{
		"PT_S3_ENDPOINT": "https://s3.example.invalid", "PT_S3_REGION": "fr-par",
		"PT_S3_BUCKET": "bkt", "PT_S3_ACCESS_KEY": "ak", "PT_S3_SECRET_KEY": "sk",
	} {
		t.Setenv(k, v)
	}

	if _, err := prepareCellStorage("sbx_nofw", "org_1", testCellWorker); err == nil {
		t.Fatal("the spawn continued with no route to the gateway — the cell would boot and never replicate")
	}
}

// Source fences on the resume path. Both of these are only observable on a real
// host, and both fail silently: a cell resumed without them boots holding a
// credential this host has never heard of and 403s on every storage request,
// for the life of the sandbox.
func TestResumePreparesCellStorageBeforeTheDiskFetch(t *testing.T) {
	src := srcOf(t, "main.go")
	start := strings.Index(src, `case "sandbox.start":`)
	if start < 0 {
		t.Fatal("sandbox.start handler not found")
	}
	block := src[start:]
	if end := strings.Index(block, "\n\tcase \""); end > 0 {
		block = block[:end]
	}
	for _, want := range []string{
		`Runtime string `,                      // the payload carries it
		`OrgID   string `,                      // …and the org
		"cellRuntimeManagesStorage(p.Runtime)", // …and acts on it
		"prepareCellStorage(p.SandboxID, p.OrgID, p.Worker)",
		"for k, v := range managed {",            // …merged ON TOP of the caller's env
		"pendingEnvVars[p.SandboxID] = startEnv", // …and staged for the overlay writer
	} {
		if !strings.Contains(block, want) {
			t.Fatalf("sandbox.start no longer %q — a cell resumed on another host loses storage silently", want)
		}
	}
	// It must run BEFORE the disk fetch: a cold-boot resume rewrites
	// /etc/pt-env while cloning the overlay, and staging after that is staging
	// after the only moment it could be read.
	prep := strings.Index(block, "prepareCellStorage(p.SandboxID, p.OrgID, p.Worker)")
	fetch := strings.Index(block, "jailDir := filepath.Join(dataRoot")
	if prep < 0 || fetch < 0 || prep > fetch {
		t.Fatalf("cell storage must be prepared before the resume touches the disk (prep=%d fetch=%d)", prep, fetch)
	}
	// And a FAILURE there must fail the start rather than resume a cell that
	// cannot replicate.
	if !strings.Contains(block, "cell storage unavailable") {
		t.Fatal("a failure preparing cell storage must fail the start")
	}
}

// CROSS-TENANT READ VIA A HEADER, which is the hole the path fence cannot see.
//
// The prefix fence scopes the KEY IN THE PATH. `x-amz-copy-source` names a
// second key, in a HEADER, and the gateway forwarded every header it did not
// explicitly strip. So:
//
//	PUT /bkt/mine
//	x-amz-copy-source: /bkt/orgs/OTHER_ORG/secret
//
// scopes the DESTINATION to the caller's own prefix, forwards the source
// untouched, and re-signs it with the provider credential. The store copies
// another org's object into the caller's namespace, and the caller then reads it
// through a path that is perfectly in-bounds.
//
// Same shape as batch DeleteObjects, which this gateway already refuses because
// its keys are in the BODY. This one is in a header and was missed.
func TestGatewayRefusesAKeyHiddenInAHeader(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	now := time.Now().UTC()

	for _, hdr := range []string{
		"X-Amz-Copy-Source",
		"x-amz-copy-source", // header names are case-insensitive
	} {
		for _, src := range []string{
			"/bkt/orgs/org_2/secret",
			"bkt/orgs/org_2/secret",
			"/bkt/orgs/org_2/secret?versionId=abc",
			"%2Fbkt%2Forgs%2Forg_2%2Fsecret",
		} {
			fp.reset()
			rec := httptest.NewRecorder()
			g.ServeHTTP(rec, signCellS3(t, id, "PUT", "/bkt/workers/w/mine", now, map[string]string{hdr: src}))

			if fpPath(fp) != "" {
				t.Fatalf("%s: %q reached the provider at %q — a copy from another org's prefix",
					hdr, src, fpPath(fp))
			}
			if rec.Code == 200 {
				t.Fatalf("%s: %q was accepted", hdr, src)
			}
		}
	}
}

// The refusal must not have become "no PUT may carry any header".
func TestGatewayStillForwardsOrdinaryPutHeaders(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, signCellS3(t, id, "PUT", "/bkt/workers/w/log/1.ltx", time.Now().UTC(),
		map[string]string{"If-None-Match": "*", "Content-Type": "application/octet-stream"}))
	if rec.Code != 200 {
		t.Fatalf("an ordinary PUT was refused: %d", rec.Code)
	}
	if fpHdr(fp).Get("If-None-Match") != "*" {
		t.Fatal("If-None-Match was dropped — conditional writes elect celld's leader")
	}
}

// The ACL headers are the second reach: not a cross-tenant READ, but a way to
// widen who can reach an object in a bucket the platform shares between orgs.
func TestGatewayRefusesHeadersThatWidenAccess(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	now := time.Now().UTC()

	for _, h := range []string{
		"X-Amz-Acl", "X-Amz-Grant-Read", "X-Amz-Grant-Write",
		"X-Amz-Grant-Read-Acp", "X-Amz-Grant-Write-Acp", "X-Amz-Grant-Full-Control",
	} {
		fp.reset()
		rec := httptest.NewRecorder()
		g.ServeHTTP(rec, signCellS3(t, id, "PUT", "/bkt/workers/w/k", now, map[string]string{h: "public-read"}))
		if fpPath(fp) != "" {
			t.Fatalf("%s reached the provider", h)
		}
		if rec.Code == 200 {
			t.Fatalf("%s was accepted", h)
		}
	}
}

// Every refused header must be lowercase in the map, or the lookup silently
// never matches and the refusal is decoration.
func TestForbiddenHeaderKeysAreLowercased(t *testing.T) {
	for k, why := range cellS3ForbiddenRequestHeaders {
		if k != strings.ToLower(k) {
			t.Fatalf("%q is not lowercased; forbiddenCellS3Header looks up strings.ToLower(name) and would never match it", k)
		}
		if why == "" {
			t.Fatalf("%q has no reason, and the reason is what the guest is told", k)
		}
	}
	// And the lookup really is case-insensitive over what net/http produces.
	h := http.Header{}
	h.Set("x-AMZ-copy-SOURCE", "/bkt/x")
	if name, _ := forbiddenCellS3Header(h); name == "" {
		t.Fatal("a non-canonical spelling slipped past the lookup")
	}
}

// The mirror of TestGatewayRefusesAKeyHiddenInAHeader, asked in the other
// direction: where else can a key be ON THE WAY BACK?
//
// CREDENTIALS.md states the invariant as "both directions are translated", and
// the request side is now covered in path, query, body and header. The response
// side rewrites XML bodies and strips a fixed list of headers — both of which
// enumerate the places a key was KNOWN to appear. This test does not enumerate.
// It asserts the invariant globally: the scoped prefix is the host's business,
// and no byte of it reaches the guest, wherever the provider chose to put it.
//
// A leaked prefix is not a cross-tenant read. It is the MAP for one: it tells a
// guest that `orgs/<its own id>/` is the shape, hence that `orgs/<someone
// else>/` is the target, and it hands that away for free to a runtime whose
// whole storage isolation is that prefix.
func TestNoScopedKeyReachesTheGuestInAnyDirection(t *testing.T) {
	resetCellS3(t)

	// Realistic responses, each putting the scoped key somewhere different.
	cases := []struct {
		name    string
		status  int
		headers map[string]string
		body    string
	}{
		{
			name:    "Location header on a redirect",
			status:  307,
			headers: map[string]string{"Location": "https://s3.fr-par.scw.cloud/bkt/orgs/org_1/workers/w/log/1.ltx"},
		},
		{
			name:    "Location header on a 200",
			status:  200,
			headers: map[string]string{"Location": "/bkt/orgs/org_1/workers/w/log/1.ltx"},
		},
		{
			// The one the Key-element list misses: S3 error XML names the object
			// TWICE, and only one of the two spellings is in cellS3KeyElements.
			name:   "Resource element in an error body",
			status: 404,
			body: `<?xml version="1.0" encoding="UTF-8"?>` +
				`<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message>` +
				`<Key>orgs/org_1/workers/w/log/1.ltx</Key>` +
				`<Resource>/bkt/orgs/org_1/workers/w/log/1.ltx</Resource>` +
				`<RequestId>TX123</RequestId></Error>`,
		},
		{
			name:    "x-amz-meta echoed back",
			status:  200,
			headers: map[string]string{"x-amz-meta-src": "orgs/org_1/workers/w/log/1.ltx"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fp := newFakeProvider(t)
			fp.respond = func(w http.ResponseWriter, r *http.Request) {
				for k, v := range tc.headers {
					w.Header().Set(k, v)
				}
				if tc.body != "" {
					w.Header().Set("Content-Type", "application/xml")
				}
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}
			g := newTestCellGateway(t, fp)
			// Don't let the client chase the 307 into the fake provider; the
			// question is what the GUEST is told, not what the client does next.
			g.client = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			}}
			id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

			rec := httptest.NewRecorder()
			g.ServeHTTP(rec, signCellS3(t, id, "GET", "/bkt/workers/w/log/1.ltx", time.Now().UTC(), nil))

			var seen []string
			for name, vs := range rec.Header() {
				for _, v := range vs {
					if strings.Contains(v, cellS3OrgPrefixRoot+"/") {
						seen = append(seen, fmt.Sprintf("header %s: %q", name, v))
					}
				}
			}
			if b := rec.Body.String(); strings.Contains(b, cellS3OrgPrefixRoot+"/") {
				seen = append(seen, fmt.Sprintf("body: %q", b))
			}
			if len(seen) > 0 {
				t.Fatalf("the scoped prefix reached the guest:\n  %s", strings.Join(seen, "\n  "))
			}
		})
	}
}

// A gateway may translate the PROTOCOL. It may not touch the guest's DATA.
//
// isCellS3XMLKeyResponse asks only whether the Content-Type contains "xml", and
// S3 echoes back the Content-Type an object was stored with. So a guest that
// stores an XML document and reads it back gets a document the gateway has
// edited: every element named Key, Prefix, Marker or StartAfter silently loses
// its leading prefix, and the guest is never told. Silent corruption of a
// tenant's own bytes is worse than a failed read, because nothing surfaces it.
func TestGatewayDoesNotEditAStoredObjectThatHappensToBeXML(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	// What a guest stored, and what S3 hands back verbatim.
	const stored = `<config><Key>orgs/my-own-data</Key><Prefix>keep me</Prefix></config>`
	fp.respond = func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(200)
		_, _ = io.WriteString(w, stored)
	}
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")

	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, signCellS3(t, id, "GET", "/bkt/workers/w/my-config.xml", time.Now().UTC(), nil))

	if got := rec.Body.String(); got != stored {
		t.Fatalf("the gateway edited a stored object:\n stored: %s\n  guest: %s", stored, got)
	}
}

// The prefix fence stops one org READING another's data. Admission is supposed
// to stop one org EXHAUSTING the gateway for another — the comment above
// admitCellS3 says so in as many words.
//
// It does not. There are two scopes, per-sandbox (128) and per-host (256), and
// nothing in between. Two sandboxes reach the host ceiling exactly, and nothing
// requires those two sandboxes to belong to different orgs. One tenant with two
// cells takes the whole gateway, and every OTHER tenant on the host is refused
// on every storage request — which for a cell means its LTX replication stalls,
// so the cost of one org's hot loop is another org's DURABILITY.
//
// "At which point the host genuinely is saturated and refusing more is the
// right answer" is true of the host and false of the tenant: the host is
// saturated BY ONE ORG, and the tenant being refused did nothing.
func TestOneOrgCannotTakeTheWholeGatewayFromEveryoneElse(t *testing.T) {
	resetCellS3(t)

	// One org, two cells — the smallest ensemble the peer allowlist authorises,
	// so this is an ordinary deployment and not a contrived one.
	var releases []func()
	t.Cleanup(func() {
		for _, r := range releases {
			r()
		}
	})
	greedy := []string{"sbx_greedy_a", "sbx_greedy_b"}
	admitted := 0
	for i := 0; i < cellS3MaxInFlightPerHost*2; i++ {
		rel, _ := admitCellS3(greedy[i%len(greedy)], "org_greedy")
		if rel == nil {
			break
		}
		releases = append(releases, rel)
		admitted++
	}

	// Now an untouched neighbour asks for ONE slot.
	rel, why := admitCellS3("sbx_victim", "org_victim")
	if rel != nil {
		releases = append(releases, rel)
		return // fine — a neighbour can still get in
	}
	t.Fatalf("one org took %d of %d host slots across %d cells, and a different org "+
		"was then refused its very first request (limit=%q). Its replication stalls "+
		"because a neighbour is busy.",
		admitted, cellS3MaxInFlightPerHost, len(greedy), why)
}

// The per-org cap stops ONE org taking the gateway. Two busy orgs together
// reached the host ceiling anyway (160 + 96 = 256), and a third org was refused
// its first request: its replication stalls because two neighbours are busy.
func TestTwoOrgsCannotTakeTheWholeGatewayFromAThird(t *testing.T) {
	resetCellS3(t)
	var releases []func()
	t.Cleanup(func() {
		for _, r := range releases {
			r()
		}
	})
	fill := func(org string, cells ...string) int {
		n := 0
		for i := 0; i < cellS3MaxInFlightPerHost*2; i++ {
			rel, _ := admitCellS3(cells[i%len(cells)], org)
			if rel == nil {
				break
			}
			releases = append(releases, rel)
			n++
		}
		return n
	}
	a := fill("org_busy_a", "sbx_a1", "sbx_a2")
	b := fill("org_busy_b", "sbx_b1", "sbx_b2")
	if a < cellS3MaxInFlightPerOrg-1 {
		t.Fatalf("one busy org alone should still reach its cap: got %d of %d", a, cellS3MaxInFlightPerOrg)
	}
	rel, why := admitCellS3("sbx_c", "org_newcomer")
	if rel == nil {
		t.Fatalf("two orgs held %d + %d of %d slots and a third org was refused its first request (limit=%q)",
			a, b, cellS3MaxInFlightPerHost, why)
	}
	releases = append(releases, rel)
}

// celld-boot.sh derives its node id from the GUEST ADDRESS, and says doing so
// makes fleet-wide uniqueness "automatic". It does not.
//
// allocIP draws from a per-agent, in-process pool over 10.42.0.0/16, and
// ipOffset defaults to 0, so EVERY host starts at 10.42.1.1 and allocates the
// same addresses in the same order. The first cell on host A and the first cell
// on host B both come up as 10.42.1.1 and both derive node id "10-42-1-1-0".
//
// Guest addresses are unique per HOST. The celld fleet registry is per ORG, in
// the shared bucket prefix, and spans every host. So two cells of one org placed
// on two hosts — the ordinary result of the scheduler doing its job — register
// the same node id in the same fleet.
//
// The boot script names the consequence itself: nodes with a colliding id evict
// each other as gray followers, fleet acks collapse to bucket acks, and every
// durable write goes from ~4 ms to ~165 ms with only a WARN in the log. That is
// the 36x regression the comment above it exists to prevent.
//
// The fix is to prefix from something the CONTROL PLANE guarantees unique: the
// sandbox id.
func TestNodePrefixIsUniqueAcrossHostsNotJustWithinOne(t *testing.T) {
	resetCellS3(t)
	cfg := cellS3Config{Bucket: "bkt", Region: cellS3TestRegion, Endpoint: "http://x", AccessKey: "a", SecretKey: "b"}

	// Two sandboxes, same org, on two DIFFERENT hosts — and therefore, because
	// each host's allocator starts from the same place, the same guest address.
	const sharedGuestIP = "10.42.1.1"
	a := mustMintCellS3(t, "sbx_on_host_A", "org_1", sharedGuestIP)
	envA := cellS3GuestEnv(a, cfg)

	resetCellS3(t)
	b := mustMintCellS3(t, "sbx_on_host_B", "org_1", sharedGuestIP)
	envB := cellS3GuestEnv(b, cfg)

	pa, oka := envA["CELLD_NODE_PREFIX"]
	pb := envB["CELLD_NODE_PREFIX"]
	if !oka || pa == "" {
		t.Fatalf("the guest env carries nothing sandbox-unique, so celld-boot.sh falls back to the "+
			"guest address (%s). Two cells of one org on two hosts both become node \"10-42-1-1-0\" "+
			"and evict each other. env=%v", sharedGuestIP, envA)
	}
	if pa == pb {
		t.Fatalf("two sandboxes on different hosts got the same node prefix %q — they will collide in "+
			"their org's fleet registry", pa)
	}
}

// The prefix becomes a celld node id and lands in bucket keys and log lines, so
// it must not carry anything that needs escaping.
func TestNodePrefixIsSafeAsANodeId(t *testing.T) {
	for _, sid := range []string{
		"sbx_01JABCDEF", "sbx-with-dash", "sbx.with.dot", "sbx/with/slash",
		"sbx with space", "SBX_UPPER_123", "", "sbx_" + strings.Repeat("x", 300),
	} {
		got := cellNodePrefix(sid)
		if got == "" {
			t.Fatalf("%q produced an empty prefix; celld would fall back to the guest address", sid)
		}
		if len(got) > 64 {
			t.Fatalf("%q produced a %d-char prefix", sid, len(got))
		}
		for _, r := range got {
			ok := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-'
			if !ok {
				t.Fatalf("%q produced %q, which contains %q — a node id ends up in bucket keys and log lines", sid, got, r)
			}
		}
	}
}

// A query parameter the guest chooses must not turn its own object into
// "protocol XML" for the gateway to buffer and rewrite. S3 ignores `list-type`
// on an object GET and answers with the object; the gateway read the parameter
// and rewrote whatever came back, token by token, up to 8 MiB a request: a
// guest-stored document of nested elements cost the host agent seconds of CPU
// and over a gigabyte of allocation per ~600-byte request (2026-11-18 review).
func TestAnObjectGetWithListTypeIsTheObjectNotAListing(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	stored := `<ListBucketResult><Contents><Key>orgs/not-a-key</Key></Contents></ListBucketResult>` + strings.Repeat("<a>", 4096)
	fp.respond = func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(200)
		_, _ = io.WriteString(w, stored)
	}
	g := newTestCellGateway(t, fp)
	id := mustMintCellS3(t, "sbx_A", "org_1", "10.42.0.5")
	for _, q := range []string{"?list-type=2", "?list-type=2&max-keys=5"} {
		rec := httptest.NewRecorder()
		g.ServeHTTP(rec, signCellS3(t, id, "GET", "/bkt/workers/w/listing.xml"+q, time.Now().UTC(), nil))
		if rec.Code != 200 || rec.Body.String() != stored {
			t.Fatalf("GET object%s: HTTP %d, %d bytes; want the stored object back verbatim (%d bytes), not a rewritten listing",
				q, rec.Code, rec.Body.Len(), len(stored))
		}
	}
	// What is protocol stays protocol: ListParts, and the bucket-level listing.
	for _, tc := range []struct{ method, path string }{
		{"GET", "/bkt/workers/w/big.bin?uploadId=u1"},
		{"GET", "/bkt?list-type=2&prefix=workers/w/"},
		{"POST", "/bkt/workers/w/big.bin?uploads"},
	} {
		r := signCellS3(t, id, tc.method, tc.path, time.Now().UTC(), nil)
		resp := &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"application/xml"}}}
		if !isCellS3XMLKeyResponse(r, resp) {
			t.Fatalf("%s %s is protocol XML and must be translated", tc.method, tc.path)
		}
	}
}

// Only an address a cell holds gets a connection the HTTP server serves, and at
// most cellS3MaxConnsPerSource of them. A microVM on the host reaches port
// 18051 (the guest-input chain admits every guest), and each keep-alive it held
// cost the agent a goroutine with no cap: enough guests exhausted the agent's
// file descriptors (2026-11-18 review).
func TestGatewayListenerServesOnlyCellAddressesAndCapsEach(t *testing.T) {
	resetCellS3(t)
	orig := cellS3MaxConnsPerSource
	cellS3MaxConnsPerSource = 2
	defer func() { cellS3MaxConnsPerSource = orig }()
	raw, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ln := newCellS3SourceListener(raw)
	defer ln.Close()
	accepted := make(chan net.Conn, 16)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			accepted <- c
		}
	}()
	dial := func() net.Conn {
		c, err := net.Dial("tcp4", raw.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	closedByServer := func(c net.Conn) bool {
		_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, err := c.Read(make([]byte, 1))
		return err == io.EOF || (err != nil && !os.IsTimeout(err))
	}

	// No cell holds 127.0.0.1: refused before the server sees it.
	stranger := dial()
	defer stranger.Close()
	if !closedByServer(stranger) {
		t.Fatal("a connection from an address no cell holds was kept open")
	}
	select {
	case <-accepted:
		t.Fatal("a connection from an address no cell holds reached the HTTP server")
	default:
	}

	// A cell holds it: served, up to the cap.
	mustMintCellS3(t, "sbx_cell", "org_1", "127.0.0.1")
	a, b := dial(), dial()
	defer a.Close()
	defer b.Close()
	var served []net.Conn
	for i := 0; i < 2; i++ {
		select {
		case c := <-accepted:
			served = append(served, c)
		case <-time.After(2 * time.Second):
			t.Fatalf("the cell's connection %d was not served", i+1)
		}
	}
	over := dial()
	defer over.Close()
	if !closedByServer(over) {
		t.Fatal("a third connection from one address was kept open past the cap of 2")
	}
	// Closing one frees its place.
	_ = served[0].Close()
	again := dial()
	defer again.Close()
	select {
	case c := <-accepted:
		_ = c.Close()
	case <-time.After(2 * time.Second):
		t.Fatal("a closed connection did not give its place back")
	}
	_ = served[1].Close()
}

// A guest that stops reading a response (a zero TCP window) must not keep its
// admission slot: the server has no WriteTimeout, the slot is released only
// when the handler returns, and three orgs doing this held every slot of the
// host (2026-11-18 review). A write that makes no progress for cellS3WriteStall
// ends the request.
func TestGatewayReleasesTheSlotOfAGuestThatStopsReading(t *testing.T) {
	resetCellS3(t)
	fp := newFakeProvider(t)
	big := bytes.Repeat([]byte("x"), 64<<20)
	fp.respond = func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Length", strconv.Itoa(len(big)))
		w.WriteHeader(200)
		_, _ = w.Write(big)
	}
	g := newTestCellGateway(t, fp)
	srv := httptest.NewServer(g)
	defer srv.Close()
	orig := cellS3WriteStall
	cellS3WriteStall = 300 * time.Millisecond
	defer func() { cellS3WriteStall = orig }()

	id := mustMintCellS3(t, "sbx_A", "org_1", "127.0.0.1")
	req := signCellS3(t, id, "GET", "/bkt/workers/w/big.bin", time.Now().UTC(), nil)
	c, err := net.Dial("tcp4", strings.TrimPrefix(srv.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if tc, ok := c.(*net.TCPConn); ok {
		_ = tc.SetReadBuffer(4096) // fill the window fast
	}
	if err := req.Write(c); err != nil {
		t.Fatal(err)
	}
	// Never read. The slot must come back on its own.
	deadline := time.Now().Add(10 * time.Second)
	sawHeld := false
	for time.Now().Before(deadline) {
		cellS3AdmitMu.Lock()
		n := cellS3TotalFlight
		cellS3AdmitMu.Unlock()
		if n > 0 {
			sawHeld = true
		}
		if sawHeld && n == 0 {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("a guest that stopped reading still holds its admission slot after 10 s (held seen: %v)", sawHeld)
}
