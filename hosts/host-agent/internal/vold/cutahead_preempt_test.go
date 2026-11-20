//go:build linux

package vold

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
)

// stallGuest freezes like fakeGuest; while stall is set a freeze hangs
// until its ctx ends (or 3 s, a guest that never answers), and while fail
// is set it is refused.
type stallGuest struct {
	fakeGuest
	stall   atomic.Bool
	fail    atomic.Bool
	n       atomic.Int32
	stalled chan struct{}
}

func (g *stallGuest) Freeze(ctx context.Context, _, _ string, _ time.Duration) error {
	g.n.Add(1)
	if g.stall.Load() {
		select {
		case g.stalled <- struct{}{}:
		default:
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(3 * time.Second):
			return context.DeadlineExceeded
		}
	}
	if g.fail.Load() {
		return errors.New("EBUSY")
	}
	return nil
}

// uploadingRig: a mount whose first commit (a helper's) is held at its
// submit, with more written after it, and the API commit sent then.
type uploadingRig struct {
	m      *Mount
	cp     *heldSubmitCP
	g      *stallGuest
	first  chan error
	second chan cutAnswer
}

func newUploadingRig(t *testing.T, ctx context.Context, setup func(*Mount, *stallGuest)) *uploadingRig {
	t.Helper()
	m, _, _ := newFastMount(t, 16*BlockSize, false)
	cp := &heldSubmitCP{fastCP: *newFastCP(), held: make(chan struct{}), release: make(chan struct{})}
	g := &stallGuest{fakeGuest: fakeGuest{caps: []string{GuestCap}}, stalled: make(chan struct{}, 1)}
	m.d.cfg.CP = cp
	m.d.cfg.Guest = g
	m.d.mounts[m.key()] = m
	m.startLoop()
	r := &uploadingRig{m: m, cp: cp, g: g, first: make(chan error, 1), second: make(chan cutAnswer, 1)}
	if err := m.writeAt(ctx, []byte("in the try in flight"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	go func() {
		_, err := m.Commit(ctx, g, CommitOpts{Reason: "helper"})
		r.first <- err
	}()
	select {
	case <-cp.held:
	case <-ctx.Done():
		t.Fatal("the first commit never submitted")
	}
	if err := m.writeAt(ctx, []byte("before the request"), 5*UnitSize); err != nil {
		t.Fatal(err)
	}
	setup(m, g)
	go func() {
		res, err := m.Commit(ctx, g, CommitOpts{Reason: "api"})
		r.second <- cutAnswer{res, err}
	}()
	return r
}

// awaitStall waits for the cut's freeze to hang in the guest.
func (r *uploadingRig) awaitStall(t *testing.T) {
	t.Helper()
	select {
	case <-r.g.stalled:
	case <-time.After(5 * time.Second):
		t.Fatal("the API commit never cut ahead")
	}
}

func (r *uploadingRig) noFreezeTries() int {
	r.m.freezeMu.Lock()
	defer r.m.freezeMu.Unlock()
	return r.m.noFreezeTries
}

// A pause that arrives while an API commit's cut is freezing the guest
// calls the cut off and freezes at once, within its budget: it does not
// wait out the cut's freeze and lose the stop's memory image. The request
// is answered after it, and nothing counts as a failed freeze.
func TestPauseCallsOffACutAhead(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	r := newUploadingRig(t, ctx, func(_ *Mount, g *stallGuest) { g.stall.Store(true) })
	r.awaitStall(t)
	r.g.stall.Store(false)
	t0 := time.Now()
	thaw, frozen, err := r.m.FreezeForPause(ctx, r.g)
	if took := time.Since(t0); err != nil || !frozen || took > 1500*time.Millisecond {
		t.Fatalf("pause: frozen=%v err=%v after %s: want frozen at once", frozen, err, took)
	}
	thaw(true)
	close(r.cp.release)
	if err := <-r.first; err != nil {
		t.Fatal(err)
	}
	if a := <-r.second; a.err != nil {
		t.Fatal(a.err)
	}
	if n := r.noFreezeTries(); n != 0 {
		t.Fatalf("%d failed freezes counted for a cut called off", n)
	}
}

// A stream step's hold does not wait out a cut's sync and freeze.
func TestStreamHoldCallsOffACutAhead(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	r := newUploadingRig(t, ctx, func(_ *Mount, g *stallGuest) { g.stall.Store(true) })
	r.awaitStall(t)
	r.g.stall.Store(false)
	t0 := time.Now()
	r.m.HoldFor(StreamHolderPrefix+"t", 10*time.Second)
	if took := time.Since(t0); took > 1500*time.Millisecond {
		t.Fatalf("the hold waited %s for the cut ahead", took)
	}
	r.m.HoldFor(StreamHolderPrefix+"t", 0)
	close(r.cp.release)
	if err := <-r.first; err != nil {
		t.Fatal(err)
	}
	if a := <-r.second; a.err != nil {
		t.Fatal(a.err)
	}
}

// A cut that would start under a hold is not taken: the request waits for
// the hold like any other, and the guest is not frozen meanwhile.
func TestNoCutAheadUnderAHold(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	r := newUploadingRig(t, ctx, func(m *Mount, g *stallGuest) {
		m.holdUntil.Store(monoclock.Now() + int64(time.Minute))
		g.stall.Store(true)
	})
	select {
	case <-r.g.stalled:
		t.Fatal("a cut ahead froze the guest under a hold")
	case <-time.After(500 * time.Millisecond):
	}
	r.g.stall.Store(false)
	r.m.holdUntil.Store(0)
	close(r.cp.release)
	if err := <-r.first; err != nil {
		t.Fatal(err)
	}
	if a := <-r.second; a.err != nil {
		t.Fatal(a.err)
	}
}

// Shutdown (a handoff's end, a faulted root's) calls off a cut freezing
// the guest instead of waiting for it on freezeMu.
func TestShutdownCallsOffACutAhead(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	r := newUploadingRig(t, ctx, func(_ *Mount, g *stallGuest) { g.stall.Store(true) })
	r.awaitStall(t)
	r.g.stall.Store(false)
	done := make(chan struct{})
	t0 := time.Now()
	go func() {
		r.m.d.Shutdown()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(1500 * time.Millisecond):
		t.Fatalf("Shutdown still waits for the cut ahead after %s", time.Since(t0))
	}
	<-r.first
}

// A cut whose freeze the guest refuses answers the request with that
// failure, once: the loop does not freeze the guest again for it after the
// upload, and the crash fallback counts one failed freeze, not two.
func TestFailedCutAheadIsNotRetried(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	var before int32
	r := newUploadingRig(t, ctx, func(_ *Mount, g *stallGuest) {
		// The helper launches the API commit before it returns. Capture the
		// baseline here, before that goroutine can count its failed freeze.
		before = g.n.Load()
		g.fail.Store(true)
	})
	var a cutAnswer
	select {
	case a = <-r.second:
		close(r.cp.release)
	case <-time.After(5 * time.Second):
		// Still waiting for the try in flight: the request was queued.
		close(r.cp.release)
		a = <-r.second
	}
	if err := <-r.first; err != nil {
		t.Fatal(err)
	}
	if a.err == nil {
		t.Fatal("the request was answered without its freeze")
	}
	if n := r.g.n.Load() - before; n != 1 {
		t.Fatalf("%d freezes for one request, want 1", n)
	}
	if n := r.noFreezeTries(); n != 1 {
		t.Fatalf("%d failed freezes counted for one request, want 1", n)
	}
}

// panicSubmitCP panics in its first submit.
type panicSubmitCP struct {
	fastCP
	n atomic.Int32
}

func (c *panicSubmitCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	if c.n.Add(1) == 1 {
		panic("submit")
	}
	return c.fastCP.SubmitCommit(ctx, r)
}

// A try that panics while it uploads leaves uploading cleared: set, every
// later API commit would cut ahead of a try that is not there.
func TestUploadingClearedAfterAPanickedTry(t *testing.T) {
	m, _, _ := newFastMount(t, 16*BlockSize, false)
	m.d.cfg.CP = &panicSubmitCP{fastCP: *newFastCP()}
	m.d.cfg.Guest = &fakeGuest{caps: []string{GuestCap}}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := m.writeAt(ctx, []byte("x"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "helper"}); err == nil {
		t.Fatal("the panicked try did not fail")
	}
	if m.uploading.Load() {
		t.Fatal("uploading left set after a panicked try")
	}
}
