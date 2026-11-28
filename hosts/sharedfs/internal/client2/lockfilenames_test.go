package client2

import (
	"sync"
	"syscall"
	"testing"
	"time"
)

// A package manager's lockfile (uv.lock, Cargo.lock, ...) is an ordinary
// file: outside a git refs tree it is not a lock protocol step. A git ref's
// lock of the same name (a branch named "uv": refs/heads/uv.lock) and every
// other *.lock name still are, and so is any name whose directories this
// client cannot name up to the root.
func TestLockOpNames(t *testing.T) {
	e := newHenv(t, 10*time.Second)
	a := e.client("a", "", false, 2*time.Second)
	work := leasedDir(t, a, "work")
	refs := sharedMkdir(t, a, 1, "refs")
	heads := sharedMkdir(t, a, refs, "heads")
	walk(t, a, 1, "work")
	walk(t, a, 1, "refs", "heads")
	for _, c := range []struct {
		dir  uint64
		name string
		want bool
	}{
		{work, "uv.lock", false},
		{work, "Cargo.lock", false},
		{work, "yarn.lock", false},
		{work, "index.lock", true},
		{work, "main.lock", true},
		{work, "uv.lock.tmp", false},
		{heads, "uv.lock", true},   // git's lock of branch "uv"
		{refs, "Cargo.lock", true}, // anything under a dir named refs
		{1 << 40, "uv.lock", true}, // a dir this client cannot name
	} {
		if got := a.lockOp(c.dir, c.name); got != c.want {
			t.Errorf("lockOp(%d, %s) = %v, want %v", c.dir, c.name, got, c.want)
		}
	}
}

// With metad far away, an O_EXCL create of uv.lock in a leased dir is
// applied from the lease (no round trip), while index.lock still commits at
// metad before it returns.
func TestPkgLockfileCreateStaysOnTheLease(t *testing.T) {
	e := newHenv(t, 10*time.Second)
	e.pops.SetDelay(150 * time.Millisecond) // a's round trip: ~300 ms
	a := e.client("a", "", true, 5*time.Second)
	d := leasedDir(t, a, "proj")
	walk(t, a, 1, "proj")
	t0 := time.Now()
	f, _, errno := a.Create(d, "uv.lock", 0o644, true, false)
	if errno != 0 {
		t.Fatalf("O_EXCL create of uv.lock: %v", errno)
	}
	f.Close()
	if took := time.Since(t0); took > 150*time.Millisecond {
		t.Fatalf("uv.lock create took %v: it went to metad", took)
	}
	t0 = time.Now()
	g, _, errno := a.Create(d, "index.lock", 0o644, true, false)
	if errno != 0 {
		t.Fatalf("O_EXCL create of index.lock: %v", errno)
	}
	g.Close()
	if took := time.Since(t0); took < 250*time.Millisecond {
		t.Fatalf("index.lock create took %v: it did not commit at metad first", took)
	}
}

// Two clients create the same package lockfile with O_EXCL at once, one of
// them holding the lease on the dir: exactly one create succeeds.
func TestPkgLockfileExclusiveAcrossClients(t *testing.T) {
	e := newHenv(t, 10*time.Second)
	a := e.client("a", "", false, 5*time.Second)
	b := e.client("b", "", false, 5*time.Second)
	d := leasedDir(t, a, "race")
	names(t, b, d) // b knows the dir
	for _, n := range []string{"uv.lock", "Cargo.lock", "poetry.lock", "flake.lock"} {
		var wg sync.WaitGroup
		errs := make([]syscall.Errno, 2)
		for i, c := range []*Client{a, b} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				f, _, errno := c.Create(d, n, 0o644, true, false)
				if errno == 0 {
					f.Close()
				}
				errs[i] = errno
			}()
		}
		wg.Wait()
		won := 0
		for _, e := range errs {
			switch e {
			case 0:
				won++
			case syscall.EEXIST:
			default:
				t.Fatalf("%s: create failed with %v", n, e)
			}
		}
		if won != 1 {
			t.Fatalf("%s: %d winners (%v), want exactly 1", n, won, errs)
		}
	}
}

// walk looks up each name from dir down, as the kernel does to reach a path.
func walk(t *testing.T, c *Client, dir uint64, names ...string) {
	for _, n := range names {
		in, errno := c.lookup(dir, n)
		if errno != 0 {
			t.Fatalf("lookup %s: %v", n, errno)
		}
		dir = in.Ino
	}
}
