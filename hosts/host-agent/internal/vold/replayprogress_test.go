//go:build linux

package vold

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// walkingReplay stands in for pt-volfs walking a long journal through the
// host: every step it reads the image (reads set), and after run it writes
// the clean superblock. It asks the store nothing.
type walkingReplay struct {
	run, step time.Duration
	reads     bool
}

func (r walkingReplay) Replay(ctx context.Context, sc *Scratch, _ string) error {
	b := make([]byte, UnitSize)
	tick := time.NewTicker(r.step)
	defer tick.Stop()
	end := time.After(r.run)
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-end:
			return sc.WriteAt(ctx, unitOf("sb: clean"), uSuper*UnitSize)
		case <-tick.C:
			if r.reads {
				if err := sc.ReadAt(ctx, b, int64(uHome)*UnitSize); err != nil {
					return err
				}
			}
		}
	}
}

// A journal replay that keeps reading the image runs past the stall window
// and its commit lands; one that reads nothing for the window is still cut,
// and the error names the replay. Before, the replay's reads were no
// progress (only the store's answers were), and a long replay was cut like
// a stuck one, its retry starting over (prod 2026-12-11, node-5).
func TestReplayThatReadsOutlastsTheStallWindow(t *testing.T) {
	m, cp := deadlineMount(t, 2, &slowStore{}, 200*time.Millisecond, 10*time.Second)
	m.d.cfg.Journal = walkingReplay{run: time.Second, step: 50 * time.Millisecond, reads: true}
	took, err := commitOnce(t, m)
	if err != nil {
		t.Fatalf("a replay reading every 50 ms failed after %s: %v", took.Round(time.Millisecond), err)
	}
	if took < time.Second {
		t.Fatalf("the commit took %s, less than its replay: the test proves nothing", took)
	}
	cp.mu.Lock()
	if len(cp.reqs) != 1 || !cp.reqs[0].Stats.CrashConsistent {
		t.Errorf("want one crash-consistent submit, have %d", len(cp.reqs))
	}
	cp.mu.Unlock()

	m, _ = deadlineMount(t, 2, &slowStore{}, 200*time.Millisecond, 10*time.Second)
	m.d.cfg.Journal = walkingReplay{run: time.Second, step: 50 * time.Millisecond}
	took, err = commitOnce(t, m)
	if !errors.Is(err, errCommitStalled) || !strings.Contains(err.Error(), "no progress in replay for ") {
		t.Fatalf("err = %v after %s, want the stall named in the replay", err, took.Round(time.Millisecond))
	}
	if took > 900*time.Millisecond {
		t.Fatalf("a silent replay held the try for %s", took)
	}
}

// A commit waiting for a live replay slot makes progress each time a replay
// ahead of it gives its slot back, and none while nobody does; the wait's
// error names it; and a slot is given back once however often its release
// is called.
func TestLiveReplaySlotWaitFollowsTheQueue(t *testing.T) {
	prev := liveReplayTick
	liveReplayTick = 10 * time.Millisecond
	t.Cleanup(func() { liveReplayTick = prev })

	var held []func()
	t.Cleanup(func() {
		for _, r := range held {
			r()
		}
	})
	for i := 0; i < liveReplayMax; i++ {
		r, err := liveReplaySlot(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		held = append(held, r)
	}
	held[0]() // twice: the second call gives back nothing
	held[0]()
	if n := len(liveReplays); n != liveReplayMax-1 {
		t.Fatalf("%d slots busy after one release called twice, want %d", n, liveReplayMax-1)
	}
	r, err := liveReplaySlot(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	held = append(held, r)

	type waiter struct {
		notes atomic.Int64
		got   chan func()
	}
	wait := func(ctx context.Context) *waiter {
		w := &waiter{got: make(chan func(), 1)}
		ctx = context.WithValue(ctx, progressKey{}, func() { w.notes.Add(1) })
		go func() {
			if r, err := liveReplaySlot(ctx); err == nil {
				w.got <- r
			}
		}()
		return w
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a, b := wait(ctx), wait(ctx)
	time.Sleep(100 * time.Millisecond)
	if a.notes.Load()+b.notes.Load() != 0 {
		t.Fatalf("waiters noted progress while no slot was given back: %d, %d", a.notes.Load(), b.notes.Load())
	}

	held[1]() // a replay ahead finishes: one waiter takes its slot
	var first, second *waiter
	select {
	case r := <-a.got:
		held = append(held, r)
		first, second = a, b
	case r := <-b.got:
		held = append(held, r)
		first, second = b, a
	case <-time.After(2 * time.Second):
		t.Fatal("no waiter took the slot given back")
	}
	_ = first
	deadline := time.Now().Add(2 * time.Second)
	for second.notes.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if second.notes.Load() == 0 {
		t.Fatal("the waiter still queued noted no progress when a replay ahead of it finished")
	}

	cctx, ccancel := context.WithCancel(context.Background())
	ccancel()
	if _, err := liveReplaySlot(cctx); err == nil || !strings.Contains(err.Error(), "live replay slots") || !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want the wait for a slot named", err)
	}
	cancel() // the second waiter gives up
}
