//go:build linux

package vold

import (
	"context"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
)

// A discarding detach holds the mount's commits, unmounts the guest (whose
// writeback FLUSHes), then closes with Discard. The discarded writes must
// never land, however long the device takes to stop. The control run shows
// the same flush does commit once nothing holds it.
func TestDiscardingCloseNeverCommitsTheHeldFlush(t *testing.T) {
	slow := func(*ublk.Device) error { time.Sleep(400 * time.Millisecond); return nil }
	prev := stopDevice
	stopDevice = slow
	t.Cleanup(func() { stopDevice = prev })

	run := func(discard bool) int {
		m, cp, _ := newFastMount(t, 4*BlockSize, true)
		m.startLoop()
		if err := m.writeAt(context.Background(), []byte("the caller threw this away"), 9*UnitSize); err != nil {
			t.Fatal(err)
		}
		if discard {
			m.Hold(MaxHold)
		}
		m.flushCh <- struct{}{} // the guest unmount's writeback
		time.Sleep(300 * time.Millisecond)
		m.dev = &ublk.Device{}
		if err := m.Close(context.Background(), CloseOpts{Discard: discard}); err != nil {
			t.Fatal(err)
		}
		if !discard {
			// A kept mount commits its flush after the close.
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				cp.mu.Lock()
				n := len(cp.reqs)
				cp.mu.Unlock()
				if n > 0 {
					break
				}
				time.Sleep(20 * time.Millisecond)
			}
			m.stopLoop()
		}
		cp.mu.Lock()
		defer cp.mu.Unlock()
		return len(cp.reqs)
	}
	if n := run(false); n == 0 {
		t.Fatal("control: the flush of a kept mount never committed; the harness proves nothing")
	}
	for i := 0; i < 3; i++ {
		if n := run(true); n != 0 {
			t.Fatalf("round %d: a discarding close committed %d time(s): the discarded write landed", i, n)
		}
	}
}

// Holds are per holder: a drive-mode sync ending inside a discarding
// detach's hold must not release it, nor the detach giving up end the sync's.
func TestHoldsAreReleasedByTheirOwnHolderOnly(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	now := time.Now()
	m.HoldFor("detach:sbx", MaxHold)
	m.HoldFor("sync:1", MaxHold)
	m.HoldFor("sync:1", 0)
	if !m.held(now) {
		t.Fatal("the sync's release ended the detach's hold")
	}
	m.HoldFor("sync:2", MaxHold)
	m.HoldFor("detach:sbx", 0)
	if !m.held(now) {
		t.Fatal("the detach's release ended the sync's hold")
	}
	m.HoldFor("sync:2", 0)
	if m.held(now) {
		t.Fatal("held with no holder left")
	}
	m.Hold(20 * time.Millisecond) // the unnamed holder, and it expires
	if !m.held(time.Now()) || m.held(time.Now().Add(50*time.Millisecond)) {
		t.Fatal("an unnamed hold neither holds nor expires as before")
	}
}

// A host agent killed mid-sync never releases its holds: the next agent ends
// them all, and a commit is no longer held back by any.
func TestReleaseHoldsEndsEveryHolder(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	m.HoldFor("sync:7", MaxHold)
	m.HoldFor(StepHolderPrefix+"3", MaxHold)
	m.Hold(MaxHold)
	m.ReleaseHolds()
	if m.held(time.Now()) {
		t.Fatal("a hold of the dead agent outlived ReleaseHolds")
	}
	m.HoldFor("sync:1", MaxHold) // the new agent's own holds still work
	if !m.held(time.Now()) {
		t.Fatal("a hold taken after ReleaseHolds does not hold")
	}
}
