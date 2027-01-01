package client2

import (
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A lease root of ours whose dirent is missing from a complete parent cache
// (its mkdir answered while the stream lagged and applyLate was skipped):
// the rename over it still orders after the batch that emptied it: a
// listing is trusted only while fresh and holding every lease root of ours.
func TestRenameOverLeaseRootMissingFromCompleteListing(t *testing.T) {
	e := newHenv(t, 3*time.Second)
	a := e.client("a", "", false, 2*time.Second)
	sharedMkdir(t, a, 1, "S")
	if _, errno := a.readdir(1); errno != 0 {
		t.Fatal(errno)
	}
	a.mu.Lock()
	d := a.dirs[1]
	complete := d != nil && d.complete
	a.mu.Unlock()
	if !complete {
		t.Skip("root not cached complete")
	}
	a.testRecv.hold() // stream lags: settle fails, applyLate runs
	var once sync.Once
	h := func(c *Client) {
		if c != a {
			return
		}
		once.Do(func() {
			c.fillMu.Lock() // a fill in progress: applyLate's TryRLock fails
			go func() { time.Sleep(50 * time.Millisecond); c.fillMu.Unlock() }()
		})
	}
	testLateHook.Store(&h)
	defer testLateHook.Store(nil)
	in, _, errno := a.createEntry(wire2.OMkdir, 1, "T", 0o755, 0, 0, false, "", 0)
	if errno != 0 {
		t.Fatal(errno)
	}
	time.Sleep(100 * time.Millisecond)
	if a.childAny(1, "T") != 0 {
		t.Skip("dirent present: applyLate was not skipped")
	}
	T := in.Ino
	a.requestLease(T, "test")
	waitLease(t, a, T)
	if a.childAny(1, "T") != 0 {
		t.Skip("dirent present after the lease load")
	}
	if _, errno := lcreate(t, a, T, "x", ""); errno != 0 {
		t.Fatal(errno)
	}
	if errno := a.flushFor(T); errno != 0 {
		t.Fatal(errno)
	}
	entered, release := holdBatches(t, T) // before the unlink: its batch leaves by itself soon
	if handled, errno := a.leasedUnlink(T, "x"); !handled || errno != 0 {
		t.Fatalf("leased unlink: %v %v", handled, errno)
	}
	go a.flushFor(T)
	waitClosed(t, entered, "batch parked")
	go func() { time.Sleep(500 * time.Millisecond); release() }()
	if errno := a.renameEntry(1, "S", 1, "T", 0); errno != 0 {
		t.Fatalf("rename S over our emptied lease root T: %v", errno)
	}
}
