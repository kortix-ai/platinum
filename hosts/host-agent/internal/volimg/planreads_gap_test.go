package volimg

import "testing"

// Frames of one pack a little apart share a ranged read, a range stops at
// coalesceMax, and a gap wider than coalesceGap or another pack starts a new one.
func TestPlanReadsGapFillAndCap(t *testing.T) {
	pk := Sum([]byte("p1"))
	other := Sum([]byte("p2"))
	frame := func(p SHA, off uint64) ChunkRef {
		return ChunkRef{Sha: Sum([]byte{byte(off >> 10)}), Pack: p, Off: off, Stored: 100 << 10, FrameRaw: 256 << 10, Raw: 1}
	}
	// 100 KiB frames 400 KiB apart (300 KiB gap): one read.
	refs := []ChunkRef{frame(pk, 0), frame(pk, 400<<10), frame(pk, 800<<10)}
	if got := planReads(refs); len(got) != 1 || got[0].end != 900<<10 {
		t.Fatalf("near frames: %+v", got)
	}
	// A gap past coalesceGap splits.
	refs = []ChunkRef{frame(pk, 0), frame(pk, 100<<10+coalesceGap+1)}
	if got := planReads(refs); len(got) != 2 {
		t.Fatalf("far frames: %+v", got)
	}
	// Another pack never joins.
	if got := planReads([]ChunkRef{frame(pk, 0), frame(other, 0)}); len(got) != 2 {
		t.Fatalf("two packs: %+v", got)
	}
	// A run is capped at coalesceMax.
	var run []ChunkRef
	for off := uint64(0); off < 40<<20; off += 200 << 10 {
		run = append(run, frame(pk, off))
	}
	for _, r := range planReads(run) {
		if r.end-r.off > coalesceMax {
			t.Fatalf("range %d..%d over the cap", r.off, r.end)
		}
	}
}
