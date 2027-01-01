package client2

import (
	"sync"
	"syscall"
	"testing"
)

// A mutation that chose shared mode (no lease covered its dir) while a
// grant of that dir is in progress: the lease becomes active before the
// mutation is sent. The leased cache must then know the mutation's result:
// an O_EXCL create of the same name under the lease fails EEXIST (the
// swarm's ref lock: otherwise two sandboxes of one host both hold the lock
// and both update the ref from the same base).
func TestSharedOpRacingLeaseGrant(t *testing.T) {
	a, _, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "refs")
	var once sync.Once
	testBeforeShared = func(c *Client, dirs []uint64) {
		if c != a {
			return
		}
		once.Do(func() {
			a.requestLease(d, "busy")
			waitLease(t, a, d)
		})
	}
	defer func() { testBeforeShared = nil }()
	f, _, e := a.Create(d, "r.lock", 0o644, true, false)
	if e != 0 {
		t.Fatalf("first lock: %v", e)
	}
	f.Close()
	if l := a.leaseFor(d); l == nil || !l.usableNow() {
		t.Fatal("the lease is not active after the racing create")
	}
	if _, _, e := a.Create(d, "r.lock", 0o644, true, false); e != syscall.EEXIST {
		t.Fatalf("second O_EXCL create of the lock under the lease: errno %v, want EEXIST (the lease's cache missed the shared create)", e)
	}
}

// An O_EXCL create that chose shared mode while a grant of its dir was in
// progress, of a name another client had made: metad answers EEXIST after
// the lease loaded the dir (with that name). A lookup on the same mount
// right after must find the name: the loaded listing is authoritative and
// agreed with metad, so the EEXIST must not take the name out of it.
// Same for a lock name, which is always created in shared mode, under a
// lease that is already active.
func TestSharedCreateEEXISTUnderFreshLease(t *testing.T) {
	for _, name := range []string{"obj", "index.lock"} {
		t.Run(name, func(t *testing.T) {
			a, b, _ := realPair(t, nil)
			d := sharedMkdir(t, a, 1, "d")
			f, _, e := b.Create(d, name, 0o644, true, false)
			if e != 0 {
				t.Fatalf("create on b: %v", e)
			}
			f.Close()
			var once sync.Once
			testBeforeShared = func(c *Client, dirs []uint64) {
				if c != a {
					return
				}
				once.Do(func() {
					a.requestLease(d, "busy")
					waitLease(t, a, d)
				})
			}
			defer func() { testBeforeShared = nil }()
			if _, _, e := a.Create(d, name, 0o644, true, false); e != syscall.EEXIST {
				t.Fatalf("O_EXCL create on a: errno %v, want EEXIST", e)
			}
			if !a.isLoaded(d) {
				t.Fatal("the racing grant did not load the dir")
			}
			if _, e := a.LibLookup(d, name); e != 0 {
				t.Fatalf("lookup right after create EEXIST: %v", e)
			}
			// and once more under the now active lease (a lock name goes
			// to metad again; any other name is answered by the lease)
			if _, _, e := a.Create(d, name, 0o644, true, false); e != syscall.EEXIST {
				t.Fatalf("second O_EXCL create on a: errno %v, want EEXIST", e)
			}
			if _, e := a.LibLookup(d, name); e != 0 {
				t.Fatalf("lookup after the second create EEXIST: %v", e)
			}
		})
	}
}
