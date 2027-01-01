package client2

import (
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func leasedOK(t *testing.T, c *Client, kind string, p uint64, name string) uint64 {
	t.Helper()
	in, _, h, errno := c.leasedNew(kind, p, name, 0o755, 0, 0, true, "")
	if !h || errno != 0 {
		t.Fatalf("%s %s: handled=%v errno=%v", kind, name, h, errno)
	}
	return in.Ino
}

func metadNames(t *testing.T, c *Client, d uint64) string {
	t.Helper()
	r, errno := c.call(wire2.Req{Op: wire2.OReaddir, Ino: d, Limit: 1000})
	if errno != 0 {
		t.Fatal(errno)
	}
	var n []string
	for _, e := range r.Dirents {
		n = append(n, e.Name)
	}
	return strings.Join(n, ",")
}

// The kernel flushes the times of a file after rm unlinked it: a setattr
// on an inode the queue already removed. metad refuses it (ENOENT); the op
// has nothing left to change and is dropped, and every other queued op,
// before and after it, commits. Nothing is reported lost.
func TestStaleSetattrDroppedRestCommits(t *testing.T) {
	a, _, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "w")
	a.requestLease(d, "test")
	l := waitLease(t, a, d)
	f := leasedOK(t, a, wire2.OCreate, d, "f")
	if errno := a.syncLease(l, time.Now().Add(10*time.Second)); errno != 0 {
		t.Fatal(errno)
	}
	a.mu.Lock()
	fin := *a.inodes[f]
	a.mu.Unlock()
	leasedOK(t, a, wire2.OCreate, d, "before")
	if h, errno := a.leasedUnlink(d, "f"); !h || errno != 0 {
		t.Fatal(h, errno)
	}
	a.mu.Lock() // the pre-unlink record read back (setattrPerm), as the kernel's flush does
	a.inodes[f] = &fin
	// The lease refuses a setattr of an inode it unlinked itself
	// (TestLeasedSetattrOfUnlinkedInode); forget that here so the op reaches
	// metad, as one whose unlink this lease did not see would.
	delete(l.dead, f)
	a.mu.Unlock()
	if _, h, errno := a.leasedSetattr(wire2.Req{Op: wire2.OSetattr, Ino: f, Set: wire2.SetMtime, Mtime: 1}); !h || errno != 0 {
		t.Fatal("setattr", h, errno)
	}
	leasedOK(t, a, wire2.OCreate, d, "after")
	leasedOK(t, a, wire2.OMkdir, d, "sub")
	if errno := a.syncLease(l, time.Now().Add(10*time.Second)); errno != 0 {
		t.Fatalf("sync: %v", errno)
	}
	if n := len(a.Losses()); n != 0 {
		t.Fatalf("lost %v", a.Losses())
	}
	if a.stats.droppedStale.Load() != 1 {
		t.Fatalf("dropped_stale %d, want 1", a.stats.droppedStale.Load())
	}
	if got := metadNames(t, a, d); got != "after,before,sub" {
		t.Fatalf("metad has %s", got)
	}
}

// A mkdir under the lease that metad refuses (the name exists: the cache
// disagreed with metad) loses only itself and what was made inside it; a
// create and an unlink next to it commit, and the cache
// reads the dir again (the existing dir shows).
func TestRefusedMkdirDropsOnlyItsDependents(t *testing.T) {
	a, _, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "repo")
	a.requestLease(d, "test")
	l := waitLease(t, a, d)
	leasedOK(t, a, wire2.OCreate, d, "x")
	if errno := a.syncLease(l, time.Now().Add(10*time.Second)); errno != 0 {
		t.Fatal(errno)
	}
	// A direct mkdir under our lease commits at metad. Wait for its event
	// before making the cache stale, or it can restore "logs" between the
	// cache edit and leasedNew and cause a local EEXIST.
	ino, _ := a.allocIno()
	r, errno := a.call(wire2.Req{Op: wire2.OMkdir, Parent: d, Name: "logs", Mode: 0o755, NewIno: ino})
	if errno != 0 {
		t.Fatal(errno)
	}
	if !a.settle(r.Stamp) {
		t.Fatal("mkdir event did not reach the cache")
	}
	a.mu.Lock()
	if dc := a.dirs[d]; dc != nil {
		dc.del("logs")
	}
	a.mu.Unlock()
	logs := leasedOK(t, a, wire2.OMkdir, d, "logs") // acknowledged on the stale view
	leasedOK(t, a, wire2.OCreate, logs, "HEAD")     // inside it: depends
	leasedOK(t, a, wire2.OCreate, d, "z")           // next to it: independent
	if h, errno := a.leasedUnlink(d, "x"); !h || errno != 0 {
		t.Fatal(h, errno)
	}
	a.syncLease(l, time.Now().Add(10*time.Second))
	var ops []string
	for _, lo := range a.Losses() {
		ops = append(ops, lo.Op+":"+lo.Name)
	}
	if got := strings.Join(ops, " "); got != "mkdir:logs create:HEAD" {
		t.Fatalf("lost %q, want only the mkdir and the create inside it", got)
	}
	if got := metadNames(t, a, d); got != "logs,z" {
		t.Fatalf("metad has %s", got)
	}
	in, errno := a.lookup(d, "logs")
	if errno != 0 || in.Ino != ino {
		t.Fatalf("a's view of logs after the drop: %+v %v (want metad's ino %d)", in, errno, ino)
	}
}
