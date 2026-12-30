package client2

import (
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A host cut off from metad holding locks (a partition: nothing closed).
// Shorter than the lock lease, it keeps them: nothing fails. Longer, it is
// told they are lost: lock ops on them and writes through the files that
// took them fail EIO until those files are closed; reads and other files
// go on, and the file reopened locks afresh. The store and lease are those
// of the host-death tests (lockhostdeath_test.go).

// openH opens ino on c as the kernel's OPEN would (a file handle).
func openH(t *testing.T, c *Client, ino uint64) *handle {
	t.Helper()
	fd, err := c.file(ino)
	if err != nil {
		t.Fatal(err)
	}
	fd.mu.Lock()
	fd.ensureCurrent()
	fd.addOpen()
	fd.writers++
	fd.mu.Unlock()
	return &handle{n: &node{c: c, ino: ino}, fd: fd, write: true}
}

// closeH closes h as the kernel's FLUSH and RELEASE would: owner's locks
// on the file go.
func closeH(h *handle, owners ...uint64) {
	for _, o := range owners {
		h.n.c.dropLocks(h.n.ino, o, "f", "p")
	}
	h.Release(bg)
}

func hwrite(h *handle, s string) syscall.Errno {
	_, errno := h.Write(bg, []byte(s), 0)
	return errno
}

func TestLockPartitionShorterThanLeaseKeepsLocks(t *testing.T) {
	e := newLockHost(t)
	a, px := e.host("hostA", true)
	obs, _ := e.host("obs", false)
	ino := e.file(obs, "short")
	h := openH(t, a, ino)
	if errno := h.Setlk(bg, 11, flockW, fuse.FUSE_LK_FLOCK); errno != 0 {
		t.Fatal(errno)
	}
	if errno := h.Setlk(bg, 12, posixW(0, 99), 0); errno != 0 {
		t.Fatal(errno)
	}
	time.Sleep(time.Second)
	cut := crash(px, false)
	time.Sleep(e.ttl / 2)
	if errno := hwrite(h, "during"); errno != 0 {
		t.Fatalf("write during a partition shorter than the lease: %v", errno)
	}
	px.Heal()
	t.Logf("partition healed after %v (lease %v)", time.Since(cut).Round(time.Millisecond), e.ttl)
	// past the lease from the cut: renewals after the heal kept them
	time.Sleep(e.ttl/2 + 3*time.Second)
	if h := deathHolder(t, obs, ino, wire2.LockFlock, 0, 0); h == nil || h.Cid != a.cfg.ID {
		t.Fatalf("flock holder after the heal %+v, want a", h)
	}
	if h := deathHolder(t, obs, ino, wire2.LockPosix, 0, 100); h == nil || h.Cid != a.cfg.ID {
		t.Fatalf("posix holder after the heal %+v, want a", h)
	}
	for _, k := range []lockKey{{ino, 11, "f"}, {ino, 12, "p"}} {
		if lostNoted(a, k) || !a.holdsLock(k.ino, k.owner, k.space) {
			t.Fatalf("lock %+v not held after a partition shorter than the lease", k)
		}
	}
	if errno := hwrite(h, "after"); errno != 0 {
		t.Fatalf("write after the heal: %v", errno)
	}
	if errno := h.Fsync(bg, 0); errno != 0 {
		t.Fatalf("fsync after the heal: %v", errno)
	}
	if errno := obs.setlk(bg, ino, 22, flockW, fuse.FUSE_LK_FLOCK, false); errno != syscall.EAGAIN {
		t.Fatalf("another host's try-lock: %v, want EAGAIN", errno)
	}
	if errno := h.Setlk(bg, 11, flockU, fuse.FUSE_LK_FLOCK); errno != 0 {
		t.Fatalf("unlock after the heal: %v", errno)
	}
	if errno := h.Setlk(bg, 12, posixU(0, 99), 0); errno != 0 {
		t.Fatalf("posix unlock after the heal: %v", errno)
	}
	if n := a.stats.locksLost.Load(); n != 0 {
		t.Fatalf("%d locks marked lost", n)
	}
	closeH(h, 11, 12)
}

func TestLockPartitionLongerThanLeaseLosesLocks(t *testing.T) {
	e := newLockHost(t)
	a, px := e.host("hostA", true)
	obs, _ := e.host("obs", false)
	f1 := e.file(obs, "long1") // flock through h1
	f2 := e.file(obs, "long2") // posix lock through h2
	f3 := e.file(obs, "plain") // never locked
	h1, h2, h3 := openH(t, a, f1), openH(t, a, f2), openH(t, a, f3)
	if errno := h1.Setlk(bg, 11, flockW, fuse.FUSE_LK_FLOCK); errno != 0 {
		t.Fatal(errno)
	}
	if errno := h2.Setlk(bg, 12, posixW(0, 99), 0); errno != 0 {
		t.Fatal(errno)
	}
	if errno := hwrite(h1, "under the lock"); errno != 0 {
		t.Fatal(errno)
	}
	time.Sleep(time.Second)
	cut := crash(px, false)
	// another host takes both at their expiry
	got := make(chan syscall.Errno, 2)
	go func() { got <- obs.setlk(bg, f1, 21, flockW, fuse.FUSE_LK_FLOCK, true) }()
	go func() { got <- obs.setlk(bg, f2, 22, posixW(0, 99), 0, true) }()
	for i := 0; i < 2; i++ {
		select {
		case errno := <-got:
			if errno != 0 {
				t.Fatalf("other host's lock: %v", errno)
			}
		case <-time.After(e.ttl + 15*time.Second):
			t.Fatal("other host never got the locks")
		}
	}
	took := time.Since(cut)
	if took < e.ttl-2*time.Second {
		t.Fatalf("other host got the locks %v after the cut: before the lease", took)
	}
	// still cut off: the write through h1 is refused, its bound passed
	if errno := hwrite(h1, "stale"); errno != syscall.EIO {
		t.Fatalf("write through the file that lost its flock: %v, want EIO", errno)
	}
	px.Heal()
	// h2 was not touched: a renew answered after the heal tells a its
	// posix lock is gone
	if !waitLostNoted(a, lockKey{f2, 12, "p"}, 10*time.Second) {
		t.Fatal("not told by a renew that the posix lock is lost")
	}
	if a.holdsLock(f1, 11, "f") || a.holdsLock(f2, 12, "p") {
		t.Fatal("lock table still says it holds the lost locks")
	}
	for _, c := range []struct {
		name  string
		errno syscall.Errno
	}{
		{"write h1", hwrite(h1, "x")},
		{"write h2", hwrite(h2, "x")},
		{"fsync h2", h2.Fsync(bg, 0)},
		{"fallocate h1", h1.Allocate(bg, 0, 10, 0)},
		{"re-lock flock", h1.Setlk(bg, 11, flockW, fuse.FUSE_LK_FLOCK)},
		{"unlock flock", h1.Setlk(bg, 11, flockU, fuse.FUSE_LK_FLOCK)},
		{"re-lock posix", h2.Setlk(bg, 12, posixW(0, 99), 0)},
		{"unlock posix", h2.Setlk(bg, 12, posixU(0, 99), 0)},
	} {
		if c.errno != syscall.EIO {
			t.Fatalf("%s after the loss: %v, want EIO", c.name, c.errno)
		}
	}
	// reads, other files and other owners go on
	buf := make([]byte, 4)
	if _, errno := h1.Read(bg, buf, 0); errno != 0 {
		t.Fatalf("read through h1: %v", errno)
	}
	if errno := hwrite(h3, "fine"); errno != 0 {
		t.Fatalf("write to a file never locked: %v", errno)
	}
	if errno := a.setlk(bg, f3, 13, flockW, fuse.FUSE_LK_FLOCK, false); errno != 0 {
		t.Fatalf("lock of another file: %v", errno)
	}
	if errno := a.setlk(bg, f1, 14, posixW(0, 9), 0, false); errno != 0 {
		t.Fatalf("another owner's posix lock of f1 (obs holds its flock only): %v", errno)
	}
	if errno := a.setlk(bg, f1, 14, posixU(0, 9), 0, false); errno != 0 {
		t.Fatal(errno)
	}
	// the other host is the only holder
	if h := deathHolder(t, a, f1, wire2.LockFlock, 0, 0); h == nil || h.Cid != obs.cfg.ID {
		t.Fatalf("flock holder %+v, want obs", h)
	}
	if h := deathHolder(t, a, f2, wire2.LockPosix, 0, 100); h == nil || h.Cid != obs.cfg.ID {
		t.Fatalf("posix holder %+v, want obs", h)
	}
	// closed and reopened: a fresh lock works once the other host lets go
	closeH(h1, 11)
	closeH(h2, 12)
	h1, h2 = openH(t, a, f1), openH(t, a, f2)
	if errno := h1.Setlk(bg, 11, flockW, fuse.FUSE_LK_FLOCK); errno != syscall.EAGAIN {
		t.Fatalf("reopened try-lock while the other host holds it: %v, want EAGAIN", errno)
	}
	if errno := obs.setlk(bg, f1, 21, flockU, fuse.FUSE_LK_FLOCK, false); errno != 0 {
		t.Fatal(errno)
	}
	if errno := obs.setlk(bg, f2, 22, posixU(0, 99), 0, false); errno != 0 {
		t.Fatal(errno)
	}
	if errno := h1.Setlk(bg, 11, flockW, fuse.FUSE_LK_FLOCK); errno != 0 {
		t.Fatalf("reopened flock: %v", errno)
	}
	if errno := h2.Setlk(bg, 12, posixW(0, 99), 0); errno != 0 {
		t.Fatalf("reopened posix lock: %v", errno)
	}
	if errno := hwrite(h1, "fresh"); errno != 0 {
		t.Fatalf("write under the fresh lock: %v", errno)
	}
	if errno := obs.setlk(bg, f1, 21, flockW, fuse.FUSE_LK_FLOCK, false); errno != syscall.EAGAIN {
		t.Fatalf("other host's try-lock of the fresh flock: %v, want EAGAIN", errno)
	}
	t.Logf("locks lost %d; other host granted %v after the cut (lease %v)", a.stats.locksLost.Load(), took.Round(time.Millisecond), e.ttl)
	closeH(h1, 11)
	closeH(h2, 12)
	closeH(h3)
}

// A lock this mount released by range unlocks is forgotten with the last of
// them. A renew from a metad that does not report extends every lock granted
// before it.
func TestLockRenewReportRangeUnlockAndOldMetad(t *testing.T) {
	e := newLockHost(t)
	a, _ := e.host("hostA", false)
	ino := e.file(a, "ranges")
	k := lockKey{ino, 12, "p"}
	if errno := a.setlk(bg, ino, 12, posixW(0, 9), 0, false); errno != 0 {
		t.Fatal(errno)
	}
	if errno := a.setlk(bg, ino, 13, posixW(20, 29), 0, false); errno != 0 {
		t.Fatal(errno)
	}
	for _, u := range []*fuse.FileLock{posixU(0, 4), posixU(5, 9)} {
		if errno := a.setlk(bg, ino, 12, u, 0, false); errno != 0 {
			t.Fatal(errno)
		}
	}
	if held, lost := a.lockState(k); held || lost {
		t.Fatalf("a lock released by range unlocks: held %v lost %v, want neither", held, lost)
	}
	// past a lease owner 13 has its lock still, and 12 may lock again
	time.Sleep(e.ttl + 2*time.Second)
	if !a.holdsLock(ino, 13, "p") {
		t.Fatal("a renewed lock is not held")
	}
	if errno := a.setlk(bg, ino, 12, posixW(0, 9), 0, false); errno != 0 {
		t.Fatalf("re-lock of the range-unlocked owner: %v", errno)
	}
	if errno := a.setlk(bg, ino, 12, posixU(0, 4), 0, false); errno != 0 || !a.holdsLock(ino, 12, "p") {
		t.Fatalf("an unlock of a part of it: %v, or it is not held any more", errno)
	}

	// old metad: an answered renew with no report renews what was granted
	// before it, even past its bound
	k2 := lockKey{ino, 13, "p"}
	a.locks.mu.Lock()
	a.locks.held[k2].until = time.Now().Add(-time.Second)
	a.locks.mu.Unlock()
	a.locksRenewed(a.lockSeq(), time.Now(), &wire2.RespL{})
	if !a.holdsLock(ino, 13, "p") {
		t.Fatal("lock renewed by a metad without a report counted lost")
	}
	if n := a.stats.locksLost.Load(); n != 0 {
		t.Fatalf("%d locks marked lost", n)
	}
}

// A lock is lost with nothing left to save. The open file says so until it is
// closed, also when the lock's owner is gone by another close; the program may
// ask by its close only.
func TestOpenFileThatLostItsLockSaysSo(t *testing.T) {
	e := newLockHost(t, func(c *metad.Config) { c.LeaseTTL = 2 * time.Second })
	a, px := e.host("hostA", true)
	obs, _ := e.host("obs", false)
	ino := e.file(obs, "f")
	h, plain := openH(t, a, ino), openH(t, a, ino)
	reads := openH(t, a, ino)
	reads.write = false
	if errno := hwrite(h, "saved"); errno != 0 || h.Fsync(bg, 0) != 0 {
		t.Fatal(errno)
	}
	if errno := h.Setlk(bg, 1, posixW(0, 9), 0); errno != 0 {
		t.Fatal(errno)
	}
	if errno := reads.Setlk(bg, 2, &fuse.FileLock{Typ: fRdlck, Start: 20, End: 29}, 0); errno != 0 {
		t.Fatal(errno)
	}
	crash(px, false)
	time.Sleep(e.ttl + time.Second)
	px.Heal()
	for _, x := range []struct {
		name string
		h    *handle
	}{{"the writer", h}, {"the reader", reads}} {
		if errno := x.h.Flush(bg); errno != syscall.EIO {
			t.Errorf("%s: close: %v, want EIO", x.name, errno)
		}
	}
	a.dropLocks(ino, 1, "f", "p") // the owner closed the file another time
	a.dropLocks(ino, 2, "f", "p")
	for _, x := range []struct {
		name  string
		errno syscall.Errno
	}{
		{"lock", h.Setlk(bg, 1, posixW(0, 9), 0)},
		{"lock by another owner", h.Setlk(bg, 3, posixW(0, 9), 0)},
		{"unlock", h.Setlk(bg, 1, posixU(0, 9), 0)},
		{"write", hwrite(h, "x")},
		{"fsync", h.Fsync(bg, 0)},
		{"close", h.Flush(bg)},
		{"the reader's lock", reads.Setlk(bg, 2, &fuse.FileLock{Typ: fRdlck, Start: 20, End: 29}, 0)},
		{"the reader's close", reads.Flush(bg)},
	} {
		if x.errno != syscall.EIO {
			t.Errorf("%s: %v, want EIO", x.name, x.errno)
		}
	}
	if errno := plain.Flush(bg); errno != 0 {
		t.Errorf("close of a file without a lock: %v", errno)
	}
	again := openH(t, a, ino)
	if errno := again.Setlk(bg, 1, posixW(0, 9), 0); errno != 0 {
		t.Errorf("a lock after a new open: %v", errno)
	}
	if errno := hwrite(again, "again"); errno != 0 || again.Flush(bg) != 0 {
		t.Errorf("write and close after a new open: %v", errno)
	}
	for _, h := range []*handle{h, reads, plain, again} {
		closeH(h, 1)
	}
}
