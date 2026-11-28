package client2

import (
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// An O_EXCL create (a lock file) in a leased dir is committed at metad
// before it returns: when the lease is broken right after (a partition
// longer than its TTL, another client writes the dir), the lock is there at
// metad and is never in a loss report. The create of an ordinary file just
// before it, queued in the same lease, committed with it.
func TestLockCreateNeverReportedLost(t *testing.T) {
	e := newHenv(t, 2*time.Second)
	a := e.client("a", "", true, 1500*time.Millisecond)
	b := e.client("b", "", false, 3*time.Second)
	d := leasedDir(t, a, "locks")
	if _, errno := lcreate(t, a, d, "before", "x"); errno != 0 {
		t.Fatal(errno)
	}
	f, _, errno := a.Create(d, "ref.lock", 0o644, true, false)
	if errno != 0 {
		t.Fatalf("O_EXCL create: %v", errno)
	}
	lockIno := f.Ino
	// committed already: visible to another client right now
	r, errno := b.call(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "ref.lock"})
	if errno != 0 || r.Inode.Ino != lockIno {
		t.Fatalf("lock at metad right after the create returned: %v %+v", errno, r)
	}
	if _, errno := b.call(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "before"}); errno != 0 {
		t.Fatalf("the queued create before the lock: %v", errno)
	}
	// the lease is broken right after
	e.cut()
	time.Sleep(2500 * time.Millisecond)
	bino, _ := b.allocIno()
	if _, errno := b.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "fromB", Mode: 0o644, NewIno: bino}); errno != 0 {
		t.Fatalf("B create in the expired subtree: %v", errno)
	}
	e.heal()
	time.Sleep(1500 * time.Millisecond)
	for _, l := range a.Losses() {
		if l.Name == "ref.lock" {
			t.Fatalf("the lock create was reported lost: %+v", l)
		}
	}
	r, errno = b.call(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "ref.lock"})
	if errno != 0 || r.Inode.Ino != lockIno {
		t.Fatalf("lock after the loss: %v", errno)
	}
	f.Close()
}

// A file created under a lease that was then lost (reported) may by now be
// another client's name: the creator's own cleanup (unlink) of that name
// fails ESTALE instead of removing the other client's file.
func TestCleanupAfterLossIsConditional(t *testing.T) {
	e := newHenv(t, 2*time.Second)
	a := e.client("a", "", true, 1500*time.Millisecond)
	b := e.client("b", "", false, 3*time.Second)
	d := leasedDir(t, a, "tmp")
	e.cut()
	if _, errno := lcreate(t, a, d, "x.tmp", "a's"); errno != 0 { // acknowledged from the lease, never committed
		t.Fatal(errno)
	}
	time.Sleep(2500 * time.Millisecond) // expired at metad
	bino, _ := b.allocIno()
	if _, errno := b.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "x.tmp", Mode: 0o644, NewIno: bino}); errno != 0 {
		t.Fatalf("B create of the same name: %v", errno)
	}
	e.heal()
	waitFor(t, func() bool { return a.stats.leaseLosses.Load() == 1 })
	if errno := a.Unlink(d, "x.tmp"); errno != syscall.ESTALE {
		t.Fatalf("a's cleanup of the name it lost: %v, want ESTALE", errno)
	}
	r, errno := b.call(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "x.tmp"})
	if errno != 0 || r.Inode.Ino != bino {
		t.Fatalf("B's file after a's cleanup: %v", errno)
	}
}

// The ref update's last step, renaming the lock file into place, is
// committed before it returns, even in a leased dir: when the lease is
// broken right after, the updated ref is at metad and in no loss report.
func TestLockRenameNeverReportedLost(t *testing.T) {
	e := newHenv(t, 2*time.Second)
	a := e.client("a", "", true, 1500*time.Millisecond)
	b := e.client("b", "", false, 3*time.Second)
	d := leasedDir(t, a, "refs")
	f, _, errno := a.Create(d, "main.lock", 0o644, true, false)
	if errno != 0 {
		t.Fatal(errno)
	}
	f.WriteAt([]byte("new"), 0)
	f.Close()
	if errno := a.Rename(d, "main.lock", d, "main", 0); errno != 0 {
		t.Fatalf("rename: %v", errno)
	}
	r, errno := b.call(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "main"})
	if errno != 0 || r.Inode.Ino != f.Ino {
		t.Fatalf("ref at metad right after the rename returned: %v", errno)
	}
	e.cut()
	time.Sleep(2500 * time.Millisecond)
	bino, _ := b.allocIno()
	b.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "fromB", Mode: 0o644, NewIno: bino})
	e.heal()
	time.Sleep(1500 * time.Millisecond)
	for _, l := range a.Losses() {
		if l.Name == "main.lock" || l.Name2 == "main" {
			t.Fatalf("the ref update was reported lost: %+v", l)
		}
	}
}

func TestLockNames(t *testing.T) {
	for _, n := range []string{"index.lock", "HEAD.lock", "packed-refs.lock", "shallow.lock", "main.lock", "r0021.lock"} {
		if !isLockName(n) {
			t.Errorf("%s is not a lock name", n)
		}
	}
	for _, n := range []string{"index", "x.tmp", "lock", "package-lock.json", "yarn.lock.tmp"} {
		if isLockName(n) {
			t.Errorf("%s is a lock name", n)
		}
	}
}
