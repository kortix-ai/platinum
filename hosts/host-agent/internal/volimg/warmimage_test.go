package volimg

import (
	"context"
	"sync"
	"testing"
)

type recordIO struct {
	mu   sync.Mutex
	offs []int64
}

func (r *recordIO) ReadAt(p []byte, off int64) (int, error) {
	r.mu.Lock()
	r.offs = append(r.offs, off)
	r.mu.Unlock()
	return len(p), nil
}

func (r *recordIO) WriteAt(p []byte, off int64) (int, error) { return 0, nil }

// warmImage reads one block per 1 MiB cache block the scan touches, and
// nothing for a scan of few.
func TestWarmImageReadsOneBlockPerCacheBlock(t *testing.T) {
	const bs = 4096
	var blocks []uint64
	want := map[int64]bool{}
	for region := int64(0); region < 40; region += 2 { // every other MiB
		for i := int64(0); i < 5; i++ {
			blocks = append(blocks, uint64(region*256+i*3))
		}
		want[region] = true
	}
	rec := &recordIO{}
	d := &deltaRun{ctx: context.Background(), fs: &Volfs{img: rec}}
	d.warmImage(blocks, bs)
	got := map[int64]int{}
	for _, off := range rec.offs {
		got[off/imageWarmRegion]++
	}
	if len(got) != len(want) {
		t.Fatalf("read %d cache blocks, want %d: %v", len(got), len(want), got)
	}
	for r, n := range got {
		if !want[r] || n != 1 {
			t.Fatalf("cache block %d read %d times", r, n)
		}
	}
	rec.offs = nil
	d.warmImage(blocks[:6], bs) // 2 cache blocks: nothing to overlap
	if len(rec.offs) != 0 {
		t.Fatalf("a short scan was read ahead: %v", rec.offs)
	}
}
