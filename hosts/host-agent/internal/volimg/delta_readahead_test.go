package volimg

import (
	"bytes"
	"context"
	"fmt"
	"sort"
	"testing"
	"time"
)

// spreadIndex re-lays x out as one entry per path page and one inode per
// ino page: a large index in miniature, whose pages a commit's checks cannot
// keep in the page caches.
func spreadIndex(t *testing.T, st BlockStore, x *Index) *Root {
	t.Helper()
	ctx := context.Background()
	root := &Root{Flags: x.Root.Flags, EntryCount: x.Root.EntryCount}
	var rows []InoRow
	if err := x.Walk(ctx, "", func(e *Entry) bool {
		sha, _, err := st.PutMeta(ctx, KindIdx, "org", EncodePage([]Entry{*e}))
		if err != nil {
			t.Fatal(err)
		}
		h, _ := ParseSHA(sha)
		root.Pages = append(root.Pages, PageRef{FirstKey: e.Path, Sha: h, Entries: 1})
		rows = append(rows, InoRow{Ino: e.Ino, Igen: e.Igen, Path: e.Path})
		return true
	}); err != nil {
		t.Fatal(err)
	}
	sort.Slice(rows, func(i, j int) bool { return inoLess(rows[i], rows[j]) })
	for i := 0; i < len(rows); {
		j := i
		for j < len(rows) && rows[j].Ino == rows[i].Ino {
			j++
		}
		sha, _, err := st.PutMeta(ctx, KindIdx, "org", EncodeInoPage(rows[i:j]))
		if err != nil {
			t.Fatal(err)
		}
		h, _ := ParseSHA(sha)
		root.InoPages = append(root.InoPages, InoPageRef{FirstIno: rows[i].Ino, Sha: h})
		i = j
	}
	return root
}

// spreadDelta is a commit that changes every other one of n files in the
// root, whose own inode and dirents stay, and creates a file in sub, whose
// inode stays too, against a spread base index: the changed files are each
// looked up at their path, sub is found by its dirty dirent block.
func spreadDelta(t *testing.T, n int) (r *deltaRig, fs *Volfs, root *Root, dirty []uint64, id string) {
	r = newDeltaRig(t)
	r.commit("populate", func(fs *Volfs) {
		mkdir(r, fs, "sub")
		for i := 0; i < 4; i++ {
			mkfile(r, fs, fmt.Sprintf("sub/f%d", i))
		}
		for i := 0; i < n; i++ {
			mkfile(r, fs, fmt.Sprintf("f%04d", i))
		}
	})
	root = spreadIndex(t, r.st, r.base)
	// Past the inode table block of the root and sub: a changed dir is
	// rescanned, and the root's rescan would decide every file.
	fs = r.open(true)
	for i := 16; i < n; i += 2 {
		if _, err := fs.SetAttr(fmt.Sprintf("f%04d", i), Attrs{Mode: 0o600, MtimeNs: 1_800_000_000_000_000_000}, false, nil); err != nil {
			t.Fatal(err)
		}
	}
	mkfile(r, fs, "sub/new")
	r.must(fs.Close())
	now := r.read()
	for off := 0; off < len(now); off += 4096 {
		if !bytes.Equal(now[off:off+4096], r.prev[off:off+4096]) {
			dirty = append(dirty, uint64(off/4096))
		}
	}
	fs = r.open(false)
	t.Cleanup(fs.Kill)
	return r, fs, root, dirty, r.commitID()
}

// A commit that changes inodes all over a large index reads their rows and
// paths a bounded number of pages at a time: it finishes inside a deadline
// that one page read after another overruns, with the same ops.
func TestBuildDeltaReadsPagesAhead(t *testing.T) {
	const n, delay = 1000, 5 * time.Millisecond // ~15 s of reads one at a time
	r, fs, root, dirty, id := spreadDelta(t, n)

	resetPageCaches()
	want, wantSt, err := BuildDelta(r.ctx, fs, &Index{st: r.st, org: "org", Root: root}, dirty, id)
	r.must(err)

	resetPageCaches()
	slow := &slowMeta{BlockStore: r.st, delay: delay}
	ctx, cancel := context.WithTimeout(r.ctx, 5*time.Second)
	defer cancel()
	start := time.Now()
	got, gotSt, err := BuildDelta(ctx, fs, &Index{st: slow, org: "org", Root: root}, dirty, id)
	if err != nil {
		t.Fatalf("delta under a 5s deadline: %v (after %s)", err, time.Since(start))
	}
	if describeEntryOps(got) != describeEntryOps(want) || gotSt != wantSt {
		t.Fatal("read ahead built different ops")
	}
	if p := slow.peak.Load(); p > readAheadPages+1 {
		t.Fatalf("%d reads in flight, bound is %d and the reader's own", p, readAheadPages)
	}
	if gotSt.FullRescan || gotSt.RescannedDirs != 1 || gotSt.DirentBlocks == 0 || gotSt.ChangedPaths < (n-16)/2 {
		t.Fatalf("stats %+v: want sub rescanned off its dirent block, the files looked up at their paths", gotSt)
	}
	t.Logf("%d candidates over %d+%d pages in %s, peak %d reads in flight", gotSt.CandidateInodes, len(root.Pages), len(root.InoPages), time.Since(start), slow.peak.Load())
}

// A failed page read fails the delta, and no read outlives it.
func TestBuildDeltaReadAheadStopsOnError(t *testing.T) {
	r, fs, root, dirty, id := spreadDelta(t, 200)
	base := &Index{st: r.st, org: "org", Root: root}
	e, ok, err := base.Lookup(r.ctx, "f0101")
	r.must(err)
	if !ok {
		t.Fatal("f0101 is not in the base")
	}
	pi := sort.Search(len(root.InoPages), func(i int) bool { return root.InoPages[i].FirstIno > e.Ino }) - 1
	resetPageCaches()
	slow := &slowMeta{BlockStore: r.st, delay: time.Millisecond, fail: root.InoPages[pi].Sha.String()}
	if _, _, err := BuildDelta(r.ctx, fs, &Index{st: slow, org: "org", Root: root}, dirty, id); err == nil {
		t.Fatal("delta succeeded past a failed page read")
	}
	if n := slow.inFlight.Load(); n != 0 {
		t.Fatalf("%d reads still running after the delta returned", n)
	}
}

// describeEntryOps lists ops in their order, deletes included.
func describeEntryOps(ops []EntryOp) string {
	var sb bytes.Buffer
	for _, op := range ops {
		if op.Del {
			fmt.Fprintf(&sb, "del %s\n", op.Path)
			continue
		}
		e := op.Entry
		fmt.Fprintf(&sb, "put %s ino=%d gen=%d m=%o mt=%d vid=%x\n", e.Path, e.Ino, e.Igen, e.Mode, e.MtimeNs, e.Vid)
	}
	return sb.String()
}
