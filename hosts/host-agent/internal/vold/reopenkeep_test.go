//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"os"
	"testing"
	"time"
)

// An unflushed generation reopened for a boot holds the only copy of the last
// session's writes. A discarding close retires it and they are gone, which is
// why a host-agent boot that fails never discards one; closed without a
// discard it keeps them, and commits them once the control plane answers.
func TestReopenedUnflushedGenerationKeepsItsWritesThroughAClose(t *testing.T) {
	for _, discard := range []bool{true, false} {
		r := newReopenRig(t)
		cpDown := errors.New("control plane down")
		r.cp.fail.Store(&cpDown) // the frozen epoch cannot land for now
		done := r.open(context.Background())
		time.Sleep(100 * time.Millisecond)
		close(r.cp.release)
		o := await(t, done)
		if o.err != nil {
			t.Fatalf("reopen: %v", o.err)
		}
		m := o.m
		if m.st.Generation != 2 {
			t.Fatalf("opened gen %d, want the reopened 2", m.st.Generation)
		}
		got := make([]byte, 4096)
		if err := m.readAt(context.Background(), got, 2*BlockSize); err != nil || !bytes.Equal(got, r.last) {
			t.Fatalf("the reopened device lacks the session's last writes (%v)", err)
		}

		// The boot fails elsewhere and closes what it opened.
		if err := m.Close(context.Background(), CloseOpts{Discard: discard}); err != nil {
			t.Fatalf("close: %v", err)
		}
		time.Sleep(200 * time.Millisecond)
		_, registered := r.d.GetGen("vm_rt", 2)
		_, dirErr := os.Stat(m.dir)
		kept := registered || dirErr == nil
		if discard {
			if kept {
				t.Fatal("a discarding close kept the generation; the host-agent's rule rests on it not doing so")
			}
			continue
		}
		if !kept || m.isClean() {
			t.Fatalf("a close without a discard lost the writes (registered=%v dir=%v clean=%v)", registered, dirErr, m.isClean())
		}
		r.cp.fail.Store(nil) // the control plane answers again
		deadline := time.Now().Add(15 * time.Second)
		for !m.isClean() {
			if time.Now().After(deadline) {
				t.Fatal("the kept writes were never committed")
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
}
