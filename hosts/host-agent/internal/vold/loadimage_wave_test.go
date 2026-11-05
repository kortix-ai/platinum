package vold

import (
	"context"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// slowMaps answers GetMap after a fixed delay and records how many calls were
// in flight at once.
type slowMaps struct {
	ObjectStore
	maps         map[string][]byte
	delay        time.Duration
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
	time.Sleep(s.delay)
	return s.maps[sha], nil
}

// A 100 GiB image has 25 map segments; a cold open fetches all of them in one
// wave, not two.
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
	store := &slowMaps{maps: map[string][]byte{}, delay: 40 * time.Millisecond}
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
	took := time.Since(t0)
	t.Logf("25 segments, 40 ms per GET: %v, %d in flight at most", took, store.maxSeen.Load())
	if store.maxSeen.Load() < 25 || took > 75*time.Millisecond {
		t.Fatalf("took %v with %d in flight at most; one wave is ~40 ms with all 25 at once", took, store.maxSeen.Load())
	}
}
