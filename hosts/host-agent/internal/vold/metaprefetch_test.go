//go:build linux

package vold

import (
	"context"
	"encoding/binary"
	"math/rand"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// synthStore serves a synthetic image's blocks, generated on each read (a
// 100 GiB image's metadata is never all in memory), after latency, at most
// limit at a time. It records each read's lane.
type synthStore struct {
	gen     map[string]func() []byte
	latency time.Duration
	sem     chan struct{}
	gets    atomic.Int64
	mu      sync.Mutex
	lanes   map[string]int
	// The metadata lane's reads in flight, and the most at once.
	metaCur, metaPeak atomic.Int64
}

type testLaneKey struct{}

func (s *synthStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	s.sem <- struct{}{}
	defer func() { <-s.sem }()
	s.gets.Add(1)
	lane, _ := ctx.Value(testLaneKey{}).(string)
	s.mu.Lock()
	s.lanes[lane]++
	s.mu.Unlock()
	if strings.HasPrefix(lane, "ra/meta/") {
		n := s.metaCur.Add(1)
		defer s.metaCur.Add(-1)
		for p := s.metaPeak.Load(); n > p && !s.metaPeak.CompareAndSwap(p, n); p = s.metaPeak.Load() {
		}
	}
	f, ok := s.gen[sha]
	if !ok {
		return nil, os.ErrNotExist
	}
	if s.latency > 0 {
		select {
		case <-time.After(s.latency):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return f(), nil
}

func (s *synthStore) Put(context.Context, string, []byte) (string, bool, error) {
	return "", false, os.ErrPermission
}
func (s *synthStore) Has(_ context.Context, _, sha string) (bool, error) {
	return s.gen[sha] != nil, nil
}

func (s *synthStore) lane(prefix string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for l, c := range s.lanes {
		if strings.HasPrefix(l, prefix) {
			n += c
		}
	}
	return n
}

// synthExt4 is an ext4-shaped image of size bytes with usedPerGroup inodes
// in use in every 128 MiB group (4 KiB blocks, 8192 inodes of 256 bytes per
// group). Each group's bitmaps and the used part of its inode table sit in
// the group's second 1 MiB block; everything else is a hole. Group 0's
// table holds one directory (inode index 1) whose extent maps image block
// dirBlk, which then holds data.
type synthExt4 struct {
	img          *ImageMap
	store        *synthStore
	usedPerGroup int64
	groups       int64
	dirBlk       int64
}

const (
	synthBS        = 4096
	synthPerGroup  = 32768
	synthInodes    = 8192
	synthInodeSize = 256
)

func synthTable(g int64) int64 { return g*synthPerGroup + 258 } // fs block of group g's inode table

func newSynthExt4(t testing.TB, size, usedPerGroup int64, latency time.Duration) *synthExt4 {
	t.Helper()
	groups := size / synthBS / synthPerGroup
	x := &synthExt4{img: EmptyImage(size), usedPerGroup: usedPerGroup, groups: groups, dirBlk: 5,
		store: &synthStore{gen: map[string]func() []byte{}, latency: latency, sem: make(chan struct{}, 64), lanes: map[string]int{}}}
	le16 := func(b []byte, o int, v uint16) { binary.LittleEndian.PutUint16(b[o:], v) }
	le32 := func(b []byte, o int, v uint32) { binary.LittleEndian.PutUint32(b[o:], v) }
	gens := map[int64]func() []byte{}
	gens[0] = func() []byte {
		b := make([]byte, BlockSize)
		sb := b[1024:]
		le32(sb, 0x00, uint32(groups*synthInodes))
		le32(sb, 0x04, uint32(size/synthBS))
		le32(sb, 0x18, 2)
		le32(sb, 0x20, synthPerGroup)
		le32(sb, 0x28, synthInodes)
		le16(sb, 0x38, ext4Magic)
		le16(sb, 0x58, synthInodeSize)
		le32(sb, 0x60, ext4Incompat64Bit)
		le16(sb, 0xFE, 64)
		for g := int64(0); g < groups; g++ {
			e := b[synthBS+64*g:]
			le32(e, 0x0, uint32(g*synthPerGroup+256))
			le32(e, 0x4, uint32(g*synthPerGroup+257))
			le32(e, 0x8, uint32(synthTable(g)))
			le16(e, 0x1C, uint16(synthInodes-usedPerGroup))
		}
		return b
	}
	for g := int64(0); g < groups; g++ {
		g := g
		gens[g*synthPerGroup*synthBS/BlockSize+1] = func() []byte {
			b := make([]byte, BlockSize)
			binary.LittleEndian.PutUint64(b[0:], uint64(g)+1) // the block bitmap: unique per group
			if g == 0 {
				tbl := b[(synthTable(0)-256)*synthBS:]
				ino := tbl[1*synthInodeSize:]
				le16(ino, 0x0, 0x41ED)
				le16(ino, 0x1A, 2)
				le32(ino, 0x20, ext4InodeExtents)
				n := ino[0x28:]
				le16(n, 0, ext4ExtentMagic)
				le16(n, 2, 1)
				le16(n, 4, 4)
				le16(n, 12+4, 1)
				le32(n, 12+8, uint32(x.dirBlk*BlockSize/synthBS))
			}
			return b
		}
	}
	gens[x.dirBlk] = func() []byte {
		b := make([]byte, BlockSize)
		copy(b, "directory")
		return b
	}
	for blk, f := range gens {
		s := sum(f())
		x.img.Blocks[blk] = s
		x.store.gen[s.String()] = f
	}
	return x
}

// metaMount is a mount over x's image with the metadata prefetch on.
func metaMount(t testing.TB, x *synthExt4) *Mount {
	t.Helper()
	m := newTestMount(t, x.img.SizeBytes)
	m.d.cfg.Store = x.store
	m.d.cfg.Lane = func(ctx context.Context, lane string) context.Context {
		return context.WithValue(ctx, testLaneKey{}, lane)
	}
	setGov(m, metaSlots(64))
	// Before the temp dir goes: no prefetch or scan may still be writing.
	t.Cleanup(func() {
		m.d.cancel()
		for {
			_, in := m.d.gov.state()
			if in == 0 && !m.meta.loading.Load() {
				break
			}
			time.Sleep(time.Millisecond)
		}
	})
	ls := m.ls.Load()
	m.ls.Store(&layerSet{active: ls.active, base: x.img})
	return m
}

// setGov gives m's daemon a metadata prefetch governor of ceiling slots.
func setGov(m *Mount, ceiling int) {
	d := m.d
	d.gov = newPrefetchGov(d.ctx, ceiling, func() bool { return d.commitPuts.Load() > 0 })
	d.l1.onWrite = d.gov.observeWrite
}

// govIdle reports no metadata prefetch in flight or pending.
func govIdle(m *Mount) bool { return m.d.gov.idle() }

// inodeOff is the byte offset of inode i of group g.
func (x *synthExt4) inodeOff(g, i int64) int64 {
	return synthTable(g)*synthBS + i*synthInodeSize
}

func (x *synthExt4) metaBlock(g int64) int64 { return g*synthPerGroup*synthBS/BlockSize + 1 }

func waitMeta(t testing.TB, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestMetaPrefetchFetchesNeighbours(t *testing.T) {
	x := newSynthExt4(t, 8<<30, 1000, 0) // 64 groups
	m := metaMount(t, x)
	setGov(m, 64) // room for the whole window
	p := make([]byte, 4096)
	// The first cold read loads the geometry.
	if err := m.readAt(context.Background(), p, x.inodeOff(10, 0)); err != nil {
		t.Fatal(err)
	}
	waitMeta(t, "the geometry", func() bool { mm := m.meta.cur.Load(); return mm != nil && mm.geom != nil })
	if mm := m.meta.cur.Load(); len(mm.blocks) != 1+int(x.groups) {
		t.Fatalf("metadata map has %d blocks, want block 0 and %d groups", len(mm.blocks), x.groups)
	}
	// A cold read in group 20's table fetches groups 21..52 and 12..19 too.
	if err := m.readAt(context.Background(), p, x.inodeOff(20, 5)); err != nil {
		t.Fatal(err)
	}
	has := func(g int64) bool { return m.d.l1.Has("org", x.img.Blocks[x.metaBlock(g)].String()) }
	waitMeta(t, "the neighbours", func() bool {
		for g := int64(12); g <= 52; g++ {
			if !has(g) {
				return false
			}
		}
		return true
	})
	if has(53) || has(5) {
		t.Fatal("prefetched past the window")
	}
	if n := x.store.lane("ra/meta/"); n < 40 {
		t.Fatalf("%d reads in the metadata lane, want the window's", n)
	}
	if n := x.store.lane("r/"); n != 2 {
		t.Fatalf("%d reads in the demand lane, want the 2 cold reads", n)
	}
	// A read of a block outside the metadata (a data block) prefetches nothing.
	before := x.store.gets.Load()
	if err := m.readAt(context.Background(), p, x.dirBlk*BlockSize); err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond)
	if got := x.store.gets.Load() - before; got != 1 {
		t.Fatalf("a data read cost %d store reads, want 1", got)
	}
}

func TestMetaPrefetchKnob(t *testing.T) {
	x := newSynthExt4(t, 4<<30, 100, 0)
	m := metaMount(t, x)
	p := make([]byte, 4096)
	if err := m.readAt(context.Background(), p, x.inodeOff(1, 0)); err != nil {
		t.Fatal(err)
	}
	waitMeta(t, "the geometry", func() bool { mm := m.meta.cur.Load(); return mm != nil && mm.geom != nil })
	waitMeta(t, "the first window", func() bool { return govIdle(m) })

	old := metaPrefetchWindow
	metaPrefetchWindow = 0
	defer func() { metaPrefetchWindow = old }()
	before := x.store.gets.Load()
	if err := m.readAt(context.Background(), p, x.inodeOff(20, 0)); err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond)
	if got := x.store.gets.Load() - before; got != 1 {
		t.Fatalf("a cold read with the prefetch off cost %d store reads, want 1", got)
	}
}

// The prefetch keeps to a quarter of the store's parallelism, and stops
// with its mount.
func TestMetaPrefetchStaysInItsShare(t *testing.T) {
	if got := metaSlots(64); got != 16 {
		t.Fatalf("metaSlots(64) = %d, want 16", got)
	}
	x := newSynthExt4(t, 8<<30, 1000, 300*time.Millisecond)
	m := metaMount(t, x)
	p := make([]byte, 4096)
	if err := m.readAt(context.Background(), p, x.inodeOff(10, 0)); err != nil {
		t.Fatal(err)
	}
	waitMeta(t, "the geometry", func() bool { mm := m.meta.cur.Load(); return mm != nil && mm.geom != nil })
	waitMeta(t, "the first window", func() bool { return govIdle(m) })
	before := x.store.lane("ra/meta/")
	if err := m.readAt(context.Background(), p, x.inodeOff(40, 5)); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	if n := x.store.lane("ra/meta/") - before; n == 0 || n > 16 {
		t.Fatalf("%d metadata fetches in flight, want 1..16", n)
	}
	// A closed mount issues nothing more.
	waitMeta(t, "the window", func() bool { return govIdle(m) })
	m.closed.Store(true)
	before = x.store.lane("ra/meta/")
	m.noteMetaMiss(x.metaBlock(30))
	time.Sleep(50 * time.Millisecond)
	if n := x.store.lane("ra/meta/") - before; n != 0 {
		t.Fatalf("a closed mount fetched %d metadata blocks", n)
	}
}

func TestMetaPrefetchNotExt4(t *testing.T) {
	x := newSynthExt4(t, 1<<30, 100, 0)
	x.img.Blocks[0] = Sha{} // no superblock
	m := metaMount(t, x)
	p := make([]byte, 4096)
	for g := int64(0); g < x.groups; g++ {
		if err := m.readAt(context.Background(), p, x.inodeOff(g, 0)); err != nil {
			t.Fatal(err)
		}
	}
	waitMeta(t, "the failed load", func() bool { mm := m.meta.cur.Load(); return mm != nil && !m.meta.loading.Load() })
	time.Sleep(20 * time.Millisecond)
	if mm := m.meta.cur.Load(); mm.geom != nil || x.store.lane("ra/meta/") != 0 {
		t.Fatalf("prefetched on an image that is not ext4 (%d reads)", x.store.lane("ra/meta/"))
	}
}

func TestMetaPrefetchLearnsDirectories(t *testing.T) {
	x := newSynthExt4(t, 2<<30, 100, 0) // 16 groups: one window covers every table
	m := metaMount(t, x)
	p := make([]byte, 4096)
	if err := m.readAt(context.Background(), p, x.inodeOff(0, 0)); err != nil {
		t.Fatal(err)
	}
	waitMeta(t, "the geometry", func() bool { mm := m.meta.cur.Load(); return mm != nil && mm.geom != nil })
	// Each miss after the tables are local gives the scan a chance.
	waitMeta(t, "the directory scan", func() bool {
		_ = m.readAt(context.Background(), p, x.inodeOff(int64(rand.Intn(int(x.groups))), 0))
		m.noteMetaMiss(x.metaBlock(0))
		mm := m.meta.cur.Load()
		return mm.dirs
	})
	mm := m.meta.cur.Load()
	found := false
	for _, b := range mm.blocks {
		found = found || b == x.dirBlk
	}
	if !found {
		t.Fatalf("directory block %d not in the metadata map %v", x.dirBlk, mm.blocks)
	}
}

// TestMetaPrefetchColdWalkHarness measures a cold metadata walk: random 4K
// reads, one at a time, over the used inode tables of a large image whose
// store answers each read after a fixed latency; first with the metadata
// prefetch off, then on. Off by default (it writes the image's metadata to
// a temp dir): VOLD_META_HARNESS=1. Knobs: VOLD_META_HARNESS_GIB (100),
// _FILES (3000000), _LATENCY_MS (20), _READS (2000).
func TestMetaPrefetchColdWalkHarness(t *testing.T) {
	if os.Getenv("VOLD_META_HARNESS") == "" {
		t.Skip("VOLD_META_HARNESS not set")
	}
	knob := func(name string, def int64) int64 {
		if v, err := strconv.ParseInt(os.Getenv("VOLD_META_HARNESS_"+name), 10, 64); err == nil && v > 0 {
			return v
		}
		return def
	}
	size := knob("GIB", 100) << 30
	files := knob("FILES", 3_000_000)
	latency := time.Duration(knob("LATENCY_MS", 20)) * time.Millisecond
	reads := int(knob("READS", 2000))
	groups := size / synthBS / synthPerGroup
	used := min((files+groups-1)/groups, synthInodes)

	run := func(window int) {
		old := metaPrefetchWindow
		metaPrefetchWindow = window
		defer func() { metaPrefetchWindow = old }()
		x := newSynthExt4(t, size, used, latency)
		m := metaMount(t, x)
		rng := rand.New(rand.NewSource(1))
		p := make([]byte, 4096)
		lat := make([]time.Duration, 0, reads)
		start := time.Now()
		for i := 0; i < reads; i++ {
			off := x.inodeOff(rng.Int63n(groups), rng.Int63n(used)) &^ 4095
			t0 := time.Now()
			if err := m.readAt(context.Background(), p, off); err != nil {
				t.Fatal(err)
			}
			lat = append(lat, time.Since(t0))
		}
		el := time.Since(start)
		var cold int64
		for _, l := range lat {
			if l >= latency/2 {
				cold++
			}
		}
		t.Logf("window=%d: %d GiB, %d files (%d groups x %d inodes), store %s/GET: %d random 4K reads in %s = %.0f IOPS, %d waited on the store, %d store GETs (%d demand, %d prefetch)",
			window, size>>30, used*groups, groups, used, latency, reads, el.Round(time.Millisecond), float64(reads)/el.Seconds(), cold,
			x.store.gets.Load(), x.store.lane("r/"), x.store.lane("ra/meta/"))
		m.d.cancel()
	}
	run(0)
	run(metaPrefetchWindow)
}
