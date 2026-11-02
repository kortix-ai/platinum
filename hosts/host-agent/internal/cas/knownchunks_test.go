package cas

import (
	"context"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// elapseKnownChunks moves casNow forward by d for the rest of the test. A test
// that backdates an object to say "time passed" must move this host's clock by
// the same amount, or the host would still believe it wrote that object just now.
func elapseKnownChunks(t *testing.T, d time.Duration) {
	t.Helper()
	prev := casNow
	casNow = func() time.Time { return prev().Add(d) }
	t.Cleanup(func() { casNow = prev })
}

// simClock is one clock shared by the fake store and casNow, so ages the store
// stamps and ages the uploader compares agree, the way S3's and an NTP host's do.
type simClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *simClock) now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *simClock) advance(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

func useSimClock(t *testing.T, store *fakeS3) *simClock {
	t.Helper()
	c := &simClock{t: time.Now().UTC()}
	store.clock = c.now
	prev := casNow
	casNow = c.now
	t.Cleanup(func() { casNow = prev; store.clock = nil })
	knownChunks.reset()
	t.Cleanup(knownChunks.reset)
	return c
}

// A chunk this host PUT skips the HEAD until knownChunkMaxAge, and not a moment
// after: from then on it is HEADed, and once it is older than
// dedupRefreshMaxAge it is refreshed, exactly as before the skip existed.
func TestKnownChunkSkipsTheHeadOnlyWhileProvablyYoung(t *testing.T) {
	withChunkCache(t, filepath.Join(t.TempDir(), "chunks"))
	store, uploader := newUploadTestStore(t)
	clock := useSimClock(t, store)
	logs := captureLog(t)
	source := chunkFile(t, filepath.Join(t.TempDir(), "src.ext4"), 1, 2, 3)

	run := func(id string) (int, int, int) {
		t.Helper()
		before := store.headCount()
		if _, err := ChunkAndUpload(context.Background(), uploader, source, id, UploadOptions{}); err != nil {
			t.Fatalf("%s: %v", id, err)
		}
		if !strings.Contains(logs.String(), "[cas] uploaded id="+id+" ") {
			t.Fatalf("no summary for %s", id)
		}
		var known, refreshed int
		for _, line := range strings.Split(logs.String(), "\n") {
			if strings.Contains(line, "[cas] uploaded id="+id+" ") {
				for _, f := range strings.Fields(line) {
					fmt.Sscanf(f, "known_skipped=%d", &known)
					fmt.Sscanf(f, "refreshed=%d", &refreshed)
				}
			}
		}
		return store.headCount() - before, known, refreshed
	}

	if h, k, _ := run("seed"); h != 3 || k != 0 {
		t.Fatalf("seed: heads=%d known=%d, want 3/0", h, k)
	}
	clock.advance(knownChunkMaxAge - time.Minute)
	if h, k, _ := run("inside-window"); h != 0 || k != 3 {
		t.Fatalf("inside the window: heads=%d known=%d, want 0/3", h, k)
	}
	clock.advance(2 * time.Minute)
	// Past knownChunkMaxAge but under dedupRefreshMaxAge: HEAD, no refresh. The
	// HEAD reads a LastModified already older than the window, so it does not
	// re-enter the set.
	if h, k, r := run("past-window"); h != 3 || k != 0 || r != 0 {
		t.Fatalf("past the window: heads=%d known=%d refreshed=%d, want 3/0/0", h, k, r)
	}
	clock.advance(dedupRefreshMaxAge - knownChunkMaxAge)
	if h, k, r := run("refresh-due"); h != 3 || k != 0 || r != 3 {
		t.Fatalf("refresh due: heads=%d known=%d refreshed=%d, want 3/0/3", h, k, r)
	}
	// A refresh is never trusted on its own: the next upload HEADs, reads the
	// young LastModified it left, and only the upload after that skips.
	if h, k, r := run("after-refresh"); h != 3 || k != 0 || r != 0 {
		t.Fatalf("after the refresh: heads=%d known=%d refreshed=%d, want 3/0/0", h, k, r)
	}
	if h, k, _ := run("after-confirm"); h != 0 || k != 3 {
		t.Fatalf("after the confirming HEAD: heads=%d known=%d, want 0/3", h, k)
	}
}

// A refresh that failed but whose read-back passed leaves the chunk OLD in S3.
// That must not become an entry, or the next upload would skip the HEAD that is
// the only thing that retries the claim.
func TestAFailedRefreshDoesNotEnterTheSet(t *testing.T) {
	r := newRefreshRig(t)
	clock := useSimClock(t, r.store)
	r.store.setMTime(r.chunkKey, clock.now().Add(-72*time.Hour))
	r.store.copyStatus = 500

	r.dedupUpload("refresh-500")
	heads := r.store.headCount()
	r.dedupUpload("refresh-500-again")
	if got := r.store.headCount() - heads; got != 1 {
		t.Fatalf("upload after a failed refresh sent %d HEADs, want 1 — it trusted an unclaimed chunk", got)
	}
}

// When a reader finds the live copy gone and serves it from chunks-trash/ — the
// sweep's residual race — this host must stop trusting its entry, so its next
// upload HEADs and claims the chunk rather than skipping it.
func TestAQuarantineHitForgetsTheEntry(t *testing.T) {
	r := newRig(t, "tpl_forget")
	uploader := &fakeUploader{mc: r.m.mc, bucket: r.bucket, prefix: r.prefix}
	knownChunks.reset()
	t.Cleanup(knownChunks.reset)
	source := chunkFile(t, filepath.Join(r.dir, "src.ext4"), 7)

	man, err := ChunkAndUpload(context.Background(), uploader, source, "tpl_forget", UploadOptions{})
	if err != nil {
		t.Fatal(err)
	}
	sha := man.Chunks[0]
	live, trash := ChunkKey(r.prefix, sha), TrashChunkKey(r.prefix, sha)
	kid, ok := knownChunkID(r.m.mc, r.bucket, live, sha)
	if !ok || !knownChunks.fresh(kid) {
		t.Fatal("the PUT did not enter the set")
	}

	// The residual race: the sweep moved it anyway.
	r.fake.mu.Lock()
	r.fake.objs[trash] = r.fake.objs[live]
	r.fake.mu.Unlock()
	r.fake.del(live)
	if err := os.RemoveAll(LocalChunkDir); err != nil {
		t.Fatal(err)
	}
	if err := r.materialize(int64(ChunkSize)); err != nil {
		t.Fatalf("materialize: %v", err)
	}
	if knownChunks.fresh(kid) {
		t.Fatal("a quarantine hit left the entry in place; the next upload would skip the chunk the sweep took")
	}
}

// THE SAFETY PROPERTY, against a model of the control-plane sweep.
//
// The sweep (apps/api/src/casGC.ts) freezes a live set from the manifests that
// exist when it starts, LISTs chunks/ up to MAX_SWEEP_DURATION (12 h) later,
// classifies every chunk outside the live set whose LastModified is at least
// 48 h old at LIST time, and hours after that moves each classified chunk after
// re-stating it and refusing any whose LastModified changed. The model gives the
// writer no credit for the sweep's manifest revalidation: a manifest published
// after the freeze is protected by the writer side alone, which is exactly the
// protection the HEAD path provides and the skip must not weaken.
//
// Randomised: uploads of overlapping chunk sets at random intervals (so reuse
// lands both inside the window and just past it), manifests deleted at random
// (so chunks really become orphans and are then re-referenced), and sweeps whose
// freeze-to-move span covers uploads. The property: no chunk the sweep moves is
// referenced by a manifest that still exists. A guard fails the test if no
// upload ever re-referenced a chunk a pending sweep had classified, so it cannot
// pass by never reaching the hazard.
func TestNoChunkSkippedViaTheSetIsSweptWhileReferenced(t *testing.T) {
	withChunkCache(t, filepath.Join(t.TempDir(), "chunks"))
	totalKnown, hazards := 0, 0
	for seed := int64(1); seed <= 40; seed++ {
		store, uploader := newUploadTestStore(t)
		clock := useSimClock(t, store)
		logs := captureLog(t)
		rng := rand.New(rand.NewSource(seed))
		dir := t.TempDir()

		const pool = 16
		type man struct {
			chunks    []string
			published time.Time
		}
		manifests := map[string]man{} // id -> manifest, while it exists
		type sweep struct {
			moveAt     time.Time
			classified map[string]time.Time // key -> LastModified at LIST
		}
		var pending []sweep
		next := 0
		referencedBy := func(pred func(man) bool) map[string]bool {
			ref := map[string]bool{}
			for _, m := range manifests {
				if pred(m) {
					for _, sha := range m.chunks {
						ref[ChunkKey(uploader.prefix, sha)] = true
					}
				}
			}
			return ref
		}
		step := func(d time.Duration) {
			clock.advance(d)
			now := clock.now()
			kept := pending[:0]
			for _, s := range pending {
				if now.Before(s.moveAt) {
					kept = append(kept, s)
					continue
				}
				referenced := referencedBy(func(man) bool { return true })
				for key, lm := range s.classified {
					if !store.has(key) || !store.mtime(key).Equal(lm) {
						continue // re-stat before the DELETE: changed, refused
					}
					if referenced[key] {
						t.Fatalf("seed %d: the sweep moved %s, which a live manifest references", seed, key)
					}
					store.del(key)
				}
			}
			pending = kept
		}

		for i := 0; i < 150; i++ {
			switch rng.Intn(5) {
			case 0, 1: // an upload of 1-4 chunks from the pool
				var fills []byte
				for j, n := 0, 1+rng.Intn(4); j < n; j++ {
					fills = append(fills, byte(1+rng.Intn(pool)))
				}
				id := fmt.Sprintf("s%d-u%d", seed, next)
				next++
				src := chunkFile(t, filepath.Join(dir, id), fills...)
				m, err := ChunkAndUpload(context.Background(), uploader, src, id, UploadOptions{})
				if err != nil {
					t.Fatalf("seed %d %s: %v", seed, id, err)
				}
				// The source is dead weight once uploaded; 40 seeds of them
				// filled the CI reflink loop mount (ENOSPC).
				os.Remove(src)
				for _, sha := range m.Chunks {
					key := ChunkKey(uploader.prefix, sha)
					for _, s := range pending {
						if _, ok := s.classified[key]; ok {
							hazards++
						}
					}
				}
				manifests[id] = man{chunks: m.Chunks, published: clock.now()}
			case 2, 3: // a manifest goes away (snapshot superseded, template deleted)
				for id := range manifests {
					delete(manifests, id)
					break
				}
			case 4: // a sweep: froze 0-12 h ago, LISTs now, moves 1-9 h later
				frozeAt := clock.now().Add(-time.Duration(rng.Intn(13)) * time.Hour)
				live := referencedBy(func(m man) bool { return !m.published.After(frozeAt) })
				s := sweep{moveAt: clock.now().Add(time.Duration(1+rng.Intn(9)) * time.Hour), classified: map[string]time.Time{}}
				store.mu.Lock()
				for key := range store.objs {
					if !strings.Contains(key, "/"+ChunkKeyPrefix+"/") || live[key] {
						continue
					}
					if lm := store.mtimeLocked(key); clock.now().Sub(lm) >= 48*time.Hour {
						s.classified[key] = lm
					}
				}
				store.mu.Unlock()
				pending = append(pending, s)
			}
			step(time.Duration(rng.Intn(30)) * time.Hour)
		}
		step(10 * time.Hour)
		for _, line := range strings.Split(logs.String(), "\n") {
			var k int
			for _, f := range strings.Fields(line) {
				if _, err := fmt.Sscanf(f, "known_skipped=%d", &k); err == nil {
					totalKnown += k
				}
			}
		}
	}
	if totalKnown == 0 {
		t.Fatal("no upload skipped a HEAD via the set; the property was never exercised")
	}
	if hazards == 0 {
		t.Fatal("no upload re-referenced a chunk a pending sweep had classified; the race was never reached")
	}
	t.Logf("known_skipped=%d re-referenced-while-classified=%d", totalKnown, hazards)
}

func TestKnownChunkSetIsBounded(t *testing.T) {
	s := newKnownChunkSet(4)
	now := casNow()
	keys := make([]knownChunkKey, 10)
	for i := range keys {
		keys[i].sha[0] = byte(i)
		s.record(keys[i], now)
	}
	if n := len(s.cur) + len(s.prev); n > 8 {
		t.Fatalf("set holds %d entries, cap is two generations of 4", n)
	}
	// The newest survive; a hit in the previous generation is promoted.
	if !s.fresh(keys[9]) || !s.fresh(keys[7]) {
		t.Fatal("recent entries were evicted")
	}
	if s.fresh(keys[0]) {
		t.Fatal("the oldest entry outlived two generations")
	}
	// An older stamp never replaces a younger one.
	s.record(keys[9], now.Add(-30*time.Hour))
	if !s.fresh(keys[9]) {
		t.Fatal("an older record overwrote a younger one")
	}
}
