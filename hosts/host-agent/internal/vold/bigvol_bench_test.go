//go:build linux

package vold

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"math/rand/v2"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/klauspost/compress/zstd"
	"golang.org/x/sys/unix"
)

// What a mount, a commit and a cold open cost as the volume's LOGICAL size
// grows, with the data written held fixed: the costs that should follow the
// change and not the size. The image is sparse (a fresh epoch over an empty
// base), the stores are in memory, the index is a stand-in (volimg measures
// the index), so what is left is the daemon's own per-size work: the base
// map, the epoch files, the map segments and base.bin.
//
//	PT_BIGVOL=1 PT_BIGVOL_SIZES=100G,1T,10T,40T go test -run '^TestBigVolVold$' -v ./internal/vold
//
// On the test box (32 threads, XFS scratch), before and after the paged leaf
// table, the paged bitmap summary and flush set (082b2db61..dfe7ac2f8):
//
//	size        1-file commit    its peak RSS     bitmap disk at open  map clone
//	128 TiB     448 ms -> 28 ms  151 -> 20 MiB    128 MiB -> 0         3.3 ms -> 0.2 ms
//	1,000 TiB   3.4 s -> 60 ms   1.1 GB -> 64 MiB 1 GB -> 0            28 ms -> 1.6 ms
//	10,000 TiB  32.8 s -> 378 ms 10.8 GB -> 140 MiB 10 GB -> 0         257 ms -> 16 ms
//
// What is left grows with the format: a one-file commit publishes image.json
// (1.25 KiB a TiB: 12.6 MB at 10,000 TiB), and 10k files spread over the
// image rewrite ~10k 4 GiB segments of 128 KiB (1.1-1.3 GB, 1.5-3 min here
// at every size).
func TestBigVolVold(t *testing.T) {
	if os.Getenv("PT_BIGVOL") != "1" {
		t.Skip("PT_BIGVOL is not set")
	}
	sizes := os.Getenv("PT_BIGVOL_SIZES")
	if sizes == "" {
		sizes = "100G,1T"
	}
	for _, s := range strings.Split(sizes, ",") {
		size := parseBigSize(t, s)
		t.Run(s, func(t *testing.T) { bigVolVold(t, size) })
	}
}

func parseBigSize(t *testing.T, s string) int64 {
	mult := map[byte]int64{'G': 1 << 30, 'T': 1 << 40}
	n, err := strconv.ParseInt(s[:len(s)-1], 10, 64)
	if err != nil || mult[s[len(s)-1]] == 0 {
		t.Fatalf("bad size %q", s)
	}
	return n * mult[s[len(s)-1]]
}

// procStatus reads a field of /proc/self/status in MiB.
func procStatus(field string) int64 {
	f, err := os.Open("/proc/self/status")
	if err != nil {
		return -1
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if strings.HasPrefix(sc.Text(), field+":") {
			v, _ := strconv.ParseInt(strings.Fields(sc.Text())[1], 10, 64)
			return v >> 10
		}
	}
	return -1
}

// resetPeak starts a new peak RSS window (VmHWM).
func resetPeak() {
	runtime.GC()
	debug.FreeOSMemory()
	_ = os.WriteFile("/proc/self/clear_refs", []byte("5"), 0)
}

func diskUsed(path string) (apparent, used int64) {
	st, err := os.Stat(path)
	if err != nil {
		return -1, -1
	}
	if sys, ok := st.Sys().(*syscall.Stat_t); ok {
		used = sys.Blocks * 512
	}
	return st.Size(), used
}

func metaBytes(o *memObjects) (n int, bytes int64) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, b := range o.m {
		n++
		bytes += int64(len(b))
	}
	return
}

func bigVolVold(t *testing.T, size int64) {
	ctx := context.Background()
	rng := rand.New(rand.NewPCG(1, uint64(size)))
	resetPeak()
	t0 := time.Now()
	m, _, objs := newFastMount(t, size, false)
	open := time.Since(t0)
	ls := m.ls.Load()
	_, bp := epochPaths(m.dir, ls.active.id)
	bmApp, bmUsed := diskUsed(bp)
	t.Logf("open: %v, rss %d MiB (peak %d), base map %d MiB, epoch bitmap %d MiB (%d MiB on disk)",
		open, procStatus("VmRSS"), procStatus("VmHWM"), ls.base.heldBytes()>>20, bmApp>>20, bmUsed>>20)

	nb := size / BlockSize
	buf := make([]byte, 4096)
	commit := func(name string, writes []int64) {
		for _, off := range writes {
			for i := range buf {
				buf[i] = byte(rng.Uint32())
			}
			if err := m.writeAt(ctx, buf, off); err != nil {
				t.Fatal(err)
			}
		}
		n0, b0 := metaBytes(objs)
		resetPeak()
		var ms0 runtime.MemStats
		runtime.ReadMemStats(&ms0)
		t1 := time.Now()
		e := takeEpoch(t, m)
		res, err := m.commitEpoch(ctx, e)
		if err != nil {
			t.Fatal(err)
		}
		took := time.Since(t1)
		t2 := time.Now()
		m.baseWG.Wait()
		baseTook := time.Since(t2)
		var ms1 runtime.MemStats
		runtime.ReadMemStats(&ms1)
		n1, b1 := metaBytes(objs)
		baseApp, _ := diskUsed(filepath.Join(m.dir, "base.bin"))
		t.Logf("commit %s (%d writes): %v (+ base.bin %v, %d MiB), outcome %s, new metadata objects %d (%d KiB), alloc %d MiB, peak rss %d MiB",
			name, len(writes), took, baseTook, baseApp>>20, res.Outcome, n1-n0, (b1-b0)>>10, (ms1.TotalAlloc-ms0.TotalAlloc)>>20, procStatus("VmHWM"))
	}
	// One file changed: a 4 KiB write near the start.
	commit("1 file", []int64{4096 * 3})
	// 10k files changed, spread over the whole image (a tree written all over
	// a large filesystem: ext4 spreads directories across block groups).
	spread := make([]int64, 10000)
	for i := range spread {
		spread[i] = rng.Int64N(nb)*BlockSize + int64(rng.IntN(256))*4096
	}
	commit("10k files spread", spread)
	// 10k files changed in one 4 GiB region.
	local := make([]int64, 10000)
	for i := range local {
		local[i] = rng.Int64N(min(nb, SegmentBlocks))*BlockSize + int64(rng.IntN(256))*4096
	}
	commit("10k files local", local)

	// A cold open of the head on another host: image.json and every map
	// segment, before the first block can be read.
	head := m.snapshotState().BaseRef
	_ = head
	other := newTestMount(t, BlockSize)
	other.d.cfg.CP, other.d.cfg.Objects = m.d.cfg.CP, objs
	for _, sub := range []string{"images", "maps"} {
		_ = os.MkdirAll(filepath.Join(other.d.cfg.DataDir, sub), 0o700)
	}
	resetPeak()
	t3 := time.Now()
	img, desc, err := other.d.loadImage(ctx, "org", "vol_fast", head)
	if err != nil {
		t.Fatal(err)
	}
	segs := 0
	for _, s := range desc.Segments {
		if s != nil {
			segs++
		}
	}
	t.Logf("cold open: %v, %d of %d segments fetched (%d KiB), image.json %d B, map in memory %d MiB, peak rss %d MiB",
		time.Since(t3), segs, len(desc.Segments), segs*(12+32*SegmentBlocks)>>10, len(desc.Canonical()), img.heldBytes()>>20, procStatus("VmHWM"))
	resetPeak()
	t4 := time.Now()
	_ = img.Clone()
	t.Logf("clone of the map: %v", time.Since(t4))
}

// zMemStore is memStore holding each block zstd-compressed.
type zMemStore struct {
	mu sync.Mutex
	m  map[string][]byte
}

var (
	zEnc, _ = zstd.NewWriter(nil, zstd.WithEncoderLevel(zstd.SpeedFastest))
	zDec, _ = zstd.NewReader(nil)
)

func (s *zMemStore) Get(_ context.Context, org, sha string) ([]byte, error) {
	s.mu.Lock()
	b, ok := s.m[org+"/"+sha]
	s.mu.Unlock()
	if !ok {
		return nil, os.ErrNotExist
	}
	return zDec.DecodeAll(b, nil)
}

func (s *zMemStore) Put(_ context.Context, org string, raw []byte) (string, bool, error) {
	h := sum(raw).String()
	z := zEnc.EncodeAll(raw, nil)
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.m[org+"/"+h]; ok {
		return h, false, nil
	}
	s.m[org+"/"+h] = z
	return h, true, nil
}

func (s *zMemStore) Has(_ context.Context, org, sha string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.m[org+"/"+sha]
	return ok, nil
}

// latencyStore adds a fixed latency to every GET of a block, as an object
// store's first byte.
type latencyStore struct {
	BlockStore
	d    time.Duration
	gets atomic.Int64
}

func (s *latencyStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	s.gets.Add(1)
	time.Sleep(s.d)
	return s.BlockStore.Get(ctx, org, sha)
}

// latencyObjects adds it to every GET of image.json and of a map segment.
type latencyObjects struct {
	*memObjects
	d    time.Duration
	gets atomic.Int64
}

func (o *latencyObjects) GetMap(ctx context.Context, org, sha string) ([]byte, error) {
	o.gets.Add(1)
	time.Sleep(o.d)
	return o.memObjects.GetMap(ctx, org, sha)
}

func (o *latencyObjects) GetRefFile(ctx context.Context, org, vol string, ref CommitRef, name string) ([]byte, error) {
	o.gets.Add(1)
	time.Sleep(o.d)
	return o.memObjects.GetRefFile(ctx, org, vol, ref, name)
}

// lsRoot does what a mount and an `ls /` read of an ext4 image: the
// superblock and every group descriptor, the root inode, the root
// directory's first block. It returns the names in that block.
func lsRoot(read func(off int64, p []byte) error, size int64) ([]string, error) {
	g, err := readExt4Geom(read, size)
	if err != nil {
		return nil, err
	}
	ino := make([]byte, g.inodeSize)
	if err := read(g.groups[0].inodeTable*g.bs+g.inodeSize, ino); err != nil { // inode 2
		return nil, err
	}
	ib := ino[0x28 : 0x28+60]
	if binary.LittleEndian.Uint16(ib) != ext4ExtentMagic || binary.LittleEndian.Uint16(ib[6:]) != 0 {
		return nil, errors.New("root inode: not a depth-0 extent tree")
	}
	e := ib[12:]
	start := int64(binary.LittleEndian.Uint16(e[6:]))<<32 | int64(binary.LittleEndian.Uint32(e[8:]))
	dir := make([]byte, g.bs)
	if err := read(start*g.bs, dir); err != nil {
		return nil, err
	}
	var names []string
	for off := 0; off+8 <= len(dir); {
		rl := int(binary.LittleEndian.Uint16(dir[off+4:]))
		nl := int(dir[off+6])
		if rl < 8 || off+rl > len(dir) {
			break
		}
		if binary.LittleEndian.Uint32(dir[off:]) != 0 && off+8+nl <= len(dir) {
			names = append(names, string(dir[off+8:off+8+nl]))
		}
		off += rl
	}
	return names, nil
}

// TestBigVolColdOpen: a cold host's mount of a large volume, to its first
// byte and to `ls /`, with every object store GET (image.json, a map
// segment, a block) taking PT_BIGVOL_GET_MS (default 20). The volume is a
// real empty ext4 image (PT_BIGVOL_EXT4_DIR/img-<size>, from pt-volfs mkfs)
// with 10k files' worth of writes spread over it and committed, so its map
// segments are spread as a used volume's are. "whole" loads every segment
// before the first read (the open as it was), "lazy" loads what the reads ask
// for.
//
//	PT_BIGVOL=1 PT_BIGVOL_EXT4_DIR=... PT_BIGVOL_SIZES=1T,10T,40T go test -run '^TestBigVolColdOpen$' -v ./internal/vold
//
// Lazy, 20 ms GETs, on the test box: 128 TiB of the plain geometry, 120 ms to
// the first byte and 1.43 s to ls /; with the bigalloc geometry pt-volfs
// mkfs makes past 40 TiB, 118 ms and 388 ms at 128 TiB, 169 ms and 1.24 s at
// 1,000 TiB, 550 ms and 691 ms at 10,000 TiB (its open reads a 13.4 MB
// image.json). The plain geometry past ~256 TiB uses meta_bg, which
// readExt4Geom refuses.
func TestBigVolColdOpen(t *testing.T) {
	if os.Getenv("PT_BIGVOL") != "1" {
		t.Skip("PT_BIGVOL is not set")
	}
	sizes := os.Getenv("PT_BIGVOL_SIZES")
	if sizes == "" {
		sizes = "1T"
	}
	lat := 20 * time.Millisecond
	if v := os.Getenv("PT_BIGVOL_GET_MS"); v != "" {
		ms, _ := strconv.Atoi(v)
		lat = time.Duration(ms) * time.Millisecond
	}
	for _, s := range strings.Split(sizes, ",") {
		size := parseBigSize(t, s)
		t.Run(s, func(t *testing.T) {
			bigVolColdOpen(t, size, filepath.Join(os.Getenv("PT_BIGVOL_EXT4_DIR"), "img-"+s), lat)
		})
	}
}

func bigVolColdOpen(t *testing.T, size int64, imgPath string, lat time.Duration) {
	ctx := context.Background()
	f, err := os.Open(imgPath)
	if err != nil {
		t.Skipf("no ext4 image: %v", err)
	}
	defer f.Close()
	if st, _ := f.Stat(); st.Size() != size {
		t.Fatalf("%s is %d bytes, want %d", imgPath, st.Size(), size)
	}
	src, _, objs := newFastMount(t, size, false)
	// Blocks held compressed: an empty image made with the plain geometry
	// has a mostly-zero metadata block every 2 GiB (67k at 128 TiB), which
	// whole would not fit in the test's memory.
	src.d.cfg.Store = &zMemStore{m: map[string][]byte{}}
	// The image's data regions, a block at a time.
	used := map[int64]bool{}
	buf := make([]byte, BlockSize)
	for off := int64(0); off < size; {
		data, err := unix.Seek(int(f.Fd()), off, unix.SEEK_DATA)
		if err != nil {
			break
		}
		hole, err := unix.Seek(int(f.Fd()), data, unix.SEEK_HOLE)
		if err != nil {
			hole = size
		}
		for b := data / BlockSize; b*BlockSize < hole; b++ {
			if _, err := f.ReadAt(buf, b*BlockSize); err != nil && !errors.Is(err, io.EOF) {
				t.Fatal(err)
			}
			if !isZero(buf) {
				used[b] = true
				// Its non-zero pages only: the rest reads as zeros.
				for p := 0; p < BlockSize; p += 4096 {
					if !isZero(buf[p : p+4096]) {
						if err := src.writeAt(ctx, buf[p:p+4096], b*BlockSize+int64(p)); err != nil {
							t.Fatal(err)
						}
					}
				}
			}
		}
		off = (hole + BlockSize - 1) / BlockSize * BlockSize
	}
	if _, err := src.commitEpoch(ctx, takeEpoch(t, src)); err != nil {
		t.Fatal(err)
	}
	// 10k files written over the whole filesystem (outside its metadata).
	rng := rand.New(rand.NewPCG(3, uint64(size)))
	nb := size / BlockSize
	page := make([]byte, 4096)
	for i := 0; i < 10000; i++ {
		b := rng.Int64N(nb)
		if used[b] || b < SegmentBlocks/16 {
			continue
		}
		for j := range page {
			page[j] = byte(rng.Uint32())
		}
		if err := src.writeAt(ctx, page, b*BlockSize+int64(rng.IntN(256))*4096); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := src.commitEpoch(ctx, takeEpoch(t, src)); err != nil {
		t.Fatal(err)
	}
	src.baseWG.Wait()
	head := src.BaseRef()
	t.Logf("%d GiB: %d blocks of ext4 metadata, 10k files spread; GET latency %v", size>>30, len(used), lat)

	for _, whole := range []bool{true, false} {
		lo := &latencyObjects{memObjects: objs, d: lat}
		ls := &latencyStore{BlockStore: src.d.cfg.Store, d: lat}
		m, _, _ := newFastMount(t, size, false)
		m.d.cfg.Objects, m.d.cfg.Store = lo, ls
		resetPeak()
		t0 := time.Now()
		img, _, err := m.d.loadImageLazy(ctx, "org", "vol_fast", head)
		if err != nil {
			t.Fatal(err)
		}
		if whole {
			if err := img.LoadAll(ctx, 32); err != nil {
				t.Fatal(err)
			}
			tl := time.Since(t0)
			if err := writeBase(m.dir, img, head.ImageSha, false); err != nil {
				t.Fatal(err)
			}
			t.Logf("whole: segments loaded %v, base.bin written %v", tl.Round(time.Millisecond), (time.Since(t0) - tl).Round(time.Millisecond))
		}
		a := m.ls.Load().active
		m.ls.Store(&layerSet{active: a, base: img})
		m.st.BaseRef = head
		if !whole {
			m.fillBase()
		}
		tOpen := time.Since(t0)
		sb := make([]byte, 4096)
		if err := m.readAt(ctx, sb, 0); err != nil {
			t.Fatal(err)
		}
		tFirst := time.Since(t0)
		segsFirst := lo.gets.Load() - 1
		names, err := lsRoot(func(off int64, p []byte) error { return m.readAt(ctx, p, off) }, size)
		if err != nil {
			t.Fatal(err)
		}
		tLs := time.Since(t0)
		segsLs := lo.gets.Load() - 1
		mode := "whole"
		if !whole {
			mode = "lazy "
		}
		if whole {
			t.Logf("whole: %d of %d map segments hold blocks", lo.gets.Load()-1, (nb+SegmentBlocks-1)/SegmentBlocks)
		}
		t.Logf("%s: open %v, first byte %v (%d segments fetched), ls / %v (%d segments, %d block GETs) -> %v, peak rss %d MiB",
			mode, tOpen.Round(time.Millisecond), tFirst.Round(time.Millisecond), segsFirst, tLs.Round(time.Millisecond), segsLs, ls.gets.Load(), names, procStatus("VmHWM"))
		if !whole {
			deadline := time.Now().Add(10 * time.Minute)
			for !m.ls.Load().base.Complete() && time.Now().Before(deadline) {
				time.Sleep(10 * time.Millisecond)
			}
			t.Logf("lazy: the background fill had the map whole %v after the open (%d segments)", time.Since(t0).Round(time.Millisecond), lo.gets.Load()-1)
		}
		m.closed.Store(true)
	}
}
