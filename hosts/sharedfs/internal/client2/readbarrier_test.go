package client2

import (
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// heldCreate: a lease on a new dir and a file created in it under the lease,
// its create still held for its first publish (in no batch yet).
func heldCreate(t *testing.T) (*Client, *lease, uint64) {
	t.Helper()
	a, _, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "d")
	a.requestLease(d, "test")
	l := waitLease(t, a, d)
	in, _, handled, errno := a.leasedNew(wire2.OCreate, d, "f", 0o644, 0, 0, true, "")
	if !handled || errno != 0 {
		t.Fatalf("leased create: handled=%v errno=%v", handled, errno)
	}
	l.mu.Lock()
	_, held := l.held[in.Ino]
	l.mu.Unlock()
	if !held {
		t.Fatal("the create is not held")
	}
	return a, l, in.Ino
}

// A getattr that finds the lease unreadable (no renew confirmed for a TTL)
// goes to metad after the lease's queued ops commit. A renew landing while
// it waits made the lease readable again and ended the wait early: the read
// reached metad before the held create, and the create+write that had just
// succeeded failed with ENOENT.
func TestReadBarrierOutlastsRenew(t *testing.T) {
	a, l, ino := heldCreate(t)
	a.testNoRenew = true
	l.mu.Lock()
	l.renewedAt = time.Now().Add(-2 * l.ttl)
	l.mu.Unlock()
	got := make(chan syscall.Errno, 1)
	go func() {
		_, e := a.getattr(ino, true)
		got <- e
	}()
	time.Sleep(50 * time.Millisecond) // the getattr waits in readBarrier
	l.mu.Lock()
	l.renewedAt = time.Now() // a late renew lands
	l.cond.Broadcast()
	l.mu.Unlock()
	select {
	case e := <-got:
		if e != 0 {
			t.Fatalf("getattr of a file created under the lease: %v", e)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("getattr did not return")
	}
}

// A getattr that misses the cache of a loaded dir of a readable lease (the
// lease was unreadable when the caller looked, or the record is gone from
// the cache) asks metad only after the lease's queued ops commit, and
// without waiting out the create's hold.
func TestReadBarrierLoadedDirMiss(t *testing.T) {
	a, _, ino := heldCreate(t)
	a.mu.Lock()
	delete(a.inodes, ino)
	a.mu.Unlock()
	t0 := time.Now()
	if _, e := a.getattr(ino, true); e != 0 {
		t.Fatalf("getattr of a file created under the lease: %v", e)
	}
	if d := time.Since(t0); d >= createHold {
		t.Fatalf("getattr waited %v: the held create was not sent at once", d)
	}
}
