//go:build linux

package vold

import (
	"bytes"
	"context"
	"encoding/binary"
	"slices"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A fresh format 2 mount prefetches its image when it is small, and the
// guest's reads of it are hits: with no trace, with a trace of one mount,
// beside a trace's recent blocks, and beside a boot set too small to stand
// for the walk. A large image gets its metadata only, a mount whose policy
// prewarms leaves it to the prewarm, and a boot set covering half the data
// is all a mount fetches.
func TestOpenPrefetchWithoutTrace(t *testing.T) {
	for _, tc := range []struct {
		name   string
		trace  *bootTraceDoc // this host's trace of the image
		whole  int           // openWholeBlocks
		policy bool          // Policy.Prewarm
		want   int64
	}{
		{"no trace", nil, 1024, false, 24},
		{"nothing stable", &bootTraceDoc{Entries: []traceEntry{{Blk: 3, Seen: 1}, {Blk: 9, Seen: 1}}}, 1024, false, 24},
		{"recent and nothing stable", &bootTraceDoc{Entries: []traceEntry{{Blk: 3, Seen: 1}}, Recent: []int64{20, 21}}, 1024, false, 24},
		// A lineage's trace: a small stable boot set (the empty
		// filesystem's metadata) does not stand for the walk.
		{"small stable boot set", &bootTraceDoc{Entries: []traceEntry{{Blk: 3, Seen: 0b11}, {Blk: 9, Seen: 0b11}}}, 1024, false, 24},
		// A boot set of at least half the data: the trace knows the walk.
		{"covering boot set", &bootTraceDoc{Entries: coveringTrace(13)}, 1024, false, 13},
		{"large image", nil, 8, false, 1}, // not ext4: block 0 only
		{"policy prewarms", nil, 1024, true, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			old := openWholeBlocks
			openWholeBlocks = tc.whole
			t.Cleanup(func() { openWholeBlocks = old })
			st := newLatStore(time.Millisecond, 64)
			m, _, data := traceMount(t, 24, st, st.putter())
			m.st.Policy.Format = FormatChunked
			m.st.Policy.Prewarm = tc.policy
			if tc.trace != nil {
				m.d.putLocalTrace(m.st.MountedCommit.ImageSha, encodeTrace(*tc.trace))
			}
			m.startBootTrace()
			waitTrace(t, "the prefetch", func() bool { return st.gets.Load() >= tc.want })
			m.trace.wg.Wait()
			if n := st.gets.Load(); n != tc.want {
				t.Fatalf("%d store reads, want %d", n, tc.want)
			}
			for b := range int64(24) {
				if got := readBlockOf(t, m, b); !bytes.Equal(got, data[b][8192:8192+4096]) {
					t.Fatalf("block %d reads wrong bytes", b)
				}
			}
			// The rest are read on demand (and by the stream readahead).
			if cold := m.coldReads.Load(); (tc.want == 24) != (cold == 0) {
				t.Fatalf("%d cold reads after a prefetch of %d blocks", cold, tc.want)
			}
		})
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

// An open prefetch's data phase waits while a read on the host waits on a
// fetch, and it has given its trace slot back by then; it runs on a slot of
// its own.
func TestOpenPrefetchDataStepsAside(t *testing.T) {
	old := openYieldMax
	openYieldMax = 0 // as long as a read waits
	t.Cleanup(func() { openYieldMax = old })
	st := newLatStore(time.Millisecond, 64)
	m, _, _ := traceMount(t, 24, st, st.putter())
	m.st.Policy.Format = FormatChunked
	m.d.l1.Waiting.Store(1)
	m.startBootTrace()
	waitTrace(t, "the metadata", func() bool { return st.gets.Load() >= 1 })
	waitTrace(t, "the data phase", func() bool { return len(openRestSlots) == 1 })
	time.Sleep(50 * time.Millisecond)
	if n := st.gets.Load(); n != 1 {
		t.Fatalf("%d store reads while a read waits, want 1 (block 0)", n)
	}
	if n := len(traceSlots); n != 0 {
		t.Fatalf("%d trace slots held during the data phase, want 0", n)
	}
	m.d.l1.Waiting.Store(0)
	m.trace.wg.Wait()
	if n := st.gets.Load(); n != 24 {
		t.Fatalf("%d store reads once no read waits, want 24", n)
	}
	if n := len(openRestSlots); n != 0 {
		t.Fatalf("%d open data slots still held", n)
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

// A data phase steps aside for at most openYieldMax a batch: a read that
// keeps waiting (the opening guest's own walk) slows it, never stops it.
func TestOpenPrefetchYieldIsBounded(t *testing.T) {
	old := openYieldMax
	openYieldMax = 5 * time.Millisecond
	t.Cleanup(func() { openYieldMax = old })
	st := newLatStore(time.Millisecond, 64)
	m, _, _ := traceMount(t, 24, st, st.putter())
	m.st.Policy.Format = FormatChunked
	m.d.l1.Waiting.Store(1)
	t.Cleanup(func() { m.d.l1.Waiting.Store(0) })
	m.startBootTrace()
	waitTrace(t, "the prefetch", func() bool { return st.gets.Load() >= 24 })
	m.trace.wg.Wait()
	if n := st.gets.Load(); n != 24 {
		t.Fatalf("%d store reads, want 24", n)
	}
}
