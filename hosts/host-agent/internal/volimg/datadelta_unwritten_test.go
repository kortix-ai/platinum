package volimg

import (
	"bytes"
	"encoding/binary"
	"testing"
)

// extentLeaf is the one leaf block of a file whose extent tree is one level
// deeper than its inode.
type extentLeaf struct {
	r         *deltaRig
	off       int64
	ino, igen uint32
}

func leafOf(r *deltaRig, geo Geometry, ino uint32) extentLeaf {
	r.t.Helper()
	in := newRawInodes(fileIO{r.f}, geo).inode(ino)
	if in == nil {
		r.t.Fatalf("inode %d unreadable", ino)
	}
	le := binary.LittleEndian
	ib := in[40:100]
	if le.Uint16(ib[0:]) != 0xF30A || le.Uint16(ib[6:]) != 1 || le.Uint16(ib[2:]) != 1 {
		r.t.Fatalf("inode %d: no extent tree of depth 1 with one leaf", ino)
	}
	blk := uint64(le.Uint16(ib[20:]))<<32 | uint64(le.Uint32(ib[16:]))
	return extentLeaf{r: r, off: int64(blk * uint64(geo.BlockSize)), ino: ino, igen: le.Uint32(in[100:])}
}

// edit changes the leaf's extents in the image and sets its checksum, as
// the kernel's conversion of an unwritten extent does: fn gets each extent's
// 12 bytes. It returns the physical start of every extent.
func (l extentLeaf) edit(fn func(i int, e []byte)) []uint64 {
	r := l.r
	r.t.Helper()
	le := binary.LittleEndian
	b := make([]byte, FSBlockSize)
	_, err := r.f.ReadAt(b, l.off)
	r.must(err)
	n, max := int(le.Uint16(b[2:])), int(le.Uint16(b[4:]))
	var starts []uint64
	for i := 0; i < n; i++ {
		e := b[12+12*i : 24+12*i]
		if fn != nil {
			fn(i, e)
		}
		starts = append(starts, uint64(le.Uint16(e[6:]))<<32|uint64(le.Uint32(e[8:])))
	}
	if fn == nil {
		return starts
	}
	sb := make([]byte, 1024)
	_, err = r.f.ReadAt(sb, 1024)
	r.must(err)
	if le.Uint32(sb[100:])&roCompatMetaCsum != 0 {
		seed := crc32cRaw(^uint32(0), sb[104:120])
		if le.Uint32(sb[96:])&incompatCsumSeed != 0 {
			seed = le.Uint32(sb[624:])
		}
		var w [4]byte
		le.PutUint32(w[:], l.ino)
		c := crc32cRaw(seed, w[:])
		le.PutUint32(w[:], l.igen)
		c = crc32cRaw(c, w[:])
		tail := 12 + 12*max
		le.PutUint32(b[tail:], crc32cRaw(c, b[:tail]))
	}
	_, err = r.f.WriteAt(b, l.off)
	r.must(err)
	return starts
}

const unwrittenLen = 32768

// mkprealloc makes p with six one-block extents, every other block a hole
// (more than the inode's four, so the tree has a leaf block), and leaves
// the last three unwritten, as fallocate does. It returns its leaf.
func mkprealloc(r *deltaRig, fs *Volfs, p string) func() extentLeaf {
	r.t.Helper()
	var runs []AllocRun
	for i := uint64(0); i < 6; i++ {
		runs = append(runs, AllocRun{LBlk: 2 * i, NBlk: 1, Phase: NoPhase})
	}
	e, err := fs.Create(p, Attrs{Mode: 0o644, MtimeNs: 1_700_000_000_000_000_000}, 12*FSBlockSize, runs)
	r.must(err)
	for _, x := range e.Extents {
		_, err := r.f.WriteAt(bytes.Repeat([]byte{'x'}, int(x.Len)), int64(x.ImageOff))
		r.must(err)
	}
	geo, err := fs.Geometry()
	r.must(err)
	ino := uint32(e.Ino)
	var leaf extentLeaf
	prev := r.raw
	r.raw = func() {
		if prev != nil {
			prev()
		}
		leaf = leafOf(r, geo, ino)
		leaf.edit(func(i int, e []byte) {
			if i >= 3 {
				binary.LittleEndian.PutUint16(e[4:], binary.LittleEndian.Uint16(e[4:])|unwrittenLen)
			}
		})
	}
	return func() extentLeaf { return leaf }
}

// A write into an unwritten extent of a file whose extent tree is deeper
// than its inode changes only that data block and the leaf that marks it
// written: the base lists no extent there and the inode reads the same. It
// is still the file's change, which a side or sub_path merge applies.
func TestDeltaCatchesAWriteIntoAnUnwrittenExtent(t *testing.T) {
	for _, c := range []struct {
		name  string
		write bool
	}{{"data and leaf", true}, {"leaf alone", false}} {
		t.Run(c.name, func(t *testing.T) {
			r := newDeltaRig(t)
			var leaf func() extentLeaf
			r.commit("populate, fallocate a/pre", func(fs *Volfs) {
				populate(r, fs)
				leaf = mkprealloc(r, fs, "a/pre")
			})
			if e, ok, err := r.base.Lookup(r.ctx, "a/pre"); err != nil || !ok || len(e.Extents) != 3 {
				t.Fatalf("a/pre indexed with %+v (%v %v), want its 3 written extents", e, ok, err)
			}
			before := r.base
			l := leaf()
			r.raw = func() {
				starts := l.edit(func(i int, e []byte) {
					if i == 4 {
						binary.LittleEndian.PutUint16(e[4:], binary.LittleEndian.Uint16(e[4:])&^unwrittenLen)
					}
				})
				if c.write {
					_, err := r.f.WriteAt(bytes.Repeat([]byte{'y'}, FSBlockSize), int64(starts[4]*FSBlockSize))
					r.must(err)
				}
			}
			r.commit("pwrite into a/pre's unwritten extent, inode untouched", func(fs *Volfs) {})
			st := r.stats[len(r.stats)-1]
			if st.CandidateInodes != 0 || st.FullRescan || !st.DataWalk || st.DataOwners != 1 {
				t.Fatalf("the write not found by its owner: %+v", st)
			}
			requireApplied(t, r, before, "a/pre")
		})
	}
}

// Data written into an unwritten extent whose leaf still marks it unwritten
// (the data reached the disk, the conversion did not) leaves the file
// reading as it did: it keeps its version, so no merge takes it for a
// change.
func TestDeltaKeepsAFileWhoseUnwrittenExtentStaysUnwritten(t *testing.T) {
	r := newDeltaRig(t)
	var leaf func() extentLeaf
	r.commit("populate, fallocate a/pre", func(fs *Volfs) {
		populate(r, fs)
		leaf = mkprealloc(r, fs, "a/pre")
	})
	was, _, err := r.base.Lookup(r.ctx, "a/pre")
	r.must(err)
	starts := leaf().edit(nil)
	r.raw = func() {
		_, err := r.f.WriteAt(bytes.Repeat([]byte{'y'}, FSBlockSize), int64(starts[4]*FSBlockSize))
		r.must(err)
	}
	r.commit("data into a/pre's unwritten extent, leaf and inode untouched", func(fs *Volfs) {})
	st := r.stats[len(r.stats)-1]
	if !st.DataWalk || st.DataOwners != 0 || st.DataUnowned != 0 {
		t.Fatalf("%+v", st)
	}
	e, _, err := r.base.Lookup(r.ctx, "a/pre")
	r.must(err)
	if e.Vid != was.Vid {
		t.Fatal("a/pre got a new version with nothing of it changed")
	}
}
