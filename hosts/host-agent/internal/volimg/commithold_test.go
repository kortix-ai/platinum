package volimg

import (
	"context"
	"errors"
	"fmt"
	"testing"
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

// Two large commits that charge in step past the pool do not both fail:
// the one past smallWalkBytes first goes on, the other waits for it. Both
// failed, and retried together again, for as long as they kept in step.
func TestFirstLargeCommitGoesOn(t *testing.T) {
	t.Cleanup(func() { SetMaxWalkBytes(0) })
	SetMaxWalkBytes(2 * smallWalkBytes)
	a, releaseA := WithWalkHold(context.Background())
	b, releaseB := WithWalkHold(context.Background())
	pa, pb := newPathBudget(a), newPathBudget(b)
	var errA, errB error
	for n := int64(0); n < 3*smallWalkBytes/2 && errA == nil && errB == nil; n += walkCost(100) {
		errA = pa.Charge(100)
		errB = pb.Charge(100)
	}
	if errA != nil || !errors.Is(errB, ErrWalkBusy) {
		t.Fatalf("in step: first %v, second %v", errA, errB)
	}
	// The first may pass the pool; its walk's own budget still bounds it.
	for n := int64(0); n < smallWalkBytes/4; n += walkCost(100) {
		if err := pa.Charge(100); err != nil {
			t.Fatalf("the first commit past the pool: %v", err)
		}
	}
	if HeldNow() <= walkPool.Load() {
		t.Fatalf("the pool was never passed: %d of %d", HeldNow(), walkPool.Load())
	}
	releaseB()
	releaseA()
	c, releaseC := WithWalkHold(context.Background())
	defer releaseC()
	pc := newPathBudget(c)
	for n := int64(0); n < 3*smallWalkBytes/2; n += walkCost(100) {
		if err := pc.Charge(100); err != nil {
			t.Fatalf("once the first is done: %v", err)
		}
	}
}
