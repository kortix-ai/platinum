package client2

import (
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
)

var (
	wrB0 = &fuse.FileLock{Start: 0, End: 0, Typ: fWrlck}
	rdB0 = &fuse.FileLock{Start: 0, End: 0, Typ: fRdlck}
	unB0 = &fuse.FileLock{Start: 0, End: 0, Typ: fUnlck}
)

// A lease holder serves its files' locks itself; another mount's lock on
// one recalls the lease, the served locks are taken at metad on the way,
// and from then on both mounts see each other's locks there.
func TestServedLocksCoherentAcrossMounts(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "d")
	a.requestLease(d, "test")
	waitLease(t, a, d)
	ino, errno := a.LibCreateFile(d, "db", []byte("x"))
	if errno != 0 {
		t.Fatal(errno)
	}
	must := func(e syscall.Errno) {
		t.Helper()
		if e != 0 {
			t.Fatal(e)
		}
	}
	// owner 1 write-locks byte 0, owner 2 read-locks byte 0 and fails
	must(a.setlk(bg, ino, 1, wrB0, 0, false))
	if e := a.setlk(bg, ino, 2, rdB0, 0, false); e != syscall.EAGAIN {
		t.Fatalf("owner 2 read lock over owner 1's write lock: %v, want EAGAIN", e)
	}
	var out fuse.FileLock
	must(a.getlk(ino, 2, rdB0, 0, &out))
	if out.Typ != fWrlck {
		t.Fatalf("getlk: %+v, want owner 1's write lock", out)
	}
	// unlock / relock rounds: all served here
	for i := 0; i < 10; i++ {
		must(a.setlk(bg, ino, 1, unB0, 0, false))
		must(a.setlk(bg, ino, 2, rdB0, 0, false))
		must(a.setlk(bg, ino, 2, unB0, 0, false))
		must(a.setlk(bg, ino, 1, wrB0, 0, false))
	}
	if a.stats.dlockFiles.Load() != 1 || a.stats.dlockOps.Load() < 40 {
		t.Fatalf("served: %d files, %d ops", a.stats.dlockFiles.Load(), a.stats.dlockOps.Load())
	}
	// b, another mount: its try-lock recalls a's lease and finds a's lock
	if e := b.setlk(bg, ino, 7, wrB0, 0, false); e != syscall.EAGAIN {
		t.Fatalf("b took a write lock a holds: %v", e)
	}
	waitFor(t, func() bool { return a.leaseFor(d) == nil })
	var bo fuse.FileLock
	must(b.getlk(ino, 7, rdB0, 0, &bo))
	if bo.Typ != fWrlck {
		t.Fatalf("b's getlk: %+v, want a's write lock", bo)
	}
	// a's lock now lives at metad: a's unlock goes there and frees b
	got := make(chan syscall.Errno, 1)
	go func() { got <- b.setlk(bg, ino, 7, wrB0, 0, true) }()
	must(a.setlk(bg, ino, 1, unB0, 0, false))
	must(<-got)
	if e := a.setlk(bg, ino, 1, rdB0, 0, false); e != syscall.EAGAIN {
		t.Fatalf("a read-locked under b's write lock: %v", e)
	}
	must(b.setlk(bg, ino, 7, unB0, 0, false))
	must(a.setlk(bg, ino, 1, rdB0, 0, false))
}

// A lease lost while it serves locks loses them: their lock ops fail EIO
// (until the file is closed), as a lock whose lock lease lapsed.
func TestServedLocksLostWithTheirLease(t *testing.T) {
	a, _, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "d")
	a.requestLease(d, "test")
	l := waitLease(t, a, d)
	ino, errno := a.LibCreateFile(d, "db", []byte("x"))
	if errno != 0 {
		t.Fatal(errno)
	}
	if e := a.setlk(bg, ino, 1, wrB0, 0, false); e != 0 {
		t.Fatal(e)
	}
	if a.stats.dlockOps.Load() == 0 {
		t.Fatal("the lock was not served under the lease")
	}
	a.leaseLost(l, "test: broken at metad", true)
	if e := a.setlk(bg, ino, 1, unB0, 0, false); e != syscall.EIO {
		t.Fatalf("unlock of a lock lost with its lease: %v, want EIO", e)
	}
	if e := a.setlk(bg, ino, 2, wrB0, 0, false); e != 0 {
		t.Fatalf("another owner's lock after the loss: %v", e) // at metad now
	}
}

// A file whose delegation ended with a recall of its lease cools: under the
// lease taken again it is not served (its locks go to metad), so another
// mount locking it does not cost the holder its lease again.
func TestRecalledServedFileCools(t *testing.T) {
	a, b, _ := realPair(t, func(c *metad.Config) { c.Cool = time.Millisecond })
	d := sharedMkdir(t, a, 1, "d")
	a.requestLease(d, "test")
	waitLease(t, a, d)
	ino, errno := a.LibCreateFile(d, "db", []byte("x"))
	if errno != 0 {
		t.Fatal(errno)
	}
	if e := a.setlk(bg, ino, 1, wrB0, 0, false); e != 0 {
		t.Fatal(e)
	}
	if e := a.setlk(bg, ino, 1, unB0, 0, false); e != 0 {
		t.Fatal(e)
	}
	if a.stats.dlockFiles.Load() != 1 {
		t.Fatal("not served")
	}
	if e := b.setlk(bg, ino, 7, wrB0, 0, false); e != 0 { // recalls a's lease
		t.Fatal(e)
	}
	waitFor(t, func() bool { return a.leaseFor(d) == nil })
	if e := b.setlk(bg, ino, 7, unB0, 0, false); e != 0 {
		t.Fatal(e)
	}
	waitFor(t, func() bool { // past the directory's own cool-downs (client and metad)
		a.dl.lmu.Lock()
		delete(a.dl.hot, d)
		delete(a.dl.backoff, d)
		a.dl.lmu.Unlock()
		a.requestLease(d, "test")
		time.Sleep(20 * time.Millisecond)
		return a.leaseFor(d) != nil
	})
	if e := a.setlk(bg, ino, 1, wrB0, 0, false); e != 0 {
		t.Fatal(e)
	}
	if n := a.stats.dlockFiles.Load(); n != 1 {
		t.Fatalf("the recalled file was served again (%d delegations)", n)
	}
	recalls := a.stats.recalls.Load()
	if e := b.setlk(bg, ino, 7, rdB0, 0, false); e != syscall.EAGAIN {
		t.Fatalf("b over a's write lock at metad: %v, want EAGAIN", e)
	}
	if a.leaseFor(d) == nil || a.stats.recalls.Load() != recalls {
		t.Fatal("b's lock on a file not served recalled a's lease")
	}
}
