package metad

import (
	"fmt"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// countKV counts the transactions and reads a server issues.
type countKV struct {
	KV
	txns, reads atomic.Int64
}

type countTx struct {
	Tx
	c *countKV
}

func (k *countKV) wrap(fn func(Tx) (any, error)) func(Tx) (any, error) {
	return func(tx Tx) (any, error) { return fn(countTx{tx, k}) }
}
func (k *countKV) Update(fn func(Tx) (any, error)) (any, []byte, int, error) {
	k.txns.Add(1)
	return k.KV.Update(k.wrap(fn))
}
func (k *countKV) UpdateHi(fn func(Tx) (any, error)) (any, []byte, int, error) {
	k.txns.Add(1)
	return k.KV.UpdateHi(k.wrap(fn))
}
func (k *countKV) Read(fn func(Tx) (any, error)) (any, error) {
	k.txns.Add(1)
	return k.KV.Read(k.wrap(fn))
}
func (k *countKV) ReadHi(fn func(Tx) (any, error)) (any, error) {
	k.txns.Add(1)
	return k.KV.ReadHi(k.wrap(fn))
}

func (t countTx) Get(key []byte) Future { t.c.reads.Add(1); return t.Tx.Get(key) }
func (t countTx) SnapGet(key []byte) Future {
	t.c.reads.Add(1)
	return t.Tx.SnapGet(key)
}
func (t countTx) GetRange(b, e []byte, l int) RangeFuture {
	t.c.reads.Add(1)
	return t.Tx.GetRange(b, e, l)
}
func (t countTx) SnapGetRange(b, e []byte, l int) RangeFuture {
	t.c.reads.Add(1)
	return t.Tx.SnapGetRange(b, e, l)
}
func (t countTx) GetRangeRev(b, e []byte, l int) RangeFuture {
	t.c.reads.Add(1)
	return t.Tx.GetRangeRev(b, e, l)
}

func cpuNow() time.Duration {
	var ru syscall.Rusage
	syscall.Getrusage(syscall.RUSAGE_SELF, &ru)
	return time.Duration(ru.Utime.Nano() + ru.Stime.Nano())
}

// TestTrashIdleCost: N open volumes with no trash anywhere; counts the
// store transactions and reads the server issues over a window.
// SFS_IDLE_VOLS (default 1000; e.g. "1,1000,10000"), SFS_IDLE_WINDOW
// (default 10s). Prints one line per volume count.
func TestTrashIdleCost(t *testing.T) {
	counts := []int{1000}
	if s := os.Getenv("SFS_IDLE_VOLS"); s != "" {
		counts = nil
		for _, f := range splitComma(s) {
			n, _ := strconv.Atoi(f)
			counts = append(counts, n)
		}
	}
	win := 10 * time.Second
	if s := os.Getenv("SFS_IDLE_WINDOW"); s != "" {
		win, _ = time.ParseDuration(s)
	}
	for _, n := range counts {
		inner, prefix := testKV(t)
		ck := &countKV{KV: inner}
		cfg := DefaultConfig()
		cfg.Prefix, cfg.Chunks, cfg.Fsync = prefix, t.TempDir(), false
		s, err := New(cfg, ck)
		if err != nil {
			t.Fatal(err)
		}
		go s.trashLoop()
		names := make(chan string)
		var wg sync.WaitGroup
		for w := 0; w < 8; w++ { // creates all bump one id counter: few at a time
			wg.Add(1)
			go func() {
				defer wg.Done()
				for name := range names {
					var err error
					for try := 0; try < 5; try++ {
						if _, _, err = s.volume(name, true); err == nil {
							break
						}
					}
					if err != nil {
						t.Error(err)
					}
				}
			}()
		}
		t0 := time.Now()
		for i := 0; i < n; i++ {
			names <- fmt.Sprintf("idle%d", i)
		}
		close(names)
		wg.Wait()
		open := time.Since(t0)
		time.Sleep(trashScanEvery + time.Second) // past any pass that started while opening
		tx0, r0, c0 := ck.txns.Load(), ck.reads.Load(), cpuNow()
		time.Sleep(win)
		tx1, r1, c1 := ck.txns.Load(), ck.reads.Load(), cpuNow()
		sec := win.Seconds()
		t.Logf("IDLE vols=%d window=%v txns=%d (%.1f/s, %.4f/s/vol) reads=%d (%.1f/s) cpu=%.1f%% open=%v",
			n, win, tx1-tx0, float64(tx1-tx0)/sec, float64(tx1-tx0)/sec/float64(n), r1-r0, float64(r1-r0)/sec,
			100*float64(c1-c0)/float64(win), open.Round(time.Millisecond))
		s.Close()
		// per volume nothing: the scan is one read txn per period whatever the count
		if scans := int64(win/trashScanEvery) + 1; tx1-tx0 > scans {
			t.Errorf("vols=%d: %d txns in %v, want <= %d (scans only)", n, tx1-tx0, win, scans)
		}
		if os.Getenv("SFS_FDB") != "" {
			for i := 0; i < n; i++ {
				Wipe(inner, prefix, fmt.Sprintf("idle%d", i))
			}
		}
	}
}

func splitComma(s string) []string {
	var out []string
	start := 0
	for i := 0; i <= len(s); i++ {
		if i == len(s) || s[i] == ',' {
			if i > start {
				out = append(out, s[start:i])
			}
			start = i + 1
		}
	}
	return out
}
