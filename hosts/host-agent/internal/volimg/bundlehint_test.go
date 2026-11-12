package volimg

import (
	"fmt"
	"os"
	"runtime"
	"strconv"
	"testing"
	"time"
)

// hintImageOf is an image of n blocks holding the given ones (holes elsewhere).
func hintImageOf(n int, present []int) func(int) [32]byte {
	set := map[int][32]byte{}
	for _, b := range present {
		set[b] = Sum([]byte(fmt.Sprintf("hint block %d", b)))
	}
	return func(i int) [32]byte { return set[i] }
}

// ext4Blocks is two blocks in every 4 GiB segment of n blocks: what a fresh
// mkfs.ext4 leaves (1 TiB: 537 blocks over all 256 segments).
func ext4Blocks(n int) []int {
	var out []int
	for lo := 0; lo < n; lo += 4096 {
		out = append(out, lo)
		if lo+2048 < n {
			out = append(out, lo+2048)
		}
	}
	return out
}

func hintAlloc(s *S3Store, org string, n int, at func(int) [32]byte) (uint64, time.Duration) {
	var a, b runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&a)
	t0 := time.Now()
	s.HintImage(org, n, at)
	d := time.Since(t0)
	runtime.ReadMemStats(&b)
	return b.TotalAlloc - a.TotalAlloc, d
}

// The hints of a 1 TiB image holding two blocks per 4 GiB keep each block's
// group and allocate under 2 MiB, the 2 KiB of members of each of its 512
// groups that hold a block: a group of holes keeps nothing (each of the
// image's 16384 groups allocated its 2 KiB of members before).
func TestHintImageHoleGroupsKeepNothing(t *testing.T) {
	const n = 1 << 20
	org := "org_hint"
	present := ext4Blocks(n)
	at := hintImageOf(n, present)
	s := &S3Store{}
	if a, _ := hintAlloc(s, org, n, at); a > 2<<20 {
		t.Fatalf("hinting a 1 TiB image of %d blocks allocated %.1f MiB, want under 2", len(present), float64(a)/(1<<20))
	}
	for _, blk := range present {
		g := s.bundles.groupOf(org, SHA(at(blk)))
		gi := blk / BundleBlocks
		want := groupMembers(n, at, gi)
		if g == nil || g.key != BundleKey(want) || len(g.members) != len(want) || g.members[blk%BundleBlocks] != SHA(at(blk)) {
			t.Fatalf("block %d: hinted group %+v, want group %d of %d members", blk, g, gi, len(want))
		}
	}
	// A short last group is hinted at its own length.
	m := BundleBlocks*3 + 5
	at2 := hintImageOf(m, []int{1, m - 1})
	s.HintImage(org, m, at2)
	if g := s.bundles.groupOf(org, SHA(at2(m-1))); g == nil || len(g.members) != 5 {
		t.Fatalf("the last group's hint: %+v", g)
	}
}

// TestHintImageScale prints what hinting an image costs at one size
// (VOLIMG_HINTSCALE_GIB), empty and with an ext4 layout's blocks.
func TestHintImageScale(t *testing.T) {
	gib, _ := strconv.Atoi(os.Getenv("VOLIMG_HINTSCALE_GIB"))
	if gib <= 0 {
		t.Skip("set VOLIMG_HINTSCALE_GIB")
	}
	n := gib << 10
	for _, fill := range []string{"empty", "ext4"} {
		var present []int
		if fill == "ext4" {
			present = ext4Blocks(n)
		}
		a, d := hintAlloc(&S3Store{}, "org_scale", n, hintImageOf(n, present))
		fmt.Printf("HINTSCALE gib=%d fill=%s present=%d alloc=%.2fMiB time=%.1fms\n", gib, fill, len(present), float64(a)/(1<<20), float64(d.Microseconds())/1000)
	}
}
