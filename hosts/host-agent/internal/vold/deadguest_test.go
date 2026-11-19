//go:build linux

package vold

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

// deadGuest is a guest whose VM is gone: every call waits out its dial, as
// the vsock of a stopped VM does ("unreachable after 3s"), and fails.
type deadGuest struct {
	wait    time.Duration
	freezes atomic.Int32
	syncs   atomic.Int32
}

var errVsockGone = errors.New("guest vsock unreachable: connect: no such file or directory")

func (g *deadGuest) dial(ctx context.Context) error {
	select {
	case <-time.After(g.wait):
	case <-ctx.Done():
	}
	return errVsockGone
}
func (g *deadGuest) Caps(context.Context, string) ([]string, error) {
	return []string{GuestCap, GuestSyncCap}, nil
}
func (g *deadGuest) Freeze(ctx context.Context, _, _ string, _ time.Duration) error {
	g.freezes.Add(1)
	return g.dial(ctx)
}
func (g *deadGuest) Thaw(ctx context.Context, _, _ string) error { return g.dial(ctx) }
func (g *deadGuest) Sync(ctx context.Context, _, _ string) error {
	g.syncs.Add(1)
	return g.dial(ctx)
}
func (g *deadGuest) Mount(context.Context, string, GuestMountReq) (string, error) { return "", nil }
func (g *deadGuest) Unmount(context.Context, string, string, string) ([]Holder, error) {
	return nil, nil
}
func (g *deadGuest) Busy(context.Context, string, string) ([]Holder, error) { return nil, nil }

// A teardown holds the mount's commits after its final commit and before the
// VM stops. What the guest writes in between is then committed by the closed
// mount, without a freeze, and the close is not held up by a freeze of the
// stopped guest.
//
// Rig 2026-11-01: an open mount's commit, started after the delete stopped
// the VM, synced, froze and thawed a vsock that was gone (3 s each) and the
// close behind it stalled until it gave up.
func TestAHeldMountClosesAtOnceAndCommitsWithoutAFreeze(t *testing.T) {
	for _, held := range []bool{false, true} {
		m, cp, _ := newFastMount(t, 8*BlockSize, true)
		g := &deadGuest{wait: 600 * time.Millisecond}
		m.d.setGuest(g)
		m.caps.Store(&[]string{GuestCap, GuestSyncCap})
		m.startLoop()
		ctx := context.Background()
		if held {
			m.HoldFor("teardown:sbx", MaxHold)
		}
		// Written after the final commit; the VM then stops.
		if err := m.writeAt(ctx, []byte("written after the final commit"), 2*BlockSize); err != nil {
			t.Fatal(err)
		}
		m.signalGuestFlush()
		time.Sleep(200 * time.Millisecond) // the flush's commit would be under way
		t0 := time.Now()
		if err := m.Close(ctx, CloseOpts{}); err != nil {
			t.Fatal(err)
		}
		closeTook := time.Since(t0)
		deadline := time.Now().Add(10 * time.Second)
		for {
			cp.mu.Lock()
			n := len(cp.reqs)
			cp.mu.Unlock()
			if n > 0 && m.isClean() {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("held=%v: the write after the final commit was never committed", held)
			}
			time.Sleep(20 * time.Millisecond)
		}
		saved := time.Since(t0)
		t.Logf("held=%v: close %s, saved %s, freezes %d, syncs %d", held, closeTook.Round(time.Millisecond), saved.Round(time.Millisecond), g.freezes.Load(), g.syncs.Load())
		if held && (g.freezes.Load() != 0 || g.syncs.Load() != 0) {
			t.Fatalf("a held mount called the stopped guest: %d freezes, %d syncs", g.freezes.Load(), g.syncs.Load())
		}
		if held && saved > time.Second {
			t.Fatalf("a held mount took %s to save after its close", saved)
		}
	}
}
