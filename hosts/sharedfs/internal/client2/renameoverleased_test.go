package client2

import (
	"testing"
	"time"
)

// A rename over an empty leased dir T (its parent not leased) depends on
// the batch of T's lease that emptied it: with that batch parked at metad
// the rename waits for it (shared() covers the target), then succeeds.
func TestRenameOverDirEmptiedUnderLeaseWaitsForItsBatch(t *testing.T) {
	for _, cached := range []bool{false, true} { // T's dentry in this client's cache, or not
		e := newHenv(t, 3*time.Second)
		a := e.client("a", "", false, 2*time.Second)
		d := leasedDir(t, a, "T")
		if cached {
			if in, errno := a.lookupAt(1, "T", true); errno != 0 || in.Ino != d {
				t.Fatalf("lookup T: %v %+v", errno, in)
			}
			if a.childAny(1, "T") != d {
				t.Fatal("T not in the dentry cache")
			}
		}
		if _, errno := lcreate(t, a, d, "x", ""); errno != 0 {
			t.Fatal(errno)
		}
		if errno := a.flushFor(d); errno != 0 {
			t.Fatal(errno)
		}
		sharedMkdir(t, a, 1, "S")
		entered, release := holdBatches(t, d) // before the unlink: its batch leaves by itself soon
		handled, errno := a.leasedUnlink(d, "x")
		if !handled || errno != 0 {
			t.Fatalf("leased unlink: handled=%v errno=%v", handled, errno)
		}
		go a.flushFor(d)
		waitClosed(t, entered, "batch parked")
		go func() { time.Sleep(500 * time.Millisecond); release() }()
		if errno := a.renameEntry(1, "S", 1, "T", 0); errno != 0 {
			t.Fatalf("cached=%v: rename S over the (locally empty) leased dir T: %v", cached, errno)
		}
		release()
	}
}
