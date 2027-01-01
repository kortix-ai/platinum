package client2

import (
	"sync/atomic"
	"syscall"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
)

// A rename whose commit applied but reported a store timeout: metad answers
// EUNKNOWN (bf24f28), the client re-sends the same id, and that copy is shed
// (EBUSY, nothing done this time). The client's EBUSY retry must keep the id:
// under a fresh one the rename runs again, finds the source gone (ENOENT) and
// the caller is told a committed rename failed (the swarm's unrecorded ref
// update).
func TestShedResendKeepsTheRequestID(t *testing.T) {
	e := newCasEnv(t)
	c := e.client("C", "", false, 0)
	d := sharedMkdir(t, c, 1, "refs")
	f, _, errno := c.Create(d, "r.lock", 0o644, true, false)
	if errno != 0 {
		t.Fatal(errno)
	}
	f.Close()
	mk, ok := e.kv.(interface{ InjectCommitThenTimeout(int32) })
	if !ok {
		t.Skip("needs the in-memory store")
	}
	var calls atomic.Int32
	metad.SetShedHook(func(round int) bool {
		n := calls.Add(1)
		// 1: the first attempt (commits, reports unknown); 2: its retry
		// round (shed: EUNKNOWN); 3: the client's same-id resend (shed:
		// EBUSY); later: admitted
		return n == 2 || n == 3
	})
	defer func() { metad.SetShedHook(nil) }()
	mk.InjectCommitThenTimeout(1)
	if errno := c.Rename(d, "r.lock", d, "r", 0); errno != 0 {
		t.Fatalf("rename: %v (calls %d): a committed rename reported as failed", errno, calls.Load())
	}
	if calls.Load() < 4 {
		t.Fatalf("the fault path was not taken (calls %d)", calls.Load())
	}
}

// Same, but every copy after the first is shed until the client gives up:
// the answer must be "outcome unknown" (ETIMEDOUT), never EBUSY ("nothing
// done"), because the first copy committed.
func TestShedAfterResendIsUnknownOutcome(t *testing.T) {
	e := newCasEnv(t)
	c := e.client("C", "", false, 0)
	d := sharedMkdir(t, c, 1, "refs")
	f, _, errno := c.Create(d, "r.lock", 0o644, true, false)
	if errno != 0 {
		t.Fatal(errno)
	}
	f.Close()
	mk, ok := e.kv.(interface{ InjectCommitThenTimeout(int32) })
	if !ok {
		t.Skip("needs the in-memory store")
	}
	var calls atomic.Int32
	metad.SetShedHook(func(round int) bool { return calls.Add(1) >= 2 })
	defer func() { metad.SetShedHook(nil) }()
	mk.InjectCommitThenTimeout(1)
	errno = c.Rename(d, "r.lock", d, "r", 0)
	metad.SetShedHook(nil)
	if errno != syscall.ETIMEDOUT {
		t.Fatalf("rename whose first copy committed, every resend shed: %v, want ETIMEDOUT (outcome unknown)", errno)
	}
	if in, e := c.lookupAt(d, "r", true); e != 0 || in == nil {
		t.Fatalf("the rename did commit: lookup %v", e)
	}
}
