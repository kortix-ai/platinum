package cas

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path"
	"strings"
	"sync"
	"testing"
	"time"
)

// Concurrent materializes must SHARE the host's fetch budget, not multiply it.
//
// defaultFetchParallelism (256) bounds ONE MaterializeFrom call. Nothing bounded
// the number of concurrent calls: a spawn burst across four distinct templates
// asked for 4 × 256 simultaneous GETs, each holding a fresh minio TCP connection
// and a 1 MiB buffer. That is the 2026-07-29 upload storm with the arrow
// reversed (nine × 64 PUTs, every one starving into its 60 s per-try deadline),
// and it is the reason the per-call default could not simply be raised from 64
// to the measured-optimal 256.
//
// These tests drive the real MaterializeFrom against the fake endpoint and
// assert on how many chunk GETs are in the handler AT ONCE, because "how many
// run at once" is the whole property.

// withFetchBudget shrinks the process-wide budget for the duration of a test.
// A test that asserted against the real 256 would need 256+ concurrent chunks
// in flight to prove anything, which is minutes of fake-endpoint sleeping.
func withFetchBudget(t *testing.T, n int) {
	t.Helper()
	prev := fetchInflight
	fetchInflight = make(chan struct{}, n)
	t.Cleanup(func() { fetchInflight = prev })
}

// publishSized is rig.publish with a caller-chosen chunk size. The manifest's
// chunkSize is a field, not the package constant, so a test can move 64 chunks
// without moving 64 MiB.
func publishSized(t *testing.T, r *rig, chunkSize int, content []byte) {
	t.Helper()
	man := &Manifest{
		Version:   ManifestVersion,
		ChunkSize: chunkSize,
		TotalSize: int64(len(content)),
		HashAlgo:  "sha256",
	}
	for off := 0; off < len(content); off += chunkSize {
		end := off + chunkSize
		if end > len(content) {
			end = len(content)
		}
		blob := content[off:end]
		sum := sha256.Sum256(blob)
		sha := hex.EncodeToString(sum[:])
		man.Chunks = append(man.Chunks, sha)
		r.fake.put(path.Join(r.prefix, ChunkKeyPrefix, sha[:2], sha), blob)
	}
	man.ChunkCount = len(man.Chunks)
	if err := man.Validate(); err != nil {
		t.Fatalf("test manifest invalid: %v", err)
	}
	body, _, err := man.Encode()
	if err != nil {
		t.Fatalf("encode manifest: %v", err)
	}
	r.fake.put(r.manifest, body)
}

// distinctContent gives every chunk of every template its own bytes. Both halves
// matter: chunks that repeat WITHIN a template dedup into one S3 object, and
// content shared BETWEEN templates turns the second and third materializes into
// local-cache hits — either way the endpoint sees a handful of GETs and the peak
// proves nothing. A cheap LCG rather than a pattern, because any pattern with a
// period dividing the chunk size collapses back into one repeated chunk (learned
// the hard way: 48 chunks, s3_hit=2).
func distinctContent(seed byte, chunks, chunkSize int) []byte {
	buf := make([]byte, chunks*chunkSize)
	x := uint32(seed)*2654435761 + 1
	for i := range buf {
		x = x*1664525 + 1013904223
		buf[i] = byte(x >> 24)
	}
	return buf
}

func TestFetchBudget_CapMatchesTheConfiguredGlobal(t *testing.T) {
	if got, want := cap(fetchInflight), globalFetchInflight(); got != want {
		t.Fatalf("cap(fetchInflight) = %d, want %d", got, want)
	}
	// The default must be the measured-optimal per-call fan-out, so a SINGLE
	// materialize — the common case, and the one the 56.4 s → 38.0 s measurement
	// was taken on — is never throttled by the shared budget.
	if os.Getenv("PT_CAS_GLOBAL_INFLIGHT") == "" && cap(fetchInflight) < defaultFetchParallelism {
		t.Fatalf("global budget %d is below the per-call default %d — one materialize alone would be throttled",
			cap(fetchInflight), defaultFetchParallelism)
	}
}

func TestFetchBudget_UnpinnedPerCallDefaultIsTheMeasuredOptimum(t *testing.T) {
	if os.Getenv("PT_CAS_PARALLELISM") != "" {
		t.Skip("PT_CAS_PARALLELISM is pinned in this environment; the override path is the point")
	}
	if defaultFetchParallelism != maxParallelism {
		t.Fatalf("defaultFetchParallelism = %d, want %d (measured 824 MB/s vs 138-264 at 64)",
			defaultFetchParallelism, maxParallelism)
	}
}

// THE BURST CASE: three templates materializing at once, each asking for the
// full per-call fan-out. Before the budget that was 3 × 256 in flight.
func TestFetchBudget_ConcurrentMaterializesShareIt(t *testing.T) {
	const (
		budget    = 4
		templates = 3
		chunks    = 48
		chunkSize = 4096
	)
	withFetchBudget(t, budget)

	// ONE counter across every endpoint: that is what a process-wide budget
	// bounds, and what per-endpoint peaks cannot see.
	shared := &sharedConcurrency{}

	rigs := make([]*rig, templates)
	for i := range rigs {
		r := newRig(t, "tpl-burst-"+string(rune('a'+i)))
		r.fake.shared = shared
		// withChunkCache is per-rig in newRig and the last one wins, which is
		// what we want: one shared cache dir, exactly like a real host.
		r.fake.delay = 2 * time.Millisecond
		publishSized(t, r, chunkSize, distinctContent(byte(i), chunks, chunkSize))
		rigs[i] = r
	}

	var wg sync.WaitGroup
	errs := make([]error, templates)
	for i, r := range rigs {
		wg.Add(1)
		go func(i int, r *rig) {
			defer wg.Done()
			errs[i] = r.m.MaterializeFrom(context.Background(), r.bucket, r.tplID, r.manifest, r.rootfs, 0)
		}(i, r)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("materialize %d: %v", i, err)
		}
	}

	// The real assertion: simultaneous chunk GETs across ALL endpoints at once.
	//
	// Taking the max of each rig's own peak would not test this — three rigs each
	// peaking at exactly `budget` report `budget` and pass while the host really
	// ran 3 × budget. Summing those peaks fails in the other direction: peaks need
	// not coincide, so the sum over-states the instantaneous total and rejects
	// correct code (measured 11 against a budget of 4 on a run that never
	// exceeded it). Only a shared counter answers the question that was asked.
	peak := shared.Peak()
	if peak > budget {
		t.Fatalf("peak SIMULTANEOUS chunk GETs across %d endpoints = %d, exceeds the host budget %d — materializes are multiplying, not sharing",
			templates, peak, budget)
	}
	// Every endpoint must have done real work, or the peak proves nothing: a rig
	// whose chunks all came from the shared local cache never issues a GET.
	for i, r := range rigs {
		if r.fake.chunkPeakConcurrency() == 0 {
			t.Fatalf("rig %d issued no chunk GETs — it cannot have contributed to the shared peak", i)
		}
	}
	// And the budget must actually be USED. A cap that throttled to a trickle
	// would pass the assertion above while making every spawn slower than before.
	if peak < budget/2 {
		t.Fatalf("peak concurrent chunk GETs = %d — the budget is barely used; fetches are being throttled, not shared", peak)
	}
	if len(fetchInflight) != 0 {
		t.Fatalf("%d slot(s) still held after every materialize returned", len(fetchInflight))
	}
}

// A slot must come back on EVERY path. A leak here would drain the host's fetch
// capacity until materializes stopped entirely — indistinguishable from the
// stall the budget exists to prevent.
func TestFetchBudget_SlotsAreReturnedWhenAChunkIsMissing(t *testing.T) {
	withFetchBudget(t, 4)
	r := newRig(t, "tpl-missing")
	const chunkSize = 4096
	content := distinctContent(9, 4, chunkSize)
	publishSized(t, r, chunkSize, content)

	// Drop one chunk so the fetch fails after its retries and the quarantine
	// lookup — the error path that has to release its slot.
	sum := sha256.Sum256(content[:chunkSize])
	sha := hex.EncodeToString(sum[:])
	r.fake.del(path.Join(r.prefix, ChunkKeyPrefix, sha[:2], sha))

	if err := r.m.MaterializeFrom(context.Background(), r.bucket, r.tplID, r.manifest, r.rootfs, 0); err == nil {
		t.Fatal("want an error when a chunk is missing from the store")
	}
	if len(fetchInflight) != 0 {
		t.Fatalf("%d slot(s) leaked after a failed materialize", len(fetchInflight))
	}
}

// Waiting for a slot must honour cancellation. A materialize parked on a full
// budget with no way out would hold its singleflight slot too, and every
// follower behind it, until their own timeouts fired.
func TestFetchBudget_WaitingRespectsCancellation(t *testing.T) {
	const budget = 2
	withFetchBudget(t, budget)
	r := newRig(t, "tpl-cancel")
	publishSized(t, r, 4096, distinctContent(3, 16, 4096))

	// Fill the budget so no worker can acquire.
	for i := 0; i < budget; i++ {
		fetchInflight <- struct{}{}
	}
	defer func() {
		for i := 0; i < budget; i++ {
			<-fetchInflight
		}
	}()

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- r.m.MaterializeFrom(ctx, r.bucket, r.tplID, r.manifest, r.rootfs, 0) }()

	select {
	case err := <-done:
		t.Fatalf("materialize returned while the budget was full: %v", err)
	case <-time.After(150 * time.Millisecond):
	}
	cancel()

	select {
	case err := <-done:
		if err == nil {
			t.Fatal("want an error after cancellation")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("materialize ignored cancellation while waiting on the budget — it would block forever")
	}
}

// Where the slot is acquired is load-bearing twice over, and neither reason is
// visible from the acquire itself:
//
//   - AFTER the clone fast path, because a clone moves extents rather than bytes.
//     Gating it would make a warm materialize on a reflink filesystem queue behind
//     a cold one for a resource it never touches.
//   - INSIDE the worker rather than around the whole call, because hoisting it
//     above the singleflight would let a follower hold a slot while waiting for a
//     leader that needs slots to finish. See the lock-ordering note in
//     MaterializeFrom.
//
// Verified by source shape: the property is about placement, which no assertion
// on behaviour can pin down.
func TestFetchBudget_SlotIsTakenInTheWorkerAfterTheCloneFastPath(t *testing.T) {
	src := codeOnly(readSelfSource(t, "materialize.go"))
	fn := sliceBetween(src, "func (m *Materializer) doMaterialize(", "\n}\n")
	if fn == "" {
		t.Fatal("doMaterialize not found — this guard has drifted")
	}
	if n := countOccurrences(fn, "fetchInflight <- struct{}{}"); n != 1 {
		t.Fatalf("doMaterialize acquires a slot %d times, want exactly 1", n)
	}
	if n := countOccurrences(fn, "<-fetchInflight"); n != 1 {
		t.Fatalf("doMaterialize releases a slot %d times, want exactly 1", n)
	}
	acq := indexOf(fn, "fetchInflight <- struct{}{}")
	clone := indexOf(fn, "cloneChunkInto(out")
	if clone < 0 || acq < clone {
		t.Fatal("the budget is acquired before the clone fast path — warm materializes would queue behind cold ones for a resource they never use")
	}
	if !strings.Contains(fn, "case <-ctx.Done():") {
		t.Fatal("the budget acquire does not select on ctx — a cancelled materialize would sit on the queue holding its singleflight slot")
	}

	// The acquire must NOT appear in MaterializeFrom, which is where the
	// singleflight wait lives. See the lock-ordering note there.
	entry := sliceBetween(src, "func (m *Materializer) MaterializeFrom(", "\n}\n")
	if strings.Contains(entry, "fetchInflight") {
		t.Fatal("MaterializeFrom touches the budget — a follower holding a slot while waiting on the leader is the deadlock the placement rules out")
	}
}

// The upload budget and the fetch budget are separate counters on purpose: PUTs
// and GETs contend for the same NIC but were tuned against different measurements
// (64 for uploads, 256 for fetches), and collapsing them would silently re-tune
// the upload path that the 2026-07-29 storm fix sized deliberately.
func TestFetchBudget_IsNotTheUploadBudget(t *testing.T) {
	fetchInflight <- struct{}{}
	defer func() { <-fetchInflight }()
	if len(hostInflight) != 0 {
		t.Fatal("taking a fetch slot consumed upload capacity — the two budgets are the same channel")
	}
}
