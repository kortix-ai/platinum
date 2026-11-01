package volimg

import (
	"bytes"
	"context"
	"fmt"
	"testing"
)

// mkfilled makes p with nblk blocks and fills them with fill.
func mkfilled(r *deltaRig, fs *Volfs, p string, nblk uint64, fill byte) *Entry {
	r.t.Helper()
	e, err := fs.Create(p, Attrs{Mode: 0o644, MtimeNs: 1_700_000_000_000_000_000}, nblk*FSBlockSize, []AllocRun{{LBlk: 0, NBlk: nblk, Phase: NoPhase}})
	r.must(err)
	for _, x := range e.Extents {
		_, err := r.f.WriteAt(bytes.Repeat([]byte{fill}, int(x.Len)), int64(x.ImageOff))
		r.must(err)
	}
	return e
}

// overwriteInPlace writes over block blk of p's data straight into the
// image, as a guest pwrite whose inode update never reached the disk does
// (fdatasync, then the guest killed before the journal commits the times;
// or a lazytime mount): the data blocks change, the inode does not.
func overwriteInPlace(r *deltaRig, p string, blk uint64, fill byte) {
	r.t.Helper()
	e, ok, err := r.base.Lookup(r.ctx, p)
	r.must(err)
	if !ok || len(e.Extents) == 0 {
		r.t.Fatalf("%s: no data in the base index", p)
	}
	off := e.Extents[0].ImageOff + blk*FSBlockSize
	r.raw = func() {
		_, err := r.f.WriteAt(bytes.Repeat([]byte{fill}, FSBlockSize), int64(off))
		r.must(err)
	}
}

// requireApplied checks that the commit just made carries p as its own
// write: a side or sub_path commit's merge applies exactly the paths whose
// vid differs from its base's (Diff), and only its own vid's (SideVid).
func requireApplied(t *testing.T, r *deltaRig, before *Index, p string) {
	t.Helper()
	ctx := context.Background()
	e, ok, err := r.base.Lookup(ctx, p)
	r.must(err)
	if !ok {
		t.Fatalf("%s missing from the commit's index", p)
	}
	changes, err := Diff(ctx, before, r.base)
	r.must(err)
	h := NewHeadView(before)
	own := VidOf(fmt.Sprintf("vc_01J%023d", r.n)) // the commit just made
	if e.Vid != own {
		t.Errorf("%s keeps an older version's vid", p)
	}
	plan, err := PlanJobOpts(ctx, h, before, r.base, changes, "", PlanOpts{SideVid: own})
	r.must(err)
	for _, a := range plan.Actions {
		if a.Kind == ActPut && a.Path == p {
			return
		}
	}
	t.Fatalf("%s: a data-only write is not in the side commit's merge (diff %d changes, plan %d actions): it is lost", p, len(changes), len(plan.Actions))
}

// An in-place write whose inode never changed is a change of the file: the
// commit gives it a new version, so a side or sub_path merge applies it.
func TestDeltaCatchesADataOnlyWrite(t *testing.T) {
	r := newDeltaRig(t)
	r.commit("populate", func(fs *Volfs) {
		populate(r, fs)
		mkfilled(r, fs, "a/data", 4, 'x')
	})
	before := r.base
	overwriteInPlace(r, "a/data", 2, 'y')
	r.commit("pwrite a/data, inode untouched", func(fs *Volfs) {})
	requireApplied(t, r, before, "a/data")
	if st := r.stats[len(r.stats)-1]; st.FullRescan || !st.DataWalk || st.DataOwners != 1 {
		t.Fatalf("a data-only write not found by its blocks' owner: %+v", st)
	}
}

// The same when another inode in the file's inode-table block changed: the
// file is then a candidate whose inode reads the same.
func TestDeltaCatchesADataOnlyWriteBesideAChangedInode(t *testing.T) {
	r := newDeltaRig(t)
	r.commit("populate", func(fs *Volfs) {
		populate(r, fs)
		mkfilled(r, fs, "a/data", 4, 'x')
		mkfile(r, fs, "a/next")
	})
	before := r.base
	overwriteInPlace(r, "a/data", 0, 'y')
	r.commit("chmod a/next, pwrite a/data", func(fs *Volfs) {
		_, err := fs.SetAttr("a/next", Attrs{Mode: 0o600, MtimeNs: 1_700_000_000_000_000_000}, false, nil)
		r.must(err)
	})
	if st := r.stats[len(r.stats)-1]; st.CandidateInodes == 0 {
		t.Fatalf("no candidates: %+v", st)
	}
	requireApplied(t, r, before, "a/data")
}

// The full rescan catches it too.
func TestFullRescanCatchesADataOnlyWrite(t *testing.T) {
	r := newDeltaRig(t)
	r.commit("populate", func(fs *Volfs) {
		populate(r, fs)
		mkfilled(r, fs, "b/data", 3, 'x')
	})
	old := maxDirentScan
	maxDirentScan = -1
	t.Cleanup(func() { maxDirentScan = old })
	before := r.base
	overwriteInPlace(r, "b/data", 1, 'y')
	r.commit("pwrite b/data, full rescan", func(fs *Volfs) { mkfile(r, fs, "a/new") })
	if st := r.stats[len(r.stats)-1]; !st.FullRescan {
		t.Fatalf("no full rescan: %+v", st)
	}
	requireApplied(t, r, before, "b/data")
}

// A commit that wrote no file's data gives no unchanged file a new version.
func TestDeltaLeavesUnwrittenFilesAlone(t *testing.T) {
	r := newDeltaRig(t)
	r.commit("populate", func(fs *Volfs) {
		populate(r, fs)
		mkfilled(r, fs, "a/data", 4, 'x')
	})
	before := r.base
	r.commit("create b/x", func(fs *Volfs) { mkfile(r, fs, "b/x") })
	changes, err := Diff(r.ctx, before, r.base)
	r.must(err)
	for _, c := range changes {
		if c.Path == "a/data" {
			t.Fatalf("a/data changed with no write to it")
		}
	}
	if st := r.stats[len(r.stats)-1]; st.DataWalk || st.DataBlocks > 0 {
		t.Fatalf("a commit of metadata alone walked the base for data owners: %+v", st)
	}
}
