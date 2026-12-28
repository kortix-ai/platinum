//go:build linux

package vold

import (
	"context"
	"slices"
	"testing"
)

// A mount that changed no file still commits: the guest's mount and unmount
// rewrite ext4's own metadata (the superblock, the journal), and those blocks
// must outlive the overlay. Rig 2026-11-01 (bugs 01 and 03): sandboxes that
// wrote nothing authored a commit at boot (16 dirty blocks) and another at
// their delete, 0 paths changed, and every one on a sub_path mount queued a
// merge; a create on the volume then waited on those merges as a departing
// writer's last data. A sub_path mount's commit of nothing but the sync's own
// copies was never foreign-only either.
//
// The commit says what it is: Unchanged when its file index is its base's
// (a merge of it would change nothing on head), ForeignOnly for copies alone,
// on a sub_path mount as on a whole-volume one. The control plane records
// either without queueing a merge.

// flagIndex is fakeIndex with the delta's verdicts set.
type flagIndex struct {
	fakeIndex
	unchanged, foreign bool
	removed            []RemovedCopy
	theirs             []string // ForeignRemoved
}

func (x flagIndex) Build(ctx context.Context, r IndexReq) (IndexResult, error) {
	res, err := x.fakeIndex.Build(ctx, r)
	res.Unchanged, res.ForeignOnly, res.Removed, res.ForeignRemoved = x.unchanged, x.foreign, x.removed, x.theirs
	return res, err
}

func TestACommitOfNoFileChangeSaysSo(t *testing.T) {
	cases := []struct {
		name          string
		sub           string
		idx           flagIndex
		wantUnchanged bool
		wantForeign   bool
	}{
		{name: "sub_path, metadata only", sub: "a", idx: flagIndex{unchanged: true}, wantUnchanged: true},
		{name: "whole volume, metadata only", idx: flagIndex{unchanged: true}, wantUnchanged: true},
		{name: "sub_path, the sync's copies only", sub: "b", idx: flagIndex{foreign: true}, wantForeign: true},
		{name: "sub_path, a file of its own", sub: "a", idx: flagIndex{}},
		{name: "a file of its own, and a removal that a sync made", idx: flagIndex{theirs: []string{"d/"}}},
		// A placed copy the guest removed is the mount's own change, whatever
		// the delta says.
		{name: "a removed copy", sub: "a", idx: flagIndex{unchanged: true, foreign: true, removed: []RemovedCopy{{Path: "x", Vid: "v"}}}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			m, cp, _ := newFastMount(t, 8*BlockSize, true)
			c.idx.pageBytes = 64
			m.d.cfg.Index = c.idx
			m.st.SubPath = c.sub
			m.st.BaseRef.IndexSha = "base-index"
			if err := m.writeAt(context.Background(), []byte("ext4 superblock and journal"), 0); err != nil {
				t.Fatal(err)
			}
			if _, err := m.commitEpoch(context.Background(), takeEpoch(t, m)); err != nil {
				t.Fatal(err)
			}
			if len(cp.reqs) != 1 {
				t.Fatalf("%d submits, want the commit recorded (its blocks are the device's)", len(cp.reqs))
			}
			r := cp.reqs[0]
			if r.Unchanged != c.wantUnchanged || r.ForeignOnly != c.wantForeign {
				t.Fatalf("unchanged=%v foreignOnly=%v, want %v %v", r.Unchanged, r.ForeignOnly, c.wantUnchanged, c.wantForeign)
			}
			if !slices.Equal(r.Stats.ForeignRemoved, c.idx.theirs) {
				t.Fatalf("the removals that are not its own: %q, want %q", r.Stats.ForeignRemoved, c.idx.theirs)
			}
		})
	}
}

func TestUnchangedIndexNeedsAnIndexOfBoth(t *testing.T) {
	same := IndexResult{}
	if !unchangedIndex(nil, false, false, "i", "i", same) {
		t.Fatal("an index identical to the base's is unchanged")
	}
	if !unchangedIndex(nil, false, false, "i2", "i", IndexResult{Unchanged: true}) {
		t.Fatal("an empty delta is unchanged")
	}
	for name, ok := range map[string]bool{
		"pending":     unchangedIndex(nil, true, false, "i", "i", same),
		"carrier":     unchangedIndex(nil, false, true, "i", "i", same),
		"no index":    unchangedIndex(nil, false, false, "", "", IndexResult{Unchanged: true}),
		"no base":     unchangedIndex(nil, false, false, "i", "", IndexResult{Unchanged: true}),
		"different":   unchangedIndex(nil, false, false, "i2", "i", same),
		"index error": unchangedIndex(context.Canceled, false, false, "i", "i", same),
	} {
		if ok {
			t.Errorf("%s: read as unchanged", name)
		}
	}
}
