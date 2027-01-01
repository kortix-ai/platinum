package client2

import (
	"context"
	"fmt"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A recall waits for a sublease: another client's create in the subtree
// does not happen before the term runs out, or before the holder lets go,
// whichever comes first. Without the wait (subleaseWait) b's create lands
// while the guest relying on the sublease still answers "no such file".
func TestSubleaseHoldsARecall(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "d")
	a.requestLease(d, "test")
	waitLease(t, a, d)
	v, errno := a.sublease(d)
	if errno != 0 || !strings.HasPrefix(string(v), "ok ") {
		t.Fatalf("sublease: %q %v", v, errno)
	}

	// Not let go: b's create waits for the term.
	t0 := time.Now()
	ino, _ := b.allocIno()
	if _, errno := b.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "x", Mode: 0o644, NewIno: ino}); errno != 0 {
		t.Fatalf("b create: %v", errno)
	}
	if took := time.Since(t0); took < subleaseTerm-300*time.Millisecond {
		t.Errorf("b's create took %v: the recall did not wait for the sublease (%v)", took, subleaseTerm)
	}
	if v, errno := a.sublease(d); errno == 0 && strings.HasPrefix(string(v), "ok ") {
		t.Errorf("a sublease after the recall: %q", v)
	}

	// Let go at once: the recall goes on at once.
	d2 := sharedMkdir(t, a, 1, "d2")
	a.requestLease(d2, "test")
	waitLease(t, a, d2)
	v, errno = a.sublease(d2)
	if errno != 0 || !strings.HasPrefix(string(v), "ok ") {
		t.Fatalf("sublease d2: %q %v", v, errno)
	}
	var key string
	var seq uint64
	fmt.Sscanf(string(v), "ok %s %d", &key, &seq)
	done := make(chan time.Duration, 1)
	go func() {
		t0 := time.Now()
		ino, _ := b.allocIno()
		b.call(wire2.Req{Op: wire2.OCreate, Parent: d2, Name: "y", Mode: 0o644, NewIno: ino})
		done <- time.Since(t0)
	}()
	waitFor(t, func() bool {
		v, _ := a.sublease(d2)
		fmt.Sscanf(string(v), "ok %s %d", &key, &seq) // the latest term
		return string(v) == "recall "+key
	})
	// A release decided before a later term leaves that term standing.
	if v, _ := a.sublease(d2); string(v) != "recall "+key {
		t.Fatalf("sublease while recalled: %q", v)
	}
	if errno := a.subleaseRelease(1, []byte(fmt.Sprintf("release %s %d", key, seq))); errno != 0 {
		t.Fatal(errno)
	}
	select {
	case took := <-done:
		if took > time.Second {
			t.Errorf("b's create took %v after the holder let go", took)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("b's create never finished")
	}
	if _, errno := a.sublease(12345); errno != syscall.ENODATA {
		t.Errorf("sublease outside any lease: %v", errno)
	}
}

// The server's SubleaseWaitXattr call returns the moment a lease it got a
// term on is recalled, not after subWaitMax: the server recalls its guests
// at once. A count passed back that is already stale returns at once.
func TestSubleaseWaitWakesOnRecall(t *testing.T) {
	a, b, _ := realPair(t, nil)
	ctx := context.Background()
	if v := string(a.subWait(ctx, "0")); v != "1" {
		t.Fatalf("first wait: %q, want 1 at once", v)
	}
	d := sharedMkdir(t, a, 1, "d")
	a.requestLease(d, "test")
	waitLease(t, a, d)
	v, errno := a.sublease(d)
	if errno != 0 || !strings.HasPrefix(string(v), "ok ") {
		t.Fatalf("sublease: %q %v", v, errno)
	}
	var key string
	var seq uint64
	fmt.Sscanf(string(v), "ok %s %d", &key, &seq)
	woke := make(chan string, 1)
	t0 := time.Now()
	go func() { woke <- string(a.subWait(ctx, "1")) }()
	time.Sleep(50 * time.Millisecond)
	go func() {
		ino, _ := b.allocIno()
		b.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "x", Mode: 0o644, NewIno: ino})
	}()
	select {
	case v := <-woke:
		took := time.Since(t0)
		if v == "1" || took > subWaitMax/2 {
			t.Errorf("wait returned %q after %v: the recall did not wake it", v, took)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the wait never returned")
	}
	a.subleaseRelease(1, []byte(fmt.Sprintf("release %s %d", key, seq)))
	// Nothing new: it waits out subWaitMax and returns the same count.
	t0 = time.Now()
	n := string(a.subWait(ctx, "2"))
	if took := time.Since(t0); n != "2" || took < subWaitMax-100*time.Millisecond {
		t.Errorf("idle wait: %q after %v", n, took)
	}
}

// A sublease asked while a lease request on the directory is in flight
// (a directory just made asks for one) waits for it and answers "ok":
// the guest that made the directory gets a lease on it at once.
func TestSubleaseWaitsForTheGrantInFlight(t *testing.T) {
	a, _, _ := realPair(t, nil)
	for i := 0; i < 20; i++ {
		d := sharedMkdir(t, a, 1, fmt.Sprintf("d%d", i))
		a.requestLease(d, "mkdir") // in flight: granted in the background
		a.dl.lmu.RLock()
		inFlight := a.dl.pending[d] != nil
		a.dl.lmu.RUnlock()
		v, errno := a.sublease(d)
		if !inFlight {
			continue // granted already: try again
		}
		if errno != 0 || !strings.HasPrefix(string(v), "ok ") {
			t.Fatalf("sublease of a directory whose lease is in flight: %q %v", v, errno)
		}
		return
	}
	t.Skip("every grant was done before the sublease was asked")
}

// The lease may come after sublease looked for it and before it looks for a
// request in flight: it is found all the same.
func TestSubleaseOfALeaseGrantedMeanwhile(t *testing.T) {
	a, _, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "d")
	a.requestLease(d, "mkdir")
	a.awaitGrant(d)
	l := a.leaseFor(d)
	if l == nil {
		t.Fatal("no lease on a new directory")
	}
	for i := 0; i < 100; i++ {
		// in flight again, until the lock is free
		a.dl.lmu.Lock()
		delete(a.dl.leases, d)
		answered := make(chan struct{})
		a.dl.pending[d] = answered
		said := make(chan string, 1)
		go func() {
			v, errno := a.sublease(d)
			said <- fmt.Sprintf("%s %v", v, errno)
		}()
		time.Sleep(time.Millisecond) // it waits for the lock to look for the lease
		go func() {
			a.dl.lmu.Lock()
			a.dl.leases[d] = l
			delete(a.dl.pending, d)
			close(answered)
			a.dl.lmu.Unlock()
		}()
		time.Sleep(time.Millisecond) // the grant is next in line
		a.dl.lmu.Unlock()
		if v := <-said; !strings.HasPrefix(v, "ok ") {
			t.Fatalf("round %d: sublease of a directory with a lease: %q", i, v)
		}
	}
}
