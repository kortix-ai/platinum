package vold

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// slowMaps holds every GetMap until `wave` calls are in flight at once, or
// until `hold` passes, and records the most it ever saw in flight.
//
// A barrier, not a fixed sleep: with a sleep, the peak depended on the runner
// starting all goroutines within one sleep, so a loaded CI runner could show a
// one-wave fetch as two. With the barrier, one-wave code always reaches `wave`
// and releases at once; code capped below `wave` never reaches it, so each call
// waits out `hold` and the peak stays below `wave`.
type slowMaps struct {
	ObjectStore
	maps         map[string][]byte
	wave         int32
	hold         time.Duration
	full         chan struct{}
	fullOnce     sync.Once
	now, maxSeen atomic.Int32
}

func (s *slowMaps) GetMap(_ context.Context, _, sha string) ([]byte, error) {
	n := s.now.Add(1)
	defer s.now.Add(-1)
	for {
		m := s.maxSeen.Load()
		if n <= m || s.maxSeen.CompareAndSwap(m, n) {
			break
		}
	}
	if n >= s.wave {
		s.fullOnce.Do(func() { close(s.full) })
	}
	select {
	case <-s.full:
	case <-time.After(s.hold):
	}
	return s.maps[sha], nil
}

// A 100 GiB image has 25 map segments; a cold open fetches all of them in one
// wave, not two.
//
// The claim is the peak number of GETs in flight, not a wall-clock bound: the
// old `took > 75ms` check failed on a loaded runner at 77 ms with all 25 GETs
// in flight at once (Dev deploy 41981154278).
func TestLoadImageFetchesAHundredGiBImageInOneWave(t *testing.T) {
	dir := t.TempDir()
	for _, sub := range []string{"images", "maps"} {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	img := EmptyImage(100 << 30)
	for s := int64(0); s*SegmentBlocks < int64(len(img.Blocks)); s++ {
		img.Blocks[s*SegmentBlocks] = sum([]byte{byte(s), 1})
	}
	desc, bodies := img.Describe(nil)
	if len(bodies) != 25 {
		t.Fatalf("%d segments, want 25", len(bodies))
	}
	store := &slowMaps{maps: map[string][]byte{}, wave: 25, hold: 2 * time.Second, full: make(chan struct{})}
	for s, body := range bodies {
		store.maps[*desc.Segments[s]] = body
	}
	raw := desc.Canonical()
	ref := CommitRef{CommitID: "vc_1", ImageSha: sum(raw).String(), SizeBytes: img.SizeBytes}
	if err := os.WriteFile(filepath.Join(dir, "images", ref.ImageSha), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	d := &Daemon{cfg: Config{Objects: store, DataDir: dir}, mounts: map[string]*Mount{}}
	d.ctx, d.cancel = context.WithCancel(context.Background())
	t.Cleanup(d.cancel)
	t0 := time.Now()
	if _, _, err := d.loadImage(context.Background(), "org", "vol_1", ref); err != nil {
		t.Fatal(err)
	}
	t.Logf("25 segments: %d in flight at most, %v", store.maxSeen.Load(), time.Since(t0))
	if got := store.maxSeen.Load(); got < 25 {
		t.Fatalf("%d map GETs in flight at most; one wave puts all 25 in flight at once", got)
	}
}
