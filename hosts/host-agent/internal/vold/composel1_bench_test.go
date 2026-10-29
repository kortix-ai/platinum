//go:build linux

package vold

import (
	"context"
	"math/rand"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type countingBlockStore struct {
	BlockStore
	gets atomic.Int64
}

func (c *countingBlockStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	c.gets.Add(1)
	return c.BlockStore.Get(ctx, org, sha)
}

// TestComposeL1Bench times step 1 of a format 2 commit (compose every dirty
// block, hash it, put it in L1) over a cold epoch of whole written blocks,
// for each way of putting blocks in L1 (copy-all, copy-budget, reflink, or
// none: the read and hash alone), then reads every block back as the next
// read after the merge would. Set PT_VOLD_COMPOSE_BENCH_GIB=8,30 and TMPDIR
// to a directory on the data filesystem; as root the page cache is dropped
// before the compose (unless PT_VOLD_COMPOSE_BENCH_DIRTY=1).
// PT_VOLD_COMPOSE_BENCH_L1_GIB sets L1's limit (default 80, a fifth of the
// rig's 400 GB data disk), PT_VOLD_COMPOSE_BENCH_MODES the modes.
// PT_VOLD_COMPOSE_BENCH_FRAG=1 fills the epoch with 4 to 64 KiB writes in
// random order, written back every 64 MiB (a package install, a database),
// so each block's range is in many extents, not one. Through step 1, four
// readers take random 4 KiB reads of the overlay, as the guest reading the
// frozen epoch back would, and their latency is reported.
func TestComposeL1Bench(t *testing.T) {
	sizes := os.Getenv("PT_VOLD_COMPOSE_BENCH_GIB")
	if sizes == "" {
		t.Skip("set PT_VOLD_COMPOSE_BENCH_GIB")
	}
	l1GiB := int64(80)
	if v, err := strconv.ParseInt(os.Getenv("PT_VOLD_COMPOSE_BENCH_L1_GIB"), 10, 64); err == nil && v > 0 {
		l1GiB = v
	}
	modes := strings.Split(envDefault("PT_VOLD_COMPOSE_BENCH_MODES", "copy-all,copy-budget,reflink"), ",")
	for _, s := range strings.Split(sizes, ",") {
		gib, err := strconv.ParseInt(s, 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		for _, mode := range modes {
			t.Run(s+"GiB-"+mode, func(t *testing.T) { benchCompose(t, gib, l1GiB, mode) })
		}
	}
}

func envDefault(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func benchCompose(t *testing.T, gib, l1GiB int64, mode string) {
	size := gib << 30
	m := newTestMount(t, size)
	m.d.cfg.Parallelism = 64
	l1, err := NewL1(filepath.Join(t.TempDir(), "l1"), l1GiB<<30)
	if err != nil {
		t.Fatal(err)
	}
	m.d.l1 = l1
	st := &countingBlockStore{BlockStore: m.d.cfg.Store}
	m.d.cfg.Store = st
	ctx := context.Background()
	nblk := size / BlockSize

	t0 := time.Now()
	if os.Getenv("PT_VOLD_COMPOSE_BENCH_FRAG") == "1" {
		fillFragmented(t, m, nblk)
	} else {
		fillWhole(t, m, nblk)
	}
	if t.Failed() {
		return
	}
	e := takeEpoch(t, m)
	// PT_VOLD_COMPOSE_BENCH_DIRTY=1 composes straight after the writes, the
	// overlay still dirty in the page cache, as right after a freeze.
	dropped := false
	if os.Getenv("PT_VOLD_COMPOSE_BENCH_DIRTY") != "1" {
		if err := e.ovl.Sync(); err != nil {
			t.Fatal(err)
		}
		dropped = os.WriteFile("/proc/sys/vm/drop_caches", []byte("3"), 0) == nil
	}
	t.Logf("filled %d GiB in %s (page cache dropped: %v)", gib, time.Since(t0).Round(time.Millisecond), dropped)

	var keep *composeKeep // copy-all: what main does, every block copied in
	switch mode {
	case "copy-budget":
		noReflink(m)
		keep = m.composeKeep(e, e.bm.dirtyBlocks(), true)
	case "reflink":
		keep = m.composeKeep(e, e.bm.dirtyBlocks(), true)
	case "none": // no whole block kept: the read and hash alone
		noReflink(m)
		keep = m.composeKeep(e, e.bm.dirtyBlocks(), true)
		keep.budget = 0
	}
	base := m.ls.Load().base
	shas := make([]Sha, nblk)
	stopReaders := readOverlay(e.ovl, size)
	t1 := time.Now()
	if err := m.parallel(ctx, int(nblk), func(i int, buf []byte) error {
		sha, err := m.composeBlockL1(ctx, e, base, int64(i), buf, keep)
		shas[i] = sha
		return err
	}); err != nil {
		t.Fatal(err)
	}
	step1 := time.Since(t1)
	reads, p50, p99 := stopReaders()
	var frag int64
	if keep != nil {
		frag = keep.frag.Load()
	}
	var kept, cloned, drops int64
	if keep != nil {
		kept, cloned, drops = keep.kept.Load(), keep.cloned.Load(), keep.dropped.Load()
	} else {
		kept = nblk
	}

	// The next read of every block, as after the merge.
	var hits int64
	for _, s := range shas {
		if l1.Has("org", s.String()) {
			hits++
		}
	}
	gets0 := st.gets.Load()
	buf := make([]byte, 4096)
	t2 := time.Now()
	for _, s := range shas {
		_, _ = m.d.readBlock(ctx, "org", s, buf, 0, false)
	}
	read := time.Since(t2)
	t3 := time.Now()
	e.remove(m.dir)
	rm := time.Since(t3)
	t.Logf("RESULT size=%dGiB mode=%s frag_fill=%v l1max=%dGiB step1=%s kept=%d cloned=%d frag=%d dropped=%d ovl_reads=%d ovl_read_p50=%s ovl_read_p99=%s l1_has=%d/%d next_read_store_gets=%d read4k_each=%s overlay_rm=%s l1_bytes=%d",
		gib, mode, os.Getenv("PT_VOLD_COMPOSE_BENCH_FRAG") == "1", l1GiB, step1.Round(time.Millisecond), kept, cloned, frag, drops,
		reads, p50, p99, hits, nblk, st.gets.Load()-gets0,
		read.Round(time.Millisecond), rm.Round(time.Millisecond), l1.Bytes())
}

// fillWhole writes every block whole with its own random bytes, in parallel.
func fillWhole(t *testing.T, m *Mount, nblk int64) {
	ctx := context.Background()
	var wg sync.WaitGroup
	var next atomic.Int64
	for w := 0; w < 16; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			rng := rand.New(rand.NewSource(int64(w) + 1))
			b := make([]byte, BlockSize)
			for {
				blk := next.Add(1) - 1
				if blk >= nblk {
					return
				}
				rng.Read(b)
				if err := m.writeAt(ctx, b, blk*BlockSize); err != nil {
					t.Error(err)
					return
				}
			}
		}(w)
	}
	wg.Wait()
}

// fillFragmented writes every byte of the image in 4 to 64 KiB pieces in
// random order, writing the overlay back every 64 MiB.
func fillFragmented(t *testing.T, m *Mount, nblk int64) {
	ctx := context.Background()
	rng := rand.New(rand.NewSource(1))
	type piece struct{ off, n int64 }
	var pieces []piece
	for off, end := int64(0), nblk*BlockSize; off < end; {
		n := min(int64(1+rng.Intn(16))*UnitSize, end-off)
		pieces = append(pieces, piece{off, n})
		off += n
	}
	rng.Shuffle(len(pieces), func(i, j int) { pieces[i], pieces[j] = pieces[j], pieces[i] })
	ovl := m.ls.Load().active.ovl
	b := make([]byte, 64<<10)
	var since int64
	for _, p := range pieces {
		rng.Read(b[:p.n])
		if err := m.writeAt(ctx, b[:p.n], p.off); err != nil {
			t.Fatal(err)
		}
		if since += p.n; since >= 64<<20 {
			since = 0
			if err := ovl.Sync(); err != nil {
				t.Fatal(err)
			}
		}
	}
}

// readOverlay starts four readers taking random 4 KiB reads of f. The
// returned func stops them and reports the reads done and their p50, p99.
func readOverlay(f *os.File, size int64) func() (int, time.Duration, time.Duration) {
	stop := make(chan struct{})
	var mu sync.Mutex
	var lat []time.Duration
	var wg sync.WaitGroup
	for r := 0; r < 4; r++ {
		wg.Add(1)
		go func(r int) {
			defer wg.Done()
			rng := rand.New(rand.NewSource(int64(r) + 100))
			b := make([]byte, 4096)
			var mine []time.Duration
			for {
				select {
				case <-stop:
					mu.Lock()
					lat = append(lat, mine...)
					mu.Unlock()
					return
				default:
				}
				t0 := time.Now()
				_, _ = f.ReadAt(b, rng.Int63n(size/4096)*4096)
				mine = append(mine, time.Since(t0))
			}
		}(r)
	}
	return func() (int, time.Duration, time.Duration) {
		close(stop)
		wg.Wait()
		if len(lat) == 0 {
			return 0, 0, 0
		}
		slices.Sort(lat)
		return len(lat), lat[len(lat)/2], lat[len(lat)*99/100]
	}
}
