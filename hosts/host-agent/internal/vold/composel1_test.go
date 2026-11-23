//go:build linux

package vold

import (
	"bytes"
	"context"
	"math/rand"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// gettingStore is a chunkStore that counts its block reads.
type gettingStore struct {
	chunkStore
	gets atomic.Int64
}

func (c *gettingStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	c.gets.Add(1)
	return c.chunkStore.Get(ctx, org, sha)
}

// noReflink makes the mount's L1 behave as on a filesystem without reflink,
// and counts the clones it was asked for.
func noReflink(m *Mount) *atomic.Int64 {
	var n atomic.Int64
	m.d.l1.clone = func(dst, src *os.File, off, size int64) error {
		n.Add(1)
		return unix.EOPNOTSUPP
	}
	return &n
}

// budgetMount is a format 2 mount (or format 1 with chunked false) with an
// L1 of l1Blocks blocks, so its compose budget is a quarter of that.
func budgetMount(t *testing.T, size int64, l1Blocks int64, chunked bool, ch ChunkWriter, ms *volimg.MemStore) (*Mount, *gettingStore) {
	t.Helper()
	m, _, _ := newFastMount(t, size, true)
	st := &gettingStore{chunkStore: chunkStore{ms}}
	m.d.cfg.Store, m.d.cfg.Index = st, &fakeIndex{pageBytes: 64}
	l1, err := NewL1(filepath.Join(t.TempDir(), "l1"), l1Blocks*BlockSize)
	if err != nil {
		t.Fatal(err)
	}
	m.d.l1 = l1
	if chunked {
		m.d.cfg.Chunks = ch
		m.st.Policy.Format = FormatChunked
	}
	return m, st
}

// commitModel writes ten blocks into a fresh epoch: seven written whole
// (1-4, 6, 8, 9) and three not (0: a few units over a hole, 5: whole but
// for a discarded unit, 7: half a block). It returns the model and the
// blocks written whole.
func commitModel(t *testing.T, m *Mount, size int64, seed int64) ([]byte, map[int64]bool) {
	t.Helper()
	ctx := context.Background()
	model := make([]byte, size)
	rng := rand.New(rand.NewSource(seed))
	write := func(off int64, n int) {
		b := make([]byte, n)
		rng.Read(b)
		if err := m.writeAt(ctx, b, off); err != nil {
			t.Fatal(err)
		}
		copy(model[off:], b)
	}
	whole := map[int64]bool{}
	for _, blk := range []int64{1, 2, 3, 4, 6, 8, 9} {
		write(blk*BlockSize, BlockSize)
		whole[blk] = true
	}
	write(4096, 3*4096)
	write(5*BlockSize, BlockSize)
	if err := m.zeroRange(ctx, 5*BlockSize+8192, 4096); err != nil {
		t.Fatal(err)
	}
	clear(model[5*BlockSize+8192 : 5*BlockSize+3*4096])
	write(7*BlockSize, BlockSize/2)
	return model, whole
}

// inL1 counts the committed blocks in L1, whole and not.
func inL1(m *Mount, whole map[int64]bool) (w, other int) {
	for blk, s := range m.ls.Load().base.Range(0, m.ls.Load().base.NBlocks()) {
		if s.IsZero() || !m.d.l1.Has("org", s.String()) {
			continue
		}
		if whole[int64(blk)] {
			w++
		} else {
			other++
		}
	}
	return w, other
}

func readBack(t *testing.T, m *Mount, model []byte) {
	t.Helper()
	got := make([]byte, len(model))
	if err := m.readAt(context.Background(), got, 0); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, model) {
		t.Fatal("the image did not read back as written")
	}
}

// A format 2 commit over its L1 budget keeps every block it did not write
// whole and only as many of the rest as the budget allows; the others read
// back from the store.
func TestChunkedComposeL1Budget(t *testing.T) {
	const size = 12 * BlockSize
	ms := volimg.NewMemStore()
	m, st := budgetMount(t, size, 16, true, &testChunker{st: ms}, ms) // budget: 4 blocks
	clones := noReflink(m)
	// No readahead: it would fetch the blocks not kept early.
	m.d.raSem = nil
	model, whole := commitModel(t, m, size, 11)
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(context.Background(), e); err != nil {
		t.Fatal(err)
	}
	w, other := inL1(m, whole)
	if other != 3 {
		t.Fatalf("%d of the 3 blocks not written whole are in L1", other)
	}
	// 3 of the 4 may have gone to the blocks not written whole, depending
	// on the order the workers took them in.
	if w > 4 || w < 1 {
		t.Fatalf("%d whole blocks kept, budget 4", w)
	}
	// The kept blocks read from L1, the others from the store.
	st.gets.Store(0)
	buf := make([]byte, BlockSize)
	for blk, s := range m.ls.Load().base.Range(0, m.ls.Load().base.NBlocks()) {
		if !s.IsZero() && m.d.l1.Has("org", s.String()) {
			if err := m.readAt(context.Background(), buf, int64(blk)*BlockSize); err != nil {
				t.Fatal(err)
			}
		}
	}
	if n := st.gets.Load(); n != 0 {
		t.Fatalf("reading the kept blocks took %d store reads", n)
	}
	readBack(t, m, model)
	if st.gets.Load() == 0 {
		t.Fatal("the blocks not kept did not come from the store")
	}
	// The first refused clone turns cloning off for the commit: at most
	// one more per worker already past the check.
	if n := clones.Load(); n < 1 || n > int64(m.d.cfg.Parallelism) {
		t.Fatalf("%d clones tried, want 1 to %d", n, m.d.cfg.Parallelism)
	}
	for _, s := range m.ls.Load().base.Range(0, m.ls.Load().base.NBlocks()) {
		if !s.IsZero() {
			m.d.l1.Evict("org", s.String())
		}
	}
	readBack(t, m, model)
}

// A format 2 commit within its budget keeps every block, as before.
func TestChunkedComposeL1UnderBudget(t *testing.T) {
	const size = 12 * BlockSize
	ms := volimg.NewMemStore()
	m, _ := budgetMount(t, size, 64, true, &testChunker{st: ms}, ms) // budget: 16 blocks
	noReflink(m)
	model, whole := commitModel(t, m, size, 12)
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(context.Background(), e); err != nil {
		t.Fatal(err)
	}
	if w, other := inL1(m, whole); w != 7 || other != 3 {
		t.Fatalf("in L1: %d whole, %d not; want 7 and 3", w, other)
	}
	readBack(t, m, model)
}

// The budget is the epoch's: a retry after a try that failed past the
// compose does not spend it again.
func TestChunkedComposeL1BudgetRetry(t *testing.T) {
	const size = 12 * BlockSize
	ms := volimg.NewMemStore()
	m, _ := budgetMount(t, size, 16, true, &cutChunker{testChunker: testChunker{st: ms}}, ms)
	noReflink(m)
	model, whole := commitModel(t, m, size, 13)
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(context.Background(), e); err == nil {
		t.Fatal("the cut-off try committed")
	}
	// Empty L1, so a whole block in it after the retry is one the retry put
	// there.
	m.d.l1.EvictTo(0)
	if _, err := m.commitEpoch(context.Background(), e); err != nil {
		t.Fatal(err)
	}
	if w, other := inL1(m, whole); w != 0 || other != 3 {
		t.Fatalf("in L1 after the retry: %d whole (want 0: the first try spent the budget), %d of 3 not whole", w, other)
	}
	readBack(t, m, model)
}

// A block L1 refuses to store (disk reserve) does not spend the budget.
func TestChunkedComposeL1Refused(t *testing.T) {
	const size = 12 * BlockSize
	ms := volimg.NewMemStore()
	m, _ := budgetMount(t, size, 16, true, &testChunker{st: ms}, ms)
	noReflink(m)
	m.d.l1.admit = func() bool { return false }
	model, _ := commitModel(t, m, size, 15)
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(context.Background(), e); err != nil {
		t.Fatal(err)
	}
	if n := e.l1Kept.Load(); n != 0 {
		t.Fatalf("%d blocks counted as kept, L1 stored none", n)
	}
	m.d.l1.admit = nil
	readBack(t, m, model)
}

// Format 1, and format 2 without a chunk writer, read every block back from
// L1 to upload it: they keep all of them, whatever the budget would be, and
// none is composed twice.
func TestComposeL1WholeBlockFormats(t *testing.T) {
	for _, tc := range []struct {
		name string
		f2   bool
	}{{"format1", false}, {"format2-no-writer", true}} {
		t.Run(tc.name, func(t *testing.T) {
			const size = 12 * BlockSize
			ms := volimg.NewMemStore()
			m, _ := budgetMount(t, size, 16, false, nil, ms)
			clones := noReflink(m)
			if tc.f2 {
				m.st.Policy.Format = FormatChunked
			}
			model, whole := commitModel(t, m, size, 14)
			e := takeEpoch(t, m)
			misses := m.d.l1.Misses.Load()
			if _, err := m.commitEpoch(context.Background(), e); err != nil {
				t.Fatal(err)
			}
			if got := m.d.l1.Misses.Load() - misses; got != 0 {
				t.Fatalf("%d blocks left L1 before their upload", got)
			}
			if w, other := inL1(m, whole); w != 7 || other != 3 {
				t.Fatalf("in L1: %d whole, %d not; want 7 and 3", w, other)
			}
			if n := clones.Load(); n != 0 {
				t.Fatalf("%d blocks reflinked; this format copies every block", n)
			}
			readBack(t, m, model)
		})
	}
}

// reflinkDir skips the test unless the filesystem of $TMPDIR can reflink
// (XFS with reflink=1: run with TMPDIR there). Its probe files go in a test
// temp dir.
func reflinkDir(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	a, err := os.Create(filepath.Join(dir, "probe-a"))
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	if _, err := a.Write(make([]byte, 64<<10)); err != nil {
		t.Fatal(err)
	}
	b, err := os.Create(filepath.Join(dir, "probe-b"))
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if err := cloneRange(b, a, 0, 64<<10); err != nil {
		t.Skipf("no reflink in %s (%v); set TMPDIR to an XFS reflink=1 directory", os.TempDir(), err)
	}
}

// copyClone stands in for a reflink on any filesystem: it copies the range.
// It counts the clones and the most ever in flight at once.
type copyClone struct {
	n, inflight, maxInflight atomic.Int64
}

func (c *copyClone) clone(dst, src *os.File, off, n int64) error {
	c.n.Add(1)
	in := c.inflight.Add(1)
	defer c.inflight.Add(-1)
	for {
		mx := c.maxInflight.Load()
		if in <= mx || c.maxInflight.CompareAndSwap(mx, in) {
			break
		}
	}
	time.Sleep(2 * time.Millisecond) // long enough for the workers to overlap
	b := make([]byte, n)
	if _, err := src.ReadAt(b, off); err != nil {
		return err
	}
	_, err := dst.WriteAt(b, 0)
	return err
}

// The clones of one commit run one at a time (each holds the overlay's
// inode lock, and readers of the epoch queue behind them), and stop at
// half of L1: the whole blocks past the cap are neither cloned nor copied,
// so one epoch does not evict the rest of the cache.
func TestChunkedComposeL1CloneCap(t *testing.T) {
	const size = 12 * BlockSize
	ms := volimg.NewMemStore()
	m, _ := budgetMount(t, size, 8, true, &testChunker{st: ms}, ms) // clone cap 4, copy budget 2
	m.d.cfg.Parallelism = 8
	m.d.raSem = nil
	var c copyClone
	m.d.l1.clone = c.clone
	model, whole := commitModel(t, m, size, 18)
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(context.Background(), e); err != nil {
		t.Fatal(err)
	}
	if n := c.n.Load(); n != 4 {
		t.Fatalf("%d blocks cloned, want the cap of 4", n)
	}
	if n := c.maxInflight.Load(); n != 1 {
		t.Fatalf("%d clones in flight at once, want 1", n)
	}
	if n := e.l1Kept.Load(); n != 3 {
		t.Fatalf("%d copies counted against the budget, want the 3 not written whole", n)
	}
	if w, other := inL1(m, whole); w != 4 || other != 3 {
		t.Fatalf("in L1: %d whole, %d not; want 4 and 3", w, other)
	}
	readBack(t, m, model)
}

// An epoch larger than the clone cap keeps its highest whole blocks, what
// a disk filling upward wrote last and reads next: a re-read of them on the
// same host takes nothing from the store, whatever order the workers took
// the blocks in.
func TestChunkedComposeL1CloneCapKeepsNewest(t *testing.T) {
	for _, workers := range []int{1, 8} {
		const size = 12 * BlockSize
		ms := volimg.NewMemStore()
		m, st := budgetMount(t, size, 8, true, &testChunker{st: ms}, ms) // clone cap 4
		m.d.cfg.Parallelism = workers
		m.d.raSem = nil
		var c copyClone
		m.d.l1.clone = c.clone
		ctx := context.Background()
		model := make([]byte, size)
		rng := rand.New(rand.NewSource(19))
		for blk := int64(0); blk < 10; blk++ { // written in order, whole
			b := make([]byte, BlockSize)
			rng.Read(b)
			if err := m.writeAt(ctx, b, blk*BlockSize); err != nil {
				t.Fatal(err)
			}
			copy(model[blk*BlockSize:], b)
		}
		e := takeEpoch(t, m)
		if _, err := m.commitEpoch(ctx, e); err != nil {
			t.Fatal(err)
		}
		if n := c.n.Load(); n != 4 {
			t.Fatalf("workers %d: %d blocks cloned, want the cap of 4", workers, n)
		}
		blocks := m.ls.Load().base.Range(0, m.ls.Load().base.NBlocks())
		for blk := int64(0); blk < 10; blk++ {
			if in := m.d.l1.Has("org", blocks[blk].String()); in != (blk >= 6) {
				t.Fatalf("workers %d: block %d in L1: %v, want only the last 4 written", workers, blk, in)
			}
		}
		st.gets.Store(0)
		got := make([]byte, 4*BlockSize)
		if err := m.readAt(ctx, got, 6*BlockSize); err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, model[6*BlockSize:10*BlockSize]) {
			t.Fatalf("workers %d: the last blocks written did not read back", workers)
		}
		if n := st.gets.Load(); n != 0 {
			t.Fatalf("workers %d: re-reading the last blocks written took %d store reads", workers, n)
		}
		readBack(t, m, model)
	}
}

// A whole block whose overlay range is in too many extents is copied
// against the budget, not cloned: a clone costs time per extent, all of it
// holding the overlay's lock.
func TestChunkedComposeL1Fragmented(t *testing.T) {
	const size = 12 * BlockSize
	ms := volimg.NewMemStore()
	m, st := budgetMount(t, size, 32, true, &testChunker{st: ms}, ms) // copy budget 8, clone cap 16
	m.d.raSem = nil
	var c copyClone
	m.d.l1.clone = c.clone
	frag := map[int64]bool{3: true, 4: true}
	m.d.l1.extents = func(f *os.File, off, n int64, max int) (int, error) {
		if frag[off/BlockSize] {
			return max, nil
		}
		return 1, nil
	}
	model, whole := commitModel(t, m, size, 19)
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(context.Background(), e); err != nil {
		t.Fatal(err)
	}
	if n := c.n.Load(); n != 5 {
		t.Fatalf("%d blocks cloned, want the 5 whole ones not fragmented", n)
	}
	if n := e.l1Kept.Load(); n != 5 {
		t.Fatalf("%d copies counted against the budget, want 3 not whole and 2 fragmented", n)
	}
	if w, other := inL1(m, whole); w != 7 || other != 3 {
		t.Fatalf("in L1: %d whole, %d not; want 7 and 3", w, other)
	}
	st.gets.Store(0)
	readBack(t, m, model)
	if n := st.gets.Load(); n != 0 {
		t.Fatalf("reading the image took %d store reads", n)
	}
}

// rangeExtents sees a block written in one go as one extent, and one
// written 4 KiB at a time backwards, with writeback in between, as more
// than cloneMaxExtents.
func TestRangeExtents(t *testing.T) {
	reflinkDir(t)
	f, err := os.Create(filepath.Join(t.TempDir(), "ovl"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	b := make([]byte, BlockSize)
	rand.New(rand.NewSource(20)).Read(b)
	if _, err := f.WriteAt(b, 0); err != nil {
		t.Fatal(err)
	}
	// Sized first: a write inside the file gets no preallocation past it.
	if err := f.Truncate(2 * BlockSize); err != nil {
		t.Fatal(err)
	}
	if err := f.Sync(); err != nil {
		t.Fatal(err)
	}
	if n, err := rangeExtents(f, 0, BlockSize, cloneMaxExtents+1); err != nil || n > cloneMaxExtents {
		t.Fatalf("one write: %d extents, %v", n, err)
	}
	for u := int64(unitsPerBlock - 1); u >= 0; u-- {
		if _, err := f.WriteAt(b[u*UnitSize:(u+1)*UnitSize], BlockSize+u*UnitSize); err != nil {
			t.Fatal(err)
		}
		if err := unix.Fdatasync(int(f.Fd())); err != nil {
			t.Fatal(err)
		}
	}
	if n, err := rangeExtents(f, BlockSize, BlockSize, cloneMaxExtents+1); err != nil || n <= cloneMaxExtents {
		t.Fatalf("4 KiB writes backwards: %d extents, %v", n, err)
	}
}

// A format 2 commit reflinks every block it wrote whole into L1, past the
// copy budget, and copies the rest: the next reads take nothing from the
// store, and no whole block counts against the budget.
func TestChunkedComposeL1Reflink(t *testing.T) {
	reflinkDir(t)
	const size = 12 * BlockSize
	ms := volimg.NewMemStore()
	m, st := budgetMount(t, size, 16, true, &testChunker{st: ms}, ms) // copy budget: 4 blocks
	m.d.raSem = nil
	var clones atomic.Int64
	m.d.l1.clone = func(dst, src *os.File, off, n int64) error {
		clones.Add(1)
		return cloneRange(dst, src, off, n)
	}
	model, whole := commitModel(t, m, size, 16)
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(context.Background(), e); err != nil {
		t.Fatal(err)
	}
	if n := clones.Load(); n != 7 {
		t.Fatalf("%d blocks reflinked, want the 7 written whole", n)
	}
	if n := e.l1Kept.Load(); n != 3 {
		t.Fatalf("%d copies counted against the budget, want the 3 not written whole", n)
	}
	if w, other := inL1(m, whole); w != 7 || other != 3 {
		t.Fatalf("in L1: %d whole, %d not; want 7 and 3", w, other)
	}
	st.gets.Store(0)
	readBack(t, m, model)
	if n := st.gets.Load(); n != 0 {
		t.Fatalf("reading the committed image took %d store reads", n)
	}
}

// A reflinked block is the bytes it was cloned from, whatever happens to
// the source afterwards: overwritten in place, punched, truncated, removed
// and its number reused.
func TestL1InsertCloneCopyOnWrite(t *testing.T) {
	reflinkDir(t)
	dir := t.TempDir()
	l1, err := NewL1(filepath.Join(dir, "l1"), 0)
	if err != nil {
		t.Fatal(err)
	}
	srcPath := filepath.Join(dir, "epoch-1.ovl")
	src, err := os.Create(srcPath)
	if err != nil {
		t.Fatal(err)
	}
	img := make([]byte, 4*BlockSize)
	rand.New(rand.NewSource(17)).Read(img)
	if _, err := src.WriteAt(img, 0); err != nil {
		t.Fatal(err)
	}
	want := img[BlockSize : 2*BlockSize]
	sha := sum(want).String()
	if ok, err := l1.insertClone("org", sha, src, BlockSize, BlockSize); err != nil || !ok {
		t.Fatalf("insertClone: %v %v", ok, err)
	}
	check := func(step string) {
		t.Helper()
		got := make([]byte, BlockSize)
		if _, err := l1.ReadAt(context.Background(), "org", sha, got, 0, nil); err != nil {
			t.Fatalf("%s: %v", step, err)
		}
		if !bytes.Equal(got, want) {
			t.Fatalf("%s changed the cached block", step)
		}
	}
	check("the clone")
	junk := bytes.Repeat([]byte{0xa5}, BlockSize)
	if _, err := src.WriteAt(junk, BlockSize); err != nil {
		t.Fatal(err)
	}
	if err := src.Sync(); err != nil {
		t.Fatal(err)
	}
	check("an overwrite of the source")
	if err := unix.Fallocate(int(src.Fd()), unix.FALLOC_FL_PUNCH_HOLE|unix.FALLOC_FL_KEEP_SIZE, 0, 4*BlockSize); err != nil {
		t.Fatal(err)
	}
	check("a punch of the source")
	if err := src.Truncate(0); err != nil {
		t.Fatal(err)
	}
	check("a truncate of the source")
	src.Close()
	if err := os.Remove(srcPath); err != nil {
		t.Fatal(err)
	}
	re, err := os.Create(srcPath)
	if err != nil {
		t.Fatal(err)
	}
	defer re.Close()
	if _, err := re.WriteAt(junk, BlockSize); err != nil {
		t.Fatal(err)
	}
	check("removing the source and reusing its name")
	if st, err := os.Stat(l1.path(l1Key("org", sha))); err != nil || st.Size() != BlockSize {
		t.Fatalf("cached file: %v %v", st, err)
	}
}
