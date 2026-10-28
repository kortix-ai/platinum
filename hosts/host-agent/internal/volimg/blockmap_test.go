package volimg

import (
	"fmt"
	"testing"
)

// mkdata creates p with nblk blocks of nonzero data.
func mkdata(r *deltaRig, fs *Volfs, p string, nblk uint64) *Entry {
	r.t.Helper()
	e, err := fs.Create(p, Attrs{Mode: 0o644, MtimeNs: 1_700_000_000_000_000_000}, nblk*4096, []AllocRun{{LBlk: 0, NBlk: nblk, Phase: NoPhase}})
	r.must(err)
	fill := make([]byte, 4096)
	for i := range fill {
		fill[i] = byte(i*7 + 1)
	}
	for _, x := range e.Extents {
		for off := uint64(0); off < x.Len; off += 4096 {
			_, err := r.f.WriteAt(fill, int64(x.ImageOff+off))
			r.must(err)
		}
	}
	return e
}

// discard removes p and zeroes the blocks its files held: what the
// guest's discard mount option makes of a delete, every freed block a dirty
// one. The blocks are zeroed at once, before a later change can reuse them.
func discard(r *deltaRig, fs *Volfs, p string, recursive bool) {
	r.t.Helper()
	var exts []Extent
	var walk func(p string)
	walk = func(p string) {
		e, err := fs.Stat(p)
		r.must(err)
		exts = append(exts, e.Extents...)
		if e.Type == TypeDir {
			des, err := fs.ReadDir(uint32(e.Ino))
			r.must(err)
			for _, de := range des {
				walk(p + "/" + de.Name)
			}
		}
	}
	walk(p)
	r.must(fs.Remove(p, recursive))
	zero := make([]byte, 4096)
	for _, x := range exts {
		for off := uint64(0); off < x.Len; off += 4096 {
			_, err := r.f.WriteAt(zero, int64(x.ImageOff+off))
			r.must(err)
		}
	}
}

// The block bitmaps blockMap reads say what the helper's own accounting
// does: every file block is in use, a removed file's are free again, and
// the in-use count is the filesystem's.
func TestBlockMapMatchesTheImage(t *testing.T) {
	r := newDeltaRig(t)
	var kept, gone *Entry
	r.commit("files", func(fs *Volfs) {
		populate(r, fs)
		kept = mkdata(r, fs, "a/kept", 300)
		gone = mkdata(r, fs, "a/gone", 200)
	})
	r.commit("rm a/gone", func(fs *Volfs) { r.must(fs.Remove("a/gone", false)) })
	fs := r.open(false)
	defer fs.Kill()
	g, err := fs.Geometry()
	r.must(err)
	sfs, err := fs.StatFS()
	r.must(err)
	m := newBlockMap(fs.img, g.BlockSize)
	if !m.ok {
		t.Fatal("blockMap could not read the superblock")
	}
	used := uint64(0)
	for b := uint64(0); b < sfs.Blocks; b++ {
		if m.used(b) {
			used++
		}
	}
	if want := sfs.Blocks - sfs.FreeBlocks; used != want {
		t.Fatalf("%d blocks in use by the bitmaps, the fs counts %d", used, want)
	}
	for _, x := range kept.Extents {
		for b := x.ImageOff / 4096; b < (x.ImageOff+x.Len)/4096; b++ {
			if !m.used(b) {
				t.Fatalf("block %d of a/kept is free", b)
			}
		}
	}
	for _, x := range gone.Extents {
		for b := x.ImageOff / 4096; b < (x.ImageOff+x.Len)/4096; b++ {
			if m.used(b) {
				t.Fatalf("block %d of the removed a/gone is in use", b)
			}
		}
	}
	// Past the end, or with no superblock, every block counts as in use.
	if !m.used(sfs.Blocks + 10) {
		t.Fatal("a block past the end is free")
	}
	if nm := newBlockMap(fileIO{r.f}, 1024); nm.ok || !nm.used(5000) {
		t.Fatal("a block size that is not the fs's must not be trusted")
	}
}

// The guest mounts with discard: a commit that deletes files dirties every
// block they held. Those blocks are free and in no directory, so they are
// not read for directory entries, and a delete of more of them than the
// dirent scan reads (Docker removing a layer, a pulled tarball deleted)
// stays a delta. Before, it fell to a full walk of the image: 180-347 s on
// a 3.9M-file Docker disk for a change of a few hundred inodes.
func TestBuildDeltaSkipsFreedBlocks(t *testing.T) {
	r := newDeltaRig(t)
	r.commit("populate, a big file", func(fs *Volfs) {
		populate(r, fs)
		mkdata(r, fs, "b/blob", 2048)
		mkdir(r, fs, "b/layer")
		for i := 0; i < 8; i++ {
			mkdata(r, fs, fmt.Sprintf("b/layer/f%d", i), 64)
		}
	})
	old := maxDirentScan
	maxDirentScan = 256
	t.Cleanup(func() { maxDirentScan = old })
	r.commit("rm b/blob, rm -r b/layer, mv a/f1 b/moved", func(fs *Volfs) {
		discard(r, fs, "b/blob", false)
		discard(r, fs, "b/layer", true)
		// A rename leaves the inode at a path the base holds for it: only
		// the dirent scan finds it, so the scan must not be skipped.
		r.must(fs.Rename("a/f1", "b/moved"))
	})
	st := r.stats[len(r.stats)-1]
	if st.FullRescan || st.DirentBlocks > maxDirentScan || st.DirentBlocks == 0 {
		t.Fatalf("the freed blocks were not skipped: %+v", st)
	}
}
