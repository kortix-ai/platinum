package volgw

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// paceStore is an object store every read of which takes lat (warm or not)
// and is reported as progress, as S3Store reports each answered request. A
// stalled one answers nothing until its caller gives up.
type paceStore struct {
	*slowStore
	lat   atomic.Int64 // a time.Duration
	stall atomic.Bool
	reads atomic.Int64
}

func (s *paceStore) wait(ctx context.Context) error {
	if s.stall.Load() {
		<-ctx.Done()
		return ctx.Err()
	}
	if d := time.Duration(s.lat.Load()); d > 0 {
		time.Sleep(d)
	}
	s.reads.Add(1)
	volimg.Progressed(ctx)
	return nil
}

func (s *paceStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	if err := s.wait(ctx); err != nil {
		return nil, err
	}
	return s.slowStore.Get(ctx, org, sha)
}

func (s *paceStore) GetMeta(ctx context.Context, kind volimg.Kind, org, sha string) ([]byte, error) {
	if err := s.wait(ctx); err != nil {
		return nil, err
	}
	return s.slowStore.GetMeta(ctx, kind, org, sha)
}

func (s *paceStore) GetFile(ctx context.Context, key string) ([]byte, error) {
	if err := s.wait(ctx); err != nil {
		return nil, err
	}
	return s.slowStore.GetFile(ctx, key)
}

// fakeLease is a control plane that grants every extension.
type fakeLease struct{ extends atomic.Int64 }

func (f *fakeLease) extend(_ context.Context, d time.Duration) (time.Duration, error) {
	f.extends.Add(1)
	return d, nil
}

func shortLeaseTicks(t *testing.T) {
	old := leaseTick
	leaseTick.min, leaseTick.max = 20*time.Millisecond, 50*time.Millisecond
	t.Cleanup(func() { leaseTick = old })
}

// A healthy merge that takes longer than the deadline the control plane
// guessed for it (prod 2026-11-04: "put .agent-browser/…target: volfs stat:
// helper stopped by the host: merge ran past the control plane's 600s
// deadline") is killed there on a fixed deadline, and every retry starts
// over; renewed while it makes progress, it lands, the same as unbounded.
func TestMergeLeaseLandsAHealthyMergeLongerThanItsDeadline(t *testing.T) {
	shortLeaseTicks(t)
	r := newMergeRig(t, 0)
	b := buildChurn(r, 2, 300)
	st := &paceStore{slowStore: r.st}
	gw := func() *Gateway {
		g, err := New(Config{Store: st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
		r.must(err)
		return g
	}
	whole, err := gw().Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: b.head, NewCommitID: r.commitID(), Jobs: b.jobs})
	r.must(err)

	// From here each read takes so long that the merge needs several windows,
	// however fast the machine is. The window is long too: a busy machine can
	// stand still for a few hundred milliseconds, and that is no stalled merge.
	const window = time.Second
	st.lat.Store(int64(200 * time.Millisecond))

	// What main did: a fixed deadline, shorter than the work.
	ctx, cancel := context.WithDeadlineCause(r.ctx, time.Now().Add(window),
		fmt.Errorf("merge ran past the control plane's %ds deadline: %w", 600, context.DeadlineExceeded))
	_, err = gw().Merge(ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: b.head, NewCommitID: r.commitID(), Jobs: b.jobs})
	cancel()
	if res, _ := ErrorResult(err); err == nil || res["reason"] != "deadline" {
		t.Fatalf("fixed deadline: %v (result %v), want the merge killed past its deadline", err, res)
	}
	t.Logf("fixed deadline: %v", err)

	// Renewed on progress: lands, and lands the same tree.
	var cp fakeLease
	t0 := time.Now()
	leased, err := gw().Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: b.head, NewCommitID: r.commitID(), Jobs: b.jobs,
		Lease: &MergeLease{Until: time.Now().Add(window), Window: window, Extend: cp.extend}})
	r.must(err)
	if el := time.Since(t0); el <= window || cp.extends.Load() == 0 {
		t.Fatalf("leased merge ran %s against a %s deadline with %d renewal(s): the test proves nothing", el, window, cp.extends.Load())
	}
	if a, b := treeOf(r, whole), treeOf(r, leased); a != b {
		t.Fatalf("the leased merge landed another tree:\n%s\n---\n%s", a, b)
	}
	t.Logf("leased merge: %s, %d renewal(s)", time.Since(t0).Round(time.Millisecond), cp.extends.Load())
}

// A merge that stops moving (its store or helper stalled) is not renewed:
// it ends one window after its last progress, as a deadline failure the
// control plane retries with more time, and releases the volume.
func TestMergeLeaseEndsAStalledMerge(t *testing.T) {
	shortLeaseTicks(t)
	r := newMergeRig(t, 0)
	b := buildChurn(r, 1, 50)
	st := &paceStore{slowStore: r.st}
	g, err := New(Config{Store: st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
	r.must(err)
	st.stall.Store(true)
	var cp fakeLease
	window := 300 * time.Millisecond
	t0 := time.Now()
	_, err = g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: b.head, NewCommitID: r.commitID(), Jobs: b.jobs,
		Lease: &MergeLease{Until: time.Now().Add(window), Window: window, Extend: cp.extend}})
	el := time.Since(t0)
	res, _ := ErrorResult(err)
	if err == nil || res["reason"] != "deadline" || !strings.Contains(fmt.Sprint(err), "past the control plane's 0s deadline") {
		t.Fatalf("stalled merge: %v (result %v), want a deadline failure", err, res)
	}
	if cp.extends.Load() != 0 || el < window || el > window+5*time.Second {
		t.Fatalf("stalled merge ended after %s with %d renewal(s), want ~%s and none", el, cp.extends.Load(), window)
	}
	// The volume is free for the retry at once.
	st.stall.Store(false)
	unlock, err := g.lockCtx(r.ctx, r.vol, "merge", time.Second)
	r.must(err)
	unlock()
}

// A merge the control plane no longer holds (reaped, or finished by another
// run) stops at the next renewal instead of running on for no one.
func TestMergeLeaseStopsWhenTheControlPlaneLetsGo(t *testing.T) {
	shortLeaseTicks(t)
	l := &MergeLease{Until: time.Now().Add(time.Hour), Window: time.Hour, Extend: func(context.Context, time.Duration) (time.Duration, error) {
		return 0, ErrLeaseLost
	}}
	ctx, progress, stop := runLease(context.Background(), l, t.Logf, "test")
	defer stop()
	progress()
	select {
	case <-ctx.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("a merge the control plane let go kept running")
	}
	if !errors.Is(context.Cause(ctx), ErrLeaseLost) {
		t.Fatalf("cause %v, want ErrLeaseLost", context.Cause(ctx))
	}

	// An older control plane cannot extend: the run keeps its deadline.
	l = &MergeLease{Until: time.Now().Add(200 * time.Millisecond), Window: 200 * time.Millisecond, Extend: func(context.Context, time.Duration) (time.Duration, error) {
		return 0, ErrLeaseUnsupported
	}}
	ctx, progress, stop = runLease(context.Background(), l, t.Logf, "test")
	defer stop()
	t0 := time.Now()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for ctx.Err() == nil && time.Since(t0) < 5*time.Second {
		progress()
		<-tick.C
	}
	if el := time.Since(t0); !errors.Is(context.Cause(ctx), context.DeadlineExceeded) || el > 2*time.Second {
		t.Fatalf("unsupported extension: ended after %s with %v, want its own deadline", el, context.Cause(ctx))
	}
}

// A control plane that does not answer an extension cannot keep the run past
// the deadline it has: the call is cut there and the run ends.
func TestMergeLeaseExtendNeverOutlivesTheDeadline(t *testing.T) {
	shortLeaseTicks(t)
	window := 200 * time.Millisecond
	l := &MergeLease{Until: time.Now().Add(window), Window: window, Extend: func(ctx context.Context, _ time.Duration) (time.Duration, error) {
		<-ctx.Done()
		return 0, ctx.Err()
	}}
	ctx, progress, stop := runLease(context.Background(), l, t.Logf, "test")
	defer stop()
	t0 := time.Now()
	for ctx.Err() == nil && time.Since(t0) < 5*time.Second {
		progress()
		time.Sleep(5 * time.Millisecond)
	}
	if el := time.Since(t0); !errors.Is(context.Cause(ctx), context.DeadlineExceeded) || el > window+time.Second {
		t.Fatalf("a hung extension: ended after %s with %v, want its deadline", el, context.Cause(ctx))
	}
}
