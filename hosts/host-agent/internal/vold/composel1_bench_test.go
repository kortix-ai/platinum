//go:build linux

package vold

import (
	"context"
	"math/rand"
	"os"
	"path/filepath"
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

	// Fill every block with its own random bytes, in parallel.
	t0 := time.Now()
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
		keep = m.composeKeep(e, true)
	case "reflink":
		keep = m.composeKeep(e, true)
	case "none": // no whole block kept: the read and hash alone
		noReflink(m)
		keep = m.composeKeep(e, true)
		keep.budget = 0
	}
	base := m.ls.Load().base
	shas := make([]Sha, nblk)
	t1 := time.Now()
	if err := m.parallel(ctx, int(nblk), func(i int, buf []byte) error {
		sha, err := m.composeBlockL1(ctx, e, base, int64(i), buf, keep)
		shas[i] = sha
		return err
	}); err != nil {
		t.Fatal(err)
	}
	step1 := time.Since(t1)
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
	t.Logf("RESULT size=%dGiB mode=%s l1max=%dGiB step1=%s kept=%d cloned=%d dropped=%d l1_has=%d/%d next_read_store_gets=%d read4k_each=%s overlay_rm=%s l1_bytes=%d",
		gib, mode, l1GiB, step1.Round(time.Millisecond), kept, cloned, drops, hits, nblk, st.gets.Load()-gets0,
		read.Round(time.Millisecond), rm.Round(time.Millisecond), l1.Bytes())
}
