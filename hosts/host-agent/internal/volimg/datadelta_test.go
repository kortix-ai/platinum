package volimg

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"os/exec"
	"strings"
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

// overwriteWith is overwriteInPlace with a block of given bytes.
func overwriteWith(r *deltaRig, p string, blk uint64, data []byte) {
	r.t.Helper()
	e, ok, err := r.base.Lookup(r.ctx, p)
	r.must(err)
	if !ok || len(e.Extents) == 0 {
		r.t.Fatalf("%s: no data in the base index", p)
	}
	off := e.Extents[0].ImageOff + blk*FSBlockSize
	prev := r.raw
	r.raw = func() {
		if prev != nil {
			prev()
		}
		_, err := r.f.WriteAt(data, int64(off))
		r.must(err)
	}
}

// Data that reads as a directory block, an extent tree node or an xattr
// block is still data: written in place, it reaches the merge.
func TestDeltaCatchesDataThatLooksLikeFsMetadata(t *testing.T) {
	le := binary.LittleEndian
	int32s := make([]byte, FSBlockSize) // an int32 array of 4096s: one record that tiles the block
	for i := 0; i < FSBlockSize; i += 4 {
		le.PutUint32(int32s[i:], 4096)
	}
	extentNode := make([]byte, FSBlockSize) // as in a file holding an ext4 image
	le.PutUint16(extentNode[0:], 0xF30A)
	le.PutUint16(extentNode[4:], 340)
	xattr := make([]byte, FSBlockSize)
	le.PutUint32(xattr[0:], 0xEA020000)
	le.PutUint32(xattr[4:], 1)
	for _, c := range []struct {
		name string
		data []byte
	}{{"int32 array", int32s}, {"extent node", extentNode}, {"xattr block", xattr}} {
		t.Run(c.name, func(t *testing.T) {
			if _, _, _, ok := parseDirBlock(int32s); !ok {
				t.Fatal("the int32 array does not read as a directory block")
			}
			r := newDeltaRig(t)
			r.commit("populate", func(fs *Volfs) {
				populate(r, fs)
				mkfilled(r, fs, "a/data", 4, 'x')
			})
			before := r.base
			overwriteWith(r, "a/data", 1, c.data)
			r.commit("pwrite a/data", func(fs *Volfs) {})
			requireApplied(t, r, before, "a/data")
		})
	}
}

// requireNoDataWalk checks that the last commit found nothing to look up.
func requireNoDataWalk(t *testing.T, r *deltaRig, what string) {
	t.Helper()
	if st := r.stats[len(r.stats)-1]; st.DataBlocks > 0 || st.DataWalk {
		t.Fatalf("%s: read the base for the owners of data written in place: %+v", what, st)
	}
}

// Blocks pt-volfs reports no extents for are still accounted for by their
// inodes: slow symlinks (a target of 60 bytes or more), and files unlinked
// while open, whose inodes stay in use with no link. None of them makes the
// delta read the base for owners.
func TestDeltaAccountsForBlocksOfInodesWithNoExtents(t *testing.T) {
	r := newDeltaRig(t)
	long := strings.Repeat("node_modules/.pnpm/pkg@1.0.0/", 4)
	r.commit("populate", func(fs *Volfs) {
		populate(r, fs)
		mkfilled(r, fs, "a/tmp", 3, 'x')
		mkfilled(r, fs, "a/tmp2", 3, 'x')
	})
	r.commit("slow symlinks", func(fs *Volfs) {
		for i := 0; i < 20; i++ {
			_, err := fs.Symlink(fmt.Sprintf("b/ln%d", i), fmt.Sprintf("%s%d", long, i), Attrs{Mode: 0o777, MtimeNs: 1_700_000_000_000_000_000})
			r.must(err)
		}
	})
	fs := r.open(false)
	e, err := fs.Stat("b/ln0")
	fs.Kill()
	if err != nil || e.Type != TypeSymlink || len(e.Target) < 60 {
		t.Fatalf("no slow symlink: %+v %v", e, err)
	}
	requireNoDataWalk(t, r, "slow symlinks")
	// pt-volfs gives a new inode generation 0 and reuses the lowest free
	// inode: a link removed and made again in one commit can leave its
	// inode's bytes as they were, which no kernel does. Kept apart.
	r.commit("symlinks removed", func(fs *Volfs) {
		for i := 0; i < 20; i += 2 {
			r.must(fs.Remove(fmt.Sprintf("b/ln%d", i), false))
		}
	})
	requireNoDataWalk(t, r, "symlinks removed")
	r.commit("more made", func(fs *Volfs) {
		for i := 0; i < 20; i += 2 {
			_, err := fs.Symlink(fmt.Sprintf("a/new%d", i), long+"x", Attrs{Mode: 0o777, MtimeNs: 1_700_000_000_000_000_000})
			r.must(err)
		}
	})
	requireNoDataWalk(t, r, "more made")

	var ino, ino2 uint64
	r.commit("unlink a/tmp and a/tmp2 while open", func(fs *Volfs) {
		ino, ino2 = inoOf(r, fs, "a/tmp"), inoOf(r, fs, "a/tmp2")
		debugfs(r, "unlink /a/tmp", fmt.Sprintf("sif <%d> links_count 0", ino),
			"unlink /a/tmp2", fmt.Sprintf("sif <%d> links_count 0", ino2),
			fmt.Sprintf("sif <%d> dtime %d", ino, ino2), fmt.Sprintf("ssv last_orphan %d", ino))
	})
	// Written while open, its inode updated (a candidate pt-volfs reads as
	// free) or not (one only the orphan list names).
	tmpExt, tmp2Ext := r.rawExtent(ino), r.rawExtent(ino2)
	r.raw = func() {
		_, err := r.f.WriteAt(bytes.Repeat([]byte{'y'}, FSBlockSize), int64(tmpExt))
		r.must(err)
		_, err = r.f.WriteAt(bytes.Repeat([]byte{'y'}, FSBlockSize), int64(tmp2Ext+FSBlockSize))
		r.must(err)
	}
	debugfs(r, fmt.Sprintf("sif <%d> mtime 20250101000000", ino))
	r.commit("write the unlinked files", func(fs *Volfs) {})
	requireNoDataWalk(t, r, "unlinked files written")
	r.raw = func() {
		_, err := r.f.WriteAt(bytes.Repeat([]byte{'z'}, FSBlockSize), int64(tmp2Ext))
		r.must(err)
	}
	r.commit("write the orphan only the list names", func(fs *Volfs) {})
	requireNoDataWalk(t, r, "orphan written")
}

// rawExtent is the image offset of the first block ino holds, read off
// debugfs (the inode may have no path for pt-volfs to stat).
func (r *deltaRig) rawExtent(ino uint64) uint64 {
	r.t.Helper()
	out, err := exec.Command("debugfs", "-R", fmt.Sprintf("bmap <%d> 0", ino), r.img).Output()
	r.must(err)
	var b uint64
	if _, err := fmt.Sscan(strings.TrimSpace(string(out)), &b); err != nil || b == 0 {
		r.t.Fatalf("bmap <%d>: %q %v", ino, out, err)
	}
	return b * FSBlockSize
}

// On a layout the block map cannot read (bigalloc: a bitmap bit is a
// cluster), group metadata and free blocks cannot be told from data: the
// delta makes no data check rather than read the base on every commit.
func TestDeltaMakesNoDataCheckOnAnUnmappedLayout(t *testing.T) {
	r := newDeltaRigMkfs(t, 256<<20, "-O", "bigalloc", "-C", "16384")
	r.commit("populate", func(fs *Volfs) { populate(r, fs) })
	r.commit("create and remove", func(fs *Volfs) {
		mkfile(r, fs, "b/x")
		r.must(fs.Remove("a/f0", false))
	})
	st := r.stats[len(r.stats)-1]
	if st.DataWalk || st.DataBlocks > 0 || !st.DataUnmapped {
		t.Fatalf("read the base for owners on an unmapped layout: %+v", st)
	}
}
