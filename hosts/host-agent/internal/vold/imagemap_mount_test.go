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
