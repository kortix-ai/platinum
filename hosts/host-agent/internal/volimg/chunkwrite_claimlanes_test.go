package volimg

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

// The registrar keeps at most regClaimMax claims in flight, however wide the
// write is, so it leaves the rest of the width to the planner's claims.
func TestChunkedRegistrarLaneIsCapped(t *testing.T) {
	cat := newBoundCatalog(20 * time.Millisecond)
	cw := boundWriter(cat, "vc_regcap")
	cw.claim(cw.lanes().reg, chunkReq(60*catalogClaimMax, 3))
	if m := cat.maxByUp["vc_regcap"]; m > regClaimMax || m < 2 {
		t.Fatalf("registrar had %d claims in flight, want 2..%d", m, regClaimMax)
	}
}

// A registrar claim takes its width and host slot only when free: with the
// write's width all in use it is dropped at once instead of queuing, and the
// planner's claim waits for a token and gets it when one frees.
func TestChunkedRegistrarShedsWhenNoWidth(t *testing.T) {
	cw := boundWriter(newBoundCatalog(0), "vc_shed")
	ls := cw.lanes()
	for range cap(ls.width) {
		ls.width <- struct{}{}
	}
	start := time.Now()
	if ok, _ := cw.startClaim(ls.reg, 10); ok {
		t.Fatal("the registrar got a claim with no width free")
	}
	if d := time.Since(start); d > 50*time.Millisecond {
		t.Fatalf("the registrar waited %s for width", d)
	}
	got := make(chan bool, 1)
	go func() {
		ok, _ := cw.startClaim(ls.plan, 10)
		got <- ok
	}()
	select {
	case <-got:
		t.Fatal("the planner's claim started with no width free")
	case <-time.After(30 * time.Millisecond):
	}
	<-ls.width
	select {
	case ok := <-got:
		if !ok {
			t.Fatal("the planner's claim was refused")
		}
		cw.endClaim(ls.plan)
	case <-time.After(2 * time.Second):
		t.Fatal("the planner's claim did not start when width freed")
	}
}

// Pack claims have a gate of their own: with every store request slot held by
// long uploads, a claim is not queued behind them.
func TestChunkedPackClaimsNotBehindPuts(t *testing.T) {
	st := NewMemStore()
	body := []byte("pack body")
	if err := st.PutPack(context.Background(), "org", Sum(body), body); err != nil {
		t.Fatal(err)
	}
	cw := newClaimWriter(context.Background(), st, nil)
	cw.w.Parallel = 1
	if _, err := writePuts.acquire(context.Background(), 1, cw.putWidth); err != nil {
		t.Fatal(err)
	}
	defer writePuts.release(1)
	done := make(chan error, 1)
	go func() { done <- cw.claimPack(Sum(body)) }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("a pack claim waited behind the store's upload slots")
	}
}

// handOff that is cut off by the write's context returns its error and fails
// the upload, instead of dropping the batch and telling the planner to go on.
func TestChunkedHandOffCancelFailsTheWrite(t *testing.T) {
	for _, where := range []string{"batchMem", "send"} {
		t.Run(where, func(t *testing.T) {
			var progressed atomic.Int64
			ctx, cancel := context.WithCancel(WithProgress(context.Background(), func() { progressed.Add(1) }))
			defer cancel()
			cw := newClaimWriter(ctx, NewMemStore(), nil)
			cw.batch, cw.batchBytes = []batchChunk{{idx: 0, raw: []byte("x")}}, 1
			cw.flushCh = make(chan flushItem) // nobody receives
			if where == "batchMem" {
				if _, err := batchMem.acquire(ctx, batchMemMax, func() int64 { return batchMemMax }); err != nil {
					t.Fatal(err)
				}
				defer batchMem.release(batchMemMax)
			}
			go func() { time.Sleep(30 * time.Millisecond); cancel() }()
			err := cw.handOff()
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("handOff returned %v, want context.Canceled", err)
			}
			if p := cw.upErr.Load(); p == nil || !errors.Is(*p, context.Canceled) {
				t.Fatalf("upErr %v: the upload was not failed", p)
			}
			if progressed.Load() == 0 {
				t.Fatal("handOff reported no progress")
			}
			batchMem.mu.Lock()
			used := batchMem.used
			batchMem.mu.Unlock()
			want := int64(0)
			if where == "batchMem" {
				want = batchMemMax
			}
			if used != want {
				t.Fatalf("batchMem holds %d, want %d: the batch's bytes leaked", used, want)
			}
		})
	}
}

// claimPacks reports progress as its claims return.
func TestChunkedClaimPacksReportProgress(t *testing.T) {
	var progressed atomic.Int64
	ctx := WithProgress(context.Background(), func() { progressed.Add(1) })
	st := NewMemStore()
	cw := newClaimWriter(ctx, st, nil)
	cw.claimPacks([]SHA{testPack(1), testPack(2), testPack(3)})
	if n := progressed.Load(); n < 3 {
		t.Fatalf("%d progress reports for 3 pack claims", n)
	}
}

// A batch queued behind the one being resolved is skipped once the write has
// failed (a plan error fails it before the flusher is stopped).
func TestChunkedFlusherSkipsQueuedBatchOnPlanError(t *testing.T) {
	cat := newBoundCatalog(150 * time.Millisecond)
	cw := boundWriter(cat, "vc_planerr")
	stop := cw.startFlusher()
	mk := func(salt byte) []batchChunk {
		var b []batchChunk
		for i, c := range chunkReq(4, salt) {
			b = append(b, batchChunk{idx: i, sha: c.Sha, raw: make([]byte, c.Raw)})
		}
		return b
	}
	cw.plan = &ChunkPlan{Chunks: make([]PlanChunk, 4)}
	for _, salt := range []byte{1, 2} {
		batch := mk(salt)
		cw.batch = batch
		for _, c := range batch {
			cw.batchBytes += len(c.raw)
		}
		if err := cw.handOff(); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(40 * time.Millisecond) // the first is in its claim
	cw.upFail(errors.New("read: i/o error"))
	stop()
	cat.mu.Lock()
	calls := cat.calls
	cat.mu.Unlock()
	if calls != 1 {
		t.Fatalf("%d claims: the queued batch was resolved on a failing write", calls)
	}
}

// A final poll gives a chunk no poll reached its PendingWait from the final
// poll, however long the plan took; one a poll watched keeps its clock.
func TestChunkedPendingGraceForUnpolledChunks(t *testing.T) {
	cat := newMemCatalog()
	cw := boundWriter(cat, "vc_grace")
	cw.w.PendingWait = time.Minute
	raws := [][]byte{[]byte("unpolled chunk"), []byte("polled chunk")}
	for _, r := range raws {
		if _, err := cat.Claim(context.Background(), "org", "vol", "vc_other", []CatalogChunk{{Sha: Sum(r), Raw: uint32(len(r))}}, nil); err != nil {
			t.Fatal(err)
		}
	}
	img := make([]byte, 128)
	cw.plan = &ChunkPlan{}
	old := time.Now().Add(-10 * time.Minute)
	for i, r := range raws {
		copy(img[i*64:], r)
		cw.plan.Chunks = append(cw.plan.Chunks, PlanChunk{Sha: Sum(r), Raw: uint32(len(r)), Src: []Extent{{ImageOff: uint64(i * 64), Len: uint64(len(r))}}})
		cw.pending = append(cw.pending, pendingChunk{idx: i, sha: Sum(r), raw: uint32(len(r)), since: old, polled: i == 1})
	}
	cw.w.Plan.Read = func(off int64, p []byte) error { copy(p, img[off:]); return nil }
	if err := cw.pollPending(true); err != nil {
		t.Fatal(err)
	}
	if cw.expired != 1 || len(cw.pending) != 1 || cw.pending[0].idx != 0 {
		t.Fatalf("expired %d, pending %v: the unpolled chunk lost its grace, or the polled one kept it", cw.expired, cw.pending)
	}
}

// A chunk the catalog calls stored but the write cannot use leaves the polls
// while planning (it is stored again by the final poll) and stops taking poll
// slots.
func TestChunkedUnusableStoredChunkLeavesRotation(t *testing.T) {
	cat := newMemCatalog()
	cw := boundWriter(cat, "vc_unusable")
	r := []byte("stored somewhere unusable")
	// Stored in a pack the store does not have: its claim answers ErrNotFound.
	pb := NewPackBuilder()
	pb.Add(Sum(r), r)
	_, _, refs := pb.Finish()
	if _, err := cat.Claim(context.Background(), "org", "vol", "vc_other", []CatalogChunk{{Sum(r), uint32(len(r))}}, nil); err != nil {
		t.Fatal(err)
	}
	if err := cat.Stored(context.Background(), "org", "vol", "vc_other", refs); err != nil {
		t.Fatal(err)
	}
	cw.pending = []pendingChunk{{idx: 0, sha: Sum(r), raw: uint32(len(r)), since: time.Now()}}
	if err := cw.pollPending(false); err != nil {
		t.Fatal(err)
	}
	if len(cw.pending) != 1 || !cw.pending[0].unusable {
		t.Fatalf("pending %v", cw.pending)
	}
	calls := cat.claims
	cw.lastPoll = time.Time{}
	if err := cw.pollPending(false); err != nil {
		t.Fatal(err)
	}
	if cat.claims != calls {
		t.Fatal("an unusable chunk was polled again while planning")
	}
}

// Once the planning is over the registrar's cap is lifted: the commit waits
// on what it has queued, so it gets the write's whole width.
func TestChunkedRegistrarUncappedAtStop(t *testing.T) {
	cat := newBoundCatalog(20 * time.Millisecond)
	cw := boundWriter(cat, "vc_regstop")
	for i := range 4 {
		var batch []batchChunk
		for _, c := range chunkReq(8*catalogClaimMax, byte(40+i)) {
			batch = append(batch, batchChunk{sha: c.Sha, raw: make([]byte, c.Raw)})
		}
		cw.register(batch)
	}
	cw.stopRegister()
	if m := cat.maxByUp["vc_regstop"]; m <= regClaimMax {
		t.Fatalf("%d claims in flight at most: the registrar stayed capped at %d after the planning", m, regClaimMax)
	}
}
