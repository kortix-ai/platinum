package main

// Independent verifier probes. These are NOT the implementers' tests; they are
// written from the code as read, to try to break the cache-correctness
// guarantee. Every probe records what the node actually does.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/minio/minio-go/v7/pkg/signer"
)

func (r *rig) getWith(path string, headers map[string]string) (int, []byte, http.Header) {
	r.t.Helper()
	req, _ := http.NewRequest(http.MethodGet, r.server.URL+path, nil)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	signed := signer.SignV4(*req, r.cfg.local.AccessKey, r.cfg.local.SecretKey, "", r.cfg.upstreamRegion)
	resp, err := http.DefaultClient.Do(signed)
	if err != nil {
		r.t.Fatalf("GET %s: %v", path, err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, body, resp.Header
}

// P1: a Range request that arrives while the entry is stale AND the upstream
// ETag has changed. The revalidation strips Range, upstream answers 200 with
// the full object, and streamAndMaybeAdmit copies that 200 to a client that
// asked for bytes 4-7.
func TestProbe_RangeRequestOnStaleChangedEntryIsAnsweredWithFull200(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("p1")
	r.upstream.put(key, []byte("0123456789abcdef"))
	r.get(key)
	r.waitAdmitted(1)

	r.upstream.put(key, []byte("ABCDEFGHIJKLMNOP"))
	r.cfg.revalidateTTL = 1
	r.advance(time.Hour)

	status, body, hdr := r.getWith(key, map[string]string{"Range": "bytes=4-7"})
	t.Logf("P1 result: status=%d content-range=%q len=%d body=%q", status, hdr.Get("Content-Range"), len(body), body)
	if status == http.StatusPartialContent && string(body) == "EFGH" {
		t.Log("P1: node honoured the Range on the revalidation-200 path (OK)")
		return
	}
	t.Errorf("P1 DEFECT: client sent Range: bytes=4-7 and got status=%d body=%q (full object); a client that assumes 206 semantics reads the wrong bytes", status, body)
}

// P2: the revalidation forwards the client's own If-Modified-Since alongside
// the node's If-None-Match. Under the S3 evaluation rule (If-None-Match false
// AND If-Modified-Since true => 304), a client header can make the upstream
// vouch for an ETag it no longer holds, and the node then Confirms and serves
// the stale body.
func TestProbe_ClientIfModifiedSinceCanSpoofRevalidation(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("p2")
	old := []byte("the old bytes 0000")
	r.upstream.put(key, old)
	r.get(key)
	r.waitAdmitted(1)

	updated := []byte("the new bytes 1111")
	r.upstream.put(key, updated)
	// Fake S3 with the documented S3 precedence rule.
	r.upstream.handler = func(w http.ResponseWriter, req *http.Request) bool {
		if req.Method != http.MethodGet {
			return false
		}
		r.upstream.mu.Lock()
		obj := r.upstream.objects[req.URL.Path]
		r.upstream.mu.Unlock()
		inm := req.Header.Get("If-None-Match")
		ims := req.Header.Get("If-Modified-Since")
		inmFalse := inm != "" && normalizeETag(inm) != obj.etag
		imsTrue := false
		if ims != "" {
			if when, err := http.ParseTime(ims); err == nil && !time.Now().After(when) {
				imsTrue = true // "not modified since" a date in the future
			}
		}
		if (inm != "" && normalizeETag(inm) == obj.etag) || (inmFalse && imsTrue) {
			w.Header().Set("ETag", `"`+obj.etag+`"`)
			w.WriteHeader(http.StatusNotModified)
			return true
		}
		return false
	}
	r.cfg.revalidateTTL = 1
	r.advance(time.Hour)

	future := time.Now().Add(48 * time.Hour).UTC().Format(http.TimeFormat)
	status, body, hdr := r.getWith(key, map[string]string{"If-Modified-Since": future})
	t.Logf("P2 result: status=%d cache=%q body=%q", status, hdr.Get("X-Platinum-Storage-Cache"), body)
	if bytes.Equal(body, old) {
		t.Errorf("P2 DEFECT: a client-supplied If-Modified-Since made the revalidation return 304 and the node served the pre-change body %q", body)
	}
}

// P3: a multi-range (or otherwise unparseable) Range on a STALE entry whose
// revalidation returned 304. serveFromCache returns false, and the code then
// Drops the freshly confirmed entry. Denial of cache, not corruption.
func TestProbe_MultiRangeOnRevalidatedEntryDropsTheEntry(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("p3")
	r.upstream.put(key, []byte("0123456789abcdef"))
	r.get(key)
	r.waitAdmitted(1)
	r.cfg.revalidateTTL = 1
	r.advance(time.Hour)

	before := len(r.cachedBodies())
	status, _, _ := r.getWith(key, map[string]string{"Range": "bytes=0-1,4-5"})
	// Give any post-response Commit a moment.
	time.Sleep(50 * time.Millisecond)
	after := len(r.cachedBodies())
	t.Logf("P3 result: status=%d cachedBodies before=%d after=%d", status, before, after)
	if after < before {
		t.Errorf("P3 DEFECT (cache-thrash): a multi-range request on a just-revalidated entry evicted it (before=%d after=%d)", before, after)
	}
}

// P4: conditional headers from the client are ignored on a cache hit.
func TestProbe_ClientConditionalsIgnoredOnHit(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("p4")
	etag := r.upstream.put(key, []byte("conditional bytes"))
	r.get(key)
	r.waitAdmitted(1)

	status, body, _ := r.getWith(key, map[string]string{"If-None-Match": `"` + etag + `"`})
	t.Logf("P4 If-None-Match(match): status=%d len=%d", status, len(body))
	if status != http.StatusNotModified {
		t.Errorf("P4 DIVERGENCE: If-None-Match with the current ETag should be 304; node returned %d with %d bytes", status, len(body))
	}
	status, body, _ = r.getWith(key, map[string]string{"If-Match": `"not-the-etag"`})
	t.Logf("P4 If-Match(mismatch): status=%d len=%d", status, len(body))
	if status != http.StatusPreconditionFailed {
		t.Errorf("P4 DIVERGENCE: If-Match with a non-matching ETag should be 412; node returned %d with %d bytes", status, len(body))
	}
}

// P5: upstream declares Content-Length N but delivers fewer bytes.
func TestProbe_ShortUpstreamBodyIsNotAdmitted(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("p5")
	r.upstream.handler = func(w http.ResponseWriter, req *http.Request) bool {
		if req.Method != http.MethodGet {
			return false
		}
		w.Header().Set("ETag", `"deadbeef"`)
		w.Header().Set("Content-Length", "1024")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(bytes.Repeat([]byte("x"), 512))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		// Hijack and close to force a short body on the wire.
		if hj, ok := w.(http.Hijacker); ok {
			conn, _, err := hj.Hijack()
			if err == nil {
				conn.Close()
			}
		}
		return true
	}
	req, _ := http.NewRequest(http.MethodGet, r.server.URL+key, nil)
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	signed := signer.SignV4(*req, r.cfg.local.AccessKey, r.cfg.local.SecretKey, "", r.cfg.upstreamRegion)
	resp, err := http.DefaultClient.Do(signed)
	if err != nil {
		t.Logf("P5: client-side transport error (acceptable): %v", err)
	} else {
		body, rerr := io.ReadAll(resp.Body)
		resp.Body.Close()
		t.Logf("P5: status=%d got=%d bytes readErr=%v", resp.StatusCode, len(body), rerr)
		if rerr == nil && len(body) != 1024 {
			t.Errorf("P5 DEFECT: client received a clean EOF after %d of 1024 declared bytes", len(body))
		}
	}
	time.Sleep(100 * time.Millisecond)
	if n := len(r.cachedBodies()); n != 0 {
		t.Errorf("P5 DEFECT: short body was admitted (%d bodies)", n)
	}
	if r.proxy.metrics.admitted.Load() != 0 {
		t.Errorf("P5 DEFECT: admitted=%d", r.proxy.metrics.admitted.Load())
	}
}

// P6: concurrent misses on one key. Every miss spools and commits; the index
// must end with exactly one entry and `used` equal to one body size.
func TestProbe_ConcurrentMissesOnOneKeyKeepAccountingExact(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("p6")
	body := bytes.Repeat([]byte("z"), 4096)
	r.upstream.put(key, body)
	const n = 16
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			st, b, _ := r.get(key)
			if st != 200 || !bytes.Equal(b, body) {
				t.Errorf("concurrent GET: %d len=%d", st, len(b))
			}
		}()
	}
	wg.Wait()
	time.Sleep(100 * time.Millisecond)
	st := r.store.Stats()
	t.Logf("P6 result: entries=%d used=%d admitted=%d bodies=%d", st.Entries, st.UsedBytes, r.proxy.metrics.admitted.Load(), len(r.cachedBodies()))
	if st.Entries != 1 || st.UsedBytes != int64(len(body)) || len(r.cachedBodies()) != 1 {
		t.Errorf("P6 DEFECT: entries=%d used=%d bodies=%d, want 1/%d/1", st.Entries, st.UsedBytes, len(r.cachedBodies()), len(body))
	}
}

// P7: generation rollback N -> M -> N while the old gN directory still exists
// (production purges asynchronously). loadGeneration re-indexes gN and its
// entries are served as fresh hits without revalidation if ConfirmedAt is in
// the TTL window.
func TestProbe_GenerationRollbackReadoptsLingeringDirectory(t *testing.T) {
	r := newRig(t)
	r.store.purgeDir = func(string) {} // model an in-flight async RemoveAll
	r.store.SetGeneration(5)
	key := chunkKey("p7")
	old := []byte("bytes under generation five")
	r.upstream.put(key, old)
	r.get(key)
	r.waitAdmitted(1)

	r.store.SetGeneration(6)
	// The world changed while we were on 6 (this is what a bump is for).
	r.upstream.putWithETag(key, []byte("bytes that replaced them"), "same-etag-as-before")
	r.store.SetGeneration(5)

	status, body, hdr := r.get(key)
	t.Logf("P7 result: status=%d cache=%q body=%q gets=%d", status, hdr.Get("X-Platinum-Storage-Cache"), body, r.upstream.gets.Load())
	if bytes.Equal(body, old) && hdr.Get("X-Platinum-Storage-Cache") == "hit" {
		t.Errorf("P7 CAVEAT: after 5->6->5 the node re-adopted the lingering g5 body and served it as a hit without revalidation")
	}
}

// P8: HEAD is answered from the index alone, GET verifies the body. A corrupt
// body makes HEAD say 200 while GET falls through — a divergence, not a
// corruption.
func TestProbe_HeadAndGetDivergeOnCorruptBody(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("p8")
	r.upstream.put(key, []byte("0123456789abcdef"))
	r.get(key)
	r.waitAdmitted(1)
	for _, p := range r.cachedBodies() {
		_ = os.WriteFile(p, []byte("0123456789ABCDEF"), 0o600) // same length
	}
	r.upstream.handler = func(w http.ResponseWriter, req *http.Request) bool {
		w.WriteHeader(http.StatusInternalServerError)
		return true
	}
	resp := r.do(http.MethodHead, key, nil)
	resp.Body.Close()
	st, _, hdr := r.get(key)
	t.Logf("P8 result: HEAD=%d (cache=%q) GET=%d (cache=%q)", resp.StatusCode, resp.Header.Get("X-Platinum-Storage-Cache"), st, hdr.Get("X-Platinum-Storage-Cache"))
	if resp.StatusCode == 200 && st != 200 {
		t.Logf("P8 DIVERGENCE: HEAD 200 from cache for a body GET refuses to serve")
	}
}

// P9: upstream deleted the object out of band; after the TTL the revalidation
// sees 404. What does the node return, and does the entry linger?
func TestProbe_OutOfBandDeleteAfterTTL(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("p9")
	r.upstream.put(key, []byte("soon to be deleted"))
	r.get(key)
	r.waitAdmitted(1)
	r.upstream.mu.Lock()
	delete(r.upstream.objects, key)
	r.upstream.mu.Unlock()
	r.cfg.revalidateTTL = 1
	r.advance(time.Hour)
	st, body, _ := r.get(key)
	st2, _, _ := r.get(key)
	t.Logf("P9 result: first=%d body=%q second=%d entries=%d revalidations=%d", st, body, st2, r.store.Stats().Entries, r.proxy.metrics.revalidations.Load())
	if st != 404 || st2 != 404 {
		t.Errorf("P9 DEFECT: deleted object served as %d/%d", st, st2)
	}
}

// P10: out-of-band overwrite (through another node or directly at the
// provider) of a cacheable key inside the TTL. The immutability claim says
// this "cannot happen"; the probe measures the window if it does.
func TestProbe_OutOfBandOverwriteInsideTTLServesStale(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("p10")
	old := []byte("first bytes")
	r.upstream.put(key, old)
	r.get(key)
	r.waitAdmitted(1)
	r.upstream.put(key, []byte("second bytes"))
	st, body, hdr := r.get(key)
	t.Logf("P10 result: status=%d cache=%q body=%q (revalidateTTL=%ds)", st, hdr.Get("X-Platinum-Storage-Cache"), body, r.cfg.revalidateTTL)
	if bytes.Equal(body, old) {
		t.Logf("P10 CONFIRMED: an out-of-band overwrite is served stale for up to revalidateTTL (%d s); closed only by the immutable-key convention", r.cfg.revalidateTTL)
	}
}

// P11: what a client sees on the wire for a Range on a fresh hit with a
// suffix range and an over-long range (RFC 7233 edge cases).
func TestProbe_RangeEdgeCasesOnHit(t *testing.T) {
	r := newRig(t)
	r.store.SetGeneration(1)
	key := chunkKey("p11")
	r.upstream.put(key, []byte("0123456789"))
	r.get(key)
	r.waitAdmitted(1)
	for _, rg := range []string{"bytes=-3", "bytes=8-100", "bytes=10-", "bytes=0-0", "bytes=-0", "bytes=-100"} {
		st, body, hdr := r.getWith(key, map[string]string{"Range": rg})
		t.Logf("P11 %-12s -> %d %q cr=%q cache=%q", rg, st, body, hdr.Get("Content-Range"), hdr.Get("X-Platinum-Storage-Cache"))
	}
}

// P12: the heartbeat decoder against the recorded control-plane response.
func TestProbe_HeartbeatFixtureCarriesGeneration(t *testing.T) {
	raw, err := os.ReadFile("testdata/control-plane-heartbeat.json")
	if err != nil {
		t.Skipf("fixture missing: %v", err)
	}
	cfg := &config{root: t.TempDir(), capacityBytes: 1 << 20, minFreeBytes: 1, maxObjectBytes: 1 << 18, highWatermark: 0.85, lowWatermark: 0.75, revalidateTTL: 300,
		upstreamEndpoint: "http://127.0.0.1:1", upstreamRegion: "fr-par",
		upstream: credential{AccessKey: "U", SecretKey: "u"}, local: credential{AccessKey: "L", SecretKey: "l"}}
	s, _ := newStore(cfg)
	p, _ := newProxy(cfg, s)
	c := &controlPlane{proxy: p, store: s, guard: nil}
	var fixtures map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fixtures); err != nil {
		t.Fatalf("fixture shape: %v", err)
	}
	for name, one := range fixtures {
		if err := c.applyDirective(one); err != nil {
			t.Errorf("P12 DEFECT: applyDirective on fixture %q: %v", name, err)
			continue
		}
		t.Logf("P12 result: fixture %q -> generation %d draining=%v", name, s.Generation(), p.Draining())
		if s.Generation() <= 0 {
			t.Errorf("P12 DEFECT: fixture %q does not carry a positive cache_generation", name)
		}
	}
	_ = fmt.Sprintf
	_ = strconv.Itoa
}
