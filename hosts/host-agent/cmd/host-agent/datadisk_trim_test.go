package main

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

func TestDataTrimSlices(t *testing.T) {
	const g = int64(1) << 30
	got := trimSlices(250*g, 100*g)
	want := []trimSlice{{0, 100 * g}, {100 * g, 100 * g}, {200 * g, 50 * g}}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("slice %d: got %v, want %v", i, got[i], want[i])
		}
	}
	if n := len(trimSlices(200*g, 100*g)); n != 2 {
		t.Fatalf("exact multiple: %d slices, want 2", n)
	}
	if trimSlices(0, 100*g) != nil || trimSlices(10*g, 0) != nil {
		t.Fatal("empty size or slice must yield no slices")
	}
}

// fakeTrimmer is a trimmer with every side effect recorded.
type fakeTrimmer struct {
	*dataRootTrimmer
	mu     sync.Mutex
	calls  []trimSlice
	pauses []time.Duration
	passes chan string
}

func newFakeTrimmer(loopBacked bool, size int64, fail func(i int) error) *fakeTrimmer {
	f := &fakeTrimmer{passes: make(chan string, 16)}
	alloc := int64(900)
	f.dataRootTrimmer = &dataRootTrimmer{
		kick:         make(chan string, 1),
		slice:        100,
		pause:        2 * time.Second,
		sliceTimeout: time.Minute,
		minGap:       time.Hour,
		floor:        time.Hour,
		first:        time.Hour,
		backing: func() (trimBacking, bool) {
			f.mu.Lock()
			defer f.mu.Unlock()
			return trimBacking{outerAvail: 1000 - alloc, fileAlloc: alloc}, loopBacked
		},
		fsSize: func() (int64, error) { return size, nil },
		run: func(ctx context.Context, off, length int64) (int64, error) {
			if _, ok := ctx.Deadline(); !ok {
				return 0, errors.New("slice without a timeout")
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			i := len(f.calls)
			f.calls = append(f.calls, trimSlice{off, length})
			if fail != nil {
				if err := fail(i); err != nil {
					return 0, err
				}
			}
			alloc -= 10
			return length, nil
		},
		sleep: func(d time.Duration) { f.mu.Lock(); f.pauses = append(f.pauses, d); f.mu.Unlock() },
		now:   time.Now,
	}
	return f
}

func TestDataTrimPassSlicesWithPauses(t *testing.T) {
	f := newFakeTrimmer(true, 250, nil)
	p := f.pass("test")
	if !p.ran || p.err != nil {
		t.Fatalf("pass: ran=%v err=%v", p.ran, p.err)
	}
	want := []trimSlice{{0, 100}, {100, 100}, {200, 50}}
	if len(f.calls) != 3 || f.calls[0] != want[0] || f.calls[1] != want[1] || f.calls[2] != want[2] {
		t.Fatalf("calls %v, want %v", f.calls, want)
	}
	if len(f.pauses) != 2 || f.pauses[0] != 2*time.Second {
		t.Fatalf("pauses %v, want two of 2s (between slices only)", f.pauses)
	}
	if p.slices != 3 || p.total != 3 || p.trimmed != 250 {
		t.Fatalf("pass %+v", p)
	}
	if p.imageBefore-p.imageAfter != 30 || p.outerAfter-p.outerBefore != 30 {
		t.Fatalf("returned bytes: image %d→%d outer %d→%d", p.imageBefore, p.imageAfter, p.outerBefore, p.outerAfter)
	}
}

func TestDataTrimSkipsWhenNotLoopBacked(t *testing.T) {
	f := newFakeTrimmer(false, 250, nil)
	if p := f.pass("test"); p.ran || len(f.calls) != 0 {
		t.Fatalf("not loop-backed must not trim: ran=%v calls=%v", p.ran, f.calls)
	}
}

func TestDataTrimStopsAtFirstFailedSlice(t *testing.T) {
	f := newFakeTrimmer(true, 500, func(i int) error {
		if i == 1 {
			return errors.New("EIO")
		}
		return nil
	})
	p := f.pass("test")
	if p.err == nil || p.slices != 1 || p.total != 5 || len(f.calls) != 2 {
		t.Fatalf("want stop after the failed 2nd slice: %+v calls=%v", p, f.calls)
	}
}

func TestDataTrimPanicIsRecovered(t *testing.T) {
	f := newFakeTrimmer(true, 250, func(int) error { panic("boom") })
	p := f.pass("test")
	if p.err == nil {
		t.Fatal("panic in a slice must come back as an error")
	}
	// The lock was released: a second pass runs.
	f.run = func(context.Context, int64, int64) (int64, error) { return 0, nil }
	if p := f.pass("again"); !p.ran || p.err != nil {
		t.Fatalf("second pass after a panic: %+v", p)
	}
}

func TestDataTrimNeverTwoAtOnce(t *testing.T) {
	f := newFakeTrimmer(true, 100, nil)
	entered, release := make(chan struct{}), make(chan struct{})
	f.run = func(context.Context, int64, int64) (int64, error) {
		close(entered)
		<-release
		return 0, nil
	}
	done := make(chan trimPass)
	go func() { done <- f.pass("first") }()
	<-entered
	if p := f.pass("second"); p.ran {
		t.Fatal("a second pass ran while the first held the lock")
	}
	close(release)
	if p := <-done; !p.ran {
		t.Fatal("first pass did not run")
	}
}

func TestDataTrimRequestNeverBlocks(t *testing.T) {
	f := newFakeTrimmer(true, 100, nil)
	for range 100 {
		f.request("x") // nobody is reading; must coalesce, not block
	}
	if len(f.kick) != 1 {
		t.Fatalf("pending kicks %d, want 1", len(f.kick))
	}
}

// loopTrimmer runs the scheduler with real (short) durations and reports each
// pass's reason.
func loopTrimmer(first, minGap, floor time.Duration) (*fakeTrimmer, func()) {
	f := newFakeTrimmer(true, 100, nil)
	f.first, f.minGap, f.floor = first, minGap, floor
	f.run = func(context.Context, int64, int64) (int64, error) { return 0, nil }
	inner, reasons := f.dataRootTrimmer, f.passes
	stop := make(chan struct{})
	go func() {
		inner.loopWith(stop, func(reason string) { inner.pass(reason); reasons <- reason })
	}()
	return f, func() { close(stop) }
}

func waitPass(t *testing.T, f *fakeTrimmer, within time.Duration) string {
	t.Helper()
	select {
	case r := <-f.passes:
		return r
	case <-time.After(within):
		t.Fatalf("no pass within %s", within)
		return ""
	}
}

func noPass(t *testing.T, f *fakeTrimmer, during time.Duration) {
	t.Helper()
	select {
	case r := <-f.passes:
		t.Fatalf("unexpected pass %q", r)
	case <-time.After(during):
	}
}

func TestDataTrimLoopPeriodicFloor(t *testing.T) {
	f, stop := loopTrimmer(50*time.Millisecond, time.Hour, 150*time.Millisecond)
	defer stop()
	if r := waitPass(t, f, time.Second); r != "periodic" {
		t.Fatalf("first pass %q, want periodic", r)
	}
	noPass(t, f, 80*time.Millisecond) // floor not yet elapsed
	if r := waitPass(t, f, time.Second); r != "periodic" {
		t.Fatalf("second pass %q, want periodic", r)
	}
}

func TestDataTrimLoopKickRespectsMinGap(t *testing.T) {
	f, stop := loopTrimmer(0, 300*time.Millisecond, time.Hour)
	defer stop()
	waitPass(t, f, time.Second) // the first periodic pass, right at start

	f.request("cas-gc")
	noPass(t, f, 150*time.Millisecond) // inside minGap of the last pass
	if r := waitPass(t, f, time.Second); r != "cas-gc" {
		t.Fatalf("kicked pass %q, want cas-gc", r)
	}
	// Two asks in a row are one pass, carrying the first reason.
	f.request("disk-reclaim")
	f.request("hourly sweep")
	if r := waitPass(t, f, time.Second); r != "disk-reclaim" {
		t.Fatalf("coalesced pass %q, want disk-reclaim", r)
	}
	noPass(t, f, 400*time.Millisecond)
}
