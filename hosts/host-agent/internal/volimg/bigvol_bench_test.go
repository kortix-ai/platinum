package volimg

import (
	"bufio"
	"context"
	"fmt"
	"math/rand/v2"
	"os"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"testing"
	"time"
)

// What the file index costs as the FILE COUNT grows: the index of N files is
// written page by page (as a full build would leave it), then commits that
// change 1 file and 10k files are applied to it with BuildIndex, as a commit
// does. Paths are a source tree: 1000 files a directory, 1000 directories a
// parent.
//
//	PT_BIGVOL=1 PT_BIGVOL_FILES=1000000,10000000 go test -run '^TestBigVolIndex$' -v ./internal/volimg
func TestBigVolIndex(t *testing.T) {
	if os.Getenv("PT_BIGVOL") != "1" {
		t.Skip("PT_BIGVOL is not set")
	}
	counts := os.Getenv("PT_BIGVOL_FILES")
	if counts == "" {
		counts = "1000000"
	}
	for _, s := range strings.Split(counts, ",") {
		n, err := strconv.Atoi(s)
		if err != nil {
			t.Fatal(err)
		}
		t.Run(s, func(t *testing.T) { bigVolIndex(t, n) })
	}
}

func bigPath(i int) string {
	return fmt.Sprintf("work/src/p%03d/d%03d/file_%07d.go", i/1_000_000, (i/1000)%1000, i)
}

func bigEntry(i int, gen uint32) Entry {
	return Entry{Path: bigPath(i), Type: TypeFile, Mode: 0o100644, Size: 4096, MtimeNs: int64(gen), CtimeNs: int64(gen),
		Ino: uint64(i) + 12, Igen: gen, Nlink: 1, Extents: []Extent{{FileOff: 0, ImageOff: uint64(i) * 4096, Len: 4096}}}
}

func vmHWM() int64 {
	f, err := os.Open("/proc/self/status")
	if err != nil {
		return -1
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if strings.HasPrefix(sc.Text(), "VmHWM:") {
			v, _ := strconv.ParseInt(strings.Fields(sc.Text())[1], 10, 64)
			return v >> 10
		}
	}
	return -1
}

func peakReset() {
	runtime.GC()
	debug.FreeOSMemory()
	_ = os.WriteFile("/proc/self/clear_refs", []byte("5"), 0)
}

// writeBigIndex writes the index of n files the way splitEntries cuts it,
// streaming, so the build itself never holds more than a page.
func writeBigIndex(t testing.TB, st *MemStore, org string, n int) *Index {
	ctx := context.Background()
	root := &Root{}
	var page []Entry
	size := 0
	flush := func() {
		raw := EncodePage(page)
		sha, _, _ := st.PutMeta(ctx, KindIdx, org, raw)
		s, _ := ParseSHA(sha)
		root.Pages = append(root.Pages, PageRef{FirstKey: page[0].Path, Sha: s, Entries: uint32(len(page))})
		page, size = page[:0], 0
	}
	var ino []InoRow
	isize := 0
	iflush := func() {
		raw := EncodeInoPage(ino)
		sha, _, _ := st.PutMeta(ctx, KindIdx, org, raw)
		s, _ := ParseSHA(sha)
		root.InoPages = append(root.InoPages, InoPageRef{FirstIno: ino[0].Ino, Sha: s})
		ino, isize = ino[:0], 0
	}
	for i := 0; i < n; i++ {
		e := bigEntry(i, 1)
		if l := e.encodedLen(); size > 0 && size+l > pageTarget {
			flush()
		}
		size += e.encodedLen()
		page = append(page, e)
		r := InoRow{Ino: e.Ino, Igen: e.Igen, Path: e.Path}
		if l := 14 + len(r.Path); isize > 0 && isize+l > inoTarget {
			iflush()
		}
		isize += 14 + len(r.Path)
		ino = append(ino, r)
	}
	flush()
	iflush()
	root.EntryCount = uint64(n)
	raw := root.Encode()
	return &Index{st: st, org: org, Root: root, Raw: raw, Sha: Sum(raw).String()}
}

func bigVolIndex(t *testing.T, n int) {
	ctx := context.Background()
	st := NewMemStore()
	const org = "org"
	peakReset()
	t0 := time.Now()
	base := writeBigIndex(t, st, org, n)
	var stored int64
	for _, b := range st.objs {
		stored += int64(len(b))
	}
	t.Logf("index of %d files: written in %v, %d pages + %d ino pages, %d MiB of pages (%.0f B/file), index.bin %d KiB, peak rss %d MiB",
		n, time.Since(t0), len(base.Root.Pages), len(base.Root.InoPages), stored>>20, float64(stored)/float64(n), len(base.Raw)>>10, vmHWM())

	// What a mount pays to open the index (index.bin, decoded).
	peakReset()
	var ms0, ms1 runtime.MemStats
	runtime.ReadMemStats(&ms0)
	t1 := time.Now()
	root, err := DecodeRoot(base.Raw)
	if err != nil {
		t.Fatal(err)
	}
	runtime.ReadMemStats(&ms1)
	t.Logf("decode index.bin: %v, %d MiB allocated (each cached root holds this)", time.Since(t1), (ms1.TotalAlloc-ms0.TotalAlloc)>>20)
	_ = root

	rng := rand.New(rand.NewPCG(7, uint64(n)))
	gen := uint32(2)
	commit := func(name string, idx []int) {
		ops := make([]EntryOp, 0, len(idx))
		for _, i := range idx {
			e := bigEntry(i, gen)
			ops = append(ops, EntryOp{Entry: &e})
		}
		gen++
		// Cold page cache: a commit on a mount opened from S3.
		pageCache = newCountLRU[[]Entry](384)
		inoPageCache = newCountLRU[[]InoRow](128)
		peakReset()
		var a, b runtime.MemStats
		runtime.ReadMemStats(&a)
		t2 := time.Now()
		x, ups, err := BuildIndex(ctx, st, org, base, ops)
		if err != nil {
			t.Fatal(err)
		}
		took := time.Since(t2)
		runtime.ReadMemStats(&b)
		var upBytes int64
		for _, u := range ups {
			upBytes += int64(len(u.Raw))
		}
		top, mid, groups := twoLevelRoot(base.Root, x.Root, 64<<10)
		t.Logf("commit %s: BuildIndex %v, %d pages rewritten (%d KiB) + index.bin %d KiB, alloc %d MiB, peak rss %d MiB; a two-level root would write %d of %d root pages (%d KiB) + a %d KiB top",
			name, took, len(ups), upBytes>>10, len(x.Raw)>>10, (b.TotalAlloc-a.TotalAlloc)>>20, vmHWM(), mid.n, groups, mid.bytes>>10, top>>10)
	}
	commit("1 file", []int{rng.IntN(n)})
	spread := make([]int, 10000)
	for i := range spread {
		spread[i] = rng.IntN(n)
	}
	commit("10k files spread", spread)
	d := rng.IntN(max(n/1000, 1))
	local := make([]int, 0, 10000)
	for i := d * 1000; i < min(n, d*1000+10000); i++ {
		local = append(local, i)
	}
	commit("10k files in 10 dirs", local)

	// The full build a full walk ends in: every path as an op over an empty base.
	if n <= 10_000_000 {
		ops := make([]EntryOp, n)
		for i := range ops {
			e := bigEntry(i, gen)
			ops[i] = EntryOp{Entry: &e}
		}
		peakReset()
		t3 := time.Now()
		x, ups, err := BuildIndex(ctx, NewMemStore(), org, nil, ops)
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("full BuildIndex of %d paths: %v, %d uploads, index.bin %d KiB, peak rss %d MiB", n, time.Since(t3), len(ups), len(x.Raw)>>10, vmHWM())
	}
}

// The file index of a real ext4 image as the file count grows: the full walk
// a first index (or a delta's fallback) takes, and the delta a commit takes,
// from the image before and after a change and the fs blocks it dirtied.
//
//	PT_BIGVOL=1 PT_VOLFS_TEST_HELPER=pt-volfs PT_BIGVOL_BEFORE=a.img PT_BIGVOL_AFTER=b.img PT_BIGVOL_DIRTY=dirty.bin \
//	  go test -run '^TestBigVolExt4$' -v ./internal/volimg
func TestBigVolExt4(t *testing.T) {
	before, after, dirtyPath := os.Getenv("PT_BIGVOL_BEFORE"), os.Getenv("PT_BIGVOL_AFTER"), os.Getenv("PT_BIGVOL_DIRTY")
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if os.Getenv("PT_BIGVOL") != "1" || before == "" || helper == "" {
		t.Skip("PT_BIGVOL, PT_BIGVOL_BEFORE or PT_VOLFS_TEST_HELPER is not set")
	}
	ctx := context.Background()
	open := func(p string) (*Volfs, *os.File) {
		f, err := os.Open(p)
		if err != nil {
			t.Fatal(err)
		}
		fs, err := StartVolfs(ctx, VolfsOptions{Helper: helper}, fileIO{f})
		if err != nil {
			t.Fatal(err)
		}
		return fs, f
	}
	vid := VidOf("vc_01J00000000000000000000001")
	var want string
	if os.Getenv("PT_BIGVOL_STREAM_ONLY") != "1" {
		st := NewMemStore()
		peakReset()
		fs, f := open(before)
		t0 := time.Now()
		ops, err := FullIndex(ctx, fs, vid)
		fs.Kill()
		f.Close()
		if err != nil {
			t.Fatal(err)
		}
		walk := time.Since(t0)
		walkPeak := vmHWM()
		t1 := time.Now()
		x, err := WriteIndex(ctx, st, "org", nil, ops)
		if err != nil {
			t.Fatal(err)
		}
		var stored int64
		for _, b := range st.objs {
			stored += int64(len(b))
		}
		t.Logf("full walk of %d paths: %v (peak rss %d MiB), WriteIndex %v: %d pages, %d MiB stored, index.bin %d KiB, peak rss %d MiB",
			len(ops), walk, walkPeak, time.Since(t1), len(x.Root.Pages)+len(x.Root.InoPages), stored>>20, len(x.Raw)>>10, vmHWM())
		want = x.Sha
	}
	// The same index streamed (fullstream.go): the walk pages as it goes.
	st := NewMemStore()
	pageCache = newCountLRU[[]Entry](384)
	peakReset()
	fs, f := open(before)
	t0 := time.Now()
	base, err := WriteSortedIndex(ctx, st, "org", fs, vid)
	fs.Kill()
	f.Close()
	if err != nil {
		t.Fatal(err)
	}
	var stored int64
	for _, b := range st.objs {
		stored += int64(len(b))
	}
	t.Logf("streamed full index of %d paths: %v, %d pages, %d MiB stored, index.bin %d KiB, peak rss %d MiB (of which the stored pages, in memory here: %d MiB), same index as BuildIndex: %v",
		base.Root.EntryCount, time.Since(t0), len(base.Root.Pages)+len(base.Root.InoPages), stored>>20, len(base.Raw)>>10, vmHWM(), stored>>20, want == "" || want == base.Sha)
	if want != "" && want != base.Sha {
		t.Fatalf("streamed index %s, BuildIndex %s", base.Sha, want)
	}
	if after == "" || dirtyPath == "" {
		return
	}
	raw, err := os.ReadFile(dirtyPath)
	if err != nil {
		t.Fatal(err)
	}
	dirty := make([]uint64, len(raw)/8)
	for i := range dirty {
		dirty[i] = uint64(raw[8*i]) | uint64(raw[8*i+1])<<8 | uint64(raw[8*i+2])<<16 | uint64(raw[8*i+3])<<24 |
			uint64(raw[8*i+4])<<32 | uint64(raw[8*i+5])<<40 | uint64(raw[8*i+6])<<48 | uint64(raw[8*i+7])<<56
	}
	pageCache = newCountLRU[[]Entry](384)
	inoPageCache = newCountLRU[[]InoRow](128)
	peakReset()
	fs, f = open(after)
	t2 := time.Now()
	dops, ds, err := BuildDelta(ctx, fs, base, dirty, "vc_01J00000000000000000000002")
	fs.Kill()
	f.Close()
	if err != nil {
		t.Fatal(err)
	}
	took := time.Since(t2)
	x, ups, err := BuildIndex(ctx, st, "org", base, dops)
	if err != nil {
		t.Fatal(err)
	}
	var upBytes int64
	for _, u := range ups {
		upBytes += int64(len(u.Raw))
	}
	t.Logf("delta over %d dirty fs blocks: %v, %d ops, full rescan %v (%s), candidates %d, dirent blocks %d; then %d pages (%d KiB) + index.bin %d KiB; peak rss %d MiB",
		len(dirty), took, len(dops), ds.FullRescan, ds.Why, ds.CandidateInodes, ds.DirentBlocks, len(ups), upBytes>>10, len(x.Raw)>>10, vmHWM())
}

type rootPages struct{ n, bytes int }

// twoLevelRoot is what index.bin would cost a commit as a two-level tree
// (DESIGN ONLY, a new object format, not wired): the page table cut into
// root pages of about target bytes, each content addressed, and a top that
// names them. A commit writes the root pages holding a page it rewrote, and
// the top. Returns the top's size, the root pages written, and how many
// there are.
func twoLevelRoot(was, now *Root, target int) (top int, written rootPages, groups int) {
	old := make(map[SHA]bool, len(was.Pages))
	for _, p := range was.Pages {
		old[p.Sha] = true
	}
	size, dirty := 0, false
	flush := func() {
		if size == 0 {
			return
		}
		groups++
		top += 2 + 40 + 32 + 8 // first key (~40 B), sha, counts
		if dirty {
			written.n++
			written.bytes += size
		}
		size, dirty = 0, false
	}
	for _, p := range now.Pages {
		n := 2 + len(p.FirstKey) + 32 + 4
		if size > 0 && size+n > target {
			flush()
		}
		size += n
		dirty = dirty || !old[p.Sha]
	}
	flush()
	return top + 24 + len(now.InoPages)*40, written, groups
}
