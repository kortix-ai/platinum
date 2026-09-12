package cas

import (
	"context"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// Concurrent uploads must SHARE the host's S3 request budget, not multiply it.
//
// UploadOptions.Parallelism (64) bounds ONE ChunkAndUpload call. Nothing bounded
// the number of concurrent calls, and pauseAndSave ships every /stop snapshot
// from a bare `go func()` with no gate, so the fan-out multiplied. Prod .119,
// 2026-07-29 20:59 — nine stop-snapshots landing together:
//
//	uploaded id=sbx_…YXQ chunks=40960 new=14 bytes_new=14680064 elapsed=1m0.937s
//	uploaded id=sbx_…HZ3 chunks=40960 new=16 bytes_new=16777216 elapsed=1m0.636s
//	…7 more, all ~1m0.x
//
// ~576 requests at once. Each upload moved ~15 MB of new data — about a second
// of real work — and took just over 60s, because individual PUTs starved and
// tripped their 60s per-try deadline before the retry succeeded. That day: 1216
// first-attempt timeouts, 26 second, ZERO third. Nothing failed; the host simply
// spent minutes waiting on connections it had oversubscribed itself.
//
// These tests exercise the semaphore discipline directly. No S3 and no network:
// the property under test is "how many run at once", and a real endpoint would
// only add flakiness to that question.

// occupy models what putWithRetry does around each attempt: take a slot, do the
// request, release it. Kept in lockstep with the real call site by
// TestInflight_PutPathTakesAndReleasesExactlyOneSlot below.
func occupy(ctx context.Context, work func()) bool {
	select {
	case hostInflight <- struct{}{}:
	case <-ctx.Done():
		return false
	}
	work()
	<-hostInflight
	return true
}

func TestInflight_CapIsTheTunedSingleUploadDefault(t *testing.T) {
	// One upload alone must behave EXACTLY as before this cap existed — the 64
	// was tuned against this NIC and endpoint (see defaultParallelism), so
	// shrinking it would be a silent perf regression on the single-upload path
	// that was never the problem.
	if got := cap(hostInflight); got != defaultParallelism {
		t.Fatalf("cap = %d, want defaultParallelism (%d)", got, defaultParallelism)
	}
}

// THE PROD CASE: nine concurrent uploads, each asking for the full per-upload
// parallelism. Before the cap that was 9×64 in flight; now it must never exceed
// the host budget no matter how many uploads pile on.
func TestInflight_ConcurrentUploadsShareTheBudget(t *testing.T) {
	const uploads, perUpload = 9, 64

	var inFlight, peak atomic.Int64
	var wg sync.WaitGroup
	ctx := context.Background()

	for u := 0; u < uploads; u++ {
		for c := 0; c < perUpload; c++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				occupy(ctx, func() {
					n := inFlight.Add(1)
					for {
						old := peak.Load()
						if n <= old || peak.CompareAndSwap(old, n) {
							break
						}
					}
					time.Sleep(time.Millisecond) // hold the slot long enough to overlap
					inFlight.Add(-1)
				})
			}()
		}
	}
	wg.Wait()

	if p := peak.Load(); p > int64(defaultParallelism) {
		t.Fatalf("peak in-flight = %d, exceeds the host budget %d — uploads are multiplying, not sharing", p, defaultParallelism)
	}
	// And it must actually be USED: a cap that throttles to a trickle would
	// "pass" the assertion above while making every upload slower than before.
	if p := peak.Load(); p < int64(defaultParallelism)/2 {
		t.Fatalf("peak in-flight = %d — the budget is barely used; uploads are being throttled, not shared", p)
	}
}

// A slot must come back on EVERY path, or the host quietly loses capacity until
// uploads stop entirely — a leak that would look exactly like the stall it is
// meant to prevent.
func TestInflight_SlotIsReturnedAfterFailures(t *testing.T) {
	ctx := context.Background()
	for i := 0; i < defaultParallelism*3; i++ {
		occupy(ctx, func() { /* pretend the PUT errored */ })
	}
	if len(hostInflight) != 0 {
		t.Fatalf("%d slot(s) leaked after failing requests", len(hostInflight))
	}
}

// Waiting for a slot must honour cancellation. A cancelled upload blocking here
// forever would hold its slot-waiters and the sandbox mutex with it.
func TestInflight_WaitingRespectsCancellation(t *testing.T) {
	// Fill the budget so the next acquire has to wait.
	for i := 0; i < defaultParallelism; i++ {
		hostInflight <- struct{}{}
	}
	defer func() {
		for i := 0; i < defaultParallelism; i++ {
			<-hostInflight
		}
	}()

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan bool, 1)
	go func() { done <- occupy(ctx, func() { t.Error("must not run: no slot was free") }) }()

	select {
	case <-done:
		t.Fatal("acquire returned while the budget was full")
	case <-time.After(50 * time.Millisecond):
	}
	cancel()

	select {
	case ok := <-done:
		if ok {
			t.Fatal("want failure after cancel")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("acquire ignored cancellation — it would block forever")
	}
	if len(hostInflight) != defaultParallelism {
		t.Fatalf("cancelled waiter disturbed the budget: %d held", len(hostInflight))
	}
}

// The real putWithRetry must take exactly one slot per attempt and hold it only
// across the request — never across the backoff sleep, which would idle a slot
// another uploader could use. Verified by source shape, because the PUT itself
// needs a live endpoint: keeps this file honest if the call site is edited.
func TestInflight_PutPathTakesAndReleasesExactlyOneSlot(t *testing.T) {
	src := readSelfSource(t, "upload.go")
	fn := sliceBetween(src, "func putWithRetry(", "\n}\n")
	if fn == "" {
		t.Fatal("putWithRetry not found — this guard has drifted")
	}
	if n := countOccurrences(fn, "hostInflight <- struct{}{}"); n != 1 {
		t.Fatalf("putWithRetry acquires a slot %d times, want exactly 1", n)
	}
	if n := countOccurrences(fn, "<-hostInflight"); n != 1 {
		t.Fatalf("putWithRetry releases a slot %d times, want exactly 1", n)
	}
	// The acquire must come after the backoff, not before it.
	acq := indexOf(fn, "hostInflight <- struct{}{}")
	backoff := indexOf(fn, "time.After(time.Duration(a)")
	if acq < backoff {
		t.Fatal("slot is acquired before the backoff sleep — it would sit idle while waiting")
	}
}

func readSelfSource(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(name)
	if err != nil {
		t.Fatalf("read %s: %v", name, err)
	}
	return string(b)
}

func sliceBetween(s, start, end string) string {
	i := strings.Index(s, start)
	if i < 0 {
		return ""
	}
	j := strings.Index(s[i:], end)
	if j < 0 {
		return s[i:]
	}
	return s[i : i+j]
}

func countOccurrences(s, sub string) int { return strings.Count(s, sub) }
func indexOf(s, sub string) int          { return strings.Index(s, sub) }
