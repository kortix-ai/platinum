package volimg

import (
	"context"
	"errors"
	"fmt"
	"math/rand"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

// serialFullDiff is the full diff as it was before it read pages ahead: the
// base children read a page at a time, the subdirectories walked in the
// order the image lists them. The full diff must give the same ops.
func (d *deltaRun) serialFullDiff() error {
	d.ops = d.ops[:0]
	d.paths = NewPathBudget()
	root, err := d.fs.Stat("")
	if err != nil {
		return err
	}
	old, ok, err := d.base.Lookup(d.ctx, "")
	if err != nil {
		return err
	}
	if !ok || !root.SameContent(old) {
		d.keep("", root)
	}
	return d.serialDiffDir("", uint32(root.Ino), map[uint32]bool{uint32(root.Ino): true})
}

func (d *deltaRun) serialDelBelow(dir string, self bool) error {
	return d.base.Walk(d.ctx, dir, func(e *Entry) bool {
		if self || e.Path != dir {
			d.ops = append(d.ops, EntryOp{Del: true, Path: e.Path})
		}
		return true
	})
}

func (d *deltaRun) serialDiffDir(dir string, ino uint32, seen map[uint32]bool) error {
	if err := d.ctx.Err(); err != nil {
		return err
	}
	des, err := d.fs.ReadDir(ino)
	if err != nil {
		return err
	}
	inos := make([]uint32, len(des))
	for i, de := range des {
		inos[i] = de.Ino
	}
	ents, err := d.fs.IGetN(inos)
	if err != nil {
		return err
	}
	baseKids, err := d.base.Children(d.ctx, dir, "", 0)
	if err != nil {
		return err
	}
	byName := make(map[string]*Entry, len(baseKids))
	for i := range baseKids {
		byName[BaseOf(baseKids[i].Path)] = &baseKids[i]
	}
	present := make(map[string]bool, len(des))
	type sub struct {
		path string
		ino  uint32
	}
	var subs []sub
	for i, de := range des {
		e := ents[i]
		if e == nil {
			continue
		}
		old := byName[de.Name]
		var p string
		if old != nil {
			p = old.Path
		} else {
			var ok bool
			if p, ok, err = d.paths.Join(dir, de.Name); err != nil {
				return err
			} else if !ok {
				continue
			}
		}
		present[de.Name] = true
		if old == nil || !e.SameContent(old) {
			if old != nil {
				if err := d.paths.Charge(len(p)); err != nil {
					return err
				}
			}
			d.keep(p, e)
		}
		if e.Type != TypeDir || seen[de.Ino] {
			if old != nil && old.Type == TypeDir {
				if err := d.serialDelBelow(p, false); err != nil {
					return err
				}
			}
			continue
		}
		seen[de.Ino] = true
		subs = append(subs, sub{p, de.Ino})
	}
	for name, old := range byName {
		if !present[name] {
			if err := d.serialDelBelow(old.Path, true); err != nil {
				return err
			}
		}
	}
	for _, s := range subs {
		if err := d.serialDiffDir(s.path, s.ino, seen); err != nil {
			return err
		}
	}
	return nil
}

func newFullRun(ctx context.Context, fs *Volfs, base *Index, id string) *deltaRun {
	return &deltaRun{ctx: ctx, fs: fs, base: base, vid: VidOf(id), now: map[uint32]*Entry{}, emitted: map[string]bool{},
		paths: NewPathBudget(), walked: map[uint32]string{}, rescannedAt: map[string]bool{}}
}

// sortedOps describes ops in key order: a full diff's result whatever order
// it walked in (BuildIndex sorts them, and no two share a key).
func sortedOps(t *testing.T, ops []EntryOp) string {
	t.Helper()
	cp := append([]EntryOp(nil), ops...)
	sort.SliceStable(cp, func(i, j int) bool { return cp[i].key() < cp[j].key() })
	for i := 1; i < len(cp); i++ {
		if cp[i].key() == cp[i-1].key() {
			t.Fatalf("two ops at %q", cp[i].key())
		}
	}
	return describeEntryOps(cp)
}

// pagedIndex re-lays x's path pages out at per entries a page: a large
// index in miniature, its directories spread over many pages and, at one a
// page, more pages than the page cache holds.
func pagedIndex(t *testing.T, st BlockStore, x *Index, per int) *Index {
	t.Helper()
	ctx := context.Background()
	root := &Root{Flags: x.Root.Flags, EntryCount: x.Root.EntryCount, InoPages: x.Root.InoPages}
	var es []Entry
	flush := func() {
		if len(es) == 0 {
			return
		}
		sha, _, err := st.PutMeta(ctx, KindIdx, "org", EncodePage(es))
		if err != nil {
			t.Fatal(err)
		}
		h, _ := ParseSHA(sha)
		root.Pages = append(root.Pages, PageRef{FirstKey: es[0].Path, Sha: h, Entries: uint32(len(es))})
		es = nil
	}
	if err := x.Walk(ctx, "", func(e *Entry) bool {
		es = append(es, *e)
		if len(es) == per {
			flush()
		}
		return true
	}); err != nil {
		t.Fatal(err)
	}
	flush()
	return &Index{st: st, org: "org", Root: root}
}

// fullDiffRig is a base index and a changed image: the tree names its
// siblings around "/" in byte order ("b", "b-c/", "b.d", "b/", "b0"), holds
// a directory of more children than the page cache holds pages, and the
// change replaces a directory by a file and a file by a directory, renames
// a subtree, deletes a large one and adds a new one.
type fullDiffRig struct {
	*deltaRig
	fs   *Volfs
	id   string
	full []EntryOp
}

func newFullDiffRig(t *testing.T) *fullDiffRig {
	r := newDeltaRig(t)
	fs := r.open(true)
	for _, d := range []string{"b", "b-c", "b.d", "b0", "a b", "a+b", "@scope", "@scope/react", "react", "react-dom", "dir2file", "mvsrc", "mvsrc/x", "rmme", "big"} {
		mkdir(r, fs, d)
	}
	for _, d := range []string{"b", "b-c", "b.d", "b0", "a b", "a+b", "react", "react-dom"} {
		for _, s := range []string{"lib", "lib-x", "lib.y"} {
			mkdir(r, fs, d+"/"+s)
			for i := 0; i < 3; i++ {
				mkfile(r, fs, fmt.Sprintf("%s/%s/f%d", d, s, i))
			}
		}
		mkfile(r, fs, d+"/index.js")
	}
	for _, f := range []string{"react.js", "b-", "file2dir"} {
		mkfile(r, fs, f)
	}
	for i := 0; i < 450; i++ {
		mkfile(r, fs, fmt.Sprintf("big/entry-%04d", i))
	}
	for d := 0; d < 6; d++ {
		mkdir(r, fs, fmt.Sprintf("rmme/d%d", d))
		for i := 0; i < 50; i++ {
			mkfile(r, fs, fmt.Sprintf("rmme/d%d/f%02d", d, i))
		}
	}
	mkdir(r, fs, "dir2file/sub")
	mkfile(r, fs, "dir2file/sub/x")
	mkfile(r, fs, "mvsrc/x/y")
	r.must(fs.Close())
	fs = r.open(false)
	ops, err := FullIndex(fs, VidOf(r.commitID()))
	fs.Kill()
	r.must(err)
	r.base, err = WriteIndex(r.ctx, r.st, "org", nil, ops)
	r.must(err)

	fs = r.open(true)
	r.must(fs.Remove("rmme", true))
	r.must(fs.Remove("dir2file", true))
	mkfile(r, fs, "dir2file")
	r.must(fs.Remove("file2dir", false))
	mkdir(r, fs, "file2dir")
	mkfile(r, fs, "file2dir/new")
	r.must(fs.Rename("mvsrc", "b-c/moved"))
	r.must(fs.Remove("b.d/lib-x/f1", false))
	mkfile(r, fs, "b/lib.y/new")
	for i := 0; i < 450; i += 7 {
		_, err := fs.SetAttr(fmt.Sprintf("big/entry-%04d", i), Attrs{Mode: 0o600, MtimeNs: 1_800_000_000_000_000_000}, false, nil)
		r.must(err)
	}
	mkdir(r, fs, "react-dom/new")
	mkdir(r, fs, "react-dom/new/deep")
	mkfile(r, fs, "react-dom/new/deep/z")
	r.must(fs.Close())
	fs = r.open(false)
	t.Cleanup(fs.Kill)
	id := r.commitID()
	full, err := FullIndex(fs, VidOf(id))
	r.must(err)
	return &fullDiffRig{r, fs, id, full}
}

// run diffs the image against base through a store that answers after
// delay, from cold page caches, with the full diff or the serial one.
func (r *fullDiffRig) run(ctx context.Context, base *Index, delay time.Duration, serial bool) ([]EntryOp, *slowMeta, error) {
	resetPageCaches()
	slow := &slowMeta{BlockStore: r.st, delay: delay}
	x := &Index{st: slow, org: "org", Root: base.Root}
	d := newFullRun(ctx, r.fs, x, r.id)
	var err error
	if serial {
		err = d.serialFullDiff()
	} else {
		err = d.fullDiff()
	}
	return d.ops, slow, err
}

// The full diff gives the ops the serial walk gives, on indexes of a page
// for the tree, of a few entries a page and of one entry a page (more pages
// than the cache holds), and reads about each page once.
func TestFullDiffMatchesTheSerialWalk(t *testing.T) {
	r := newFullDiffRig(t)
	for _, per := range []int{0, 7, 1} {
		t.Run(fmt.Sprintf("per=%d", per), func(t *testing.T) {
			base := r.base
			if per > 0 {
				base = pagedIndex(t, r.st, r.base, per)
			}
			want, ws, err := r.run(r.ctx, base, 100*time.Microsecond, true)
			r.must(err)
			got, gs, err := r.run(r.ctx, base, 100*time.Microsecond, false)
			r.must(err)
			if g, w := sortedOps(t, got), sortedOps(t, want); g != w {
				t.Fatalf("full diff differs from the serial walk\n--- got:\n%s--- want:\n%s", g, w)
			}
			x, err := WriteIndex(r.ctx, r.st, "org", base, got)
			r.must(err)
			if err := DiffFullIndex(r.ctx, x, r.full, nil); err != nil {
				t.Fatal(err)
			}
			pages := int64(len(base.Root.Pages))
			if g := gs.gets.Load(); g > 2*pages+2 {
				t.Fatalf("%d page reads for %d pages (the serial walk: %d)", g, pages, ws.gets.Load())
			}
			if n := gs.inFlight.Load(); n != 0 {
				t.Fatalf("%d reads still running after the diff returned", n)
			}
			if p := gs.peak.Load(); p > readAheadPages+1 {
				t.Fatalf("%d reads in flight, bound is %d and the reader's own", p, readAheadPages)
			}
			t.Logf("%d pages: %d reads (serial %d), peak %d in flight, %d ops", pages, gs.gets.Load(), ws.gets.Load(), gs.peak.Load(), len(got))
		})
	}
}

// A page read that fails anywhere fails the full diff, or, when only the
// read-ahead wanted the page, leaves its ops as they are: never other ops.
func TestFullDiffPageReadFailure(t *testing.T) {
	r := newFullDiffRig(t)
	base := pagedIndex(t, r.st, r.base, 3)
	want, _, err := r.run(r.ctx, base, 0, true)
	r.must(err)
	wantS := sortedOps(t, want)
	rng := rand.New(rand.NewSource(1))
	failed := 0
	for k := 0; k < 24; k++ {
		pi := rng.Intn(len(base.Root.Pages))
		resetPageCaches()
		slow := &slowMeta{BlockStore: r.st, delay: 200 * time.Microsecond, fail: base.Root.Pages[pi].Sha.String()}
		d := newFullRun(r.ctx, r.fs, &Index{st: slow, org: "org", Root: base.Root}, r.id)
		err := d.fullDiff()
		if n := slow.inFlight.Load(); n != 0 {
			t.Fatalf("page %d: %d reads still running after the diff returned", pi, n)
		}
		if err != nil {
			failed++
			continue
		}
		if sortedOps(t, d.ops) != wantS {
			t.Fatalf("page %d failed to read and the diff gave other ops", pi)
		}
	}
	if failed == 0 {
		t.Fatal("no failed page read failed the diff")
	}
}

// A cancel mid-walk stops the diff and every read it started.
func TestFullDiffCancel(t *testing.T) {
	r := newFullDiffRig(t)
	base := pagedIndex(t, r.st, r.base, 1)
	resetPageCaches()
	ctx, cancel := context.WithCancel(r.ctx)
	defer cancel()
	slow := &slowMeta{BlockStore: r.st, delay: time.Millisecond, after: func(n int64) {
		if n == 40 {
			cancel()
		}
	}}
	d := newFullRun(ctx, r.fs, &Index{st: slow, org: "org", Root: base.Root}, r.id)
	if err := d.fullDiff(); !errors.Is(err, context.Canceled) {
		t.Fatalf("diff after a cancel: %v", err)
	}
	if n := slow.inFlight.Load(); n != 0 {
		t.Fatalf("%d reads still running after the diff returned", n)
	}
}

// Full diffs and another volume's index build sharing the page cache give
// the same ops each.
func TestFullDiffConcurrent(t *testing.T) {
	r := newFullDiffRig(t)
	base := pagedIndex(t, r.st, r.base, 2)
	want, _, err := r.run(r.ctx, base, 0, true)
	r.must(err)
	wantS := sortedOps(t, want)
	resetPageCaches()
	other := NewMemStore()
	oroot, oops := readAheadBase(t, other, 600)
	var wg sync.WaitGroup
	errs := make([]error, 3)
	got := make([][]EntryOp, 2)
	for i := 0; i < 2; i++ {
		fs := r.open(false)
		defer fs.Kill()
		wg.Add(1)
		go func() {
			defer wg.Done()
			slow := &slowMeta{BlockStore: r.st, delay: 100 * time.Microsecond}
			d := newFullRun(r.ctx, fs, &Index{st: slow, org: "org", Root: base.Root}, r.id)
			errs[i] = d.fullDiff()
			got[i] = d.ops
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		slow := &slowMeta{BlockStore: other, delay: 100 * time.Microsecond}
		_, errs[2] = WriteIndex(r.ctx, other, "org", &Index{st: slow, org: "org", Root: oroot}, oops)
	}()
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("run %d: %v", i, err)
		}
	}
	for i := range got {
		if sortedOps(t, got[i]) != wantS {
			t.Fatalf("concurrent diff %d gave other ops", i)
		}
	}
}

// A damaged image that links a directory twice, and one with a directory
// cycle, are diffed the same way every time, and the walk ends.
func TestFullDiffDamagedImage(t *testing.T) {
	if _, err := exec.LookPath("debugfs"); err != nil {
		t.Skip("debugfs is not installed")
	}
	r := newFullDiffRig(t)
	r.fs.Kill()
	for _, req := range []string{"ln /b/lib /react/lib2", "ln /b0 /b0/lib/cycle"} {
		if out, err := exec.Command("debugfs", "-w", "-R", req, r.img).CombinedOutput(); err != nil {
			t.Fatalf("debugfs %q: %v %s", req, err, out)
		}
	}
	r.fs = r.open(false)
	t.Cleanup(r.fs.Kill)
	if _, err := r.fs.Stat("react/lib2/f0"); err != nil {
		t.Fatalf("no second link: %v", err)
	}
	base := pagedIndex(t, r.st, r.base, 2)
	first, _, err := r.run(r.ctx, base, 0, false)
	r.must(err)
	for k := 0; k < 2; k++ {
		again, _, err := r.run(r.ctx, base, 50*time.Microsecond, false)
		r.must(err)
		if sortedOps(t, again) != sortedOps(t, first) {
			t.Fatal("a second full diff of the same damaged image gave other ops")
		}
	}
	// One link holds the subtree; nothing else changes from the serial walk.
	want, _, err := r.run(r.ctx, base, 0, true)
	r.must(err)
	for _, ops := range [][]EntryOp{first, want} {
		x, err := WriteIndex(r.ctx, r.st, "org", base, ops)
		r.must(err)
		_, inB, err := x.Lookup(r.ctx, "b/lib/f0")
		r.must(err)
		_, inReact, err := x.Lookup(r.ctx, "react/lib2/f0")
		r.must(err)
		if inB == inReact {
			t.Fatalf("b/lib/f0 indexed %v, react/lib2/f0 %v: want one link to hold the subtree", inB, inReact)
		}
	}
}

func TestChildLess(t *testing.T) {
	rng := rand.New(rand.NewSource(2))
	const alpha = "ab-.0 +@"
	var names []string
	for i := 0; i < 400; i++ {
		n := 1 + rng.Intn(4)
		var sb strings.Builder
		for j := 0; j < n; j++ {
			sb.WriteByte(alpha[rng.Intn(len(alpha))])
		}
		names = append(names, "p/"+sb.String())
	}
	for _, a := range names {
		for _, b := range names {
			if got, want := childLess(a, b), a+"/" < b+"/"; got != want {
				t.Fatalf("childLess(%q, %q) = %v, want %v", a, b, got, want)
			}
		}
	}
}
