//go:build linux

package vold

import (
	"bytes"
	"context"
	"testing"
)

// A commit carries what its mount holds unsaved once it lands: the epoch it
// took no longer counts, a write after its cut does, and the figure's save
// sequence is the one the mount reports from then on, above any sample taken
// while the commit's epoch was still counted.
func TestCommitCarriesWhatStaysUnsaved(t *testing.T) {
	m, cp, _ := newFastMount(t, 8*BlockSize, false)
	ctx := context.Background()
	if err := m.writeAt(ctx, bytes.Repeat([]byte("a"), 3*BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	if err := m.writeAt(ctx, bytes.Repeat([]byte("b"), 4096), 5*BlockSize); err != nil {
		t.Fatal(err)
	}
	before := m.Stats()
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	after := m.Stats()
	got := cp.reqs[0].SaveAfter
	if got == nil {
		t.Fatal("the commit carries no save figure")
	}
	if got.Seq <= before.SaveSeq || got.Seq != after.SaveSeq {
		t.Fatalf("save seq: before %d, figure %d, after %d", before.SaveSeq, got.Seq, after.SaveSeq)
	}
	if got.DirtyBytes != after.DirtyBytes || got.DirtyBytes == 0 || got.DirtyBytes >= before.DirtyBytes {
		t.Fatalf("dirty bytes: before %d, figure %d, after %d", before.DirtyBytes, got.DirtyBytes, after.DirtyBytes)
	}

	// Nothing written after the next cut: the figure is clean.
	e2 := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e2); err != nil {
		t.Fatal(err)
	}
	got2 := cp.reqs[1].SaveAfter
	if got2 == nil || got2.DirtyBytes != 0 || got2.Seq <= got.Seq || got2.UnsavedSince != "" {
		t.Fatalf("second figure %+v after %+v", got2, got)
	}
}
