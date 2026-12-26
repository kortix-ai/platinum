package volimg

import (
	"context"
	"testing"
	"time"
)

// A write says how long it waited for its last packs and wrote recipes, and
// splits each kind of PUT into its wait for the writers' gates and the
// store's call.
func TestChunkedPutTimes(t *testing.T) {
	f := newRetryFixture(48<<20, 6)
	st := newWidthStore(64)
	st.packDelay, st.recipeDelay = 40*time.Millisecond, 5*time.Millisecond
	res, err := WriteChunked(context.Background(), ChunkedWrite{Org: "org", VolumeID: "vol", Upload: "vc_times", Store: st, Shas: f.shas,
		Parallel: 1, // one PUT at a time: the packs queue at their gate
		Plan: ChunkPlanIn{Blocks: f.blocks, Files: f.files,
			Read:  func(off int64, p []byte) error { copy(p, f.img[off:]); return nil },
			Dirty: func(int64) bool { return true }}})
	if err != nil {
		t.Fatal(err)
	}
	f.check(t, st.MemStore)
	if res.PackPuts.Calls != int64(res.Packs) || res.RecipePuts.Calls != int64(res.Recipes) || res.Packs < 3 {
		t.Fatalf("%d pack and %d recipe PUTs timed, want %d and %d", res.PackPuts.Calls, res.RecipePuts.Calls, res.Packs, res.Recipes)
	}
	if least := time.Duration(res.Packs) * st.packDelay; res.PackPuts.Store < least {
		t.Fatalf("packs %s in the store, want at least %s", res.PackPuts.Store, least)
	}
	if least := time.Duration(res.Recipes) * st.recipeDelay; res.RecipePuts.Store < least || res.RecipeDur < least {
		t.Fatalf("recipes %s in the store, %s in all, want at least %s", res.RecipePuts.Store, res.RecipeDur, least)
	}
	if res.PackPuts.Gate <= 0 || res.PackDrain <= 0 {
		t.Fatalf("packs one at a time: gate %s, drain %s", res.PackPuts.Gate, res.PackDrain)
	}
	if sum := res.PlanDur + res.TailFlush + res.PackDrain + res.WaitDur + res.RecipeDur; sum > res.TotalDur {
		t.Fatalf("phases %s exceed the write's %s", sum, res.TotalDur)
	}
	t.Logf("plan=%s tail=%s drain=%s wait=%s recipes=%s total=%s packs=%+v recipePuts=%+v",
		res.PlanDur, res.TailFlush, res.PackDrain, res.WaitDur, res.RecipeDur, res.TotalDur, res.PackPuts, res.RecipePuts)
}

// A PUT's wait for one of the store's slots is told apart inside its call.
func TestPutTimesSlotWait(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	st := newFakeStoreOnly(t)
	st.sem = newFairSem(1)
	if err := st.acquire(ctx); err != nil {
		t.Fatal(err)
	}
	cw := &chunkWriter{w: &ChunkedWrite{Store: st}, ctx: ctx}
	var c putClock
	body := []byte("a pack")
	done := make(chan error, 1)
	go func() {
		done <- cw.put(ctx, &c, func(ctx context.Context) error { return st.PutPack(ctx, "org", Sum(body), body) })
	}()
	// The slot is held until the PUT is queued for it, then for held more.
	queued := func() bool {
		st.sem.mu.Lock()
		defer st.sem.mu.Unlock()
		return len(st.sem.ring) > 0
	}
	for !queued() {
		select {
		case err := <-done:
			t.Fatalf("the PUT ended without waiting for the slot: %v", err)
		case <-ctx.Done():
			t.Fatal("the PUT never queued for the slot")
		case <-time.After(time.Millisecond):
		}
	}
	const held = 20 * time.Millisecond
	time.Sleep(held)
	st.release(ctx)
	if err := <-done; err != nil { // ctx bounds the PUT
		t.Fatal(err)
	}
	if got := c.times(); got.Calls != 1 || got.Slot < held || got.Store < got.Slot {
		t.Fatalf("a PUT that waited %s for a slot: %+v", held, got)
	}
}
