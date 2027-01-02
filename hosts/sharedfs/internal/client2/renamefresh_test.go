package client2

import (
	"testing"
	"time"
)

// A rename to a fresh name in a dir that holds one of our lease roots does
// not wait for that lease's parked batch (uncachedTargets): the dir is
// cached complete and has no such name, so nothing depends on that lease.
func TestRenameToFreshNameSkipsSiblingLeases(t *testing.T) {
	e := newHenv(t, 3*time.Second)
	a := e.client("a", "", false, 2*time.Second)
	d := leasedDir(t, a, "sib")
	sharedMkdir(t, a, 1, "S")
	entered, release := holdBatches(t, d) // before the create: its batch leaves by itself soon
	if _, errno := lcreate(t, a, d, "f", "x"); errno != 0 {
		t.Fatal(errno)
	}
	go a.flushFor(d)
	waitClosed(t, entered, "batch parked")
	res := make(chan error, 1)
	go func() {
		e := a.renameEntry(1, "S", 1, "fresh", 0)
		if e != 0 {
			res <- e
		} else {
			res <- nil
		}
	}()
	select {
	case err := <-res:
		if err != nil {
			t.Fatalf("rename: %v", err)
		}
	case <-time.After(1500 * time.Millisecond):
		release()
		t.Fatal("rename of S to a fresh name in / waited for the unrelated lease root's parked batch")
	}
}
