package volimg

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// deltaRig keeps one ext4 image file and the index a chain of BuildDelta
// calls made for it, the way a mount's commits index themselves.
type deltaRig struct {
	t      *testing.T
	ctx    context.Context
	helper string
	f      *os.File
	img    string
	st     *MemStore
	base   *Index
	prev   []blockSum
	n      int
	stats  []DeltaStats
	// only, when set, drops the dirty blocks it is false for: a commit
	// whose dirty set misses some of what changed.
	only func(Geometry, uint64) bool
	// deltaCap, when set, is the walk budget BuildDelta runs under (the
	// full index the result is checked against runs under the default);
	// deltaErr is the error that delta must then fail with.
	deltaCap int64
	deltaErr error
	// raw, when a change sets it, changes the image after the helper that
	// made the change has closed it (debugfs, e2fsck).
	raw func()
	// checkFullDiff also diffs every commit's image in full and requires
	// an index equal to a full walk.
	checkFullDiff bool
	// wrap, when set, wraps the image a read-only open reads through.
	wrap func(ImageIO) ImageIO
}

func newDeltaRig(t *testing.T) *deltaRig { return newDeltaRigSized(t, 64<<20, 0) }

// newDeltaRigSized makes the image size bytes, with inodes inodes when that
// is not 0 (more than pt-volfs mkfs gives an image that small).
func newDeltaRigSized(t *testing.T, size int64, inodes int) *deltaRig {
	t.Helper()
	if inodes == 0 {
		return newDeltaRigMkfs(t, size)
	}
	return newDeltaRigMkfs(t, size, "-N", fmt.Sprint(inodes))
}

// newDeltaRigMkfs makes the image size bytes: with pt-volfs mkfs when there
// are no mkfs args, else with mke2fs, pt-volfs mkfs's options and these.
func newDeltaRigMkfs(t *testing.T, size int64, mkfsArgs ...string) *deltaRig {
	t.Helper()
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("mke2fs"); err != nil {
		t.Skip("mke2fs is not installed")
	}
	img := filepath.Join(t.TempDir(), "img")
	if len(mkfsArgs) == 0 {
		if out, err := exec.Command(helper, "mkfs", "--size", fmt.Sprint(size), "--out", img).CombinedOutput(); err != nil {
			t.Fatalf("mkfs: %v %s", err, out)
		}
	} else {
		if err := os.WriteFile(img, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Truncate(img, size); err != nil {
			t.Fatal(err)
		}
		// mke2fs keeps the last -E only: extended options go after these.
		ext := "lazy_itable_init=0,lazy_journal_init=0,nodiscard,root_owner=0:0"
		args := []string{"-q", "-F", "-t", "ext4", "-b", "4096", "-m", "0"}
		for i := 0; i < len(mkfsArgs); i++ {
			if mkfsArgs[i] == "-E" && i+1 < len(mkfsArgs) {
				ext += "," + mkfsArgs[i+1]
				i++
				continue
			}
			args = append(args, mkfsArgs[i])
		}
		args = append(args, "-E", ext)
		if out, err := exec.Command("mke2fs", append(args, img, fmt.Sprintf("%dk", size/1024))...).CombinedOutput(); err != nil {
			t.Fatalf("mke2fs %q: %v %s", mkfsArgs, err, out)
		}
	}
	f, err := os.OpenFile(img, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.Close() })
	r := &deltaRig{t: t, ctx: context.Background(), helper: helper, f: f, img: img, st: NewMemStore()}
	fs := r.open(false)
	ops, err := FullIndex(context.Background(), fs, VidOf(r.commitID()))
	fs.Kill()
	r.must(err)
	r.base, err = WriteIndex(r.ctx, r.st, "org", nil, ops)
	r.must(err)
	r.prev = r.sums()
	return r
}

func (r *deltaRig) must(err error) {
	r.t.Helper()
	if err != nil {
		r.t.Fatal(err)
	}
}

func (r *deltaRig) commitID() string {
	r.n++
	return fmt.Sprintf("vc_01J%023d", r.n)
}

func (r *deltaRig) open(rw bool) *Volfs {
	r.t.Helper()
	var io ImageIO = fileIO{r.f}
	if r.wrap != nil && !rw {
		io = r.wrap(io)
	}
	fs, err := StartVolfs(r.ctx, VolfsOptions{Helper: r.helper, RW: rw}, io)
	r.must(err)
	return fs
}

// blockSum is the sha256 of one 4 KiB block of the image.
type blockSum = [sha256.Size]byte

// sums reads the image a MiB at a time and returns each block's sum: what
// the next commit's dirty blocks are found against, without a copy of the
// image held in memory (several hundred MiB under the race detector).
func (r *deltaRig) sums() []blockSum {
	r.t.Helper()
	f, err := os.Open(r.img)
	r.must(err)
	defer f.Close()
	var out []blockSum
	buf := make([]byte, 1<<20)
	for {
		n, err := io.ReadFull(f, buf)
		for off := 0; off+4096 <= n; off += 4096 {
			out = append(out, sha256.Sum256(buf[off:off+4096]))
		}
		if err == io.EOF || err == io.ErrUnexpectedEOF {
			return out
		}
		r.must(err)
	}
}

// dirtyBlocks lists the blocks whose sums differ between two reads.
func dirtyBlocks(prev, now []blockSum) []uint64 {
	var dirty []uint64
	for i := range now {
		if i >= len(prev) || now[i] != prev[i] {
			dirty = append(dirty, uint64(i))
		}
	}
	return dirty
}

// commit applies change through pt-volfs, indexes the changed fs blocks
// against the last commit and requires the result to equal a full index of
// the same image.
func (r *deltaRig) commit(name string, change func(fs *Volfs)) {
	r.t.Helper()
	fs := r.open(true)
	change(fs)
	r.must(fs.Close())
	if r.raw != nil {
		r.raw()
		r.raw = nil
	}
	now := r.sums()
	dirty := dirtyBlocks(r.prev, now)
	r.prev = now
	fs = r.open(false)
	defer fs.Kill()
	if r.only != nil {
		geo, err := fs.Geometry()
		r.must(err)
		kept := dirty[:0]
		for _, b := range dirty {
			if r.only(geo, b) {
				kept = append(kept, b)
			}
		}
		dirty = kept
	}
	id := r.commitID()
	if r.deltaCap > 0 {
		SetMaxWalkBytes(r.deltaCap)
	}
	ops, st, err := BuildDelta(r.ctx, fs, r.base, dirty, id)
	SetMaxWalkBytes(0)
	if r.deltaErr != nil {
		if !errors.Is(err, r.deltaErr) {
			r.t.Fatalf("%s: delta: %v, want %v", name, err, r.deltaErr)
		}
		return
	}
	r.must(err)
	r.stats = append(r.stats, st)
	next, err := WriteIndex(r.ctx, r.st, "org", r.base, ops)
	r.must(err)
	full, err := FullIndex(context.Background(), fs, VidOf(id))
	r.must(err)
	if got, want := describeIndex(r.t, r.ctx, next), describeOps(full); got != want {
		r.t.Fatalf("%s: delta index differs from a full index\n--- delta:\n%s--- full:\n%s", name, got, want)
	}
	if err := DiffFullIndex(r.ctx, next, full, nil); err != nil {
		r.t.Fatalf("%s: %v", name, err)
	}
	if r.checkFullDiff {
		r.checkFull(name, fs, id, full)
	}
	r.base = next
}

func describeEntry(sb *strings.Builder, e *Entry) {
	fmt.Fprintf(sb, "%s t=%d m=%o ino=%d gen=%d n=%d size=%d mt=%d ct=%d ext=%v tgt=%q\n",
		e.Path, e.Type, e.Mode, e.Ino, e.Igen, e.Nlink, e.Size, e.MtimeNs, e.CtimeNs, e.Extents, e.Target)
}

func describeIndex(t *testing.T, ctx context.Context, x *Index) string {
	t.Helper()
	var sb strings.Builder
	if err := x.Walk(ctx, "", func(e *Entry) bool { describeEntry(&sb, e); return true }); err != nil {
		t.Fatal(err)
	}
	return sb.String()
}

func describeOps(ops []EntryOp) string {
	es := make([]*Entry, 0, len(ops))
	for _, op := range ops {
		es = append(es, op.Entry)
	}
	sortEntries(es)
	var sb strings.Builder
	for _, e := range es {
		describeEntry(&sb, e)
	}
	return sb.String()
}

func mkfile(r *deltaRig, fs *Volfs, p string) {
	r.t.Helper()
	_, err := fs.Create(p, Attrs{Mode: 0o644, MtimeNs: 1_700_000_000_000_000_000}, 0, nil)
	r.must(err)
}

func mkdir(r *deltaRig, fs *Volfs, p string) {
	r.t.Helper()
	_, err := fs.Mkdir(p, Attrs{Mode: 0o755, MtimeNs: 1_700_000_000_000_000_000})
	r.must(err)
}

// populate gives the image two directories of a few files each, the shape
// the fold tests start from.
func populate(r *deltaRig, fs *Volfs) {
	for _, d := range []string{"a", "b"} {
		mkdir(r, fs, d)
		for i := 0; i < 4; i++ {
			mkfile(r, fs, fmt.Sprintf("%s/f%d", d, i))
		}
	}
}

// pt-volfs, like the gateway's own writes, leaves a parent directory's inode
// alone when a dirent changes, and frees the lowest inode for the next
// create: a commit can delete a path and make another on the same inode
// number with a new generation, in a directory whose inode never changed.
// Every commit of each chain must index what a full walk of its image does.
type deltaStep struct {
	name   string
	change func(r *deltaRig, fs *Volfs)
}

type deltaCase struct {
	name  string
	steps []deltaStep
}

func TestBuildDeltaMatchesFullIndex(t *testing.T) {
	for _, c := range deltaCases() {
		t.Run(c.name, func(t *testing.T) {
			r := newDeltaRig(t)
			r.commit("populate", func(fs *Volfs) { populate(r, fs) })
			for _, s := range c.steps {
				r.commit(s.name, func(fs *Volfs) { s.change(r, fs) })
			}
			// The dirty directory blocks found every change: no step needed
			// the full walk.
			for i, st := range r.stats {
				if st.FullRescan {
					t.Errorf("commit %d fell back to a full rescan: %+v", i, st)
				}
				// Nor read the base for the owners of data written in
				// place: every block these chains write is accounted for.
				if st.DataBlocks > 0 || st.DataWalk {
					t.Errorf("commit %d looked for data written in place: %+v", i, st)
				}
			}
		})
	}
}

// The full rescan (the fallback that diffs the whole image against the base
// directory by directory) indexes every chain exactly as a full walk does.
func TestFullRescanMatchesFullIndex(t *testing.T) {
	old := maxDirentScan
	maxDirentScan = -1 // every commit with a dirty block outside the inode tables rescans
	t.Cleanup(func() { maxDirentScan = old })
	cases := append(deltaCases(),
		deltaCase{"directory replaced by a file", []deltaStep{
			{"mkdir a/d/e, files", func(r *deltaRig, fs *Volfs) {
				mkdir(r, fs, "a/d")
				mkdir(r, fs, "a/d/e")
				mkfile(r, fs, "a/d/e/x")
				mkfile(r, fs, "a/d/y")
			}},
			{"rm -r a/d, create file a/d", func(r *deltaRig, fs *Volfs) {
				r.must(fs.Remove("a/d", true))
				mkfile(r, fs, "a/d")
			}},
		}},
		deltaCase{"directory renamed with its subtree", []deltaStep{
			{"mkdir a/d/e, files", func(r *deltaRig, fs *Volfs) {
				mkdir(r, fs, "a/d")
				mkdir(r, fs, "a/d/e")
				mkfile(r, fs, "a/d/e/x")
			}},
			{"mv a/d b/d2", func(r *deltaRig, fs *Volfs) { r.must(fs.Rename("a/d", "b/d2")) }},
			{"rm -r b", func(r *deltaRig, fs *Volfs) { r.must(fs.Remove("b", true)) }},
		}},
	)
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := newDeltaRig(t)
			r.commit("populate", func(fs *Volfs) { populate(r, fs) })
			for _, s := range c.steps {
				r.commit(s.name, func(fs *Volfs) { s.change(r, fs) })
			}
			rescans := 0
			for _, st := range r.stats {
				if st.FullRescan {
					rescans++
				}
			}
			if rescans == 0 {
				t.Fatal("no commit took the full rescan")
			}
		})
	}
}

// A tree whose paths outgrow the walk budget still commits a small change:
// the full rescan keeps (and charges) only the paths that changed. Before,
// it built a full walk first, and a development box of 4.2 million files
// failed every commit with "over 256 MiB of paths" (2026-10-27).
func TestFullRescanOfATreeOverTheBudget(t *testing.T) {
	r := newDeltaRig(t)
	r.commit("fill", func(fs *Volfs) {
		populate(r, fs)
		for d := 0; d < 8; d++ {
			dir := fmt.Sprintf("a/node_modules-%d", d)
			mkdir(r, fs, dir)
			for i := 0; i < 64; i++ {
				mkfile(r, fs, fmt.Sprintf("%s/some-package-file-with-a-long-name-%03d.js", dir, i))
			}
		}
	})
	var total int64
	r.must(r.base.Walk(r.ctx, "", func(e *Entry) bool { total += walkCost(len(e.Path)); return true }))
	old := maxDirentScan
	maxDirentScan = -1
	t.Cleanup(func() { maxDirentScan = old; SetMaxWalkBytes(0) })
	// The budget is a quarter of the tree's paths: a full walk cannot fit.
	r.deltaCap = total / 4
	r.commit("touch one file, add one", func(fs *Volfs) {
		r.must(fs.Remove("a/node_modules-3/some-package-file-with-a-long-name-007.js", false))
		mkfile(r, fs, "b/new-file")
	})
	if st := r.stats[len(r.stats)-1]; !st.FullRescan {
		t.Fatalf("no full rescan: %+v", st)
	}
	// A change bigger than the budget still fails the walk, as before.
	r.deltaCap = 64
	r.deltaErr = ErrWalkTooLarge
	r.commit("a new subtree over the budget", func(fs *Volfs) {
		mkdir(r, fs, "b/big")
		for i := 0; i < 16; i++ {
			mkfile(r, fs, fmt.Sprintf("b/big/another-long-file-name-%03d", i))
		}
	})
}

// A rescan keeps, and charges, only the children that changed: a directory
// of many files rescanned for one new file indexes under a budget that holds
// a few paths. It charged every child it compared, so a commit to a huge
// directory failed the walk though it kept almost nothing.
func TestRescanChargesOnlyChangedChildren(t *testing.T) {
	r := newDeltaRig(t)
	r.commit("fill", func(fs *Volfs) {
		populate(r, fs)
		mkdir(r, fs, "big")
		for i := 0; i < 256; i++ {
			mkfile(r, fs, fmt.Sprintf("big/a-file-with-a-rather-long-name-%03d", i))
		}
	})
	t.Cleanup(func() { SetMaxWalkBytes(0) })
	r.deltaCap = 16 * walkCost(64)
	r.commit("one new file in the big dir", func(fs *Volfs) { mkfile(r, fs, "big/new") })
	if st := r.stats[len(r.stats)-1]; st.FullRescan || st.RescannedDirs == 0 {
		t.Fatalf("want a rescan of big, no full rescan: %+v", st)
	}
	// What it keeps is still charged: a change over the budget fails.
	r.deltaCap = 4 * walkCost(64)
	r.deltaErr = ErrWalkTooLarge
	r.commit("many new files", func(fs *Volfs) {
		for i := 0; i < 16; i++ {
			mkfile(r, fs, fmt.Sprintf("big/new-%02d", i))
		}
	})
}

func deltaCases() []deltaCase {
	type step = deltaStep
	return []deltaCase{
		{"same inode reused at another name", []step{
			{"rm a/f1, create a/g", func(r *deltaRig, fs *Volfs) {
				r.must(fs.Remove("a/f1", false))
				mkfile(r, fs, "a/g")
			}},
		}},
		{"delete and recreate in the same dir", []step{
			{"rm and create a/f2", func(r *deltaRig, fs *Volfs) {
				r.must(fs.Remove("a/f2", false))
				mkfile(r, fs, "a/f2")
			}},
		}},
		{"delete in one dir, create in another", []step{
			{"rm a/f0, create b/x", func(r *deltaRig, fs *Volfs) {
				r.must(fs.Remove("a/f0", false))
				mkfile(r, fs, "b/x")
			}},
		}},
		{"fold chain: delete, rewrite, recreate", []step{
			{"rm a/f3", func(r *deltaRig, fs *Volfs) { r.must(fs.Remove("a/f3", false)) }},
			{"rewrite a/f0", func(r *deltaRig, fs *Volfs) {
				r.must(fs.Remove("a/f0", false))
				mkfile(r, fs, "a/f0")
			}},
			{"create a/f3", func(r *deltaRig, fs *Volfs) { mkfile(r, fs, "a/f3") }},
		}},
		{"rename over", []step{
			{"a/tmp over a/f1", func(r *deltaRig, fs *Volfs) {
				mkfile(r, fs, "a/tmp")
				r.must(fs.Remove("a/f1", false))
				r.must(fs.Rename("a/tmp", "a/f1"))
			}},
			{"b/f2 over a/f2", func(r *deltaRig, fs *Volfs) {
				r.must(fs.Remove("a/f2", false))
				r.must(fs.Rename("b/f2", "a/f2"))
			}},
		}},
		{"directory reused on its own inode", []step{
			{"rm -r a, mkdir a", func(r *deltaRig, fs *Volfs) {
				r.must(fs.Remove("a", true))
				mkdir(r, fs, "a")
				mkfile(r, fs, "a/new")
			}},
		}},
		{"file replaced by a directory", []step{
			{"rm b/f1, mkdir b/f1", func(r *deltaRig, fs *Volfs) {
				r.must(fs.Remove("b/f1", false))
				mkdir(r, fs, "b/f1")
				mkfile(r, fs, "b/f1/x")
			}},
		}},
		{"new subtree in an unchanged dir", []step{
			{"mkdir a/d/e, files", func(r *deltaRig, fs *Volfs) {
				mkdir(r, fs, "a/d")
				mkdir(r, fs, "a/d/e")
				mkfile(r, fs, "a/d/e/x")
			}},
			{"rm -r a/d, recreate a/d/x", func(r *deltaRig, fs *Volfs) {
				r.must(fs.Remove("a/d", true))
				mkdir(r, fs, "a/d")
				mkfile(r, fs, "a/d/x")
			}},
		}},
		{"nested directories reused on their own inodes", []step{
			{"mkdir a/d/e, file", func(r *deltaRig, fs *Volfs) {
				mkdir(r, fs, "a/d")
				mkdir(r, fs, "a/d/e")
				mkfile(r, fs, "a/d/e/y")
			}},
			{"rm -r a/d, recreate a/d/e/y", func(r *deltaRig, fs *Volfs) {
				r.must(fs.Remove("a/d", true))
				mkdir(r, fs, "a/d")
				mkdir(r, fs, "a/d/e")
				mkfile(r, fs, "a/d/e/y")
			}},
		}},
		{"unchanged file moved back under recreated dirs", []step{
			{"mkdir a/d/e, file", func(r *deltaRig, fs *Volfs) {
				mkdir(r, fs, "a/d")
				mkdir(r, fs, "a/d/e")
				mkfile(r, fs, "a/d/e/y")
			}},
			{"park y, rm -r a/d, recreate, move y back", func(r *deltaRig, fs *Volfs) {
				r.must(fs.Rename("a/d/e/y", "b/park"))
				r.must(fs.Remove("a/d", true))
				mkdir(r, fs, "a/d")
				mkdir(r, fs, "a/d/e")
				r.must(fs.Rename("b/park", "a/d/e/y"))
			}},
		}},
		{"many files in a large dir", []step{
			{"fill a", func(r *deltaRig, fs *Volfs) {
				for i := 0; i < 300; i++ {
					mkfile(r, fs, fmt.Sprintf("a/many-%03d-with-a-longer-name", i))
				}
			}},
			{"delete every third, recreate some", func(r *deltaRig, fs *Volfs) {
				for i := 0; i < 300; i += 3 {
					r.must(fs.Remove(fmt.Sprintf("a/many-%03d-with-a-longer-name", i), false))
				}
				for i := 0; i < 300; i += 6 {
					mkfile(r, fs, fmt.Sprintf("a/many-%03d-with-a-longer-name", i))
				}
				mkfile(r, fs, "b/late")
			}},
		}},
	}
}

// A create whose directory block the delta cannot find (here: the dirty set
// lists only inode-table blocks) leaves a changed inode at no path. The
// delta then diffs a full walk instead of losing the path.
func TestBuildDeltaFallsBackWhenAChangeIsNotPlaced(t *testing.T) {
	r := newDeltaRig(t)
	r.commit("populate", func(fs *Volfs) { populate(r, fs) })
	r.only = func(g Geometry, b uint64) bool {
		for _, loc := range g.ItableLoc {
			if loc != 0 && b >= loc && b < loc+uint64(g.ItableBlocks) {
				return true
			}
		}
		return false
	}
	r.commit("rm a/f0, create b/x", func(fs *Volfs) {
		r.must(fs.Remove("a/f0", false))
		mkfile(r, fs, "b/x")
	})
	if st := r.stats[len(r.stats)-1]; !st.FullRescan {
		t.Fatalf("no full rescan: %+v", st)
	}
}

// dirBlock lays out ext4 directory records; a zero inode with a name is a
// record a delete left in the slack of the one before it.
func dirBlock(recs ...any) []byte {
	b := make([]byte, 4096)
	off := 0
	for i := 0; i < len(recs); i += 3 {
		ino, name, rec := recs[i].(int), recs[i+1].(string), recs[i+2].(int)
		binary.LittleEndian.PutUint32(b[off:], uint32(ino))
		binary.LittleEndian.PutUint16(b[off+4:], uint16(rec))
		b[off+6] = byte(len(name))
		b[off+7] = 1
		copy(b[off+8:], name)
		off += rec
	}
	return b
}

func TestParseDirBlock(t *testing.T) {
	// ".", "..", "keep", then "gone" absorbed by "keep", then the csum tail.
	b := dirBlock(12, ".", 12, 2, "..", 12, 14, "keep", 4096-24-12, 0, "", 12)
	// gone sits in keep's slack: keep needs 12 bytes, its record is longer.
	binary.LittleEndian.PutUint32(b[24+12:], 17)
	binary.LittleEndian.PutUint16(b[24+12+4:], 16)
	b[24+12+6] = 4
	copy(b[24+12+8:], "gone")
	live, dot, old, ok := parseDirBlock(b)
	if !ok || dot != 12 || len(live) != 1 || live[0] != (DirEnt{Name: "keep", Ino: 14, FT: 1}) ||
		len(old) != 1 || old[0].Name != "gone" || old[0].Ino != 17 {
		t.Fatalf("live %v dot %d old %v ok %v", live, dot, old, ok)
	}
	// A later block: no ".", entries only.
	live, dot, _, ok = parseDirBlock(dirBlock(20, "x", 16, 21, "y", 4096-16))
	if !ok || dot != 0 || len(live) != 2 {
		t.Fatalf("live %v dot %d ok %v", live, dot, ok)
	}
	// Names no path can hold are not entries.
	live, _, _, ok = parseDirBlock(dirBlock(20, "a/b", 16, 21, "..", 4096-16))
	if !ok || len(live) != 0 {
		t.Fatalf("live %v ok %v", live, ok)
	}
	// Data, and records that do not tile the block, are not a dir block.
	data := make([]byte, 4096)
	for i := range data {
		data[i] = byte(i*7 + 3)
	}
	for _, x := range [][]byte{make([]byte, 4096), data, dirBlock(20, "x", 16, 21, "y", 4000)} {
		if _, _, _, ok := parseDirBlock(x); ok {
			t.Fatalf("parsed a non-directory block")
		}
	}
}

func TestBlockRanges(t *testing.T) {
	r := blockRanges{{10, 12}, {0, 2}, {11, 15}, {20, 21}}
	r.sort()
	for b, want := range map[uint64]bool{0: true, 1: true, 2: false, 9: false, 10: true, 14: true, 15: false, 20: true, 21: false, 99: false} {
		if r.has(b) != want {
			t.Errorf("has(%d) = %v", b, !want)
		}
	}
	if len(r) != 3 {
		t.Errorf("ranges %v", r)
	}
}

// A commit whose dirty blocks are too many to read for directory blocks
// diffs a full walk: a rename keeps the moved inode at a path the base
// already holds for it, so no placement check could see the miss.
func TestBuildDeltaFullRescanPastTheDirentScanCap(t *testing.T) {
	r := newDeltaRig(t)
	r.commit("populate", func(fs *Volfs) { populate(r, fs) })
	old := maxDirentScan
	maxDirentScan = 0
	t.Cleanup(func() { maxDirentScan = old })
	r.commit("mv a/f1 b/moved", func(fs *Volfs) { r.must(fs.Rename("a/f1", "b/moved")) })
	if st := r.stats[len(r.stats)-1]; !st.FullRescan {
		t.Fatalf("no full rescan: %+v", st)
	}
}
