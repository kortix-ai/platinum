package vold

import (
	"bytes"
	"context"
	"fmt"
	"sync/atomic"
	"testing"
	"time"
)

// oldMap is the whole-map image this package kept before maps were read
// lazily: every block in memory, and the segment shas the last descriptor
// named. Its Describe is the oracle the lazy map's output must match byte
// for byte.
type oldMap struct {
	SizeBytes int64
	Blocks    []Sha
	segShas   []*string
}

func oldMapOf(desc *ImageDesc, blocks []Sha) *oldMap {
	return &oldMap{SizeBytes: desc.SizeBytes, Blocks: append([]Sha(nil), blocks...), segShas: append([]*string(nil), desc.Segments...)}
}

func (m *oldMap) clone() *oldMap {
	return &oldMap{SizeBytes: m.SizeBytes, Blocks: append([]Sha(nil), m.Blocks...), segShas: append([]*string(nil), m.segShas...)}
}

func (m *oldMap) growTo(size int64) {
	nb := (size + BlockSize - 1) / BlockSize
	old := int64(len(m.Blocks))
	if nb <= old {
		return
	}
	m.Blocks = append(m.Blocks, make([]Sha, nb-old)...)
	m.SizeBytes = nb * BlockSize
	if old%SegmentBlocks != 0 {
		if last := int(old / SegmentBlocks); last < len(m.segShas) {
			m.segShas[last] = nil
		}
	}
	for len(m.segShas) < nSegs(nb) {
		m.segShas = append(m.segShas, nil)
	}
}

// describe is the old ImageMap.Describe, verbatim but for names.
func (m *oldMap) describe(dirtySegs map[int]bool) (*ImageDesc, map[int][]byte) {
	nb := int64(len(m.Blocks))
	nseg := nSegs(nb)
	d := &ImageDesc{V: 1, BlockSize: BlockSize, SizeBytes: m.SizeBytes, SegmentBlocks: SegmentBlocks, Segments: make([]*string, nseg), FS: ImageFS{Type: "ext4", BlockSize: 4096}}
	bodies := map[int][]byte{}
	for s := 0; s < nseg; s++ {
		lo := int64(s) * SegmentBlocks
		hi := min(lo+SegmentBlocks, nb)
		nonZero := false
		for _, b := range m.Blocks[lo:hi] {
			if !b.IsZero() {
				nonZero = true
				d.NonZeroBlocks++
			}
		}
		if !dirtySegs[s] && s < len(m.segShas) && (m.segShas[s] != nil || !nonZero) {
			d.Segments[s] = m.segShas[s]
			continue
		}
		if !nonZero {
			d.Segments[s] = nil
			continue
		}
		body := EncodeSegment(m.Blocks[lo:hi])
		h := sum(body).String()
		d.Segments[s] = &h
		bodies[s] = body
	}
	m.segShas = append(m.segShas[:0], d.Segments...)
	return d, bodies
}

// goldenWrite is one commit: blocks set (a zero sha is a block that became
// a hole), an optional grow, and the segment indexes whose maps/ write
// fails on this host.
type goldenWrite struct {
	name   string
	set    map[int64]Sha
	grow   int64 // new size in bytes, 0 = none
	unsave map[int]bool
}

func TestImageMapGoldenAgainstWholeMap(t *testing.T) {
	ctx := context.Background()
	const nb = 3*SegmentBlocks + 100 // a short last segment
	st := newSegStore()
	// The first image, as the old code described it.
	start := make([]Sha, nb)
	for b := int64(0); b < nb; b++ {
		if b%7 == 0 && b/SegmentBlocks != 1 { // segment 1 all holes
			start[b] = testBlockSha(b)
		}
	}
	old := &oldMap{SizeBytes: nb * BlockSize, Blocks: start}
	desc0, bodies0 := old.describe(map[int]bool{0: true, 1: true, 2: true, 3: true})
	for _, b := range bodies0 {
		st.bodies[sum(b).String()] = b
	}
	// A cache of two segments: loads, evictions and Peek misses run.
	cache := newSegCache(2 * SegmentBlocks * 32)
	base := lazyMap(desc0, cache, st)

	v := func(b, gen int64) Sha { return testBlockSha(b + gen<<40) }
	writes := []goldenWrite{
		{name: "holes to data, in the short last segment too", set: map[int64]Sha{1: v(1, 1), 3*SegmentBlocks + 99: v(3*SegmentBlocks+99, 1), SegmentBlocks + 5: v(SegmentBlocks+5, 1)}},
		{name: "data to holes, emptying a segment", set: map[int64]Sha{SegmentBlocks + 5: {}, 0: {}}},
		{name: "a noop: the same shas again", set: map[int64]Sha{1: v(1, 1), 7: testBlockSha(7)}},
		{name: "a maps/ write that fails", set: map[int64]Sha{14: v(14, 2), 2*SegmentBlocks + 3: v(2*SegmentBlocks+3, 2)}, unsave: map[int]bool{0: true}},
		{name: "after the failed write: the kept segment again", set: map[int64]Sha{21: {}, 3 * SegmentBlocks: v(3*SegmentBlocks, 3)}},
		{name: "a grow past the short segment, which the commit does not touch", set: map[int64]Sha{2*SegmentBlocks + 9: v(2*SegmentBlocks+9, 4)}, grow: (5*SegmentBlocks + 10) * BlockSize},
		{name: "a write into the grown range", set: map[int64]Sha{5*SegmentBlocks + 9: v(5*SegmentBlocks+9, 5), 4 * SegmentBlocks: v(4*SegmentBlocks, 5), 3*SegmentBlocks + 200: v(3*SegmentBlocks+200, 5)}},
	}
	var last *ImageDesc
	commit := func(t *testing.T, base *ImageMap, old *oldMap, w goldenWrite) (*ImageMap, *oldMap, *ImageDesc) {
		t.Helper()
		// The old commit: a clone, its blocks set, the dirty segments
		// described again.
		onext := old.clone()
		if w.grow > 0 {
			onext.growTo(w.grow)
		}
		dirtySegs := map[int]bool{}
		var dirty []int64
		for b, s := range w.set {
			onext.Blocks[b] = s
			dirtySegs[int(b/SegmentBlocks)] = true
			dirty = append(dirty, b)
		}
		want, wantBodies := onext.describe(dirtySegs)
		// The new commit, as commitEpoch runs it.
		if err := base.Hold(ctx, dirty); err != nil {
			t.Fatal(err)
		}
		next := base.Clone()
		if w.grow > 0 {
			next.growTo(w.grow)
		}
		if err := next.Own(ctx, dirty); err != nil {
			t.Fatal(err)
		}
		for b, s := range w.set {
			next.Set(b, s)
		}
		got, gotBodies, err := next.Describe(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got.Canonical(), want.Canonical()) {
			t.Fatalf("%s: image.json differs\n got %s\nwant %s", w.name, got.Canonical(), want.Canonical())
		}
		if len(gotBodies) != len(wantBodies) {
			t.Fatalf("%s: %d segment objects, want %d", w.name, len(gotBodies), len(wantBodies))
		}
		for i, b := range wantBodies {
			if !bytes.Equal(gotBodies[i], b) {
				t.Fatalf("%s: segment %d object differs", w.name, i)
			}
		}
		stored := map[int]bool{}
		for i, b := range gotBodies {
			// The object store has every body (the commit uploaded it);
			// only this host's maps/ copy may be missing.
			st.bodies[sum(b).String()] = b
			if !w.unsave[i] {
				stored[i] = true
			}
		}
		next.seal(got, stored)
		return next, onext, got
	}
	for _, w := range writes {
		base, old, last = commit(t, base, old, w)
	}
	// Every block reads as the whole map holds it.
	for b := int64(0); b < int64(len(old.Blocks)); b++ {
		if s, err := base.Get(ctx, b); err != nil || s != old.Blocks[b] {
			t.Fatalf("block %d: %v %v, want %v", b, s, err, old.Blocks[b])
		}
	}
	// A fork: another host opens the last image with a cold cache, and
	// commits on it.
	fork := lazyMap(last, newSegCache(SegmentBlocks*32), st)
	ofork := oldMapOf(last, old.Blocks)
	fw := goldenWrite{name: "a fork's commit", set: map[int64]Sha{2: v(2, 6), 4*SegmentBlocks + 1: {}, 5*SegmentBlocks + 9: {}}}
	commit(t, fork, ofork, fw)
}

// TestImageMapSealKeepsTheCount: a segment whose maps/ write failed stays the
// map's own, and the counts of later commits do not drift.
func TestImageMapSealKeepsTheCount(t *testing.T) {
	ctx := context.Background()
	st := newSegStore()
	desc := storeImage(t, st, 2*SegmentBlocks, func(b int64) bool { return b%3 == 0 })
	m := lazyMap(desc, newSegCache(1<<30), st)
	truth := desc.NonZeroBlocks
	step := func(blk int64, s Sha, unsave bool) {
		t.Helper()
		was, err := m.Get(ctx, blk)
		if err != nil {
			t.Fatal(err)
		}
		next := m.Clone()
		if err := next.Own(ctx, []int64{blk}); err != nil {
			t.Fatal(err)
		}
		next.Set(blk, s)
		switch {
		case was.IsZero() && !s.IsZero():
			truth++
		case !was.IsZero() && s.IsZero():
			truth--
		}
		d, bodies, err := next.Describe(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if d.NonZeroBlocks != truth {
			t.Fatalf("set %d: nonZeroBlocks %d, want %d", blk, d.NonZeroBlocks, truth)
		}
		stored := map[int]bool{}
		for i, b := range bodies {
			st.bodies[sum(b).String()] = b
			stored[i] = !unsave
		}
		next.seal(d, stored)
		if unsave {
			if next.segs[blk/SegmentBlocks].sealed.Load() != nil {
				t.Fatal("a segment whose file was not written was sealed")
			}
		} else if next.segs[blk/SegmentBlocks].sealed.Load() == nil {
			t.Fatal("a stored segment was not sealed")
		}
		m = next
	}
	step(1, testBlockSha(1), true)
	step(2, testBlockSha(2), false)
	step(4, testBlockSha(4), true)
	step(0, Sha{}, true)
	step(SegmentBlocks+1, testBlockSha(SegmentBlocks+1), false)
	step(5, testBlockSha(5), false)
}

// TestImageMapShortStoredSegment: a stored segment shorter than the image
// names it for reads its tail as holes, as loadImage read it.
func TestImageMapShortStoredSegment(t *testing.T) {
	ctx := context.Background()
	st := newSegStore()
	short := make([]Sha, 100)
	for i := range short {
		short[i] = testBlockSha(int64(i))
	}
	body := EncodeSegment(short)
	h := sum(body).String()
	st.bodies[h] = body
	desc := &ImageDesc{V: 1, BlockSize: BlockSize, SizeBytes: SegmentBlocks * BlockSize, SegmentBlocks: SegmentBlocks, Segments: []*string{&h}, NonZeroBlocks: 100, FS: ImageFS{Type: "ext4", BlockSize: 4096}}
	m := lazyMap(desc, newSegCache(1<<30), st)
	if s, err := m.Get(ctx, 99); err != nil || s != testBlockSha(99) {
		t.Fatalf("block 99: %v %v", s, err)
	}
	if s, err := m.Get(ctx, 100); err != nil || !s.IsZero() {
		t.Fatalf("block 100 past the stored segment: %v %v", s, err)
	}
	if s, ok := m.Peek(SegmentBlocks - 1); !ok || !s.IsZero() {
		t.Fatalf("Peek past the stored segment: %v %v", s, ok)
	}
	next := m.Clone()
	if err := next.Own(ctx, []int64{200}); err != nil {
		t.Fatal(err)
	}
	next.Set(200, testBlockSha(200))
	d, bodies, err := next.Describe(ctx)
	if err != nil || d.NonZeroBlocks != 101 || len(bodies) != 1 {
		t.Fatalf("describe: %d blocks, %d bodies, %v", d.NonZeroBlocks, len(bodies), err)
	}
}

// TestImageMapFetchRetriesWhileWaited: a segment fetch that fails is tried
// again for as long as a reader waits, a reader on a deadline gives up on
// its own, and a failed load does not stick.
func TestImageMapFetchRetriesWhileWaited(t *testing.T) {
	st := newSegStore()
	desc := storeImage(t, st, SegmentBlocks, func(b int64) bool { return true })
	var fails atomic.Int32
	fails.Store(3)
	flaky := func(ctx context.Context, sha string) ([]byte, error) {
		if fails.Add(-1) >= 0 {
			return nil, fmt.Errorf("store down")
		}
		return st.fetch(ctx, sha)
	}
	m := newImageMap(desc, &segSource{cache: newSegCache(1 << 30), org: "org", fetch: flaky})
	// A root read: no deadline, it waits the failures out.
	if s, err := m.Get(context.Background(), 3); err != nil || s != testBlockSha(3) {
		t.Fatalf("a read with no deadline: %v %v", s, err)
	}
	// A reader on a deadline gets its deadline, and the next reader is not
	// handed that failure.
	st2 := newSegStore()
	desc2 := storeImage(t, st2, SegmentBlocks, func(b int64) bool { return b%2 == 0 })
	st2.fail.Store(true)
	m2 := newImageMap(desc2, &segSource{cache: newSegCache(1 << 30), org: "org", fetch: st2.fetch})
	short, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	if _, err := m2.Get(short, 2); err == nil {
		t.Fatal("a read on a deadline did not give up")
	}
	st2.fail.Store(false)
	if s, err := m2.Get(context.Background(), 2); err != nil || s != testBlockSha(2) {
		t.Fatalf("after the store came back: %v %v", s, err)
	}
}
