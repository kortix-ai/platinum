package metad

import (
	"sort"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// Per-transaction timing of the KV backend (filled by the FDB backend):
// grv = time to the read version, fn = time inside the transaction body
// (reads + building the writes), commit = time from the end of the body to
// the commit reply. Exposed under "txn" in /stats.

type tring struct {
	mu   sync.Mutex
	ring [8192]int64
	i    int
}

func (r *tring) add(d time.Duration) {
	r.mu.Lock()
	r.ring[r.i%len(r.ring)] = d.Microseconds()
	r.i++
	r.mu.Unlock()
}

func (r *tring) pcts() map[string]int64 {
	r.mu.Lock()
	n := r.i
	if n > len(r.ring) {
		n = len(r.ring)
	}
	xs := append([]int64(nil), r.ring[:n]...)
	r.mu.Unlock()
	if n == 0 {
		return map[string]int64{}
	}
	sort.Slice(xs, func(i, j int) bool { return xs[i] < xs[j] })
	return map[string]int64{"p50_us": xs[n/2], "p99_us": xs[n*99/100], "n": int64(r.i)}
}

type txTimes struct {
	grv, fn, commit tring
	updates         atomic.Int64
	retries         atomic.Int64 // extra attempts (conflicts, retryable errors)
	writes          atomic.Int64 // mutations issued
	writeBytes      atomic.Int64 // key+value bytes of Set/vs mutations
	reads           atomic.Int64
	codesMu         sync.Mutex
	codes           map[int]int64 // FDB error code → count (retried or not)
}

func (t *txTimes) errCode(c int) {
	t.codesMu.Lock()
	if t.codes == nil {
		t.codes = map[int]int64{}
	}
	t.codes[c]++
	t.codesMu.Unlock()
}

var txStats txTimes

// commit latency EWMA (µs, alpha 1/16): the admission controller's signal
var commitEWMAus atomic.Int64

func (t *txTimes) observeCommit(d time.Duration) {
	us := d.Microseconds()
	for {
		o := commitEWMAus.Load()
		n := o + (us-o)/16
		if o == 0 {
			n = us
		}
		if commitEWMAus.CompareAndSwap(o, n) {
			return
		}
	}
}

func (t *txTimes) out() map[string]any {
	t.codesMu.Lock()
	codes := map[string]int64{}
	for c, n := range t.codes {
		codes[strconv.Itoa(c)] = n
	}
	t.codesMu.Unlock()
	return map[string]any{
		"errors": codes,
		"grv":    t.grv.pcts(), "fn": t.fn.pcts(), "commit": t.commit.pcts(),
		"updates": t.updates.Load(), "retries": t.retries.Load(),
		"writes": t.writes.Load(), "write_bytes": t.writeBytes.Load(), "reads": t.reads.Load(),
	}
}
