package volimg

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// slowClaimStore answers each pack claim after delay with err (nil: the
// MemStore's answer), and counts them.
type slowClaimStore struct {
	*MemStore
	delay  time.Duration
	err    error
	claims atomic.Int64
}

func (s *slowClaimStore) ClaimPack(ctx context.Context, org string, sha SHA) error {
	s.claims.Add(1)
	select {
	case <-time.After(s.delay):
	case <-ctx.Done():
		return ctx.Err()
	}
	if s.err != nil {
		return s.err
	}
	return s.MemStore.ClaimPack(ctx, org, sha)
}

func newClaimWriter(ctx context.Context, st ChunkWriteStore, prefetch []SHA) *chunkWriter {
	w := &ChunkedWrite{Org: "org", Store: st, Prefetch: prefetch, Logf: func(string, ...any) {}}
	return &chunkWriter{w: w, ctx: ctx, gone: map[SHA]bool{}, claimed: map[SHA]*packClaim{}}
}

func testPack(i int) SHA { return Sum([]byte{byte(i), byte(i >> 8), 'p'}) }

// Concurrent claims of one pack ask the store once, and all get its answer.
func TestClaimPackSingleflight(t *testing.T) {
	for _, c := range []struct {
		name string
		err  error
	}{{"ok", nil}, {"5xx", errors.New("503")}, {"gone", ErrNotFound}} {
		t.Run(c.name, func(t *testing.T) {
			ms := NewMemStore()
			p := testPack(1)
			if c.err == nil {
				if err := ms.PutPack(context.Background(), "org", Sum([]byte("body")), []byte("body")); err != nil {
					t.Fatal(err)
				}
				p = Sum([]byte("body"))
			}
			st := &slowClaimStore{MemStore: ms, delay: 20 * time.Millisecond, err: c.err}
			cw := newClaimWriter(context.Background(), st, nil)
			var wg sync.WaitGroup
			errs := make([]error, 32)
			for i := range errs {
				wg.Add(1)
				go func() { defer wg.Done(); errs[i] = cw.claimPack(p) }()
			}
			wg.Wait()
			if n := st.claims.Load(); n != 1 {
				t.Fatalf("%d store claims for one pack", n)
			}
			for _, err := range errs {
				if !errors.Is(err, c.err) && err != c.err {
					t.Fatalf("a caller got %v, want %v", err, c.err)
				}
			}
			if cw.gone[p] != errors.Is(c.err, ErrNotFound) {
				t.Fatalf("gone = %v for %v", cw.gone[p], c.err)
			}
		})
	}
}

// The prefetch claims a restarted retry's packs prefetchWidth at a time,
// each claim progress; the planner's claims then wait on them or are free.
func TestPrefetchClaims(t *testing.T) {
	const n = 300
	ms := NewMemStore()
	var packs []SHA
	for i := range n {
		body := []byte{byte(i), byte(i >> 8), 'b'}
		if err := ms.PutPack(context.Background(), "org", Sum(body), body); err != nil {
			t.Fatal(err)
		}
		packs = append(packs, Sum(body))
	}
	t.Run("parallel", func(t *testing.T) {
		st := &slowClaimStore{MemStore: ms, delay: 15 * time.Millisecond}
		var progress atomic.Int64
		ctx := WithProgress(context.Background(), func() { progress.Add(1) })
		cw := newClaimWriter(ctx, st, packs)
		t0 := time.Now()
		stop := cw.prefetch()
		for _, p := range packs {
			if err := cw.claimPack(p); err != nil {
				t.Fatal(err)
			}
		}
		stop()
		took := time.Since(t0)
		if serial := n * 15 * time.Millisecond; took > serial/4 {
			t.Fatalf("claims took %s, serial would be %s", took, serial)
		}
		if c := st.claims.Load(); c != n {
			t.Fatalf("%d store claims for %d packs", c, n)
		}
		if p := progress.Load(); p < n {
			t.Fatalf("%d progress reports for %d claims", p, n)
		}
	})
	t.Run("cancel", func(t *testing.T) {
		before := runtime.NumGoroutine()
		st := &slowClaimStore{MemStore: ms, delay: time.Hour}
		ctx, cancel := context.WithCancel(context.Background())
		cw := newClaimWriter(ctx, st, packs)
		stop := cw.prefetch()
		time.Sleep(20 * time.Millisecond)
		cancel()
		done := make(chan struct{})
		go func() { stop(); close(done) }()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("the prefetch did not stop with its write")
		}
		for i := 0; runtime.NumGoroutine() > before && i < 100; i++ {
			time.Sleep(10 * time.Millisecond)
		}
		if g := runtime.NumGoroutine(); g > before {
			t.Fatalf("%d goroutines left, %d before", g, before)
		}
	})
	t.Run("breaker", func(t *testing.T) {
		st := &slowClaimStore{MemStore: ms, delay: time.Millisecond, err: errors.New("503 slow down")}
		cw := newClaimWriter(context.Background(), st, packs)
		stop := cw.prefetch()
		time.Sleep(100 * time.Millisecond)
		stop()
		if c := st.claims.Load(); c > prefetchWidth+claimFailMax {
			t.Fatalf("the prefetch made %d claims into a failing store", c)
		}
		// What it did not claim, the plan claims as it reaches it, and a
		// failed claim stores the chunks again.
		for _, p := range packs {
			if err := cw.claimPack(p); err == nil {
				t.Fatal("a failing store's claim succeeded")
			}
		}
	})
}

// failPutStore fails every other pack PUT.
type failPutStore struct {
	*MemStore
	n      atomic.Int64
	mu     sync.Mutex
	failed map[SHA]bool
}

func (s *failPutStore) PutPack(ctx context.Context, org string, sha SHA, body []byte) error {
	if s.n.Add(1)%2 == 0 {
		s.mu.Lock()
		s.failed[sha] = true
		s.mu.Unlock()
		return errors.New("put failed")
	}
	return s.MemStore.PutPack(ctx, org, sha, body)
}

// OnStored hears only of packs whose PUT returned, and takes the place of
// ChunkedResult.Stored.
func TestOnStoredOnlyAfterPut(t *testing.T) {
	f := newRetryFixture(40<<20, 3)
	st := &failPutStore{MemStore: NewMemStore(), failed: map[SHA]bool{}}
	var mu sync.Mutex
	heard := map[SHA]bool{}
	w := ChunkedWrite{Org: "org", VolumeID: "vol", Upload: "vc_on", Store: st, Shas: f.shas, Parallel: 1,
		Plan: ChunkPlanIn{Blocks: f.blocks, Files: f.files,
			Read:  func(off int64, p []byte) error { copy(p, f.img[off:]); return nil },
			Dirty: func(int64) bool { return true }},
		OnStored: func(refs []ChunkRef) error {
			mu.Lock()
			defer mu.Unlock()
			for _, r := range refs {
				heard[r.Pack] = true
			}
			return nil
		}}
	res, err := WriteChunked(context.Background(), w)
	if err == nil {
		t.Fatal("a write whose PUTs failed succeeded")
	}
	if len(res.Stored) != 0 {
		t.Fatal("Stored filled beside OnStored")
	}
	if len(heard) == 0 {
		t.Fatal("OnStored heard of no pack")
	}
	for p := range heard {
		if st.failed[p] {
			t.Fatalf("OnStored named pack %s, whose PUT failed", p)
		}
		if _, err := st.getObj(KindPacks, "org", p.String()); err != nil {
			t.Fatalf("OnStored named pack %s, not stored", p)
		}
	}
}

// A retry in a new process reuses what an earlier one stored only through
// its own store's claims: an old pack is refreshed, one in trash restored,
// and the chunks of one that is gone are stored again.
func TestKnownReuseThroughAFreshStore(t *testing.T) {
	ctx := context.Background()
	st, fake := newFakeStore(t)
	f := newRetryFixture(40<<20, 4)
	var mu sync.Mutex
	known := map[SHA]ChunkRef{}
	packs := map[SHA]int{}
	var order []SHA
	w := ChunkedWrite{Org: "org", VolumeID: "vol", Upload: "vc_fresh", Store: st, Shas: f.shas, Parallel: 2,
		Plan: ChunkPlanIn{Blocks: f.blocks, Files: f.files,
			Read:  func(off int64, p []byte) error { copy(p, f.img[off:]); return nil },
			Dirty: func(int64) bool { return true }},
		OnStored: func(refs []ChunkRef) error {
			mu.Lock()
			defer mu.Unlock()
			for _, r := range refs {
				known[r.Sha] = r
				if packs[r.Pack] == 0 {
					order = append(order, r.Pack)
				}
				packs[r.Pack]++
			}
			return nil
		}}
	cold, err := WriteChunked(ctx, w)
	if err != nil {
		t.Fatal(err)
	}
	if len(order) < 3 {
		t.Fatalf("only %d packs", len(order))
	}
	old, trashed, gone := order[0], order[1], order[2]
	key := func(p SHA) string { return "vol/" + ObjectKey("org", KindPacks, p.String()) }
	fake.mu.Lock()
	fake.mod[key(old)] = time.Now().Add(-30 * time.Hour)
	fake.objs["vol/"+TrashKey("org", KindPacks, trashed.String())] = fake.objs[key(trashed)]
	delete(fake.objs, key(trashed))
	delete(fake.objs, key(gone))
	fake.mu.Unlock()
	copies := fake.copies.Load()

	st2 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 4})
	w.Store, w.OnStored, w.Prefetch = st2, nil, order
	w.Known = func(s SHA) (ChunkRef, bool) { r, ok := known[s]; return r, ok }
	res, err := WriteChunked(ctx, w)
	if err != nil {
		t.Fatal(err)
	}
	if res.NewChunks != packs[gone] {
		t.Fatalf("the retry stored %d chunks, want the %d of the gone pack", res.NewChunks, packs[gone])
	}
	if res.DedupChunks < cold.NewChunks-packs[gone] {
		t.Fatalf("the retry reused %d chunks, want %d", res.DedupChunks, cold.NewChunks-packs[gone])
	}
	if c := fake.copies.Load() - copies; c < 2 {
		t.Fatalf("%d copies: the old pack was not refreshed or the trashed one not restored", c)
	}
	fake.mu.Lock()
	_, restored := fake.objs[key(trashed)]
	fresh := time.Since(fake.mod[key(old)]) < time.Hour
	fake.mu.Unlock()
	if !restored || !fresh {
		t.Fatalf("restored=%v refreshed=%v", restored, fresh)
	}
	for _, b := range f.blocks {
		got, err := assembleBlock(ctx, st2, "org", f.shas[b].String())
		if err != nil || string(got) != string(f.img[b*BlockSize:(b+1)*BlockSize]) {
			t.Fatalf("block %d does not read back: %v", b, err)
		}
	}
}

// TestHistoricalClaimAccounting holds two retry planners while their historical
// pack claims complete, then checks both admission and release.
func TestHistoricalClaimAccounting(t *testing.T) {
	for _, missing := range []bool{false, true} {
		t.Run(fmt.Sprintf("missing=%t", missing), func(t *testing.T) {
			const n = 20000
			before := HeldNow()
			ctx1, release1 := WithWalkHold(context.Background())
			ctx2, release2 := WithWalkHold(context.Background())
			defer release1()
			defer release2()
			st := &alwaysClaimStore{MemStore: NewMemStore(), missing: missing}
			unblock := make(chan struct{})
			started := make(chan struct{}, 2)
			var wg sync.WaitGroup
			for k, ctx := range []context.Context{ctx1, ctx2} {
				f := newRetryFixture(1<<20, 4)
				packs := make([]SHA, n)
				for i := range packs {
					packs[i] = testPack(i)
					packs[i][31] = byte(k + 1)
				}
				w := ChunkedWrite{Org: "org", VolumeID: "vol", Upload: "vc_test", Store: st, Shas: f.shas, Prefetch: packs,
					Plan: ChunkPlanIn{Blocks: f.blocks, Files: f.files, Dirty: func(int64) bool { return true }, Read: func(off int64, p []byte) error { started <- struct{}{}; <-unblock; return context.Canceled }}}
				wg.Add(1)
				go func() { defer wg.Done(); _, _ = WriteChunked(ctx, w) }()
			}
			<-started
			<-started
			deadline := time.Now().Add(10 * time.Second)
			for st.claims.Load() < 2*n && time.Now().Before(deadline) {
				time.Sleep(time.Millisecond)
			}
			count := st.claims.Load()
			charged := HeldNow() - before
			t.Logf("prefetched_claims=%d admitted_bytes=%d", count, charged)
			close(unblock)
			wg.Wait()
			release1()
			release2()
			if count != 2*n {
				t.Fatalf("prefetch claims %d want %d", count, 2*n)
			}
			if charged < int64(2*n)*512 {
				t.Fatalf("prefetch claim memory not charged: %d", charged)
			}
			if held := HeldNow() - before; held != 0 {
				t.Fatalf("held after workers: %d", held)
			}

		})
	}
}

type alwaysClaimStore struct {
	*MemStore
	claims  atomic.Int64
	missing bool
}

func (s *alwaysClaimStore) ClaimPack(context.Context, string, SHA) error {
	s.claims.Add(1)
	if s.missing {
		return ErrNotFound
	}
	return nil
}

func TestHistoricalPrefetchAdmissionFallback(t *testing.T) {
	old := walkPool.Load()
	walkPool.Store(1 << 20)
	defer walkPool.Store(old)
	before := HeldNow()
	other, releaseOther := WithWalkHold(context.Background())
	defer releaseOther()
	KeepHeld(other, 900<<10)
	ctx, release := WithWalkHold(context.Background())
	defer release()
	st := &alwaysClaimStore{MemStore: NewMemStore()}
	f := newRetryFixture(1<<20, 4)
	packs := make([]SHA, 10000)
	for i := range packs {
		packs[i] = testPack(i)
	}
	w := ChunkedWrite{Org: "org", VolumeID: "vol", Upload: "vc_test", Store: st, Shas: f.shas, Prefetch: packs,
		Plan: ChunkPlanIn{Blocks: f.blocks, Files: f.files, Dirty: func(int64) bool { return true }, Read: func(off int64, p []byte) error { copy(p, f.img[off:]); return nil }}}
	if _, err := WriteChunked(ctx, w); err != nil {
		t.Fatalf("fallback write: %v", err)
	}
	if st.claims.Load() != 0 {
		t.Fatalf("refused prefetch issued %d claims", st.claims.Load())
	}
	release()
	releaseOther()
	if got := HeldNow() - before; got != 0 {
		t.Fatalf("holds leaked %d", got)
	}
}

// Cancellation while a prefetch claim is in flight joins it and releases its
// accounting before the caller releases the commit hold.
func TestHistoricalPrefetchCancellationReleases(t *testing.T) {
	before := HeldNow()
	base, cancel := context.WithCancel(context.Background())
	ctx, release := WithWalkHold(base)
	defer release()
	st := &slowClaimStore{MemStore: NewMemStore(), delay: time.Hour}
	f := newRetryFixture(1<<20, 4)
	packs := make([]SHA, 10000)
	for i := range packs {
		packs[i] = testPack(i)
	}
	reading := make(chan struct{}, 1)
	done := make(chan error, 1)
	w := ChunkedWrite{Org: "org", VolumeID: "vol", Upload: "vc_test", Store: st, Shas: f.shas, Prefetch: packs,
		Plan: ChunkPlanIn{Blocks: f.blocks, Files: f.files, Dirty: func(int64) bool { return true }, Read: func(off int64, p []byte) error { reading <- struct{}{}; <-ctx.Done(); return ctx.Err() }}}
	go func() { _, err := WriteChunked(ctx, w); done <- err }()
	<-reading
	deadline := time.Now().Add(5 * time.Second)
	for st.claims.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if st.claims.Load() == 0 {
		cancel()
		<-done
		t.Fatal("no prefetch entered")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("workers did not join on cancellation")
	}
	if held := HeldNow() - before; held >= int64(len(packs))*512 {
		t.Fatalf("prefetch charge retained after writer returned: %d", held)
	}
	release()
	if held := HeldNow() - before; held != 0 {
		t.Fatalf("held after cancellation: %d", held)
	}
}

// cancelAfterClaimStore cancels the write's context the moment a claim
// succeeds: the interleaving where the planner, woken by that claim, stops the
// prefetch before its worker reports the claim.
type cancelAfterClaimStore struct {
	*MemStore
	cancel func()
	done   chan struct{}
}

func (s *cancelAfterClaimStore) ClaimPack(ctx context.Context, org string, sha SHA) error {
	err := s.MemStore.ClaimPack(ctx, org, sha)
	s.cancel()
	close(s.done)
	return err
}

// A claim that completes as the prefetch is stopped still counts as progress.
func TestPrefetchClaimThatCompletesAsItStopsIsProgress(t *testing.T) {
	ms := NewMemStore()
	body := []byte{'r', 'a', 'c', 'e'}
	if err := ms.PutPack(context.Background(), "org", Sum(body), body); err != nil {
		t.Fatal(err)
	}
	var progress atomic.Int64
	ctx, cancel := context.WithCancel(WithProgress(context.Background(), func() { progress.Add(1) }))
	defer cancel()
	st := &cancelAfterClaimStore{MemStore: ms, cancel: cancel, done: make(chan struct{})}
	cw := newClaimWriter(ctx, st, []SHA{Sum(body)})
	stop := cw.prefetch()
	<-st.done
	stop()
	if p := progress.Load(); p != 1 {
		t.Fatalf("%d progress reports for 1 completed claim", p)
	}
}
