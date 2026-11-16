//go:build linux

package vold

import (
	"bytes"
	"context"
	"testing"
	"time"
)

// TestWriteNeedsTheBaseMapOnlyToReadIt: a partial-unit write whose base map
// segment cannot be loaded fails only if it reads the base; one the epoch
// already holds is written.
func TestWriteNeedsTheBaseMapOnlyToReadIt(t *testing.T) {
	m := newTestMount(t, 2*BlockSize)
	st := newSegStore()
	desc := storeImage(t, st, 2, func(b int64) bool { return true })
	st.fail.Store(true)
	ls := m.ls.Load()
	m.ls.Store(&layerSet{active: ls.active, base: lazyMap(desc, newSegCache(1<<30), st)})
	old := guestReadTimeout
	guestReadTimeout = 300 * time.Millisecond
	t.Cleanup(func() { guestReadTimeout = old })
	ctx := context.Background()
	// A whole unit: nothing below is read.
	if err := m.writeAt(ctx, bytes.Repeat([]byte("a"), UnitSize), 0); err != nil {
		t.Fatalf("whole unit: %v", err)
	}
	// A part of that unit: the epoch holds it.
	if err := m.writeAt(ctx, []byte("bb"), 10); err != nil {
		t.Fatalf("a part of a unit the epoch holds: %v", err)
	}
	// A part of a unit only the base holds: it must be read, and cannot.
	start := time.Now()
	if err := m.writeAt(ctx, []byte("cc"), BlockSize+10); err == nil {
		t.Fatal("a write completed from a base that could not be read")
	}
	if waited := time.Since(start); waited > 5*time.Second {
		t.Fatalf("the write waited %s, past guestReadTimeout", waited)
	}
}

// TestDirtySegmentsLoadBehind: a write loads the base map segments of the
// blocks it dirties in the background, without waiting for them, so the
// commit storing them loads none.
func TestDirtySegmentsLoadBehind(t *testing.T) {
	const segs = 5
	nb := int64(segs * SegmentBlocks)
	m := newTestMount(t, nb*BlockSize)
	st := newSegStore()
	desc := storeImage(t, st, nb, func(b int64) bool { return b%64 == 0 })
	st.delay = 300 * time.Millisecond
	cache := newSegCache(1 << 30)
	base := lazyMap(desc, cache, st)
	ls := m.ls.Load()
	m.ls.Store(&layerSet{active: ls.active, base: base})
	ctx := context.Background()
	var dirty []int64
	start := time.Now()
	for i := int64(0); i < segs; i++ {
		blk := i*SegmentBlocks + 3
		dirty = append(dirty, blk)
		if err := m.writeAt(ctx, bytes.Repeat([]byte{byte(i + 1)}, UnitSize), blk*BlockSize); err != nil {
			t.Fatal(err)
		}
	}
	if took := time.Since(start); took > 200*time.Millisecond {
		t.Fatalf("%d writes took %s: the write path waited for a segment load", segs, took)
	}
	deadline := time.Now().Add(5 * time.Second)
	for cache.loads.Load() < segs {
		if time.Now().After(deadline) {
			t.Fatalf("%d of %d dirtied segments loaded behind", cache.loads.Load(), segs)
		}
		time.Sleep(10 * time.Millisecond)
	}
	before := st.total()
	// The commit's map work: hold the base's dirty segments, copy them.
	if err := base.Hold(ctx, dirty); err != nil {
		t.Fatal(err)
	}
	next := base.Clone()
	if err := next.Own(ctx, dirty); err != nil {
		t.Fatal(err)
	}
	if n := st.total() - before; n != 0 {
		t.Fatalf("the commit loaded %d segments itself", n)
	}
	// A closed mount starts none.
	m.cancelBg()
	m.closed.Store(true)
	cold := lazyMap(desc, newSegCache(1<<30), st)
	m.dirtySegsBehind(cold, 0, nb-1)
	time.Sleep(50 * time.Millisecond)
	if n := st.total() - before; n != 0 {
		t.Fatalf("a closed mount loaded %d segments", n)
	}
}
