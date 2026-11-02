package volimg

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// A commit's hold keeps what its index build hands back after the build's
// walk is given back, and the host's other large commits wait for it: their
// walks and their chunk writes fail busy (and are retried) instead of
// running beside it. A scope's release gives back only its own charges.
func TestCommitHoldKeepsWhatItsBuildKeeps(t *testing.T) {
	t.Cleanup(func() { SetMaxWalkBytes(0); SetWalkSpare(nil) })
	const pool = 4 * smallWalkBytes
	SetMaxWalkBytes(pool)
	fill := func(b *PathBudget, bytes int64) error {
		for n := int64(0); n < bytes; n += walkCost(100) {
			if err := b.Charge(100); err != nil {
				return err
			}
		}
		return nil
	}

	commit1, release1 := WithWalkHold(context.Background())
	build1, releaseBuild1 := WithWalkHold(commit1)
	if err := fill(newPathBudget(build1), 3*smallWalkBytes); err != nil {
		t.Fatalf("first commit's walk: %v", err)
	}
	KeepHeld(commit1, 2*smallWalkBytes)
	releaseBuild1()
	if got := HeldNow(); got != 2*smallWalkBytes {
		t.Fatalf("after the build: host holds %d, want what the commit kept (%d)", got, 2*smallWalkBytes)
	}

	// A second commit's walk does not fit beside what the first keeps.
	commit2, release2 := WithWalkHold(context.Background())
	build2, releaseBuild2 := WithWalkHold(commit2)
	err := fill(newPathBudget(build2), 3*smallWalkBytes)
	if !errors.Is(err, ErrWalkBusy) {
		t.Fatalf("second commit's walk beside the first: %v", err)
	}
	releaseBuild2()

	// Nor does its chunk write, which is refused before it reads anything.
	f := newRetryFixture(3*BlockSize, 7)
	KeepHeld(commit2, 2*smallWalkBytes+1)
	st := NewMemStore()
	if _, err := f.write(commit2, st, nil, nil, nil); !errors.Is(err, ErrWalkBusy) {
		t.Fatalf("second commit's chunk write beside the first: %v", err)
	}
	if n := len(st.objs); n != 0 {
		t.Fatalf("a refused chunk write stored %d objects", n)
	}

	// Once the first commit is done, the second's write goes ahead.
	release1()
	release1()
	before := HeldNow()
	if _, err := f.write(commit2, st, nil, nil, nil); err != nil {
		t.Fatalf("after the first commit: %v", err)
	}
	f.check(t, st)
	if HeldNow() <= before {
		t.Fatal("the write's plan is not held for the rest of the commit")
	}
	release2()
	if n := HeldNow(); n != 0 {
		t.Fatalf("held after every release: %d", n)
	}
}

// A small commit is never held up, however full the pool is: its hold
// stays under smallWalkBytes, its scopes' charges included.
func TestSmallCommitIsNotHeldUp(t *testing.T) {
	t.Cleanup(func() { SetMaxWalkBytes(0) })
	SetMaxWalkBytes(4 * smallWalkBytes)
	big, releaseBig := WithWalkHold(context.Background())
	defer releaseBig()
	KeepHeld(big, 8*smallWalkBytes)
	small, releaseSmall := WithWalkHold(context.Background())
	defer releaseSmall()
	build, releaseBuild := WithWalkHold(small)
	b := newPathBudget(build)
	for i := 0; i < 1000; i++ {
		if err := b.Charge(100); err != nil {
			t.Fatalf("path %d of a small commit: %v", i, err)
		}
	}
	releaseBuild()
	KeepHeld(small, smallWalkBytes-2*walkCost(100))
	build, releaseBuild = WithWalkHold(small)
	defer releaseBuild()
	b = newPathBudget(build)
	var err error
	for i := 0; i < 4 && err == nil; i++ {
		err = b.Charge(100)
	}
	if !errors.Is(err, ErrWalkBusy) {
		t.Fatalf("a commit past smallWalkBytes, its kept bytes counted: %v", err)
	}
}

// A delta charges the candidates it loads before it loads them: a commit
// of many new files under a pool the host's other commits hold waits
// (ErrWalkBusy) rather than load every candidate inode first.
func TestDeltaChargesCandidatesFirst(t *testing.T) {
	r := newDeltaRig(t)
	r.commit("fill", func(fs *Volfs) { populate(r, fs) })
	t.Cleanup(func() { SetMaxWalkBytes(0) })
	SetMaxWalkBytes(4 * smallWalkBytes)
	other, releaseOther := WithWalkHold(context.Background())
	defer releaseOther()
	KeepHeld(other, 4*smallWalkBytes)
	ctx, release := WithWalkHold(context.Background())
	defer release()
	KeepHeld(ctx, smallWalkBytes) // this commit already holds its share
	r.ctx = ctx
	r.deltaErr = ErrWalkBusy
	r.commit("many new files", func(fs *Volfs) {
		for i := 0; i < 64; i++ {
			mkfile(r, fs, fmt.Sprintf("b/new-%03d", i))
		}
	})
	if h := holdOf(ctx); h.used.Load() <= smallWalkBytes {
		t.Fatalf("the candidates were never charged: the commit holds %d", h.used.Load())
	}
}

// fillHold charges b bytes of 100-byte paths to a walk under ctx.
func fillHold(ctx context.Context, bytes int64) error {
	b := newPathBudget(ctx)
	for n := int64(0); n < bytes; n += walkCost(100) {
		if err := b.Charge(100); err != nil {
			return err
		}
	}
	return nil
}

// Large commits that charge in step past the pool do not all fail: the
// youngest gives way, the older ones wait for it and go on. Both failed,
// and retried together again, for as long as they kept in step. A large
// commit admitted earlier (a push uploading its plan) does not change that.
func TestYoungerLargeCommitGivesWay(t *testing.T) {
	t.Cleanup(func() { SetMaxWalkBytes(0) })
	const pool = 8 * smallWalkBytes
	SetMaxWalkBytes(pool)
	push, releasePush := WithWalkHold(context.Background())
	defer releasePush()
	KeepHeld(push, 2*smallWalkBytes)
	refused := 0
	for round := 0; round < 5; round++ {
		a, releaseA := WithWalkHold(context.Background())
		b, releaseB := WithWalkHold(context.Background())
		var errA, errB error
		var wg sync.WaitGroup
		wg.Add(2)
		// Each commit ends (and gives its hold back) when its walk does.
		go func() { defer wg.Done(); defer releaseA(); errA = fillHold(a, 4*smallWalkBytes) }()
		go func() { defer wg.Done(); defer releaseB(); errB = fillHold(b, 4*smallWalkBytes) }()
		wg.Wait()
		if errA != nil || errB != nil && !errors.Is(errB, ErrWalkBusy) {
			t.Fatalf("round %d: older %v, younger %v", round, errA, errB)
		}
		if errB != nil {
			refused++
		}
	}
	if refused == 0 {
		t.Fatal("the pool was never full")
	}
	releasePush()
	if n := HeldNow(); n != 0 {
		t.Fatalf("held after every release: %d", n)
	}
}

// A commit admitted earlier (its chunk plan, charged once) is not overrun
// by an older commit's walk: the older one waits for it to end rather than
// pass the pool, and goes on once it has.
func TestOlderWalkWaitsForAnAdmittedWrite(t *testing.T) {
	t.Cleanup(func() { SetMaxWalkBytes(0) })
	const pool = 8 * smallWalkBytes
	SetMaxWalkBytes(pool)
	a, releaseA := WithWalkHold(context.Background())
	defer releaseA()
	b, releaseB := WithWalkHold(context.Background())
	if err := fillHold(a, smallWalkBytes+walkCost(100)); err != nil {
		t.Fatal(err)
	}
	if err := ChargeHeld(b, pool-HeldNow()-1); err != nil {
		t.Fatalf("the younger commit's plan: %v", err)
	}
	var peak atomic.Int64
	done := make(chan error, 1)
	go func() {
		bud := newPathBudget(a)
		for n := int64(0); n < 4*smallWalkBytes; n += walkCost(100) {
			if err := bud.Charge(100); err != nil {
				done <- err
				return
			}
			if h := HeldNow(); h > peak.Load() {
				peak.Store(h)
			}
		}
		done <- nil
	}()
	select {
	case err := <-done:
		t.Fatalf("the older walk ended beside the admitted write: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	if p := peak.Load(); p > pool {
		t.Fatalf("the older walk passed the pool: %d of %d", p, pool)
	}
	releaseB()
	if err := <-done; err != nil {
		t.Fatalf("once the write ended: %v", err)
	}
}

// One commit larger than the pool on its own (a push of hundreds of GiB) is
// neither refused nor too large: it waits for the other large commits and
// runs alone.
func TestCommitOverThePoolRunsAlone(t *testing.T) {
	t.Cleanup(func() { SetMaxWalkBytes(0) })
	const pool = 4 * smallWalkBytes
	SetMaxWalkBytes(pool)
	other, releaseOther := WithWalkHold(context.Background())
	KeepHeld(other, 2*smallWalkBytes)
	big, releaseBig, err := WithCommitHold(context.Background(), time.Now().Add(-time.Hour), 0, 0, false)
	if err != nil {
		t.Fatal(err)
	}
	defer releaseBig()
	done := make(chan error, 1)
	go func() { done <- ChargeHeld(big, 2*pool) }()
	select {
	case err := <-done:
		t.Fatalf("beside another large commit: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	releaseOther()
	if err := <-done; err != nil {
		t.Fatalf("alone: %v", err)
	}
	// A younger large commit gives way to it.
	young, releaseYoung := WithWalkHold(context.Background())
	defer releaseYoung()
	if err := fillHold(young, 2*smallWalkBytes); !errors.Is(err, ErrWalkBusy) {
		t.Fatalf("a younger commit beside it: %v", err)
	}
}

// A released hold counts nothing more: a chunk write still running after its
// commit ended (a recovered panic) neither leaks charges into the pool nor
// keeps a place in it.
func TestReleasedHoldCountsNothing(t *testing.T) {
	t.Cleanup(func() { SetMaxWalkBytes(0) })
	SetMaxWalkBytes(4 * smallWalkBytes)
	ctx, release := WithWalkHold(context.Background())
	scope, releaseScope := WithWalkHold(ctx)
	if err := ChargeHeld(scope, 2*smallWalkBytes); err != nil {
		t.Fatal(err)
	}
	release()
	if err := ChargeHeld(ctx, 8*smallWalkBytes); err != nil {
		t.Fatalf("a charge to a released hold: %v", err)
	}
	KeepHeld(ctx, smallWalkBytes)
	KeepPlan(scope, 1000)
	releaseScope()
	if n := HeldNow(); n != 0 {
		t.Fatalf("held after the release: %d", n)
	}
	holds.Lock()
	n := len(holds.live)
	holds.Unlock()
	if n != 0 {
		t.Fatalf("%d holds still live", n)
	}
}

// A retried commit that needed more than the pool can spare beside an
// older large commit is refused when its try starts, before it reads
// anything; the oldest is not. A format 2 commit charges its blocks' plan
// up front, and the chunk write takes that charge rather than charge again.
func TestCommitHoldAdmitsUpFront(t *testing.T) {
	t.Cleanup(func() { SetMaxWalkBytes(0) })
	const pool = 8 * smallWalkBytes
	SetMaxWalkBytes(pool)
	old, releaseOld, err := WithCommitHold(context.Background(), time.Now().Add(-time.Hour), 0, 0, false)
	if err != nil {
		t.Fatal(err)
	}
	KeepHeld(old, 5*smallWalkBytes)
	if _, _, err := WithCommitHold(context.Background(), time.Now(), 4*smallWalkBytes, 0, false); !errors.Is(err, ErrWalkBusy) {
		t.Fatalf("a younger retry that cannot fit: %v", err)
	}
	if n := HeldNow(); n != 5*smallWalkBytes {
		t.Fatalf("the refused try still holds: %d", n-5*smallWalkBytes)
	}
	older, releaseOlder, err := WithCommitHold(context.Background(), time.Now().Add(-2*time.Hour), 4*smallWalkBytes, 0, false)
	if err != nil {
		t.Fatalf("an older retry: %v", err)
	}
	if peak := releaseOlder(); peak != 0 {
		t.Fatalf("an empty hold's peak: %d", peak)
	}
	releaseOld()

	const blocks = 3
	ctx, release, err := WithCommitHold(context.Background(), time.Now(), 0, blocks, false)
	if err != nil {
		t.Fatal(err)
	}
	ahead := blocks * chunksPerBlock * plannedChunkBytes
	if n := HeldNow(); n != ahead {
		t.Fatalf("charged ahead: %d, want %d", n, ahead)
	}
	f := newRetryFixture(blocks*BlockSize, 7)
	st := NewMemStore()
	if _, err := f.write(ctx, st, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	f.check(t, st)
	if n := HeldNow(); n <= 0 || n > ahead {
		t.Fatalf("after the write: %d held, charged ahead %d", n, ahead)
	}
	if peak := release(); peak < ahead {
		t.Fatalf("peak %d under what was charged ahead (%d)", peak, ahead)
	}
	if n := HeldNow(); n != 0 {
		t.Fatalf("held after release: %d", n)
	}
	_ = older
}

// Many small commits at once are refused past the pool once together they
// hold a quarter of it; one alone never is.
func TestSmallCommitsShareAnAllowance(t *testing.T) {
	t.Cleanup(func() { SetMaxWalkBytes(0) })
	const pool = 4 * smallWalkBytes
	SetMaxWalkBytes(pool)
	big, releaseBig := WithWalkHold(context.Background())
	defer releaseBig()
	KeepHeld(big, pool)
	var refused error
	for i := 0; i < 8 && refused == nil; i++ {
		ctx, release := WithWalkHold(context.Background())
		defer release()
		refused = fillHold(ctx, smallWalkBytes/2)
	}
	if !errors.Is(refused, ErrWalkBusy) {
		t.Fatalf("eight small commits past the pool: %v", refused)
	}
	if s := smallHeld(); s > pool/smallPoolShare+smallWalkBytes/2 {
		t.Fatalf("the small commits hold %d past their share", s)
	}
}

// A commit of many small files and large-file data plans both.
func TestPlannedChunksAddsFilesAndBlocks(t *testing.T) {
	in := ChunkPlanIn{Files: make([]FileExtents, 1000), Blocks: make([]int64, 10)}
	if got, want := plannedChunks(in), 1000+10*chunksPerBlock; got != want {
		t.Fatalf("planned %d, want %d", got, want)
	}
}

// A commit whose blocks are stored whole (format 3) charges one planned
// chunk a block up front, a format 2 one chunksPerBlock.
func TestCommitHoldWholeBlocks(t *testing.T) {
	const blocks = 5
	for _, c := range []struct {
		whole bool
		want  int64
	}{{true, blocks * plannedChunkBytes}, {false, blocks * chunksPerBlock * plannedChunkBytes}} {
		_, release, err := WithCommitHold(context.Background(), time.Now(), 0, blocks, c.whole)
		if err != nil {
			t.Fatal(err)
		}
		if n := HeldNow(); n != c.want {
			t.Fatalf("whole=%v: charged %d, want %d", c.whole, n, c.want)
		}
		release()
		if n := HeldNow(); n != 0 {
			t.Fatalf("whole=%v: held after release: %d", c.whole, n)
		}
	}
}
