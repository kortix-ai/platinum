//go:build linux

package vold

import (
	"bytes"
	"context"
	"encoding/binary"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A fresh format 2 mount fetches only its metadata on open, beside what its
// trace plans: the file data waits for the guest (TestOpenDataFollowsTheGuest).
// A large image and a boot set covering half the data arm no data phase, and
// a mount whose policy prewarms leaves it all to the prewarm.
func TestOpenPrefetchWithoutTrace(t *testing.T) {
	for _, tc := range []struct {
		name   string
		trace  *bootTraceDoc // this host's trace of the image
		whole  int           // openWholeBlocks
		policy bool          // Policy.Prewarm
		want   int64         // store reads of the open: not ext4, so block 0
		armed  bool          // a data phase waits for the guest
	}{
		{"no trace", nil, 1024, false, 1, true},
		{"nothing stable", &bootTraceDoc{Entries: []traceEntry{{Blk: 3, Seen: 1}, {Blk: 9, Seen: 1}}}, 1024, false, 1, true},
		{"recent and nothing stable", &bootTraceDoc{Entries: []traceEntry{{Blk: 3, Seen: 1}}, Recent: []int64{20, 21}}, 1024, false, 3, true},
		// A lineage's trace: a small stable boot set (the empty
		// filesystem's metadata) does not stand for the walk.
		{"small stable boot set", &bootTraceDoc{Entries: []traceEntry{{Blk: 3, Seen: 0b11}, {Blk: 9, Seen: 0b11}}}, 1024, false, 3, true},
		// A boot set of at least half the data: the trace knows the walk.
		{"covering boot set", &bootTraceDoc{Entries: coveringTrace(13)}, 1024, false, 13, false},
		{"large image", nil, 8, false, 1, false},
		{"policy prewarms", nil, 1024, true, 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			old := openWholeBlocks
			openWholeBlocks = tc.whole
			t.Cleanup(func() { openWholeBlocks = old })
			st := newLatStore(time.Millisecond, 64)
			m, _, _ := traceMount(t, 24, st, st.putter())
			m.st.Policy.Format = FormatChunked
			m.st.Policy.Prewarm = tc.policy
			if tc.trace != nil {
				m.d.putLocalTrace(m.st.MountedCommit.ImageSha, encodeTrace(*tc.trace))
			}
			m.startBootTrace()
			m.trace.wg.Wait()
			if tc.armed {
				waitTrace(t, "the data phase to arm", func() bool { return m.openW.Load() != nil })
			}
			time.Sleep(20 * time.Millisecond)
			if n := st.gets.Load(); n != tc.want {
				t.Fatalf("%d store reads, want %d", n, tc.want)
			}
			if got := m.openW.Load() != nil; got != tc.armed {
				t.Fatalf("armed %v, want %v", got, tc.armed)
			}
		})
	}
}

// openLimits sets the data phase's bounds for one test.
func openLimits(t *testing.T, trigger, base int, idle time.Duration) {
	a, b, c := openDataTrigger, openDataBase, openDataIdle
	openDataTrigger, openDataBase, openDataIdle = trigger, base, idle
	t.Cleanup(func() { openDataTrigger, openDataBase, openDataIdle = a, b, c })
}

// The file data waits for a walk and is fetched as far ahead as the guest
// consumes it: a listing pays for no data, every block reads back whole, and
// each is fetched once.
func TestOpenDataFollowsTheGuest(t *testing.T) {
	openLimits(t, 2, 8, 300*time.Millisecond)
	st := newLatStore(time.Millisecond, 64)
	m, _, data := traceMount(t, 24, st, st.putter())
	m.st.Policy.Format = FormatChunked
	m.startBootTrace()
	m.trace.wg.Wait()
	waitTrace(t, "the data phase to arm", func() bool { return m.openW.Load() != nil })
	time.Sleep(20 * time.Millisecond)
	if n := st.gets.Load(); n != 1 {
		t.Fatalf("%d store reads before the guest read data, want 1 (block 0): a listing pays for no data", n)
	}
	readBlockOf(t, m, 5)
	time.Sleep(20 * time.Millisecond)
	if n := st.gets.Load(); n != 2 {
		t.Fatalf("%d store reads after one data block, want 2", n)
	}
	readBlockOf(t, m, 11) // the second distinct cold block fires the trigger
	waitTrace(t, "the first step", func() bool { return st.gets.Load() >= 3+8 })
	time.Sleep(50 * time.Millisecond)
	if n := st.gets.Load(); n != 3+8 {
		t.Fatalf("%d store reads after a first step of 8 blocks, want %d: too little was read to go on", n, 3+8)
	}
	for _, b := range []int64{1, 2, 3, 4, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23} {
		if got := readBlockOf(t, m, b); !bytes.Equal(got, data[b][8192:8192+4096]) {
			t.Fatalf("block %d reads wrong bytes", b)
		}
	}
	if n := st.gets.Load(); n > 24 {
		t.Fatalf("%d store reads of 24 blocks: one was fetched twice", n)
	}
}

// Each step waits for half of what was fetched to be consumed; a guest that
// stops missing data ends it.
func TestOpenWatchDoublesOnConsumption(t *testing.T) {
	openLimits(t, 1, 4, 30*time.Millisecond)
	w := newOpenWatch([]int64{0, 1, 2, 3, 4, 5, 6, 7, 60})
	w.note(60, true) // the trigger, and the idle clock
	w.issue([]int64{0, 1, 2, 3})
	if w.waitConsumed(context.Background()) {
		t.Fatal("went on with nothing consumed")
	}
	w.note(0, false)
	if !w.waitConsumed(context.Background()) {
		t.Fatal("did not go on with half consumed")
	}
}

// The trigger counts distinct cold data misses inside its window, and not
// metadata, a block already local or one already prefetched.
func TestOpenWatchTrigger(t *testing.T) {
	openLimits(t, 3, 1, time.Second)
	w := newOpenWatch([]int64{1, 2, 3, 4, 5})
	fired := func() bool {
		select {
		case <-w.gate:
			return true
		default:
			return false
		}
	}
	w.issue([]int64{5})
	w.note(1, true)
	w.note(1, true)  // the same block again
	w.note(2, false) // already local
	w.note(99, true) // not a data block: metadata, the journal
	w.note(5, true)  // prefetched, joined in flight
	w.note(3, true)
	if fired() {
		t.Fatal("fired on 2 counted misses")
	}
	w.note(4, true)
	if !fired() {
		t.Fatal("did not fire on 3 distinct cold data blocks")
	}
	old := newOpenWatch([]int64{1, 2, 3})
	windowWas := openDataWindow
	openDataWindow = time.Nanosecond
	defer func() { openDataWindow = windowWas }()
	old.note(1, true)
	time.Sleep(time.Millisecond)
	old.note(2, true)
	old.note(3, true)
	select {
	case <-old.gate:
		t.Fatal("fired on misses spread past the window")
	default:
	}
}

// A second open of an image finds its block 0 local and fetches nothing;
// an empty filesystem is not worth its metadata.
func TestOpenPrefetchOnlyFirstOpens(t *testing.T) {
	st := newLatStore(time.Millisecond, 64)
	m, _, _ := traceMount(t, 24, st, st.putter())
	m.st.Policy.Format = FormatChunked
	readBlockOf(t, m, 0)
	n := st.gets.Load()
	m.startBootTrace()
	m.trace.wg.Wait()
	time.Sleep(20 * time.Millisecond)
	if got := st.gets.Load(); got != n || m.openW.Load() != nil {
		t.Fatalf("a repeat open fetched %d blocks, armed %v", got-n, m.openW.Load() != nil)
	}
	d, _, ref := prewarmFixture(t)
	was := openEmptyInodesFor
	openEmptyInodesFor = 1 << 30
	t.Cleanup(func() { openEmptyInodesFor = was })
	r, err := d.Prewarm(context.Background(), PrewarmReq{OrgID: "org", VolumeID: "vol_1", Commit: ref, Open: true})
	if err != nil || !r.Empty || r.Fetched != 0 || d.l1.Has("org", "") {
		t.Fatalf("%+v, %v: want empty, nothing fetched", r, err)
	}
}

// coveringTrace is a trace whose boot set is blocks 0..n-1.
func coveringTrace(n int) []traceEntry {
	es := make([]traceEntry, n)
	for i := range es {
		es[i] = traceEntry{Blk: int64(i), Seen: 0b11}
	}
	return es
}

// openDataReq is one step of a data phase.
func openDataReq(m *Mount, blks []int64) PrewarmReq {
	return PrewarmReq{OrgID: m.st.OrgID, VolumeID: m.st.VolumeID, Commit: m.st.MountedCommit, Format: FormatChunked,
		Blocks: blks, BootBlocks: len(blks), OpenData: true}
}

// A data phase waits while a read on the host waits on a fetch, for at most
// openYieldMax a batch, and runs on a slot of its own, not a trace's.
func TestOpenDataStepsAside(t *testing.T) {
	old := openYieldMax
	openYieldMax = 0 // as long as a read waits
	t.Cleanup(func() { openYieldMax = old })
	st := newLatStore(time.Millisecond, 64)
	m, _, _ := traceMount(t, 24, st, st.putter())
	blks := []int64{1, 2, 3, 4, 5, 6}
	m.d.l1.Waiting.Store(1)
	done := make(chan PrewarmResult, 1)
	go func() {
		r, _ := m.d.Prewarm(context.Background(), openDataReq(m, blks))
		done <- r
	}()
	waitTrace(t, "the data phase", func() bool { return len(openRestSlots) == 1 })
	time.Sleep(50 * time.Millisecond)
	if n := st.gets.Load(); n != 0 {
		t.Fatalf("%d store reads while a read waits, want 0", n)
	}
	if n := len(traceSlots); n != 0 {
		t.Fatalf("%d trace slots held by a data phase, want 0", n)
	}
	m.d.l1.Waiting.Store(0)
	if r := <-done; r.Fetched != len(blks) {
		t.Fatalf("%+v, want %d fetched", r, len(blks))
	}
	if n := len(openRestSlots); n != 0 {
		t.Fatalf("%d open data slots still held", n)
	}
}

// A read that keeps waiting slows a data phase, and never stops it.
func TestOpenDataYieldIsBounded(t *testing.T) {
	old := openYieldMax
	openYieldMax = 5 * time.Millisecond
	t.Cleanup(func() { openYieldMax = old })
	st := newLatStore(time.Millisecond, 64)
	m, _, _ := traceMount(t, 24, st, st.putter())
	blks := []int64{1, 2, 3, 4, 5, 6}
	m.d.l1.Waiting.Store(1)
	if r, err := m.d.Prewarm(context.Background(), openDataReq(m, blks)); err != nil || r.Fetched != len(blks) {
		t.Fatalf("%+v, %v: want %d fetched", r, err, len(blks))
	}
}

// holdingL2 is a cache that says what it holds and counts its reads.
type holdingL2 struct {
	memL2
	gets atomic.Int64
}

func (l *holdingL2) Get(ctx context.Context, key string) ([]byte, error) {
	l.gets.Add(1)
	return l.memL2.Get(ctx, key)
}

func (l *holdingL2) HasAny(_ context.Context, keys []string) ([]string, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	var out []string
	for _, k := range keys {
		if _, ok := l.m[k]; ok {
			out = append(out, k)
		}
	}
	return out, nil
}

// What the regional cache holds comes from it; S3 serves only the rest.
func TestOpenDataTakesTheL2First(t *testing.T) {
	st := newLatStore(time.Millisecond, 64)
	m, _, data := traceMount(t, 12, st, st.putter())
	l2 := &holdingL2{memL2: memL2{m: map[string][]byte{}}}
	m.d.l2 = newL2Tier(m.d.ctx, l2)
	base := m.ls.Load().base
	for _, b := range []int64{1, 2, 3, 4} {
		if err := m.d.l2.put(context.Background(), m.st.OrgID, base.Blocks[b].String(), data[b]); err != nil {
			t.Fatal(err)
		}
	}
	req := openDataReq(m, []int64{1, 2, 3, 4, 5, 6})
	req.L2 = true
	r, err := m.d.Prewarm(context.Background(), req)
	if err != nil || r.Fetched != 6 || r.FromL2 != 4 {
		t.Fatalf("%+v, %v: want 6 fetched, 4 of them from the L2", r, err)
	}
	if n := st.gets.Load(); n != 2 {
		t.Fatalf("%d S3 reads, want the 2 blocks the cache lacks", n)
	}
	for b := int64(1); b <= 6; b++ {
		if got := readBlockOf(t, m, b); !bytes.Equal(got, data[b][8192:8192+4096]) {
			t.Fatalf("block %d reads wrong bytes", b)
		}
	}
}

// On ext4 an open prefetch fetches the metadata and directories, and of the
// rest only blocks the block bitmaps say are in use: the fixture's bitmap
// marks blocks of image block 0 only, so the file in block 8 is left. Its
// metadata and directories stop at openMetaBlocks.
func TestOpenPrefetchExt4TakesBlocksInUse(t *testing.T) {
	for _, tc := range []struct {
		name string
		cap  int
		in   []int64
		out  []int64
	}{
		{"all metadata", 512, []int64{0, 3, 4, 6, 7, 11}, []int64{8}},
		{"capped", 1, []int64{0}, []int64{3, 6, 7, 8, 11}}, // 4: the bitmap scan reads it
	} {
		t.Run(tc.name, func(t *testing.T) {
			old := openMetaBlocks
			openMetaBlocks = tc.cap
			t.Cleanup(func() { openMetaBlocks = old })
			d, _, ref := prewarmFixture(t)
			m, _, err := d.loadImage(context.Background(), "org", "vol_1", ref)
			if err != nil {
				t.Fatal(err)
			}
			r, err := d.Prewarm(context.Background(), PrewarmReq{OrgID: "org", VolumeID: "vol_1", Commit: ref, Open: true})
			if err != nil || !r.Whole {
				t.Fatalf("%+v, %v", r, err)
			}
			for _, b := range tc.in {
				if !d.l1.Has("org", m.Blocks[b].String()) {
					t.Fatalf("block %d not fetched", b)
				}
			}
			for _, b := range tc.out {
				if d.l1.Has("org", m.Blocks[b].String()) {
					t.Fatalf("block %d fetched", b)
				}
			}
		})
	}
}

// dataBlocks: image blocks with a filesystem block in use, past the journal, the bitmaps and the whole inode tables,
// with uninitialised groups skipped, and a limit.
func TestExt4DataBlocks(t *testing.T) {
	const bs = 4096
	perImg := int64(BlockSize / bs)
	// Each group's whole inode table is two image blocks: 20..21 and 22..23,
	// in use by the bitmaps from mkfs on, whatever the files hold.
	g := &ext4Geom{size: 64 * BlockSize, bs: bs, first: 0, perGroup: 32 * perImg, inodeSize: 256, inodesPerGroup: 2 * perImg * bs / 256,
		groups: []ext4Group{{blockBitmap: 1, inodeTable: 20 * perImg}, {blockBitmap: 2, inodeTable: 22 * perImg},
			{blockBitmap: 3, blockUninit: true}},
		journal: [][2]int64{{10 * perImg, 4 * perImg}}} // image blocks 10..13
	bitmaps := map[int64][]byte{1: make([]byte, bs), 2: make([]byte, bs), 3: bytes.Repeat([]byte{0xFF}, bs)}
	set := func(fsb int64) {
		g := fsb / (32 * perImg)
		bitmaps[g+1][(fsb%(32*perImg))/8] |= 1 << (fsb % 8)
	}
	for _, fsb := range []int64{0, 1, 5*perImg + 7, 10 * perImg, 12*perImg + 3, 13*perImg + 255, 14 * perImg,
		20 * perImg, 23*perImg + 5, 24 * perImg, 33*perImg + 1} {
		set(fsb)
	}
	read := func(off int64, p []byte) error { copy(p, bitmaps[off/bs]); return nil }
	got, ok, err := g.dataBlocks(context.Background(), read, 100)
	if want := []int64{0, 5, 14, 24, 33}; err != nil || !ok || !slices.Equal(got, want) {
		t.Fatalf("got %v %v %v, want %v", got, ok, err, want)
	}
	if _, ok, _ := g.dataBlocks(context.Background(), read, 4); ok {
		t.Fatal("5 blocks fit a limit of 4")
	}
}

// The journal's extents come from the superblock's copy of its inode.
func TestExt4GeomReadsJournalExtents(t *testing.T) {
	read := craftedSB(func(sb []byte) {
		sb[0xFD] = 1
		binary.LittleEndian.PutUint32(sb[0xE0:], 8)
		root := sb[0x10C:]
		binary.LittleEndian.PutUint16(root[0:], ext4ExtentMagic)
		binary.LittleEndian.PutUint16(root[2:], 1)
		binary.LittleEndian.PutUint16(root[4:], 4)
		binary.LittleEndian.PutUint16(root[12+4:], 8192)
		binary.LittleEndian.PutUint32(root[12+8:], 1<<19)
	})
	g, err := readExt4Geom(read, 4<<30)
	if err != nil {
		t.Fatal(err)
	}
	if want := [][2]int64{{1 << 19, 8192}}; !slices.Equal(g.journal, want) {
		t.Fatalf("journal %v, want %v", g.journal, want)
	}
}

// An open prefetch takes a quarter of the host's batch memory.
func TestOpenWorkers(t *testing.T) {
	old := volimg.BatchMemory()
	t.Cleanup(func() { volimg.SetBatchMemory(old) })
	for _, tc := range []struct {
		mem  int64
		want int
	}{{64 << 20, 1}, {512 << 20, min(8, prewarmParallel)}, {64 << 30, prewarmParallel}} {
		volimg.SetBatchMemory(tc.mem)
		if got := openWorkers(); got != tc.want {
			t.Fatalf("batch memory %d: %d workers, want %d", tc.mem, got, tc.want)
		}
	}
}
