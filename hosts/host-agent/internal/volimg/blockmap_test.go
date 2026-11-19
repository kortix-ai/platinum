package volimg

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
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

// mkfsLayouts are the group layouts blockMap reads, each with groups small
// enough that an image of a few hundred MiB has hundreds of them.
var mkfsLayouts = []struct {
	name string
	args []string
}{
	// mke2fs turns meta_bg on by itself here: the reserved descriptor
	// blocks for growth would not fit in a group of 1024 blocks.
	{"defaults", []string{"-g", "1024"}},
	{"resize_inode", []string{"-g", "1024", "-O", "^meta_bg", "-E", "resize=131072"}},
	{"32-bit uninit_bg", []string{"-g", "1024", "-O", "^64bit,^metadata_csum,uninit_bg"}},
	{"meta_bg", []string{"-g", "256", "-O", "meta_bg,^resize_inode"}},
	{"32-bit meta_bg", []string{"-g", "256", "-O", "meta_bg,^resize_inode,^64bit"}},
	{"sparse_super2", []string{"-g", "1024", "-O", "sparse_super2", "-E", "num_backup_sb=1"}},
	{"no flex_bg or sparse_super", []string{"-g", "1024", "-O", "^flex_bg,^sparse_super,^resize_inode"}},
}

// e2layout is what dumpe2fs says of an image: its free blocks, and the
// blocks its descriptors (primary and backups) and bitmaps are in.
type e2layout struct {
	free, meta map[uint64]bool
	uninit     map[int]bool // groups whose block bitmap is not initialised
	bbitmap    []uint64     // each group's block bitmap
	groups     int
}

var (
	reGroup  = regexp.MustCompile(`^Group \d+:`)
	reBitmap = regexp.MustCompile(`(Block|Inode) bitmap at (\d+)`)
	reDesc   = regexp.MustCompile(`[Dd]escriptors? at (\d+)(?:-(\d+))?`)
	reRange  = regexp.MustCompile(`^(\d+)(?:-(\d+))?$`)
)

func dumpe2fs(t *testing.T, img string) e2layout {
	t.Helper()
	out, err := exec.Command("dumpe2fs", img).Output()
	if err != nil {
		t.Fatalf("dumpe2fs: %v", err)
	}
	l := e2layout{free: map[uint64]bool{}, meta: map[uint64]bool{}, uninit: map[int]bool{}}
	num := func(s string) uint64 {
		n, err := strconv.ParseUint(s, 10, 64)
		if err != nil {
			t.Fatalf("dumpe2fs: %q: %v", s, err)
		}
		return n
	}
	span := func(set map[uint64]bool, a, b string) {
		lo := num(a)
		hi := lo
		if b != "" {
			hi = num(b)
		}
		for x := lo; x <= hi; x++ {
			set[x] = true
		}
	}
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if reGroup.MatchString(line) {
			if strings.Contains(line, "BLOCK_UNINIT") {
				l.uninit[l.groups] = true
			}
			l.groups++
		}
		for _, m := range reBitmap.FindAllStringSubmatch(line, -1) {
			l.meta[num(m[2])] = true
			if m[1] == "Block" && l.groups > 0 {
				l.bbitmap = append(l.bbitmap, num(m[2]))
			}
		}
		for _, m := range reDesc.FindAllStringSubmatch(line, -1) {
			span(l.meta, m[1], m[2])
		}
		if rest, ok := strings.CutPrefix(line, "Free blocks: "); ok && l.groups > 0 {
			for _, r := range strings.Split(rest, ", ") {
				if m := reRange.FindStringSubmatch(r); m != nil {
					span(l.free, m[1], m[2])
				}
			}
		}
	}
	return l
}

// Over many groups, in every layout blockMap reads: a block it calls free
// is free, every group with an initialised bitmap is trusted and reads
// exactly as dumpe2fs does, and the metadata it finds is every group's
// bitmaps and nothing but descriptors and bitmaps.
func TestBlockMapLayouts(t *testing.T) {
	if _, err := exec.LookPath("dumpe2fs"); err != nil {
		t.Skip("dumpe2fs is not installed")
	}
	for _, lay := range mkfsLayouts {
		t.Run(lay.name, func(t *testing.T) {
			r := newDeltaRigMkfs(t, 256<<20, lay.args...)
			var kept, gone *Entry
			r.commit("files", func(fs *Volfs) {
				populate(r, fs)
				kept = mkdata(r, fs, "a/kept", 6000)
				gone = mkdata(r, fs, "a/gone", 3000)
			})
			r.commit("rm a/gone", func(fs *Volfs) { r.must(fs.Remove("a/gone", false)) })
			fs := r.open(false)
			g, err := fs.Geometry()
			r.must(err)
			sfs, err := fs.StatFS()
			r.must(err)
			fs.Kill()
			lay := dumpe2fs(t, r.img)
			m := newBlockMap(fileIO{r.f}, g.BlockSize)
			if !m.ok {
				t.Fatal("blockMap could not read the superblock")
			}
			for b := uint64(0); b < sfs.Blocks; b++ {
				if !m.used(b) && !lay.free[b] {
					t.Fatalf("block %d is in use, blockMap says free", b)
				}
			}
			// Every group whose bitmap is initialised is trusted: a
			// descriptor or bitmap read off the wrong block fails here, by
			// its checksum or by the bits dumpe2fs reads.
			for gr := uint64(0); gr < uint64(lay.groups); gr++ {
				if m.bitmap(gr) == nil {
					if !lay.uninit[int(gr)] {
						t.Fatalf("group %d of %d: its initialised bitmap is not trusted", gr, lay.groups)
					}
					continue
				}
				for b := m.firstData + gr*m.perGroup; b < min(m.firstData+(gr+1)*m.perGroup, sfs.Blocks); b++ {
					if m.used(b) == lay.free[b] {
						t.Fatalf("group %d: block %d: blockMap says used=%t, dumpe2fs free=%t", gr, b, m.used(b), lay.free[b])
					}
				}
			}
			if lay.groups-len(lay.uninit) < 4 {
				t.Fatalf("%d of %d groups initialised: the test reads too few bitmaps", lay.groups-len(lay.uninit), lay.groups)
			}
			// Every group's descriptor, initialised or not, is read where
			// it is (meta_bg's later descriptor blocks among them).
			if len(lay.bbitmap) != lay.groups {
				t.Fatalf("dumpe2fs: %d block bitmaps for %d groups", len(lay.bbitmap), lay.groups)
			}
			for gr, want := range lay.bbitmap {
				desc := m.desc(uint64(gr))
				if desc == nil || m.loc(desc, 0, 32) != want {
					t.Fatalf("group %d: blockMap reads its block bitmap off the wrong descriptor (want block %d)", gr, want)
				}
			}
			for _, x := range kept.Extents {
				for b := x.ImageOff / 4096; b < (x.ImageOff+x.Len)/4096; b++ {
					if !m.used(b) {
						t.Fatalf("block %d of a/kept is free", b)
					}
				}
			}
			freed := 0
			for _, x := range gone.Extents {
				for b := x.ImageOff / 4096; b < (x.ImageOff+x.Len)/4096; b++ {
					if !m.used(b) {
						freed++
					}
				}
			}
			if freed == 0 {
				t.Fatal("no block of the removed a/gone reads free")
			}
			meta := m.metadata()
			bitmaps := 0
			for _, rg := range meta {
				for b := rg[0]; b < rg[1]; b++ {
					if !lay.meta[b] {
						t.Fatalf("metadata() has block %d, which is no descriptor or bitmap", b)
					}
				}
			}
			for b := range lay.meta {
				if meta.has(b) {
					bitmaps++
				}
			}
			if want := 2 * lay.groups; bitmaps < want {
				t.Fatalf("metadata() has %d descriptor and bitmap blocks, want at least the %d bitmaps", bitmaps, want)
			}
		})
	}
}

// A bitmap that fails its checksum is not trusted: a used block whose bit
// was cleared still reads as used.
func TestBlockMapChecksum(t *testing.T) {
	r := newDeltaRigMkfs(t, 64<<20, "-g", "1024")
	var kept *Entry
	r.commit("files", func(fs *Volfs) { kept = mkdata(r, fs, "kept", 64) })
	b := kept.Extents[0].ImageOff / 4096
	m := newBlockMap(fileIO{r.f}, 4096)
	if !m.ok || !m.csum || !m.used(b) {
		t.Fatalf("blockMap: ok=%t csum=%t used=%t", m.ok, m.csum, m.used(b))
	}
	rel := b - m.firstData
	gr, bit := rel/m.perGroup, rel%m.perGroup
	loc := m.loc(m.desc(gr), 0, 32)
	by := []byte{0}
	_, err := r.f.ReadAt(by, int64(loc*m.bs+bit/8))
	r.must(err)
	by[0] &^= 1 << (bit % 8)
	_, err = r.f.WriteAt(by, int64(loc*m.bs+bit/8))
	r.must(err)
	m = newBlockMap(fileIO{r.f}, 4096)
	if !m.used(b) || m.bitmap(gr) != nil {
		t.Fatal("a bitmap that fails its checksum was trusted")
	}
}

// Under bigalloc a bitmap bit is a cluster: blockMap does not read it,
// even where the group size would pass for a block bitmap's.
func TestBlockMapBigalloc(t *testing.T) {
	if _, err := exec.LookPath("mke2fs"); err != nil {
		t.Skip("mke2fs is not installed")
	}
	img := filepath.Join(t.TempDir(), "img")
	if err := os.WriteFile(img, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(img, 256<<20); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("mke2fs", "-q", "-F", "-t", "ext4", "-b", "4096", "-O", "bigalloc", "-C", "16384", "-g", "8192", img).CombinedOutput(); err != nil {
		t.Fatalf("mke2fs: %v %s", err, out)
	}
	f, err := os.Open(img)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	m := newBlockMap(fileIO{f}, 4096)
	if m.ok || !m.used(1000) {
		t.Fatal("blockMap read a bigalloc image's bitmaps as block bitmaps")
	}
}

// The guest mounts with discard: a commit that deletes files dirties every
// block they held. Those blocks are free and in no directory, so they are
// not read for directory entries, and a delete of more of them than the
// dirent scan reads (Docker removing a layer, a pulled tarball deleted)
// stays a delta. Before, it fell to a full walk of the image: 180-347 s on
// a 3.9M-file Docker disk for a change of a few hundred inodes.
func TestBuildDeltaSkipsFreedBlocks(t *testing.T) {
	old := maxDirentScan
	maxDirentScan = 256
	t.Cleanup(func() { maxDirentScan = old })
	layouts := append([]struct {
		name string
		args []string
	}{{"pt-volfs mkfs", nil}}, mkfsLayouts...)
	for _, lay := range layouts {
		t.Run(lay.name, func(t *testing.T) {
			r := newDeltaRigMkfs(t, 256<<20, lay.args...)
			r.commit("populate, a big file", func(fs *Volfs) {
				populate(r, fs)
				mkdata(r, fs, "b/blob", 2048)
				mkdir(r, fs, "b/layer")
				for i := 0; i < 8; i++ {
					mkdata(r, fs, fmt.Sprintf("b/layer/f%d", i), 64)
				}
			})
			r.commit("rm b/blob, rm -r b/layer, mv a/f1 b/moved", func(fs *Volfs) {
				discard(r, fs, "b/blob", false)
				discard(r, fs, "b/layer", true)
				// A rename leaves the inode at a path the base holds for it:
				// only the dirent scan finds it, so the scan must not be
				// skipped.
				r.must(fs.Rename("a/f1", "b/moved"))
			})
			st := r.stats[len(r.stats)-1]
			if st.FullRescan || st.DirentBlocks >= 2048 || st.DirentBlocks == 0 {
				t.Fatalf("the freed blocks were not skipped: %+v", st)
			}
		})
	}
}

// A commit of more new directories than the dirent scan's base bound (an
// image layer unpacked) stays a delta: each new directory's block is read,
// and each is a candidate inode that raises the bound.
func TestBuildDeltaManyNewDirectories(t *testing.T) {
	old := maxDirentScan
	maxDirentScan = 64
	t.Cleanup(func() { maxDirentScan = old })
	r := newDeltaRigSized(t, 256<<20, 20_000)
	r.commit("populate", func(fs *Volfs) { populate(r, fs) })
	r.commit("400 new directories, a file in each", func(fs *Volfs) {
		mkdir(r, fs, "layer")
		for i := 0; i < 400; i++ {
			mkdir(r, fs, fmt.Sprintf("layer/d%03d", i))
			mkfile(r, fs, fmt.Sprintf("layer/d%03d/f", i))
		}
		r.must(fs.Rename("a/f1", "layer/d007/moved"))
	})
	st := r.stats[len(r.stats)-1]
	if st.FullRescan || st.DirentBlocks <= maxDirentScan {
		t.Fatalf("not a delta over the new directories' blocks: %+v", st)
	}
}

// A commit that allocates across many groups dirties each group's bitmaps
// and descriptor block, more of them than the dirent scan reads. Those are
// dropped from the scan, which then reads the rest (the directory blocks a
// rename changed among them), and the commit stays a delta.
func TestBuildDeltaDropsGroupMetadata(t *testing.T) {
	old := maxDirentScan
	maxDirentScan = 16
	t.Cleanup(func() { maxDirentScan = old })
	r := newDeltaRigMkfs(t, 256<<20, "-g", "256", "-O", "meta_bg,^resize_inode")
	r.checkFullDiff = true
	r.commit("populate", func(fs *Volfs) { populate(r, fs) })
	r.commit("a file over many groups, mv a/f1 b/moved", func(fs *Volfs) {
		mkdata(r, fs, "b/blob", 16384)
		r.must(fs.Rename("a/f1", "b/moved"))
	})
	st := r.stats[len(r.stats)-1]
	if st.FullRescan || st.DirentBlocks == 0 {
		t.Fatalf("not a delta once the group metadata was dropped: %+v", st)
	}
}
