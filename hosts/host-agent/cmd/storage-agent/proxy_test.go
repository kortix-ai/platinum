package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/minio/minio-go/v7/pkg/signer"
)

// Every verb that is not a read must reach the provider unchanged and leave
// nothing behind. This is the ADR-002 invariant in test form: the node is not
// allowed to become a write path, not even a buffering one.
func TestNonReadVerbsPassThroughVerbatimAndWriteNothingLocally(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(7)
	before := r.localFileCount()

	for _, method := range []string{http.MethodPut, http.MethodPost, http.MethodDelete, http.MethodPatch, "OPTIONS"} {
		payload := []byte("payload for " + method)
		resp := r.do(method, "/bucket/object-"+strings.ToLower(method), payload)
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()

		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("%s: status %d, want the upstream's 201", method, resp.StatusCode)
		}
		if got := resp.Header.Get("X-Upstream-Answered"); got != method {
			t.Fatalf("%s: X-Upstream-Answered=%q, want the upstream's own header verbatim", method, got)
		}
		if got := resp.Header.Get("ETag"); got != `"upstream-mutation"` {
			t.Fatalf("%s: ETag=%q, want the upstream's verbatim", method, got)
		}
		if string(body) != "upstream says "+method {
			t.Fatalf("%s: body %q is not the upstream's verbatim", method, body)
		}
		if after := r.localFileCount(); after != before {
			t.Fatalf("%s wrote %d local files; a write must never touch this node's disk", method, after-before)
		}
	}

	// And the provider saw every one of them, with its body intact.
	r.upstream.mu.Lock()
	defer r.upstream.mu.Unlock()
	if len(r.upstream.bodies) != 5 {
		t.Fatalf("upstream saw %d requests, want 5", len(r.upstream.bodies))
	}
	for i, method := range []string{"PUT", "POST", "DELETE", "PATCH", "OPTIONS"} {
		if r.upstream.bodies[i] != "payload for "+method {
			t.Fatalf("upstream received %q for %s, want the caller's bytes unchanged", r.upstream.bodies[i], method)
		}
	}
}

// The acknowledgement test. Nothing in this process may answer a write before
// the provider has. The upstream is held open; if any status line reaches the
// client while it is held, the node has acknowledged something the provider has
// not accepted.
func TestNoWriteIsAcknowledgedBeforeUpstreamAnswers(t *testing.T) {
	r := newRig(t)
	release := make(chan struct{})
	arrived := make(chan struct{})
	r.upstream.mu.Lock()
	r.upstream.handler = func(w http.ResponseWriter, req *http.Request) bool {
		if req.Method != http.MethodPut {
			return false
		}
		close(arrived)
		<-release
		w.Header().Set("X-Upstream-Answered", "PUT")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "durable")
		return true
	}
	r.upstream.mu.Unlock()

	type result struct {
		status int
		body   string
	}
	done := make(chan result, 1)
	go func() {
		resp := r.do(http.MethodPut, "/bucket/slow-object", []byte("bytes that must reach s3"))
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		done <- result{resp.StatusCode, string(body)}
	}()

	select {
	case <-arrived:
	case <-time.After(5 * time.Second):
		t.Fatal("upstream never saw the write")
	}
	select {
	case got := <-done:
		t.Fatalf("the node answered %d %q while the provider was still holding the write", got.status, got.body)
	case <-time.After(250 * time.Millisecond):
	}
	close(release)
	got := <-done
	if got.status != http.StatusOK || got.body != "durable" {
		t.Fatalf("after the provider answered the client got %d %q, want 200 \"durable\"", got.status, got.body)
	}
}

func TestGetMissThenHitServesFromCache(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	want := bytes.Repeat([]byte("chunk"), 200)
	r.upstream.put("/juicefs/chunks/0/0/1_0_1024", want)

	status, body, header := r.get("/juicefs/chunks/0/0/1_0_1024")
	if status != http.StatusOK || !bytes.Equal(body, want) {
		t.Fatalf("miss returned %d and %d bytes, want 200 and %d", status, len(body), len(want))
	}
	if header.Get("X-Platinum-Storage-Cache") == "hit" {
		t.Fatal("the first read was reported as a cache hit")
	}
	if got := r.upstream.gets.Load(); got != 1 {
		t.Fatalf("upstream saw %d reads for the miss, want 1", got)
	}
	// The body reached this client before the handler published the entry;
	// read again only once it is actually there.
	r.waitAdmitted(1)

	status, body, header = r.get("/juicefs/chunks/0/0/1_0_1024")
	if status != http.StatusOK || !bytes.Equal(body, want) {
		t.Fatalf("hit returned %d and %d bytes, want 200 and %d", status, len(body), len(want))
	}
	if header.Get("X-Platinum-Storage-Cache") != "hit" {
		t.Fatal("the second read was not served from cache")
	}
	if got := r.upstream.gets.Load(); got != 1 {
		t.Fatalf("upstream saw %d reads after the hit, want it untouched at 1", got)
	}
	if r.proxy.metrics.hits.Load() != 1 || r.proxy.metrics.misses.Load() != 1 {
		t.Fatalf("hits=%d misses=%d, want 1 and 1", r.proxy.metrics.hits.Load(), r.proxy.metrics.misses.Load())
	}
}

func TestHeadIsServedFromCacheWithoutABody(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	want := []byte("headable")
	etag := r.upstream.put(chunkKey("head-me"), want)
	r.get(chunkKey("head-me"))

	resp := r.do(http.MethodHead, chunkKey("head-me"), nil)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("HEAD status %d, want 200", resp.StatusCode)
	}
	if resp.Header.Get("ETag") != `"`+etag+`"` {
		t.Fatalf("HEAD ETag %q, want %q", resp.Header.Get("ETag"), etag)
	}
	if resp.ContentLength != int64(len(want)) {
		t.Fatalf("HEAD Content-Length %d, want %d", resp.ContentLength, len(want))
	}
}

// An entry is only ever served for the ETag it was confirmed at. When the
// object changes under the same key, the revalidation that follows a stale
// confirmation must return the NEW bytes — the old body may never be produced.
func TestStaleEntryWithAChangedETagIsNeverServed(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	old := []byte("the body before the change")
	r.upstream.put(chunkKey("mutable"), old)
	if _, body, _ := r.get(chunkKey("mutable")); !bytes.Equal(body, old) {
		t.Fatalf("seed read returned %q", body)
	}

	updated := []byte("the body after the change")
	r.upstream.put(chunkKey("mutable"), updated)
	// Push the confirmation past the revalidation window.
	r.cfg.revalidateTTL = 1
	r.advance(2 * time.Hour)

	status, body, header := r.get(chunkKey("mutable"))
	if status != http.StatusOK {
		t.Fatalf("status %d, want 200", status)
	}
	if bytes.Equal(body, old) {
		t.Fatal("the node served the pre-change body after the object changed")
	}
	if !bytes.Equal(body, updated) {
		t.Fatalf("body %q, want the post-change bytes", body)
	}
	if header.Get("X-Platinum-Storage-Cache") == "hit" {
		t.Fatal("a body whose ETag was never confirmed was reported as a hit")
	}
	if r.proxy.metrics.revalidations.Load() != 1 {
		t.Fatalf("revalidations=%d, want 1", r.proxy.metrics.revalidations.Load())
	}
}

// A 304 restarts the clock without moving a byte.
func TestRevalidationConfirmsWithoutRefetchingTheBody(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	want := []byte("unchanged bytes")
	r.upstream.put(chunkKey("steady"), want)
	r.get(chunkKey("steady"))
	r.waitAdmitted(1)

	r.cfg.revalidateTTL = 1
	r.advance(time.Hour)
	status, body, header := r.get(chunkKey("steady"))
	if status != http.StatusOK || !bytes.Equal(body, want) {
		t.Fatalf("revalidated read returned %d %q", status, body)
	}
	if header.Get("X-Platinum-Storage-Cache") != "hit" {
		t.Fatal("a 304 revalidation did not serve the confirmed local body")
	}
}

// THE restore test. A metadata restore regresses the slice counter, so the same
// key can come back holding different bytes UNDER THE SAME ETag. A cache keyed
// by (key, ETag) alone would serve the pre-restore body forever. The generation
// is what makes that impossible.
func TestGenerationBumpPreventsAStaleBodyFromEverBeingServed(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	before := []byte("pre-restore bytes")
	r.upstream.putWithETag(chunkKey("restored"), before, "identical-etag")
	if _, body, _ := r.get(chunkKey("restored")); !bytes.Equal(body, before) {
		t.Fatalf("seed read returned %q", body)
	}
	if r.store.Stats().Entries != 1 {
		t.Fatal("the seed read was not cached, so this test would prove nothing")
	}
	generationOneDir := filepath.Join(r.cfg.root, "g1")
	if _, err := os.Stat(generationOneDir); err != nil {
		t.Fatalf("generation 1 directory is missing: %v", err)
	}

	// The restore: same key, same ETag, different bytes.
	after := []byte("post-restore bytes!")
	r.upstream.putWithETag(chunkKey("restored"), after, "identical-etag")

	// Without the bump the node would still be inside its TTL and would serve
	// `before`. Prove that first, so the bump is doing the work.
	if _, body, _ := r.get(chunkKey("restored")); !bytes.Equal(body, before) {
		t.Fatalf("expected the pre-bump read to still be the cached body, got %q", body)
	}

	r.store.SetGeneration(2)

	status, body, header := r.get(chunkKey("restored"))
	if status != http.StatusOK {
		t.Fatalf("status %d, want 200", status)
	}
	if bytes.Equal(body, before) {
		t.Fatal("a generation bump did not stop the pre-restore body from being served")
	}
	if !bytes.Equal(body, after) {
		t.Fatalf("body %q, want the post-restore bytes", body)
	}
	if header.Get("X-Platinum-Storage-Cache") == "hit" {
		t.Fatal("the first read of a new generation was reported as a hit")
	}
	if _, err := os.Stat(generationOneDir); !os.IsNotExist(err) {
		t.Fatalf("the retired generation's bytes are still on disk: %v", err)
	}
}

// Fail-open, case 1: the cached body is gone or corrupt underneath us.
func TestCacheCorruptionDegradesToPassThrough(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(3)
	want := []byte("intact upstream bytes")
	r.upstream.put(chunkKey("corruptible"), want)
	r.get(chunkKey("corruptible"))

	// Truncate every cached body to simulate a half-written or damaged file.
	corrupted := 0
	_ = filepath.WalkDir(filepath.Join(r.cfg.root, "g3"), func(path string, d os.DirEntry, err error) error {
		if err == nil && d != nil && !d.IsDir() && strings.HasSuffix(path, ".bin") {
			_ = os.WriteFile(path, []byte("x"), 0o600)
			corrupted++
		}
		return nil
	})
	if corrupted == 0 {
		t.Fatal("nothing was cached, so this test would prove nothing")
	}

	status, body, _ := r.get(chunkKey("corruptible"))
	if status != http.StatusOK {
		t.Fatalf("a corrupt cache produced status %d; it must degrade to the provider, never to an error", status)
	}
	if !bytes.Equal(body, want) {
		t.Fatalf("body %q, want the provider's bytes", body)
	}
}

// Fail-open, case 2: the disk is full. Caching stops; reading does not.
func TestDiskFullDisablesCachingButNotServing(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(4)
	want := []byte("still readable with a full disk")
	r.upstream.put(chunkKey("full-disk"), want)

	r.free.Store(1024) // far below cfg.minFreeBytes
	r.store.refreshFilesystem()
	if r.store.AdmissionDisabledReason() == "" {
		t.Fatal("crossing the free-space floor did not disable admission")
	}

	for i := 0; i < 2; i++ {
		status, body, _ := r.get(chunkKey("full-disk"))
		if status != http.StatusOK || !bytes.Equal(body, want) {
			t.Fatalf("read %d returned %d %q with a full disk", i, status, body)
		}
	}
	if r.store.Stats().Entries != 0 {
		t.Fatal("the node admitted an entry while below the free-space floor")
	}
	if r.proxy.metrics.admitRefused.Load() == 0 {
		t.Fatal("the refused admission was not counted")
	}

	// And it recovers by itself once there is room again.
	r.free.Store(1 << 30)
	r.store.refreshFilesystem()
	if reason := r.store.AdmissionDisabledReason(); reason != "" {
		t.Fatalf("admission stayed off after the floor cleared: %s", reason)
	}
	r.get(chunkKey("full-disk"))
	if r.store.Stats().Entries != 1 {
		t.Fatal("the node did not resume caching after the floor cleared")
	}
}

// Fail-open, case 3: the cache root is unwritable (EROFS, a lost mount, a
// permissions change). Reads keep working and nothing is indexed.
func TestUnwritableCacheRootDegradesToPassThrough(t *testing.T) {
	// Root bypasses the permission bits entirely, so a 0500 directory is still
	// writable for it and this test would assert the opposite of what it means.
	// The agent never runs as root (the unit sets User=platinum-storage with an
	// empty CapabilityBoundingSet), so skipping here loses no coverage of the
	// real deployment — it only stops a containerised run from reporting a
	// failure the product does not have.
	if os.Geteuid() == 0 {
		t.Skip("permission bits do not constrain root; the agent never runs as root")
	}
	r := newRig(t)
	r.store.SetGeneration(5)
	want := []byte("readable from a read-only cache root")
	r.upstream.put(chunkKey("readonly"), want)

	generationDir := filepath.Join(r.cfg.root, "g5")
	if err := os.MkdirAll(generationDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(generationDir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(generationDir, 0o700) })

	status, body, _ := r.get(chunkKey("readonly"))
	if status != http.StatusOK || !bytes.Equal(body, want) {
		t.Fatalf("an unwritable cache root produced %d %q", status, body)
	}
	if r.store.Stats().Entries != 0 {
		t.Fatal("an entry was indexed although it could not be written")
	}
}

// Fail-open, case 4: nobody has told this node which generation it serves.
func TestUnknownGenerationBypassesTheCacheEntirely(t *testing.T) {
	r := newRig(t)
	want := []byte("proxied without a generation")
	r.upstream.put(chunkKey("no-generation"), want)

	for i := 0; i < 3; i++ {
		status, body, header := r.get(chunkKey("no-generation"))
		if status != http.StatusOK || !bytes.Equal(body, want) {
			t.Fatalf("read %d returned %d %q", i, status, body)
		}
		if header.Get("X-Platinum-Storage-Cache") == "hit" {
			t.Fatal("a body was served from cache while the generation was unknown")
		}
	}
	if got := r.upstream.gets.Load(); got != 3 {
		t.Fatalf("upstream saw %d reads, want all 3 proxied", got)
	}
	if r.store.Stats().Entries != 0 || r.localFileCount() != 0 {
		t.Fatal("something was cached while the generation was unknown")
	}
	if r.proxy.metrics.bypass.Load() != 3 {
		t.Fatalf("bypass=%d, want 3", r.proxy.metrics.bypass.Load())
	}
}

// A bucket-level or multipart request carries a query string and is never an
// object read. It is forwarded untouched.
func TestQueryRequestsAreForwardedNotCached(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(6)
	status, _, _ := r.get("/bucket?list-type=2&prefix=juicefs%2F")
	if status != http.StatusNotFound && status != http.StatusOK {
		t.Fatalf("unexpected status %d", status)
	}
	if r.store.Stats().Entries != 0 {
		t.Fatal("a listing was cached")
	}
	if r.proxy.metrics.bypass.Load() == 0 {
		t.Fatal("a listing was not counted as a bypass")
	}
}

// Authentication is the one thing that fails closed. Fail-open is about this
// node's storage, not about who may reach the provider through it.
func TestUnsignedRequestIsRefusedAndNeverReachesUpstream(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	r.upstream.put("/bucket/private", []byte("secret"))

	resp, err := http.Get(r.server.URL + "/bucket/private")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("status %d, want 403", resp.StatusCode)
	}
	if r.upstream.gets.Load() != 0 {
		t.Fatal("an unsigned request reached the provider")
	}
}

// A signature made with the PROVIDER credential must not authenticate here.
// The caller's identity and the provider's identity are different keys on
// purpose: a caller that somehow learned the provider secret still has no
// standing at this socket, and a caller that has the local one cannot present
// it to Scaleway.
func TestUpstreamCredentialIsNotAcceptedFromACaller(t *testing.T) {
	r := newRig(t)
	req, _ := http.NewRequest(http.MethodGet, r.server.URL+"/bucket/anything", nil)
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	signed := signer.SignV4(*req, r.cfg.upstream.AccessKey, r.cfg.upstream.SecretKey, "", r.cfg.upstreamRegion)
	resp, err := http.DefaultClient.Do(signed)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("status %d, want 403 for a request signed with the provider credential", resp.StatusCode)
	}
	if r.upstream.gets.Load() != 0 {
		t.Fatal("a request signed with the provider credential reached the provider")
	}
}

func TestRangeReadIsServedFromAFullCachedObject(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	want := []byte("0123456789abcdef")
	r.upstream.put(chunkKey("ranged"), want)
	r.get(chunkKey("ranged"))

	req, _ := http.NewRequest(http.MethodGet, r.server.URL+chunkKey("ranged"), nil)
	req.Header.Set("Range", "bytes=4-7")
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	signed := signer.SignV4(*req, r.cfg.local.AccessKey, r.cfg.local.SecretKey, "", r.cfg.upstreamRegion)
	resp, err := http.DefaultClient.Do(signed)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusPartialContent {
		t.Fatalf("status %d, want 206", resp.StatusCode)
	}
	if string(body) != "4567" {
		t.Fatalf("range body %q, want \"4567\"", body)
	}
	if got := resp.Header.Get("Content-Range"); got != "bytes 4-7/16" {
		t.Fatalf("Content-Range %q", got)
	}
}

func TestDrainStopsAdmissionAndReportsUnready(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	r.upstream.put(chunkKey("draining"), []byte("still served while draining"))
	r.proxy.SetDraining(true)
	r.store.DisableAdmission("node is draining")

	status, body, _ := r.get(chunkKey("draining"))
	if status != http.StatusOK || string(body) != "still served while draining" {
		t.Fatalf("a draining node stopped answering: %d %q", status, body)
	}
	if r.store.Stats().Entries != 0 {
		t.Fatal("a draining node admitted a new entry")
	}
	admin := adminHandler(r.proxy, r.store)
	rec := httptest.NewRecorder()
	admin.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("/readyz returned %d while draining, want 503", rec.Code)
	}
	rec = httptest.NewRecorder()
	admin.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("/healthz returned %d while draining, want 200", rec.Code)
	}
}

// ── P1: a successful overwrite must never be followed by a stale read ───────
//
// Reproduction of the reported defect: cache a body, PUT a new one through the
// same node, read it back. Before the fix the read was answered from the
// cached entry for the whole revalidate TTL (300 s) and returned the OLD bytes
// with a 200 — a caller reading back its own write got the version it had just
// replaced.
func TestSuccessfulOverwriteInvalidatesTheCachedBody(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("overwritten")
	r.upstream.put(key, []byte("good"))

	if _, body, _ := r.get(key); string(body) != "good" {
		t.Fatalf("seed read returned %q", body)
	}
	r.waitAdmitted(1)
	if r.store.Stats().Entries != 1 {
		t.Fatal("the seed read was not cached, so this test would prove nothing")
	}

	resp := r.do(http.MethodPut, key, []byte("new!"))
	resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		t.Fatalf("the overwrite was not accepted upstream: %d", resp.StatusCode)
	}
	if r.store.Stats().Entries != 0 {
		t.Fatal("a successful overwrite left the pre-write body in the cache")
	}

	status, body, header := r.get(key)
	if status != http.StatusOK || string(body) != "new!" {
		t.Fatalf("a read after a successful overwrite returned %d %q, want the new bytes", status, body)
	}
	if header.Get("X-Platinum-Storage-Cache") == "hit" {
		t.Fatal("the pre-write body was served from cache after the overwrite")
	}
}

// The same rule for DELETE: a key the provider has removed must not keep
// answering out of this node's disk.
func TestSuccessfulDeleteInvalidatesTheCachedBody(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("deleted")
	r.upstream.put(key, []byte("present"))
	r.get(key)
	r.waitAdmitted(1)
	if r.store.Stats().Entries != 1 {
		t.Fatal("the seed read was not cached, so this test would prove nothing")
	}
	resp := r.do(http.MethodDelete, key, nil)
	resp.Body.Close()
	if r.store.Stats().Entries != 0 {
		t.Fatal("a successful DELETE left the body in the cache")
	}
}

// A mutation the provider REFUSED changed nothing upstream, so it must not
// evict a good entry — otherwise any caller that can reach this port has a free
// cache-miss channel.
func TestARefusedMutationDoesNotInvalidate(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("refused-mutation")
	r.upstream.put(key, []byte("kept"))
	r.get(key)
	r.waitAdmitted(1)
	if r.store.Stats().Entries != 1 {
		t.Fatal("the seed read was not cached, so this test would prove nothing")
	}
	r.upstream.failNextWrite()
	resp := r.do(http.MethodPut, key, []byte("rejected"))
	resp.Body.Close()
	if resp.StatusCode < 400 {
		t.Fatalf("the fake upstream accepted a write it was told to refuse: %d", resp.StatusCode)
	}
	if r.store.Stats().Entries != 1 {
		t.Fatal("a REFUSED mutation dropped a valid cache entry")
	}
}

// The load-bearing half of the same fix: only write-once keys are admitted at
// all, so "the bytes behind this key changed" is not an event that can happen
// to a cached object — including when the change lands at the provider
// directly, where no invalidation hook could ever fire.
func TestOnlyImmutableChunkKeysAreAdmitted(t *testing.T) {
	cacheable := []string{
		"/juicefs/chunks/0/0/1_0_1024",
		"/bucket/platinum-dev-juicefs/chunks/12/12345/12345678_3_4194304",
		"/bucket/prod/chunks/ab/abcdef0123456789012345678901234567890123456789012345678901234567",
	}
	for _, key := range cacheable {
		if !cacheableObjectKey(key) {
			t.Errorf("%s is an immutable object and was refused", key)
		}
	}
	uncacheable := []string{
		"/bucket/object",                    // an ordinary mutable key
		"/bucket/juicefs/meta/dump.json",    // metadata, rewritten in place
		"/bucket/chunks",                    // the prefix itself
		"/bucket/chunks/not-a-block",        // under chunks/, wrong leaf shape
		"/bucket/chunks/0/0/1_0",            // a truncated block name
		"/bucket/chunks/0/0/1_0_1024/extra", // a deeper key that merely passes through chunks/
		"/bucket/chunks/ab/ABCDEF0123456789012345678901234567890123456789012345678901234567", // not lowercase hex
		"/bucket/chunks/ab/cdef0123456789012345678901234567890123456789012345678901234567ab", // shard does not match the sha
		"/backups/chunks-trash/ab/abcdef0123456789012345678901234567890123456789012345678901234567",
		"/",
		"",
	}
	for _, key := range uncacheable {
		if cacheableObjectKey(key) {
			t.Errorf("%q is not a provably immutable object and was admitted", key)
		}
	}
}

func TestAMutableKeyIsProxiedAndNeverCached(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	want := []byte("mutable content")
	r.upstream.put("/bucket/juicefs/meta/dump.json", want)

	for i := 0; i < 3; i++ {
		status, body, header := r.get("/bucket/juicefs/meta/dump.json")
		if status != http.StatusOK || !bytes.Equal(body, want) {
			t.Fatalf("read %d returned %d %q", i, status, body)
		}
		if header.Get("X-Platinum-Storage-Cache") == "hit" {
			t.Fatal("a mutable key was served from cache")
		}
	}
	if r.upstream.gets.Load() != 3 {
		t.Fatalf("upstream saw %d reads, want all 3 proxied", r.upstream.gets.Load())
	}
	if r.store.Stats().Entries != 0 || r.localFileCount() != 0 {
		t.Fatal("a mutable key was written to the cache")
	}
	if r.proxy.metrics.notImmutable.Load() != 3 {
		t.Fatalf("not_immutable=%d, want 3", r.proxy.metrics.notImmutable.Load())
	}
}

// ── P3: same-length corruption must never be served ─────────────────────────
//
// Reproduction of the reported defect: overwrite a cached body with different
// bytes of the SAME length. The entry hash is an identity over
// (generation, key, ETag) and the only stored check was the file length, so
// both matched and the corrupt body was returned with a 200.
func TestSameLengthCorruptionIsDiscardedNotServed(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("same-length-corruption")
	r.upstream.put(key, []byte("good"))
	if _, body, _ := r.get(key); string(body) != "good" {
		t.Fatalf("seed read returned %q", body)
	}
	r.waitAdmitted(1)
	entries := r.cachedBodies()
	if len(entries) != 1 {
		t.Fatalf("expected exactly one cached body, found %d", len(entries))
	}
	if err := os.WriteFile(entries[0], []byte("evil"), 0o600); err != nil {
		t.Fatal(err)
	}

	status, body, header := r.get(key)
	if status != http.StatusOK {
		t.Fatalf("status %d after corruption, want a transparent refetch", status)
	}
	if string(body) == "evil" {
		t.Fatal("a corrupt cached body was served to a client")
	}
	if string(body) != "good" {
		t.Fatalf("body %q, want the provider's bytes", body)
	}
	if header.Get("X-Platinum-Storage-Cache") == "hit" {
		t.Fatal("the corrupt entry was reported as a cache hit")
	}
	if r.store.Stats().IntegrityFailures != 1 {
		t.Fatalf("integrity_failures=%d, want 1", r.store.Stats().IntegrityFailures)
	}
	if r.store.Stats().DiskHealthy {
		t.Fatal("a node that served corrupt bytes off its own disk still reports disk_healthy")
	}
}

// A range read is served out of the full cached object, so it has to be
// covered by the same verification — a corrupt body must not leak through the
// 206 path.
func TestSameLengthCorruptionIsNotServedThroughARangeRead(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("corrupt-range")
	r.upstream.put(key, []byte("0123456789abcdef"))
	r.get(key)
	r.waitAdmitted(1)
	entries := r.cachedBodies()
	if len(entries) != 1 {
		t.Fatalf("expected exactly one cached body, found %d", len(entries))
	}
	if err := os.WriteFile(entries[0], []byte("EVILEVILEVILEVIL"), 0o600); err != nil {
		t.Fatal(err)
	}
	req, _ := http.NewRequest(http.MethodGet, r.server.URL+key, nil)
	req.Header.Set("Range", "bytes=4-7")
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	signed := signer.SignV4(*req, r.cfg.local.AccessKey, r.cfg.local.SecretKey, "", r.cfg.upstreamRegion)
	resp, err := http.DefaultClient.Do(signed)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if bytes.Contains(body, []byte("EVIL")) {
		t.Fatalf("corrupt bytes were served through a range read: %q", body)
	}
}

// An entry written by an agent that recorded no content digest cannot be
// verified, so it is dropped at index time rather than trusted.
func TestADigestlessEntryIsNotAdoptedAcrossARestart(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("digestless")
	r.upstream.put(key, []byte("indexed"))
	r.get(key)
	r.waitAdmitted(1)
	metas := r.cachedMeta()
	if len(metas) != 1 {
		t.Fatalf("expected exactly one meta file, found %d", len(metas))
	}
	raw, err := os.ReadFile(metas[0])
	if err != nil {
		t.Fatal(err)
	}
	var entry map[string]any
	if err := json.Unmarshal(raw, &entry); err != nil {
		t.Fatal(err)
	}
	delete(entry, "digest")
	stripped, _ := json.Marshal(entry)
	if err := os.WriteFile(metas[0], stripped, 0o600); err != nil {
		t.Fatal(err)
	}
	// Re-index the same generation, as a restart does.
	r.store.SetGeneration(0)
	r.store.SetGeneration(1)
	if r.store.Stats().Entries != 0 {
		t.Fatal("an entry with no content digest was adopted at index time")
	}
}

// ── A Range is answered as a Range, or not by this node at all ──────────────
//
// The revalidation deliberately carries no Range, so when the ETag has moved
// the provider's answer is the WHOLE object. That response used to be copied
// straight to a client that had asked for four bytes: status 200, sixteen
// bytes, no Content-Range. JuiceFS's s3client.Get does not check 206 against
// 200, so it accepts the body and reads at the offset it asked for — which is
// silent corruption of a tenant's data, not a cache miss.
func TestARangeIsNeverAnsweredWithAFullBody200(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("range-after-etag-change")
	r.upstream.put(key, []byte("0123456789abcdef"))
	r.get(key)
	r.waitAdmitted(1)

	// The object moves under us and the entry goes stale.
	r.upstream.put(key, []byte("ABCDEFGHIJKLMNOP"))
	r.cfg.revalidateTTL = 1
	r.advance(time.Hour)

	req, _ := http.NewRequest(http.MethodGet, r.server.URL+key, nil)
	req.Header.Set("Range", "bytes=4-7")
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	signed := signer.SignV4(*req, r.cfg.local.AccessKey, r.cfg.local.SecretKey, "", r.cfg.upstreamRegion)
	resp, err := http.DefaultClient.Do(signed)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusPartialContent {
		t.Fatalf("status %d with %d bytes, want a 206 — a client that assumes 206 semantics reads the wrong offset", resp.StatusCode, len(body))
	}
	if string(body) != "EFGH" {
		t.Fatalf("range body %q, want \"EFGH\"", body)
	}
	if got := resp.Header.Get("Content-Range"); got != "bytes 4-7/16" {
		t.Fatalf("Content-Range %q", got)
	}
}

// A multi-range is a legitimate request shape this node does not reproduce. It
// must go to the provider WITH its Range, and it must not cost the entry.
func TestAMultiRangeIsProxiedAndKeepsTheEntry(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("multi-range")
	r.upstream.put(key, []byte("0123456789abcdef"))
	r.get(key)
	r.waitAdmitted(1)
	r.cfg.revalidateTTL = 1
	r.advance(time.Hour)

	before := len(r.cachedBodies())
	req, _ := http.NewRequest(http.MethodGet, r.server.URL+key, nil)
	req.Header.Set("Range", "bytes=0-1,4-5")
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	signed := signer.SignV4(*req, r.cfg.local.AccessKey, r.cfg.local.SecretKey, "", r.cfg.upstreamRegion)
	resp, err := http.DefaultClient.Do(signed)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if after := len(r.cachedBodies()); after < before {
		t.Fatalf("a multi-range evicted a just-revalidated body (%d -> %d)", before, after)
	}
}

// ── A caller must not be able to make this node lie to itself ──────────────
//
// The revalidation used to forward the caller's own conditional headers
// alongside the node's If-None-Match. Under S3's precedence rule a future
// If-Modified-Since turns the node's "is this still my ETag?" into a 304 for
// an object that has changed, and the node then serves the pre-change body as
// a confirmed hit.
func TestAClientConditionalNeverReachesTheRevalidation(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("conditional-spoof")
	r.upstream.put(key, []byte("the old bytes"))
	r.get(key)
	r.waitAdmitted(1)
	r.upstream.put(key, []byte("the new bytes"))
	r.cfg.revalidateTTL = 1
	r.advance(time.Hour)

	future := time.Now().Add(48 * time.Hour).UTC().Format(http.TimeFormat)
	req, _ := http.NewRequest(http.MethodGet, r.server.URL+key, nil)
	req.Header.Set("If-Modified-Since", future)
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	signed := signer.SignV4(*req, r.cfg.local.AccessKey, r.cfg.local.SecretKey, "", r.cfg.upstreamRegion)
	resp, err := http.DefaultClient.Do(signed)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if string(body) == "the old bytes" {
		t.Fatal("a client-supplied If-Modified-Since made the node serve the pre-change body")
	}
	// The caller's own request is forwarded untouched — that IS the design, so
	// the provider does see its precondition on the pass-through. What must
	// never happen is a REVALIDATION (a request this node built, carrying this
	// node's own If-None-Match) that also carries the caller's precondition:
	// that is the combination S3's precedence rule turns into a false 304.
	for _, seen := range r.upstream.requests {
		if seen.Header.Get("If-None-Match") == "" {
			continue
		}
		for _, name := range []string{"If-Modified-Since", "If-Unmodified-Since", "If-Match", "If-Range"} {
			if seen.Header.Get(name) != "" {
				t.Fatalf("a revalidation carried the caller's %s", name)
			}
		}
	}
}

// A response that did NOT come from cache must not carry a cached entry's
// headers. serveFromCache used to write them before discovering it could not
// serve the request.
func TestAProxiedAnswerCarriesNoCacheHeaders(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("header-leak")
	r.upstream.put(key, []byte("0123456789abcdef"))
	r.get(key)
	r.waitAdmitted(1)

	req, _ := http.NewRequest(http.MethodGet, r.server.URL+key, nil)
	req.Header.Set("Range", "bytes=0-1,4-5") // a shape this node does not serve
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	signed := signer.SignV4(*req, r.cfg.local.AccessKey, r.cfg.local.SecretKey, "", r.cfg.upstreamRegion)
	resp, err := http.DefaultClient.Do(signed)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if got := resp.Header.Get("X-Platinum-Storage-Cache"); got == "hit" {
		t.Fatal("a response the provider answered was labelled a cache hit")
	}
}

// ── A retired generation never comes back ──────────────────────────────────
func TestARolledBackGenerationDoesNotResurrectItsEntries(t *testing.T) {
	r := newRig(t)
	// Model the real thing: the purge is asynchronous, so the directory is
	// still on disk when the rollback arrives.
	r.store.purgeDir = func(string) {}
	r.store.SetGeneration(5)
	key := chunkKey("rollback")
	r.upstream.put(key, []byte("bytes under generation five"))
	r.get(key)
	r.waitAdmitted(1)

	r.store.SetGeneration(6)
	// The world changed while the node was on 6. That is what a bump is for.
	r.upstream.putWithETag(key, []byte("bytes that replaced them"), "same-etag-as-before")
	r.store.SetGeneration(5)

	status, body, header := r.get(key)
	if status != http.StatusOK {
		t.Fatalf("status %d", status)
	}
	if string(body) == "bytes under generation five" && header.Get("X-Platinum-Storage-Cache") == "hit" {
		t.Fatal("a generation that had been retired was re-adopted and served as a hit")
	}
}

// ── The scope pin ──────────────────────────────────────────────────────────
//
// forward() re-signs with the provider credential, so without this a caller
// that reaches this port has whatever that credential can reach. The node is
// pinned to the bucket and prefix it was enrolled for, and the refusal happens
// before a provider-signed request exists.
func TestTheNodeRefusesAnythingOutsideItsBucketAndPrefix(t *testing.T) {
	r := newRig(t)
	r.cfg.upstreamBucket = "pt-bucket"
	r.cfg.upstreamPrefix = "vol/cas"
	r.store.SetGeneration(1)

	refused := []string{
		"/other-bucket/vol/cas/chunks/0/0/1_0_16",
		"/pt-bucket/elsewhere/chunks/0/0/1_0_16",
		"/pt-bucket/vol/cas-evil/chunks/0/0/1_0_16",
		"/pt-bucket",
	}
	for _, path := range refused {
		status, _, _ := r.get(path)
		if status != http.StatusForbidden {
			t.Errorf("%s returned %d, want 403", path, status)
		}
	}
	if r.upstream.gets.Load() != 0 {
		t.Fatal("a refused request still reached the provider")
	}

	allowed := "/pt-bucket/vol/cas/chunks/0/0/1_0_16"
	r.upstream.put(allowed, []byte("0123456789abcdef"))
	if status, body, _ := r.get(allowed); status != http.StatusOK || string(body) != "0123456789abcdef" {
		t.Fatalf("the node refused its own prefix: %d %q", status, body)
	}
	// A bucket-level listing must name the prefix it is scoped to.
	if status, _, _ := r.get("/pt-bucket?list-type=2"); status != http.StatusForbidden {
		t.Fatalf("an unscoped listing returned %d, want 403", status)
	}
	if status, _, _ := r.get("/pt-bucket?list-type=2&prefix=vol%2Fcas%2Fchunks"); status == http.StatusForbidden {
		t.Fatal("a listing scoped to this node's own prefix was refused")
	}
}
