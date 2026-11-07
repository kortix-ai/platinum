//go:build linux

package vold

import (
	"context"
	"testing"
	"time"
)

// heldSubmitCP holds the first submit until released: a commit in flight.
type heldSubmitCP struct {
	fastCP
	held    chan struct{} // closed when the first submit arrived
	release chan struct{}
	first   bool
}

func (c *heldSubmitCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	c.mu.Lock()
	first := !c.first
	c.first = true
	c.mu.Unlock()
	if first {
		close(c.held)
		select {
		case <-c.release:
		case <-ctx.Done():
			return CommitResp{}, ctx.Err()
		}
	}
	return c.fastCP.SubmitCommit(ctx, r)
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
