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

// The feedback and the backoff are about the traced blocks; the recent
// blocks are planned whatever the last session did with them.
func TestRecentIsNotHeldByFeedback(t *testing.T) {
	recent := recentRange(900)
	for _, tc := range []struct {
		name string
		doc  bootTraceDoc
	}{
		{"unrelated prefetch record", bootTraceDoc{Fetched: 55, Used: 55, Recent: recent}},
		{"backing off", bootTraceDoc{Fetched: 55, Used: 1, Skip: 2, Backoff: 2, Recent: recent}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if p := tc.doc.plan(); len(p) != 900 {
				t.Fatalf("planned %d recent blocks, want all 900", len(p))
			}
		})
	}
	over := bootTraceDoc{Recent: recentRange(3000)}
	if p := over.plan(); len(p) != traceRecentFirst {
		t.Fatalf("planned %d recent blocks, want the cap %d", len(p), traceRecentFirst)
	}
	skipped := bootTraceDoc{Entries: coveringTrace(8), Skip: 1, Recent: []int64{20}}
	if p := skipped.plan(); !slices.Equal(p, []int64{20}) {
		t.Fatalf("a backing-off trace planned %v, want only its recent block", p)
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

// tailReq is a tail of blocks of m.
func tailReq(m *Mount, blks []int64) PrewarmReq {
	return PrewarmReq{OrgID: m.st.OrgID, VolumeID: m.st.VolumeID, Commit: m.st.MountedCommit, Format: FormatChunked, Blocks: blks, Tail: true}
}

// A tail waits while a read on the host waits on a fetch, and runs on a
// slot of its own, not a trace's.
func TestTailStepsAside(t *testing.T) {
	old := tailYieldMax
	tailYieldMax = time.Hour
	t.Cleanup(func() { tailYieldMax = old })
	st := newLatStore(time.Millisecond, 64)
	m, _, _ := traceMount(t, 24, st, st.putter())
	blks := []int64{1, 2, 3, 4, 5, 6}
	m.d.l1.Waiting.Store(1)
	done := make(chan PrewarmResult, 1)
	go func() {
		r, _ := m.d.Prewarm(context.Background(), tailReq(m, blks))
		done <- r
	}()
	waitTrace(t, "the tail", func() bool { return len(tailSlots) == 1 })
	time.Sleep(50 * time.Millisecond)
	if n := st.gets.Load(); n != 0 {
		t.Fatalf("%d store reads while a read waits, want 0", n)
	}
	if n := len(traceSlots); n != 0 {
		t.Fatalf("%d trace slots held by a tail, want 0", n)
	}
	m.d.l1.Waiting.Store(0)
	if r := <-done; r.Fetched != len(blks) {
		t.Fatalf("%+v, want %d fetched", r, len(blks))
	}
	if n := len(tailSlots); n != 0 {
		t.Fatalf("%d tail slots still held", n)
	}
}

// A read that keeps waiting (the opening guest's own walk) slows a tail
// and never stops it.
func TestTailIsNeverGivenUp(t *testing.T) {
	old := tailYieldMax
	tailYieldMax = 5 * time.Millisecond
	t.Cleanup(func() { tailYieldMax = old })
	st := newLatStore(time.Millisecond, 64)
	m, _, _ := traceMount(t, 24, st, st.putter())
	blks := []int64{1, 2, 3, 4, 5, 6}
	m.d.l1.Waiting.Store(1)
	if r, err := m.d.Prewarm(context.Background(), tailReq(m, blks)); err != nil || r.Fetched != len(blks) || r.Skipped != 0 {
		t.Fatalf("%+v, %v: want %d fetched and none skipped", r, err, len(blks))
	}
}

// A mount's plan runs as a boot set and a tail, and every block reads back.
func TestPlanFetchesBootSetThenTail(t *testing.T) {
	st := newLatStore(time.Millisecond, 64)
	m, _, data := traceMount(t, 24, st, st.putter())
	m.st.Policy.Format = FormatChunked
	doc := bootTraceDoc{Entries: coveringTrace(4), Fetched: 4, Used: 4, Recent: []int64{10, 11, 12}}
	m.d.putLocalTrace(m.st.MountedCommit.ImageSha, encodeTrace(doc))
	m.startBootTrace()
	m.trace.wg.Wait()
	if n := st.gets.Load(); n != 7 {
		t.Fatalf("%d store reads, want the 4 boot blocks and 3 recent ones", n)
	}
	for _, b := range []int64{0, 3, 10, 12} {
		if got := readBlockOf(t, m, b); !bytes.Equal(got, data[b][8192:8192+4096]) {
			t.Fatalf("block %d reads wrong bytes", b)
		}
	}
	if n := m.coldReads.Load(); n != 0 {
		t.Fatalf("%d cold reads of prefetched blocks", n)
	}
	m.trace.mu.Lock()
	defer m.trace.mu.Unlock()
	if len(m.trace.prefetched) != 4 {
		t.Fatalf("feedback covers %d blocks, want the 4 traced ones", len(m.trace.prefetched))
	}
}

// A commit with no recent blocks takes its tail from the image, when that
// fits; a policy that prewarms the image leaves it alone.
func TestImageTail(t *testing.T) {
	for _, tc := range []struct {
		name   string
		policy bool
		want   int64
	}{
		{"no trace", false, 24},
		{"policy prewarms", true, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newLatStore(time.Millisecond, 64)
			m, _, _ := traceMount(t, 24, st, st.putter())
			m.st.Policy.Format = FormatChunked
			m.st.Policy.Prewarm = tc.policy
			m.startBootTrace()
			m.trace.wg.Wait()
			// Not ext4: the geometry read takes block 0 and there is no data set.
			if n := st.gets.Load(); tc.want == 0 && n != 0 {
				t.Fatalf("%d store reads, want none", n)
			}
		})
	}
	d, _, ref := prewarmFixture(t)
	m, _, err := d.loadImage(context.Background(), "org", "vol_1", ref)
	if err != nil {
		t.Fatal(err)
	}
	r, err := d.Prewarm(context.Background(), PrewarmReq{OrgID: "org", VolumeID: "vol_1", Commit: ref, Tail: true, ImageTail: true})
	if err != nil || r.Fetched == 0 {
		t.Fatalf("%+v, %v", r, err)
	}
	// The fixture's bitmap marks only image block 0 in use: its metadata
	// (0, 3, 4) comes, and the file in block 8 does not.
	for _, b := range []int64{0, 3, 4} {
		if !d.l1.Has("org", m.At(b).String()) {
			t.Fatalf("block %d not fetched", b)
		}
	}
	if d.l1.Has("org", m.At(8).String()) {
		t.Fatal("a block the bitmaps call free was fetched")
	}
}

// dataBlocks: image blocks with a filesystem block in use, past the journal,
// the bitmaps and the whole inode tables, with uninitialised groups skipped,
// and a limit.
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

// A bigalloc block bitmap holds a bit a cluster: a cluster of 2 MiB in use
// names both its image blocks, and one of 64 KiB the image block it is in.
func TestExt4DataBlocksBigalloc(t *testing.T) {
	const bs = 4096
	perImg := int64(BlockSize / bs)
	for _, c := range []int64{2 * perImg, 16} {
		perGroup := 8 * bs * c // 32768 clusters
		g := &ext4Geom{size: 2 * perGroup * bs, bs: bs, perGroup: perGroup, cluster: c, inodeSize: 256, inodesPerGroup: 16,
			groups: []ext4Group{{blockBitmap: 1, inodeTable: 2}, {blockBitmap: 3, inodeTable: 4}}}
		bitmaps := map[int64][]byte{1: make([]byte, bs), 3: make([]byte, bs)}
		var want []int64
		for _, cl := range []int64{100, 32768 + 7} { // a cluster in each group
			bitmaps[1+2*(cl/32768)][(cl%32768)/8] |= 1 << (cl % 8)
			fsb := cl * c
			for ib := fsb / perImg; ib <= (fsb+c-1)/perImg; ib++ {
				want = append(want, ib)
			}
		}
		read := func(off int64, p []byte) error { copy(p, bitmaps[off/bs]); return nil }
		got, ok, err := g.dataBlocks(context.Background(), read, 100)
		if err != nil || !ok || !slices.Equal(got, want) {
			t.Fatalf("cluster %d blocks: got %v %v %v, want %v", c, got, ok, err, want)
		}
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

// A tail takes a quarter of the host's batch memory.
func TestTailWorkers(t *testing.T) {
	old := volimg.BatchMemory()
	t.Cleanup(func() { volimg.SetBatchMemory(old) })
	for _, tc := range []struct {
		mem  int64
		want int
	}{{64 << 20, 1}, {512 << 20, min(8, prewarmParallel)}, {64 << 30, prewarmParallel}} {
		volimg.SetBatchMemory(tc.mem)
		if got := tailWorkers(); got != tc.want {
			t.Fatalf("batch memory %d: %d workers, want %d", tc.mem, got, tc.want)
		}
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

// A tail whose first blocks the regional cache mostly holds reads through
// it: S3 serves only what the cache lacks.
func TestTailProbesTheL2(t *testing.T) {
	st := newLatStore(time.Millisecond, 64)
	m, _, data := traceMount(t, 12, st, st.putter())
	l2 := &holdingL2{memL2: memL2{m: map[string][]byte{}}}
	m.d.l2 = newL2Tier(m.d.ctx, l2)
	base := m.ls.Load().base
	for _, b := range []int64{1, 2, 3, 4} {
		if err := m.d.l2.put(context.Background(), m.st.OrgID, base.At(b).String(), data[b]); err != nil {
			t.Fatal(err)
		}
	}
	req := tailReq(m, []int64{1, 2, 3, 4, 5, 6})
	req.L2 = true
	r, err := m.d.Prewarm(context.Background(), req)
	if err != nil || r.Fetched != 6 || !r.ViaL2 {
		t.Fatalf("%+v, %v: want 6 fetched through the L2", r, err)
	}
	if n := st.gets.Load(); n != 2 {
		t.Fatalf("%d S3 reads, want the 2 blocks the cache lacks", n)
	}
}
