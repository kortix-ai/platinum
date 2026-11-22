package client2

import (
	"strings"
	"syscall"
	"testing"
	"time"
)

// Read-your-writes across a lease release: sandbox X updates ref r under
// A's lease (lock, write, rename: acknowledged, queued); sandbox Y holds the
// lock next (taken under the lease too). The release starts while the
// connection is cut (the flush cannot land) and A's connection drops, so
// Y's read of r goes to metad. That read must show X's update (or fail),
// never the state before it: Y would build on the old base and its rename,
// which waits for the flush, would overwrite X's acknowledged update (the
// swarm's LOST UPDATE: two acknowledged updates on one base).
func TestReadDuringReleaseSeesLeasedWrites(t *testing.T) {
	e := newHenv(t, 3*time.Second)
	a := e.client("a", "", true, 2*time.Second)
	d := leasedDir(t, a, "refs")
	// X: the whole update under the lease
	if rec, ok, why := casOnce(a, d, "r", "X.c1"); !ok {
		t.Fatalf("X's update: %s %+v", why, rec)
	}
	// Y takes the lock under the lease
	f, _, errno := a.Create(d, "r.lock", 0o644, true, false)
	if errno != 0 {
		t.Fatalf("Y's lock: %v", errno)
	}
	defer f.Close()
	l := a.leaseFor(d)
	if l == nil {
		t.Fatal("no lease")
	}
	e.cut()
	done := make(chan syscall.Errno, 1)
	go func() { done <- a.release(l, "test", time.Now().Add(10*time.Second)) }()
	waitFor(t, func() bool { l.mu.Lock(); defer l.mu.Unlock(); return !l.active })
	e.pops.Reset() // the connection drops: the shared cache is not fresh, reads go to metad
	type res struct {
		data  string
		errno syscall.Errno
	}
	rc := make(chan res, 1)
	go func() {
		in, errno := a.Lookup(d, "r")
		if errno != 0 {
			rc <- res{"", errno}
			return
		}
		rf, errno := a.OpenIno(in.Ino, false)
		if errno != 0 {
			rc <- res{"", errno}
			return
		}
		b, _, errno := rf.ReadAll()
		rf.Close()
		rc <- res{string(b), errno}
	}()
	time.Sleep(300 * time.Millisecond)
	e.heal()
	r := <-rc
	if r.errno == syscall.ENOENT || (r.errno == 0 && !strings.Contains(r.data, "X.c1")) {
		t.Fatalf("Y's read during the release: errno %v data %q: older than X's acknowledged update", r.errno, r.data)
	}
	t.Logf("Y's read: errno %v data %q; release: %v", r.errno, strings.TrimSpace(r.data), <-done)
}

// The same read while the lease is self-fenced (no renew got through for
// longer than the fence bound) with the update still queued: the lease is
// not readable, the cache is not fresh (the connection dropped), so the
// read goes to metad before the queued update has landed.
func TestReadWhileFencedSeesLeasedWrites(t *testing.T) {
	e := newHenv(t, 4*time.Second)
	a := e.client("a", "", true, 2*time.Second)
	d := leasedDir(t, a, "refs")
	l := a.leaseFor(d)
	e.cut()
	// X: the update under the lease, queued (the connection is cut; no
	// fsync, which would wait for the flush). A temp name, not *.lock: a
	// lock create is committed before it returns (ops.go isLockName)
	f, _, errno := a.Create(d, "r.tmp", 0o644, true, false)
	if errno != 0 {
		t.Fatalf("X's lock: %v", errno)
	}
	if errno := f.WriteAt([]byte("1 X.c1 root\n"), 0); errno != 0 {
		t.Fatalf("X's write: %v", errno)
	}
	if errno := f.Close(); errno != 0 {
		t.Fatalf("X's close: %v", errno)
	}
	if errno := a.Rename(d, "r.tmp", d, "r", 0); errno != 0 {
		t.Fatalf("X's rename: %v", errno)
	}
	for t0 := time.Now(); ; time.Sleep(20 * time.Millisecond) {
		l.mu.Lock()
		r := l.readable()
		l.mu.Unlock()
		if !r {
			break
		}
		if time.Since(t0) > 10*time.Second {
			t.Fatal("the lease never self-fenced")
		}
	}
	e.pops.Reset()
	type res struct {
		data  string
		errno syscall.Errno
	}
	rc := make(chan res, 1)
	go func() {
		in, errno := a.Lookup(d, "r")
		if errno != 0 {
			rc <- res{"", errno}
			return
		}
		rf, errno := a.OpenIno(in.Ino, false)
		if errno != 0 {
			rc <- res{"", errno}
			return
		}
		b, _, errno := rf.ReadAll()
		rf.Close()
		rc <- res{string(b), errno}
	}()
	time.Sleep(300 * time.Millisecond)
	e.heal()
	r := <-rc
	if r.errno == syscall.ENOENT || (r.errno == 0 && !strings.Contains(r.data, "X.c1")) {
		t.Fatalf("read while fenced: errno %v data %q: older than the acknowledged update", r.errno, r.data)
	}
	t.Logf("read while fenced: errno %v data %q, losses %v", r.errno, strings.TrimSpace(r.data), a.Losses())
}
