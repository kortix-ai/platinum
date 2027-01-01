package volimg

import (
	"context"
	"encoding/binary"
	"sync/atomic"
	"testing"
	"time"
)

// latStore is a MemStore whose block reads each take lat, counting them and
// the most in flight at once.
type latStore struct {
	*MemStore
	lat            time.Duration
	gets, inflight atomic.Int64
	peak           atomic.Int64
}

func (s *latStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	s.gets.Add(1)
	n := s.inflight.Add(1)
	for p := s.peak.Load(); n > p && !s.peak.CompareAndSwap(p, n); p = s.peak.Load() {
	}
	time.Sleep(s.lat)
	s.inflight.Add(-1)
	return s.MemStore.Get(ctx, org, sha)
}

// Prod 2026-10-30: a busy drive's merge wrote thousands of small files, each
// in its own side block. Warm takes 128 blocks, so the apply read the rest
// one store round trip at a time and the batch ran past every deadline.
// WarmStream reads a list of any length ahead in order, in a bounded window,
// and each block once.
func TestWarmStreamReadsALongListAheadInABoundedWindow(t *testing.T) {
	ctx := context.Background()
	st := &latStore{MemStore: NewMemStore(), lat: 10 * time.Millisecond}
	const nb = 600
	changes := map[int64]string{}
	for i := int64(0); i < nb; i++ {
		b := make([]byte, BlockSize)
		binary.LittleEndian.PutUint64(b, uint64(i)+1)
		sha, _, err := st.MemStore.Put(ctx, "org", b)
		if err != nil {
			t.Fatal(err)
		}
		changes[i] = sha
	}
	base, _ := NewEmptyMap(nb*BlockSize, FSInfo{Type: "ext4", BlockSize: 4096}).With(changes)
	img := NewLayered(ctx, st, "org", base, 1<<30)
	idx := make([]int64, nb)
	for i := range idx {
		idx[i] = int64(i)
	}
	const window = 64
	stop := img.WarmStream(idx, 16, window)
	defer stop()
	start := time.Now()
	buf := make([]byte, 4096)
	maxAhead := 0
	for i := int64(0); i < nb; i++ {
		if _, err := img.ReadAt(buf, i*BlockSize+8192); err != nil {
			t.Fatal(err)
		}
		img.warmMu.Lock()
		maxAhead = max(maxAhead, len(img.warm))
		img.warmMu.Unlock()
		img.warmMu.Lock()
		_, still := img.warm[mustSHA(t, changes[i])]
		img.warmMu.Unlock()
		if still {
			t.Fatalf("block %d stayed read ahead after it was read", i)
		}
	}
	took := time.Since(start)
	if g := st.gets.Load(); g != nb {
		t.Fatalf("%d store reads for %d blocks", g, nb)
	}
	if maxAhead > window {
		t.Fatalf("%d blocks read ahead at once, window is %d", maxAhead, window)
	}
	// One after another: nb*lat = 6 s. Read ahead 16 at a time: well under 1 s.
	if serial := time.Duration(nb) * st.lat; took > serial/4 {
		t.Fatalf("reading %d blocks took %s (serial: %s): the reads were not ahead", nb, took, serial)
	}
}

func mustSHA(t *testing.T, s string) SHA {
	t.Helper()
	sha, err := ParseSHA(s)
	if err != nil {
		t.Fatal(err)
	}
	return sha
}
