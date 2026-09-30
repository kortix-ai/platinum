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
