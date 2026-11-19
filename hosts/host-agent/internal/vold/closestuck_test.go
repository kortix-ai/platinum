//go:build linux

package vold

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// stuckCP is a control plane whose commit submit does not answer until
// released: the commit's upload is stuck on the object store.
type stuckCP struct {
	*fastCP
	release chan struct{}
}

func (c *stuckCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	select {
	case <-c.release:
	case <-ctx.Done():
		return CommitResp{}, ctx.Err()
	}
	return c.fastCP.SubmitCommit(ctx, r)
}

// A teardown stops waiting for a final commit once its budget is spent, and
// the close behind it never waits on the object store: it stops the device
// at once, keeps the overlay durable (a restart of the daemon or the host
// keeps it), and the closed mount commits it once the store answers.
func TestCloseDoesNotWaitOnAStuckCommitAndKeepsItsOverlay(t *testing.T) {
	m, fcp, _ := newFastMount(t, 8*BlockSize, true)
	cp := &stuckCP{fastCP: fcp, release: make(chan struct{})}
	m.d.cfg.CP = cp
	m.startLoop()
	// Before the temp dir goes: the loop and the writes queued behind it.
	t.Cleanup(func() {
		m.stopLoop()
		m.baseWG.Wait()
	})
	ctx := context.Background()
	if err := m.writeAt(ctx, []byte("the guest's last writes"), 2*BlockSize); err != nil {
		t.Fatal(err)
	}

	// The teardown's budget runs out while the upload is stuck.
	cctx, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
	_, err := m.Commit(cctx, nil, CommitOpts{Reason: "final", NoFreeze: true})
	cancel()
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("final commit = %v; want it cut short by the budget", err)
	}

	t0 := time.Now()
	closeCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	err = m.Close(closeCtx, CloseOpts{})
	cancel()
	if err != nil {
		t.Fatal(err)
	}
	if took := time.Since(t0); took > 2*time.Second {
		t.Fatalf("close took %s behind a stuck upload; it must not wait on the object store", took)
	}
	if m.isClean() {
		t.Fatal("the close dropped the uncommitted epoch")
	}
	b, err := os.ReadFile(filepath.Join(m.dir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	var st mountState
	if err := json.Unmarshal(b, &st); err != nil || !st.Closed || !st.Synced {
		t.Fatalf("closed state %+v (%v); want it closed and durable, kept across a restart", st, err)
	}

	// The store answers again: the closed mount's commit lands.
	close(cp.release)
	deadline := time.Now().Add(10 * time.Second)
	for {
		fcp.mu.Lock()
		n := len(fcp.reqs)
		fcp.mu.Unlock()
		if n > 0 && m.isClean() {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the closed mount never committed its overlay (submits %d, clean %v)", n, m.isClean())
		}
		time.Sleep(20 * time.Millisecond)
	}
	// Settled, the closed mount retires itself.
	for !m.gone.Load() && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
}
