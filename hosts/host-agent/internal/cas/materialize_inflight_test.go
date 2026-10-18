package cas

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http/httptest"
	"net/url"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// Concurrent MATERIALIZES must share the host's chunk budget, not multiply it —
// the mirror of inflight_test.go for the download direction.
//
// m.parallel (64) bounds one materialize. Nothing bounded the number of
// concurrent ones: heavyOpsGate admits 2 heavy CAS ops and each
// downloadVMDirFromS3 forks rootfs+memory materializes side by side, so 4 x 64 =
// 256 chunk workers hit one filesystem. On prod node-1 2026-08-13 that ran a
// 20,480-chunk materialize — 15 of them fetched from S3, the rest local — for
// 12m48s, beside a 583s backup reflink and a 773s restore clone.
//
// And 96.10% of the 119,265,792 chunk operations measured across the three prod
// hosts that week were local hits, i.e. FICLONERANGE with no network at all. The
// semaphore is documented as an S3 in-flight budget; it is governing XFS
// extent-map work.
//
// These tests exercise the semaphore discipline directly. No S3 and no disk: the
// property under test is "how many run at once".

// occupyChunk models what a chunk worker in doMaterialize does: take a host slot,
// do the chunk, release it. Kept in lockstep with the real call site by
// TestMaterializeInflight_ChunkWorkerTakesAndReleasesExactlyOneSlot below.
func occupyChunk(ctx context.Context, work func()) bool {
	select {
	case materializeInflight <- struct{}{}:
	case <-ctx.Done():
		return false
	}
	work()
	<-materializeInflight
	return true
}

func TestMaterializeInflight_CapIsTheTunedSingleCallDefault(t *testing.T) {
	// One materialize alone must behave EXACTLY as before this budget existed.
	// 2,452 of the 5,330 local-dominated materializes measured on prod
	// 2026-08-06..13 ran with no peer, at p50 9,908 clones/s — shrinking the
	// budget would be a silent regression on the path that was never the problem.
	if got := cap(materializeInflight); got != defaultParallelism {
		t.Fatalf("cap = %d, want defaultParallelism (%d)", got, defaultParallelism)
	}
}

// THE PROD CASE: four materializes (2 heavyOps x rootfs+memory), each asking for
// the full per-call parallelism. Before the budget that was 256 chunk workers on
// one filesystem; now it must never exceed the host budget however many pile on.
func TestMaterializeInflight_ConcurrentMaterializesShareTheBudget(t *testing.T) {
	const materializes, perCall = 4, 64

	var inFlight, peak atomic.Int64
	var wg sync.WaitGroup
	ctx := context.Background()

	for m := 0; m < materializes; m++ {
		for c := 0; c < perCall; c++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				occupyChunk(ctx, func() {
					n := inFlight.Add(1)
					for {
						old := peak.Load()
						if n <= old || peak.CompareAndSwap(old, n) {
							break
						}
					}
					time.Sleep(time.Millisecond) // hold long enough to overlap
					inFlight.Add(-1)
				})
			}()
		}
	}
	wg.Wait()

	if p := peak.Load(); p > int64(defaultParallelism) {
		t.Fatalf("peak in-flight = %d, exceeds the host budget %d — materializes are multiplying, not sharing", p, defaultParallelism)
	}
	// And it must actually be USED. A budget that throttles to a trickle would
	// pass the assertion above while making every materialize slower than before
	// — the disk-leak-for-safety trade in reverse.
	if p := peak.Load(); p < int64(defaultParallelism)/2 {
		t.Fatalf("peak in-flight = %d — the budget is barely used; materializes are being throttled, not shared", p)
	}
}

// A single materialize must still reach the full 64. This is the invariant that
// makes the change safe to ship: the common case (no peer) is untouched.
func TestMaterializeInflight_OneMaterializeAloneIsUnthrottled(t *testing.T) {
	var inFlight, peak atomic.Int64
	var wg sync.WaitGroup
	release := make(chan struct{})
	ctx := context.Background()

	for c := 0; c < defaultParallelism; c++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			occupyChunk(ctx, func() {
				n := inFlight.Add(1)
				for {
					old := peak.Load()
					if n <= old || peak.CompareAndSwap(old, n) {
						break
					}
				}
				<-release // every worker holds until all of them are in
				inFlight.Add(-1)
			})
		}()
	}
	deadline := time.Now().Add(5 * time.Second)
	for peak.Load() < int64(defaultParallelism) && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	close(release)
	wg.Wait()

	if p := peak.Load(); p != int64(defaultParallelism) {
		t.Fatalf("a lone materialize reached only %d concurrent chunk workers, want %d — the budget is throttling the uncontended path", p, defaultParallelism)
	}
}

// A slot must come back on EVERY path. A worker that keeps its slot across the
// whole materialize (or drops it on an error) turns the budget into the stall it
// exists to prevent — and unlike a gate that yields, this one has no fallback.
func TestMaterializeInflight_SlotIsReturnedAfterFailures(t *testing.T) {
	ctx := context.Background()
	for i := 0; i < defaultParallelism*3; i++ {
		occupyChunk(ctx, func() { /* pretend the chunk clone and the S3 GET both errored */ })
	}
	if len(materializeInflight) != 0 {
		t.Fatalf("%d slot(s) leaked after failing chunk operations", len(materializeInflight))
	}
}

// NO MATERIALIZE MAY BE DEFERRED INDEFINITELY. The budget is work-conserving: a
// holder releases after ONE chunk operation, so a saturated budget still drains
// and a queued materialize makes progress rather than waiting out another's
// whole run. This is the property that a "yield to in-flight clones" gate would
// NOT have had.
func TestMaterializeInflight_SaturatedBudgetStillDrains(t *testing.T) {
	const waiters = 128
	// Saturate, holding every slot from a separate goroutine that releases soon.
	held := make(chan struct{})
	var holders sync.WaitGroup
	for i := 0; i < defaultParallelism; i++ {
		holders.Add(1)
		materializeInflight <- struct{}{}
		go func() {
			defer holders.Done()
			<-held
			<-materializeInflight
		}()
	}

	var done atomic.Int64
	var wg sync.WaitGroup
	ctx := context.Background()
	for i := 0; i < waiters; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			occupyChunk(ctx, func() { done.Add(1) })
		}()
	}
	if n := done.Load(); n != 0 {
		t.Fatalf("%d waiter(s) ran while the budget was full", n)
	}
	close(held)
	holders.Wait()

	finished := make(chan struct{})
	go func() { wg.Wait(); close(finished) }()
	select {
	case <-finished:
	case <-time.After(10 * time.Second):
		t.Fatalf("only %d/%d queued chunk operations completed — the budget is not work-conserving", done.Load(), waiters)
	}
	if len(materializeInflight) != 0 {
		t.Fatalf("%d slot(s) still held after the queue drained", len(materializeInflight))
	}
}

// Waiting for a slot must honour cancellation, or a cancelled sandbox.create
// keeps 64 goroutines queued for work nobody wants.
func TestMaterializeInflight_WaitingRespectsCancellation(t *testing.T) {
	for i := 0; i < defaultParallelism; i++ {
		materializeInflight <- struct{}{}
	}
	defer func() {
		for i := 0; i < defaultParallelism; i++ {
			<-materializeInflight
		}
	}()

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan bool, 1)
	go func() { done <- occupyChunk(ctx, func() { t.Error("must not run: no slot was free") }) }()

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
	if len(materializeInflight) != defaultParallelism {
		t.Fatalf("cancelled waiter disturbed the budget: %d held", len(materializeInflight))
	}
}

// The real chunk worker must take exactly one slot and release it per CHUNK, and
// the acquire must sit INSIDE the worker goroutine — hoisting it next to the
// per-call `sem <- struct{}{}` in the producer loop would bound the producer, not
// the host, and quietly restore 4 x 64. Verified by source shape, because the
// chunk path needs a live endpoint and a real filesystem.
func TestMaterializeInflight_ChunkWorkerTakesAndReleasesExactlyOneSlot(t *testing.T) {
	src := stripLineComments(readSelfSource(t, "materialize.go"))
	fn := sliceBetween(src, "func (m *Materializer) doMaterialize(", "\n}\n")
	if fn == "" {
		t.Fatal("doMaterialize not found — this guard has drifted")
	}
	// One acquire primitive, used for both budgets; a worker holds at most ONE
	// host slot at a time (it drops before it takes), so it can never deadlock
	// against another worker holding the other budget.
	if n := countOccurrences(fn, "case sem <- struct{}{}:"); n != 1 {
		t.Fatalf("doMaterialize has %d host-slot acquire sites, want exactly 1 (take)", n)
	}
	worker := indexOf(fn, "go func(idx int) {")
	acq := indexOf(fn, "take(materializeInflight)")
	if worker < 0 || acq < worker {
		t.Fatal("the host slot is taken outside the chunk worker — that bounds one materialize, not the host")
	}
	// The zero check needs no I/O and must not take a slot.
	if z := indexOf(fn, "if sha == zeroSHA {"); z < 0 || z > acq {
		t.Fatal("the zero-chunk check sits after the host slot acquire — every zero chunk would take a slot it never needs")
	}
	// The network fetch runs under fetchInflight, not the local budget.
	fetch := indexOf(fn, "m.fetchChunkTraced(")
	if f := indexOf(fn, "take(fetchInflight)"); f < 0 || f > fetch {
		t.Fatal("the chunk fetch is not taken under fetchInflight — remote GETs would hold clone/pwrite slots")
	}
	// Released via defer, so an error return or a panic cannot strand it.
	if !strings.Contains(fn, "if held != nil {\n\t\t\t\t\t<-held") {
		t.Fatal("the held host slot is not released by a defer — an early return would leak it")
	}
}

// A BACKGROUND materialize (warm/prewarm/rebalance-migrate target-pull) must run
// its chunk fetch+pwrite at the idle I/O class so loading a box onto a host does
// not starve the co-resident guest boots already running there — the dominant
// tail on archived-session loads and new sessions landing on a receiving host.
// The lower MUST be threaded in as a parameter (not a global — the Materializer
// is shared), nil-guarded (a FOREGROUND user resume is what the user waits on
// and must not self-deprioritize), called INSIDE the chunk worker (to pin that
// goroutine's OS thread, as ioprio_set is per-thread), and at the TOP of the
// worker so it covers the fetch+pwrite. Source-level guard, matching the house
// style for the worker's other invariants.
func TestMaterializeWorkerIdlesIOForBackgroundMaterializeOnly(t *testing.T) {
	src := stripLineComments(readSelfSource(t, "materialize.go"))
	fn := sliceBetween(src, "func (m *Materializer) doMaterialize(", "\n}\n")
	if fn == "" {
		t.Fatal("doMaterialize not found — this guard has drifted")
	}
	if !strings.Contains(fn, "lowerIO func() (ok bool, unlock func())") {
		t.Fatal("doMaterialize does not take a lowerIO closure — the background I/O-priority wiring has drifted")
	}
	worker := indexOf(fn, "go func(idx int) {")
	call := indexOf(fn, "lowerIO()")
	acq := indexOf(fn, "take(materializeInflight)")
	if worker < 0 || acq < 0 {
		t.Fatal("chunk worker / slot acquire not found — this guard has drifted")
	}
	if call < 0 {
		t.Fatal("the chunk worker never calls lowerIO — a background materialize would run at boot I/O priority")
	}
	if !(worker < call && call < acq) {
		t.Fatal("lowerIO must be called inside the chunk worker, at the top (before the slot acquire), or it won't pin the goroutine doing the pwrite")
	}
	if !strings.Contains(fn, "if lowerIO != nil {") {
		t.Fatal("lowerIO is not nil-guarded — a foreground user resume must not idle its own boot fetch")
	}
}

// THE REAL PATH, not the semaphore in isolation: four concurrent MaterializeFrom
// calls against one fake endpoint that counts simultaneous chunk requests. Four
// because that is the prod shape — heavyOpsGate admits 2 heavy CAS ops and each
// downloadVMDirFromS3 forks rootfs+memory side by side. Distinct template IDs so
// the per-template singleflight cannot collapse them into one.
//
// This is the test that fails on the pre-fix tree: 4 x m.parallel in flight.
func TestMaterializeInflight_RealConcurrentMaterializesDoNotMultiplyTheFanout(t *testing.T) {
	const materializes = 4
	// Enough chunks per call that all defaultParallelism workers of every
	// materialize are live at once, and small chunks so the test stays cheap.
	const chunkSize = 512
	chunksPer := 4 * defaultParallelism

	fake := &fakeS3{bucket: "cas-test", objs: map[string][]byte{}, delay: 5 * time.Millisecond}
	srv := httptest.NewServer(fake)
	defer srv.Close()

	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse test server url: %v", err)
	}
	mc, err := minio.New(u.Host, &minio.Options{
		Creds:        credentials.NewStaticV4("test", "testtest", ""),
		Secure:       false,
		Region:       "us-east-1",
		BucketLookup: minio.BucketLookupPath,
	})
	if err != nil {
		t.Fatalf("minio new: %v", err)
	}

	dir := t.TempDir()
	withChunkCache(t, filepath.Join(dir, "chunks"))
	const prefix = "test-prefix"
	// ONE Materializer, as the host-agent has (casMat) — the budget is the host's.
	m := NewMaterializer(mc, fake.bucket, prefix)
	stub := &statStub{fn: alwaysETag("etag-current")}
	m.statObject = stub.stat

	type job struct{ tpl, manifest, rootfs string }
	jobs := make([]job, 0, materializes)
	for i := 0; i < materializes; i++ {
		tpl := "tpl-fanout-" + strconv.Itoa(i)
		key := ManifestKey(prefix, tpl)
		// Content unique per template, so every chunk is a genuine S3 miss and
		// each call really asks for its full parallelism.
		publishSmallChunks(t, fake, prefix, key, byte(0xA0+i), chunksPer, chunkSize)
		jobs = append(jobs, job{tpl, key, filepath.Join(dir, tpl+".ext4")})
	}

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	// Sample the SEMAPHORE for the "budget is used" half of this test, not the
	// fake server. Handler occupancy is a one-way proxy: a worker holds its slot
	// across the local-cache probe, the sha verify, the chunk-cache write and the
	// pwrite as well as the GET, so slots-held >= requests-in-handler always, and
	// the gap is whatever fraction of a chunk operation happens outside the
	// handler. minio-go's transport pools 16 idle conns per host against a budget
	// of 64, so at least 48 of every 64 concurrent ops also pay a fresh dial while
	// holding a slot. On a fast box that gap is invisible (peak 64); on a
	// core-starved CI runner it swallowed half the budget and this assertion
	// failed at 31 of 64 on a tree whose fan-out was entirely correct.
	var slotPeak atomic.Int64
	stopSampler, samplerDone := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(samplerDone)
		tick := time.NewTicker(100 * time.Microsecond)
		defer tick.Stop()
		for {
			select {
			case <-stopSampler:
				return
			case <-tick.C:
				if n := int64(hostSlotsHeld()); n > slotPeak.Load() {
					slotPeak.Store(n)
				}
			}
		}
	}()

	var wg sync.WaitGroup
	errs := make(chan error, materializes)
	for _, j := range jobs {
		wg.Add(1)
		go func(j job) {
			defer wg.Done()
			errs <- m.MaterializeFrom(ctx, fake.bucket, j.tpl, j.manifest, j.rootfs, int64(chunksPer*chunkSize))
		}(j)
	}
	wg.Wait()
	close(stopSampler)
	<-samplerDone
	close(errs)
	for e := range errs {
		if e != nil {
			t.Fatalf("materialize: %v", e)
		}
	}

	peak, slots := fake.chunkPeakConcurrency(), slotPeak.Load()
	budget := defaultParallelism
	if fetchInflight != nil {
		budget = cap(fetchInflight) // the network fan-out ceiling once fetches have their own budget
	}
	t.Logf("peak concurrent chunk requests across %d materializes = %d, peak budget slots held = %d (budget %d)",
		materializes, peak, slots, defaultParallelism)
	// THE REGRESSION GUARD. Requests-in-handler can never exceed slots held, so
	// exceeding the budget here proves the fan-out multiplied — no proxy involved.
	if peak > int64(budget) {
		t.Fatalf("peak concurrent chunk requests = %d across %d materializes, exceeds the host budget %d — "+
			"the fan-out is multiplying (prod node-1 2026-08-13: 256 chunk workers, a 12m48s materialize)",
			peak, materializes, budget)
	}
	// The budget must still be USED, or the above "passes" by throttling
	// everything to a trickle — a serialized budget is the opposite regression
	// and just as bad. 256 workers queue for 64 slots here, so anything short of
	// a nearly full channel means they are not sharing it.
	if slots < int64(budget)/2 {
		t.Fatalf("peak budget slots held = %d of %d — the budget is barely used; materializes are throttled, not sharing",
			slots, defaultParallelism)
	}
	if hostSlotsHeld() != 0 {
		t.Fatalf("%d slot(s) leaked after %d materializes completed", hostSlotsHeld(), materializes)
	}
}

// publishSmallChunks writes a manifest + its chunks into the fake store, exactly
// as ChunkAndUpload would but at a chunk size the test can afford. Content is
// derived from `tag` so two templates share no chunk and neither can satisfy the
// other from the local cache.
func publishSmallChunks(t *testing.T, fake *fakeS3, prefix, manifestKey string, tag byte, chunks, size int) {
	t.Helper()
	man := &Manifest{Version: ManifestVersion, ChunkSize: size, HashAlgo: "sha256"}
	for c := 0; c < chunks; c++ {
		blob := make([]byte, size)
		for i := range blob {
			blob[i] = byte(i*7) ^ byte(i>>8)
		}
		// Tag and index in fixed positions, NOT xored into the body: xoring
		// tag^c made template 0's chunk 1 byte-identical to template 1's chunk 0,
		// so three of the four calls served most chunks from the local cache and
		// never asked S3 anything. The peak this test measures was then ~1/4 of
		// the real fan-out and the test passed on the broken tree.
		blob[0], blob[1], blob[2] = tag, byte(c), byte(c>>8)
		sum := sha256.Sum256(blob)
		sha := hex.EncodeToString(sum[:])
		man.Chunks = append(man.Chunks, sha)
		fake.put(path.Join(prefix, ChunkKeyPrefix, sha[:2], sha), blob)
	}
	man.ChunkCount = len(man.Chunks)
	man.TotalSize = int64(chunks * size)
	if err := man.Validate(); err != nil {
		t.Fatalf("test manifest invalid: %v", err)
	}
	body, _, err := man.Encode()
	if err != nil {
		t.Fatalf("encode manifest: %v", err)
	}
	fake.put(manifestKey, body)
}

// stripLineComments removes // lines so a guard cannot be satisfied by prose.
func stripLineComments(src string) string {
	var b strings.Builder
	for _, ln := range strings.Split(src, "\n") {
		if strings.HasPrefix(strings.TrimSpace(ln), "//") {
			b.WriteString("\n")
			continue
		}
		b.WriteString(ln)
		b.WriteString("\n")
	}
	return b.String()
}
