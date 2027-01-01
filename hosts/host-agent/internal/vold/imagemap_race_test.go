//go:build linux

package vold

import (
	"context"
	"encoding/binary"
	"sync"
	"testing"
)

// A commit's parallel workers each Set their own block of the new map, and
// the map's leaves are shared copy-on-write with the base it was cloned
// from. Before Set took a lock, two workers whose blocks fell in one shared
// leaf both copied it and the last pointer stored won: the other's block
// kept the base's sha (a published map naming stale data) and the counts
// raced. This sets every block of a few shared leaves at once, from as many
// goroutines, beside a lazy segment loading into the same map, and checks
// that no Set is lost, the counts are exact and the base is untouched. Run
// under -race (it fails there on the unlocked Set at once) and many times:
//
//	go test -race -count=1000 -run '^TestImageMapParallelSetSharedLeaf$' ./internal/vold
func TestImageMapParallelSetSharedLeaf(t *testing.T) {
	const leaves = 4
	const nb = SegmentBlocks + leaves*mapLeafBlocks // segment 0 loaded, segment 1 lazy
	shaOf := func(gen, blk int) Sha {
		var s Sha
		binary.LittleEndian.PutUint32(s[:], uint32(gen))
		binary.LittleEndian.PutUint32(s[4:], uint32(blk)+1)
		return s
	}
	base := newImageMap(nb*BlockSize, ImageFS{Type: "ext4", BlockSize: 4096})
	// Half the blocks of the first leaves hold data in the base, so the
	// workers both change and add blocks of a leaf the clone does not own.
	for b := 0; b < leaves*mapLeafBlocks; b += 2 {
		base.Set(int64(b), shaOf(1, b))
	}
	// Segment 1 comes from a lazy source, installed while the workers run.
	seg1 := make([]Sha, nb-SegmentBlocks)
	for i := range seg1 {
		if i%3 == 0 {
			seg1[i] = shaOf(7, SegmentBlocks+i)
		}
	}
	body := EncodeSegment(seg1)
	segSha := sum(body).String()
	desc, _ := base.Describe(nil)
	desc.Segments[1] = &segSha
	desc.NonZeroBlocks = base.NonZero() + int64((len(seg1)+2)/3)
	cache := &segCache{}
	lazy := newLazyMap(desc, "org", cache, func(context.Context, string) ([]byte, error) { return body, nil })
	lazy.leaves = base.Clone().leaves // segment 0 as the base holds it
	lazy.lz.pend[0].Store(nil)
	lazy.lz.left.Store(1)

	next := lazy.Clone()
	var wg sync.WaitGroup
	start := make(chan struct{})
	for b := 0; b < leaves*mapLeafBlocks; b++ {
		wg.Add(1)
		go func(b int) {
			defer wg.Done()
			<-start
			if b%5 == 4 {
				next.Set(int64(b), Sha{}) // a block becomes a hole
				return
			}
			next.Set(int64(b), shaOf(2, b))
		}(b)
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-start
		if err := next.Ready(context.Background(), SegmentBlocks, nb); err != nil {
			t.Error(err)
		}
	}()
	close(start)
	wg.Wait()

	var want int64
	for b := 0; b < leaves*mapLeafBlocks; b++ {
		w := shaOf(2, b)
		if b%5 == 4 {
			w = Sha{}
		} else {
			want++
		}
		if got := next.At(int64(b)); got != w {
			t.Fatalf("block %d: %x, want %x (a Set was lost)", b, got[:8], w[:8])
		}
		bw := Sha{}
		if b%2 == 0 {
			bw = shaOf(1, b)
		}
		if got := lazy.At(int64(b)); got != bw {
			t.Fatalf("block %d of the base changed under its clone", b)
		}
	}
	for i := range seg1 {
		if got := next.At(int64(SegmentBlocks + i)); got != seg1[i] {
			t.Fatalf("block %d of the lazy segment: %x", SegmentBlocks+i, got[:8])
		}
		if !seg1[i].IsZero() {
			want++
		}
	}
	if next.NonZero() != want {
		t.Fatalf("non-zero count %d, want %d", next.NonZero(), want)
	}
	var nz int64
	next.leaves.each(func(_ int64, l *mapLeaf) bool {
		nz += int64(l.nz)
		return true
	})
	if nz != want {
		t.Fatalf("leaf counts sum to %d, want %d", nz, want)
	}
}
