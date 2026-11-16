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

// waveMaps holds every GetMap until want of them are in flight at once (or
// a generous bound passes), and records the most it saw at once. An open
// that fetches all segments in one wave releases itself as the last one
// arrives; one that fetches in two waves never fills the first and shows
// fewer than want in flight. No wall-clock bound, so a loaded runner only
// makes it slower, never wrong.
type waveMaps struct {
	ObjectStore
	maps         map[string][]byte
	want         int32
	full         chan struct{}
	once         sync.Once
	now, maxSeen atomic.Int32
}

func (s *waveMaps) GetMap(ctx context.Context, _, sha string) ([]byte, error) {
	n := s.now.Add(1)
	defer s.now.Add(-1)
	for {
		m := s.maxSeen.Load()
		if n <= m || s.maxSeen.CompareAndSwap(m, n) {
			break
		}
	}
	if n >= s.want {
		s.once.Do(func() { close(s.full) })
	}
	select {
	case <-s.full:
	case <-ctx.Done():
	case <-time.After(5 * time.Second):
	}
	return s.maps[sha], nil
}

// A 100 GiB image has 25 map segments. A cold open fetches none of them (the
// map is read lazily); a read of the whole map fetches all of them in one
// wave, not two.
func TestLoadImageFetchesAHundredGiBImageInOneWave(t *testing.T) {
	dir := t.TempDir()
	for _, sub := range []string{"images", "maps"} {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	img := EmptyImage(100 << 30)
	for s := int64(0); s*SegmentBlocks < img.NBlocks(); s++ {
		img.Set(int64(s*SegmentBlocks), sum([]byte{byte(s), 1}))
	}
	desc, bodies := describeImage(t, img)
	if len(bodies) != 25 {
		t.Fatalf("%d segments, want 25", len(bodies))
	}
	store := &waveMaps{maps: map[string][]byte{}, want: 25, full: make(chan struct{})}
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
	m, _, err := d.loadImage(context.Background(), "org", "vol_1", ref)
	if err != nil {
		t.Fatal(err)
	}
	if got := store.maxSeen.Load(); got != 0 {
		t.Fatalf("the open fetched %d map segments, want none", got)
	}
	pins, err := m.PinRange(context.Background(), 0, m.NBlocks()-1)
	if err != nil {
		t.Fatal(err)
	}
	defer pins.release()
	if got := store.maxSeen.Load(); got < 25 {
		t.Fatalf("%d map GETs in flight at most; one wave has all 25 at once", got)
	}
}
