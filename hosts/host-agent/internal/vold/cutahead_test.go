//go:build linux

package vold

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
)

// heldSubmitCP holds the first submit until released: a commit in flight.
// fail[n] fails the n-th submit (0-based) with that error.
type heldSubmitCP struct {
	fastCP
	held    chan struct{} // closed when the first submit arrived
	release chan struct{}
	n       int
	fail    map[int]error
}

func (c *heldSubmitCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	c.mu.Lock()
	n := c.n
	c.n++
	c.mu.Unlock()
	if n == 0 {
		close(c.held)
		select {
		case <-c.release:
		case <-ctx.Done():
			return CommitResp{}, ctx.Err()
		}
	}
	if err := c.fail[n]; err != nil {
		return CommitResp{}, err
	}
	return c.fastCP.SubmitCommit(ctx, r)
}

// cutAheadRig: a mount whose first commit (a helper's) is held in flight
// at its submit, and an API commit that cut its epoch ahead of it.
type cutAheadRig struct {
	m      *Mount
	cp     *heldSubmitCP
	first  chan error
	second chan cutAnswer
}

type cutAnswer struct {
	res CommitResult
	err error
}

func newCutAheadRig(t *testing.T, ctx context.Context, fail map[int]error) *cutAheadRig {
	t.Helper()
	m, _, _ := newFastMount(t, 16*BlockSize, false)
	cp := &heldSubmitCP{fastCP: *newFastCP(), held: make(chan struct{}), release: make(chan struct{}), fail: fail}
	m.d.cfg.CP = cp
	m.d.cfg.Guest = &fakeGuest{caps: []string{GuestCap}}
	m.d.mounts[m.key()] = m
	m.startLoop()
	r := &cutAheadRig{m: m, cp: cp, first: make(chan error, 1), second: make(chan cutAnswer, 1)}
	if err := m.writeAt(ctx, []byte("in the try in flight"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	go func() {
		_, err := m.Commit(ctx, m.d.cfg.Guest, CommitOpts{Reason: "helper"})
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
	go func() {
		res, err := m.Commit(ctx, m.d.cfg.Guest, CommitOpts{Reason: "api"})
		r.second <- cutAnswer{res, err}
	}()
	for len(m.ls.Load().frozen) < 2 {
		if ctx.Err() != nil {
			t.Fatal("no epoch cut at the request")
		}
		time.Sleep(5 * time.Millisecond)
	}
	return r
}

// A stop's (or a pause's) flush that lands the epoch cut ahead before the
// caller's try runs: the caller is answered with the commit that holds its
// writes, not the earlier one the loop stored last.
func TestCutAheadEpochLandedByAFlushAnswersWithItsCommit(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	r := newCutAheadRig(t, ctx, nil)
	// The loop keeps its callers while held: the flush lands the epoch.
	r.m.holdUntil.Store(monoclock.Now() + int64(time.Minute))
	close(r.cp.release)
	if err := <-r.first; err != nil {
		t.Fatal(err)
	}
	if _, err := r.m.AwaitFlushed(ctx); err != nil {
		t.Fatal(err)
	}
	r.m.holdUntil.Store(0)
	a := <-r.second
	if a.err != nil {
		t.Fatal(a.err)
	}
	r.cp.mu.Lock()
	reqs := append([]CommitReq(nil), r.cp.reqs...)
	r.cp.mu.Unlock()
	if len(reqs) != 2 || a.res.CommitID != reqs[1].CommitID {
		t.Fatalf("answered %s after %d submits: want the flush's commit, which holds the caller's writes", a.res.CommitID, len(reqs))
	}
}

// An older epoch that fails as a tree too large to index while the caller's
// try commits up to its own: the usual path folds it, and the caller is
// not failed with it.
func TestCutAheadTreeTooLargeTakesTheFoldPath(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	r := newCutAheadRig(t, ctx, map[int]error{
		0: errors.New("submit refused for now"),
		1: errors.New("delta: volimg: the volume's tree is too large to index: over 256 MiB of paths"),
	})
	close(r.cp.release)
	if err := <-r.first; err == nil {
		t.Fatal("the first commit landed")
	}
	a := <-r.second
	if a.err != nil {
		t.Fatalf("the caller failed with an older epoch's tree: %v", a.err)
	}
	if r.m.tooLarge.Load() || len(r.m.ls.Load().frozen) != 0 {
		t.Fatalf("tooLarge %v, %d frozen after the fold", r.m.tooLarge.Load(), len(r.m.ls.Load().frozen))
	}
}

// An API commit that arrives while another try uploads takes its epoch at
// the request: what the guest writes after it is not in the caller's
// commit, which lands right after the one in flight, on top of it.
func TestAPICommitCutsItsEpochAheadOfTheTryInFlight(t *testing.T) {
	m, _, _ := newFastMount(t, 16*BlockSize, false)
	cp := &heldSubmitCP{fastCP: *newFastCP(), held: make(chan struct{}), release: make(chan struct{})}
	m.d.cfg.CP = cp
	m.d.cfg.Guest = &fakeGuest{caps: []string{GuestCap}}
	m.d.mounts[m.key()] = m
	m.startLoop()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := m.writeAt(ctx, []byte("in the try in flight"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	first := make(chan error, 1)
	go func() {
		_, err := m.Commit(ctx, m.d.cfg.Guest, CommitOpts{Reason: "helper"})
		first <- err
	}()
	select {
	case <-cp.held:
	case <-ctx.Done():
		t.Fatal("the first commit never submitted")
	}
	if err := m.writeAt(ctx, []byte("before the request"), 5*UnitSize); err != nil {
		t.Fatal(err)
	}
	type answer struct {
		res CommitResult
		err error
	}
	second := make(chan answer, 1)
	go func() {
		res, err := m.Commit(ctx, m.d.cfg.Guest, CommitOpts{Reason: "api"})
		second <- answer{res, err}
	}()
	for len(m.ls.Load().frozen) < 2 {
		if ctx.Err() != nil {
			t.Fatal("no epoch cut at the request")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if err := m.writeAt(ctx, []byte("after the request"), 7*UnitSize); err != nil {
		t.Fatal(err)
	}
	close(cp.release)
	if err := <-first; err != nil {
		t.Fatal(err)
	}
	a := <-second
	if a.err != nil {
		t.Fatal(a.err)
	}
	cp.mu.Lock()
	reqs := append([]CommitReq(nil), cp.reqs...)
	cp.mu.Unlock()
	if len(reqs) != 2 || a.res.CommitID != reqs[1].CommitID || reqs[1].BaseCommitID != reqs[0].CommitID {
		t.Fatalf("submits %d, answer %s: want the request's commit second, on top of the first", len(reqs), a.res.CommitID)
	}
	if m.activeClean(false) {
		t.Fatal("the write after the request went into the caller's commit")
	}
	buf := make([]byte, len("before the request"))
	if err := m.readAt(ctx, buf, 5*UnitSize); err != nil || string(buf) != "before the request" {
		t.Fatalf("read back %q, %v", buf, err)
	}
}
