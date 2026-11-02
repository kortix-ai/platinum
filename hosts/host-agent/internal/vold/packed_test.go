//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// fakePacks is a PackStore over in-memory locators and frames.
type fakePacks struct {
	mu      sync.Mutex
	locs    map[string]*Locator
	frames  map[[2]any][]byte // {pack, off} -> block
	puts    []string
	readErr error

	calls   atomic.Int64 // ReadBlocks calls
	groups  atomic.Int64 // calls with more than one ref
	gate    chan struct{}
	entered chan struct{}
}

func newFakePacks() *fakePacks {
	return &fakePacks{locs: map[string]*Locator{}, frames: map[[2]any][]byte{}}
}

func (f *fakePacks) GetLocator(_ context.Context, _ string, seg Sha) (*Locator, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if l, ok := f.locs[seg.String()]; ok {
		return l, nil
	}
	return nil, fs.ErrNotExist
}

func (f *fakePacks) PutLocator(_ context.Context, _ string, seg Sha, l *Locator) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.locs[seg.String()] = l
	f.puts = append(f.puts, seg.String())
	return nil
}

func (f *fakePacks) putCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.puts)
}

func (f *fakePacks) ReadBlocks(ctx context.Context, _ string, refs []ChunkRef) ([][]byte, error) {
	f.calls.Add(1)
	if len(refs) > 1 {
		f.groups.Add(1)
		if f.entered != nil {
			f.entered <- struct{}{}
		}
		if f.gate != nil {
			select {
			case <-f.gate:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
	}
	if f.readErr != nil {
		return nil, f.readErr
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([][]byte, len(refs))
	for i, r := range refs {
		b, ok := f.frames[[2]any{r.Pack, r.Off}]
		if !ok {
			return nil, fs.ErrNotExist
		}
		if sum(b) != r.Sha {
			return nil, errors.New("verification failed")
		}
		out[i] = b
	}
	return out, nil
}

type packFixture struct {
	d      *Daemon
	st     *countingStore
	fp     *fakePacks
	base   *ImageMap
	seg    Sha
	pack   Sha
	blocks [][]byte
}

func blockOf(i int, tag byte) []byte {
	b := make([]byte, BlockSize)
	for j := range b {
		b[j] = byte(j*7) ^ byte(i) ^ tag
	}
	b[0], b[1] = byte(i), tag
	return b
}

// newPackFixture is a daemon with a format 3 store and a base of n blocks
// that one pack holds, one frame of 1000 stored bytes apiece, placed by a
// locator for the base's one segment. The blocks are in the plain store too.
func newPackFixture(t *testing.T, n int) *packFixture {
	t.Helper()
	dir := t.TempDir()
	l1, err := NewL1(filepath.Join(dir, "l1"), 0)
	if err != nil {
		t.Fatal(err)
	}
	st := &countingStore{memStore: memStore{m: map[string][]byte{}}}
	fp := newFakePacks()
	d := &Daemon{cfg: Config{Store: st, DataDir: dir, Packs: fp}, l1: l1, mounts: map[string]*Mount{}, raSem: make(chan struct{}, 8),
		l2: newL2Tier(context.Background(), nil), s3Queue: make(chan fastAckPut, 8)}
	d.ctx, d.cancel = context.WithCancel(context.Background())
	t.Cleanup(d.cancel)

	f := &packFixture{d: d, st: st, fp: fp, seg: sum([]byte("segment-0")), pack: sum([]byte("pack-0"))}
	f.base = EmptyImage(int64(n) * BlockSize)
	segStr := f.seg.String()
	f.base.segShas[0] = &segStr
	loc := &Locator{Entries: make([]LocEntry, n)}
	for i := 0; i < n; i++ {
		b := blockOf(i, 0)
		f.blocks = append(f.blocks, b)
		f.base.Blocks[i] = sum(b)
		if _, _, err := st.Put(context.Background(), "org", b); err != nil {
			t.Fatal(err)
		}
		loc.Entries[i] = LocEntry{Pack: f.pack, Off: uint64(i) * 1000, Stored: 1000}
		fp.frames[[2]any{f.pack, uint64(i) * 1000}] = b
	}
	fp.locs[segStr] = loc
	return f
}

func TestFetchAt(t *testing.T) {
	ctx := context.Background()
	type tc struct {
		name      string
		setup     func(f *packFixture)
		blk       int
		sha       func(f *packFixture) Sha
		wantPack  int64 // packs.Reads
		wantFall  int64 // packs.Fallbacks
		wantStore int64 // Store.Get calls
	}
	own := func(f *packFixture) Sha { return f.base.Blocks[2] }
	cases := []tc{
		{"placed: served from the pack", func(f *packFixture) {}, 2, own, 1, 0, 0},
		{"no locator: store", func(f *packFixture) { delete(f.fp.locs, *f.base.segShas[0]) }, 2, own, 0, 0, 1},
		{"entry not placed: store", func(f *packFixture) { f.fp.locs[*f.base.segShas[0]].Entries[2] = LocEntry{} }, 2, own, 0, 0, 1},
		{"pack read fails: store, counted", func(f *packFixture) { f.fp.readErr = fs.ErrNotExist }, 2, own, 0, 1, 1},
		{"pack frame is another block: store, counted", func(f *packFixture) {
			f.fp.frames[[2]any{f.pack, uint64(2000)}] = blockOf(2, 9)
		}, 2, own, 0, 1, 1},
		{"base names another sha: store", func(f *packFixture) {}, 2, func(f *packFixture) Sha { return f.base.Blocks[3] }, 0, 0, 1},
		{"block past the base: store", func(f *packFixture) {}, 99, own, 0, 0, 1},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newPackFixture(t, 8)
			c.setup(f)
			sha := c.sha(f)
			got, err := f.d.fetchAt("org", f.base, int64(c.blk), sha, false)(ctx)
			if err != nil {
				t.Fatal(err)
			}
			if sum(got) != sha {
				t.Fatal("returned the wrong block")
			}
			if r := f.d.packs.Reads.Load(); r != c.wantPack {
				t.Errorf("packs.Reads = %d, want %d", r, c.wantPack)
			}
			if r := f.d.packs.Fallbacks.Load(); r != c.wantFall {
				t.Errorf("packs.Fallbacks = %d, want %d", r, c.wantFall)
			}
			if r := f.st.gets.Load(); r != c.wantStore {
				t.Errorf("Store.Get calls = %d, want %d", r, c.wantStore)
			}
			if c.wantPack == 1 && f.d.packs.Blocks.Load() != 1 {
				t.Errorf("packs.Blocks = %d", f.d.packs.Blocks.Load())
			}
		})
	}
}

func waitUntil(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		if ok() {
			return
		}
	}
	t.Fatalf("timed out waiting for %s", what)
}

// The first cold block of a pack reads only itself; the second distinct one
// reads the pack's rest ahead into L1, in groups of packGroup.
func TestPackAheadFillsL1(t *testing.T) {
	ctx := context.Background()
	f := newPackFixture(t, 8)
	if _, err := f.d.ensureAt(ctx, "org", f.base, 0, f.base.Blocks[0], false, FormatPacked, nil); err != nil {
		t.Fatal(err)
	}
	if f.d.packs.Ahead.Load() != 0 {
		t.Fatal("the first block of a pack must not start its readahead")
	}
	// The same block again does not count as a second one.
	if _, err := f.d.fetchAt("org", f.base, 0, f.base.Blocks[0], false)(ctx); err != nil {
		t.Fatal(err)
	}
	if f.d.packs.Ahead.Load() != 0 {
		t.Fatal("the same block twice must not start the readahead")
	}
	if _, err := f.d.ensureAt(ctx, "org", f.base, 1, f.base.Blocks[1], false, FormatPacked, nil); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, "readahead", func() bool {
		for i := 2; i < 8; i++ {
			if !f.d.l1.Has("org", f.base.Blocks[i].String()) {
				return false
			}
		}
		return true
	})
	if f.d.packs.Ahead.Load() != 1 || f.d.packs.AheadBlocks.Load() != 6 {
		t.Fatalf("Ahead=%d AheadBlocks=%d, want 1 and 6", f.d.packs.Ahead.Load(), f.d.packs.AheadBlocks.Load())
	}
	if g := f.fp.groups.Load(); g != 2 { // 6 blocks, packGroup 4
		t.Fatalf("group reads = %d, want 2", g)
	}
	if f.st.gets.Load() != 0 {
		t.Fatal("the store was read")
	}
	// A third read of the pack, within packAheadAgain, does not read it again.
	before := f.fp.calls.Load()
	f.d.packAhead("org", f.base, f.fp.locs[f.seg.String()], 0, f.pack, 5)
	f.d.packAhead("org", f.base, f.fp.locs[f.seg.String()], 0, f.pack, 6)
	time.Sleep(50 * time.Millisecond)
	if f.fp.calls.Load() != before {
		t.Fatal("a pack read ahead a moment ago was read again")
	}
	// L1 holds the right bytes.
	buf := make([]byte, 16)
	if _, err := f.d.l1.ReadAt(ctx, "org", f.base.Blocks[5].String(), buf, 0, func(context.Context) ([]byte, error) {
		t.Error("fetched a block the readahead brought")
		return nil, errors.New("no")
	}); err != nil || !bytes.Equal(buf, f.blocks[5][:16]) {
		t.Fatalf("L1 read: %v", err)
	}
}

// A guest read of a block the pack read is bringing joins that read.
func TestPackAheadJoinedByEnsure(t *testing.T) {
	ctx := context.Background()
	f := newPackFixture(t, 8)
	f.fp.gate = make(chan struct{})
	f.fp.entered = make(chan struct{}, 8)
	for _, i := range []int{0, 1} {
		if _, err := f.d.ensureAt(ctx, "org", f.base, int64(i), f.base.Blocks[i], false, FormatPacked, nil); err != nil {
			t.Fatal(err)
		}
	}
	<-f.fp.entered
	<-f.fp.entered // both groups are inside ReadBlocks, held
	target := f.base.Blocks[3]
	key := l1Key("org", target.String())
	waitUntil(t, "the flight of block 3", func() bool {
		f.d.l1.mu.Lock()
		defer f.d.l1.mu.Unlock()
		return f.d.l1.flight[key] != nil
	})
	callsBefore := f.fp.calls.Load()
	var own atomic.Int64
	done := make(chan error, 1)
	go func() {
		_, err := f.d.l1.Ensure(ctx, "org", target.String(), func(context.Context) ([]byte, error) {
			own.Add(1)
			return nil, errors.New("must have joined")
		})
		done <- err
	}()
	select {
	case err := <-done:
		t.Fatalf("Ensure returned before the group read finished: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	close(f.fp.gate)
	if err := <-done; err != nil {
		t.Fatalf("joined Ensure: %v", err)
	}
	if own.Load() != 0 {
		t.Fatal("the joiner fetched on its own")
	}
	if f.fp.calls.Load() != callsBefore || f.st.gets.Load() != 0 {
		t.Fatalf("extra reads: pack calls %d -> %d, store gets %d", callsBefore, f.fp.calls.Load(), f.st.gets.Load())
	}
	if !f.d.l1.Has("org", target.String()) {
		t.Fatal("block not in L1")
	}
	// The other group of the readahead may still be writing into L1. The test
	// returns only once it has landed: its writes into the TempDir raced the
	// cleanup (CI 2026-11-01: "unlinkat …/l1/org: directory not empty").
	waitUntil(t, "the rest of the readahead", func() bool {
		for i := 2; i < 8; i++ {
			if !f.d.l1.Has("org", f.base.Blocks[i].String()) {
				return false
			}
		}
		return true
	})
}

func TestWriteLocators(t *testing.T) {
	ctx := context.Background()
	mk := func(t *testing.T) (*packFixture, *Mount, *ImageMap, Sha, Sha) {
		f := newPackFixture(t, 8)
		// Base block 6 is not placed; block 7 is a hole.
		l := f.fp.locs[f.seg.String()]
		l.Entries[6] = LocEntry{}
		l.Entries[7] = LocEntry{}
		f.base.Blocks[7] = Sha{}
		next := f.base.Clone()
		newPack := sum([]byte("pack-new"))
		sha2, sha3, sha4 := sum([]byte("n2")), sum([]byte("n3")), sum([]byte("n4"))
		next.Blocks[2], next.Blocks[3], next.Blocks[4] = sha2, sha3, sha4
		nextSeg := sum([]byte("segment-next"))
		_ = newPack
		m := &Mount{d: f.d, st: mountState{OrgID: "org", MountID: "m1"}}
		return f, m, next, nextSeg, newPack
	}
	desc := func(seg Sha) *ImageDesc {
		s := seg.String()
		return &ImageDesc{Segments: []*string{&s}}
	}
	placedRef := func(sha, pack Sha, off uint64) ChunkRef {
		return LocEntry{Pack: pack, Off: off, Stored: 500}.ref(sha)
	}

	t.Run("placed, inherited, none", func(t *testing.T) {
		f, m, next, nextSeg, newPack := mk(t)
		placed := map[int64]ChunkRef{
			2: placedRef(next.Blocks[2], newPack, 0),
			3: placedRef(sum([]byte("other")), newPack, 500), // names another sha: ignored
		}
		wrote, entries := m.writeLocators(ctx, f.base, next, desc(nextSeg), placed)
		if wrote != 1 || entries != 4 { // 0,1,5 inherited + 2 placed; none of 3,4,6,7
			t.Fatalf("wrote=%d entries=%d", wrote, entries)
		}
		got := f.fp.locs[nextSeg.String()]
		if got == nil || len(got.Entries) != 8 {
			t.Fatalf("locator = %+v", got)
		}
		base := f.fp.locs[f.seg.String()]
		for _, i := range []int{0, 1, 5} {
			if got.Entries[i] != base.Entries[i] || !got.Entries[i].known() {
				t.Errorf("block %d not inherited: %+v", i, got.Entries[i])
			}
		}
		if e := got.Entries[2]; e.Pack != newPack || e.Off != 0 || e.Stored != 500 {
			t.Errorf("block 2 not from Placed: %+v", e)
		}
		for _, i := range []int{3, 4, 6, 7} {
			if got.Entries[i].known() {
				t.Errorf("block %d should be none: %+v", i, got.Entries[i])
			}
		}
		// The writer's own mount sees it without the store.
		if d := f.d.locator(ctx, "org", nextSeg); d != got {
			t.Error("locator not remembered")
		}
	})

	t.Run("existing locator's entries are kept", func(t *testing.T) {
		f, m, next, nextSeg, newPack := mk(t)
		oldPack := sum([]byte("pack-old"))
		old := &Locator{Entries: make([]LocEntry, 8)}
		old.Entries[4] = LocEntry{Pack: oldPack, Off: 77, Stored: 9}  // new lacks it: kept
		old.Entries[2] = LocEntry{Pack: oldPack, Off: 88, Stored: 10} // new has it: new wins
		f.fp.locs[nextSeg.String()] = old
		placed := map[int64]ChunkRef{2: placedRef(next.Blocks[2], newPack, 0)}
		wrote, entries := m.writeLocators(ctx, f.base, next, desc(nextSeg), placed)
		if wrote != 1 || entries != 5 {
			t.Fatalf("wrote=%d entries=%d", wrote, entries)
		}
		got := f.fp.locs[nextSeg.String()]
		if e := got.Entries[4]; e.Pack != oldPack || e.Off != 77 {
			t.Errorf("old entry for block 4 lost: %+v", e)
		}
		if e := got.Entries[2]; e.Pack != newPack {
			t.Errorf("new entry for block 2 overridden: %+v", e)
		}
		// Writing the same thing again leaves the same locator. (It still
		// puts it again: see the report, packed.go sameLocator check.)
		wrote, _ = m.writeLocators(ctx, f.base, next, desc(nextSeg), placed)
		if again := f.fp.locs[nextSeg.String()]; wrote != 1 || !sameLocator(got, again) {
			t.Errorf("identical rewrite changed the locator: wrote=%d", wrote)
		}
	})

	t.Run("unchanged segment skipped", func(t *testing.T) {
		f, m, next, _, newPack := mk(t)
		placed := map[int64]ChunkRef{2: placedRef(next.Blocks[2], newPack, 0)}
		wrote, entries := m.writeLocators(ctx, f.base, next, desc(f.seg), placed)
		if wrote != 0 || entries != 0 || f.fp.putCount() != 0 {
			t.Fatalf("wrote=%d entries=%d puts=%d", wrote, entries, f.fp.putCount())
		}
	})

	t.Run("nothing known writes nothing", func(t *testing.T) {
		f, m, next, nextSeg, _ := mk(t)
		f.fp.locs = map[string]*Locator{} // no base locator either
		wrote, _ := m.writeLocators(ctx, f.base, next, desc(nextSeg), nil)
		if wrote != 0 || f.fp.putCount() != 0 {
			t.Fatalf("wrote=%d puts=%d", wrote, f.fp.putCount())
		}
	})

	t.Run("no pack store", func(t *testing.T) {
		f, m, next, nextSeg, _ := mk(t)
		f.d.cfg.Packs = nil
		if w, e := m.writeLocators(ctx, f.base, next, desc(nextSeg), nil); w != 0 || e != 0 {
			t.Fatal("wrote with no store")
		}
	})
}

// A format 3 commit asks for the same memory hold as a format 2 one, for
// its dirty blocks stored whole.
func TestPackedCommitHoldsItsBlocks(t *testing.T) {
	ctx := context.Background()
	m, _, _ := newFastMount(t, 4*BlockSize, false)
	ms := volimg.NewMemStore()
	m.d.cfg.Store, m.d.cfg.Index = chunkStore{ms}, &fakeIndex{pageBytes: 64}
	m.d.cfg.Chunks = &testChunker{st: ms}
	m.st.Policy.Format = FormatPacked
	var reqs []HoldReq
	m.d.cfg.Hold = func(ctx context.Context, r HoldReq) (context.Context, func() int64, error) {
		reqs = append(reqs, r)
		return ctx, func() int64 { return 0 }, nil
	}
	data := make([]byte, 2*BlockSize)
	for i := range data {
		data[i] = byte(i * 13)
	}
	if err := m.writeAt(ctx, data, BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	if len(reqs) != 1 || reqs[0].Blocks != 2 || !reqs[0].Whole {
		t.Fatalf("hold requests: %+v", reqs)
	}
}

// warmLocators reads each uncached locator once, inside the host's metadata
// slots, and never more of them at once than those slots.
func TestWarmLocatorsShareMetaSlots(t *testing.T) {
	f := newPackFixture(t, 4)
	f.d.metaSem = make(chan struct{}, 1)
	segs := 6
	base := EmptyImage(int64(segs) * SegmentBlocks * BlockSize)
	var inFlight, peak atomic.Int64
	slow := &slowLocators{fakePacks: f.fp, in: &inFlight, peak: &peak}
	f.d.cfg.Packs = slow
	for i := 0; i < segs; i++ {
		s := sum([]byte{byte(i), 'w'}).String()
		base.segShas[i] = &s
		f.fp.locs[s] = &Locator{Entries: make([]LocEntry, SegmentBlocks)}
	}
	f.d.warmLocators("org", base)
	if n := slow.gets.Load(); n != int64(segs) {
		t.Fatalf("locator reads: %d, want %d", n, segs)
	}
	if peak.Load() != 1 {
		t.Fatalf("locator reads at once: %d, want 1 (the host's slots)", peak.Load())
	}
	if len(f.d.metaSem) != 0 {
		t.Fatal("a metadata slot was not given back")
	}
	f.d.warmLocators("org", base)
	if n := slow.gets.Load(); n != int64(segs) {
		t.Fatalf("cached locators read again: %d reads", n)
	}
}

type slowLocators struct {
	*fakePacks
	in, peak *atomic.Int64
	gets     atomic.Int64
}

func (s *slowLocators) GetLocator(ctx context.Context, org string, seg Sha) (*Locator, error) {
	s.gets.Add(1)
	n := s.in.Add(1)
	defer s.in.Add(-1)
	for p := s.peak.Load(); n > p && !s.peak.CompareAndSwap(p, n); p = s.peak.Load() {
	}
	time.Sleep(5 * time.Millisecond)
	return s.fakePacks.GetLocator(ctx, org, seg)
}
