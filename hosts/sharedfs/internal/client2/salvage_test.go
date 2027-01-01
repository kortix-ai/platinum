package client2

import (
	"os"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A batch in which metad rejects op k as outside the lease (a setattr of a
// file whose primary parent is a live name outside the lease; the batch is
// atomic, so nothing committed): the ops before k commit as their own
// batch, op k is applied in shared mode, the ops after it as a batch:
// nothing is lost.
func TestRejectedBatchOpKeepsOnlyTheOpsBefore(t *testing.T) {
	e := newHenv(t, 3*time.Second)
	a := e.client("a", "", false, 2*time.Second)
	out := sharedMkdir(t, a, 1, "outside")
	d := sharedMkdir(t, a, 1, "inside")
	fi, errno := a.call(wire2.Req{Op: wire2.OCreate, Parent: out, Name: "f", Mode: 0o644, Excl: true})
	if errno != 0 {
		t.Fatal(errno)
	}
	f := fi.Inode.Ino
	li, errno := a.call(wire2.Req{Op: wire2.OLink, Ino: f, Parent: d, Name: "g"})
	if errno != 0 {
		t.Fatal(errno)
	}
	a.settle(li.Stamp)
	for _, n := range []string{"x1", "x2", "x3"} {
		if _, errno := a.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: n, Mode: 0o644, Excl: true}); errno != 0 {
			t.Fatal(errno)
		}
	}
	a.requestLease(d, "test")
	waitLease(t, a, d)
	a.mu.Lock()
	a.inodes[f] = li.Inode
	a.mu.Unlock()
	a.setParent(f, d)
	if h, errno := a.leasedUnlink(d, "x1"); !h || errno != 0 { // op 0: commits
		t.Fatal(h, errno)
	}
	if _, h, errno := a.leasedSetattr(wire2.Req{Op: wire2.OSetattr, Ino: f, Set: wire2.SetMode, Mode: 0o600}); !h || errno != 0 { // op 1: rejected
		t.Fatal(h, errno)
	}
	for _, n := range []string{"x2", "x3"} { // after it: reported lost
		if h, errno := a.leasedUnlink(d, n); !h || errno != 0 {
			t.Fatal(n, h, errno)
		}
	}
	if errno := a.flushFor(d); errno != 0 {
		t.Fatal(errno)
	}
	if len(a.Losses()) != 0 {
		t.Fatalf("losses %v", a.Losses())
	}
	b := e.client("b", "", false, 2*time.Second)
	if got := strings.Join(names(t, b, d), ","); got != "g" {
		t.Fatalf("names in the dir: %s", got)
	}
	if in, errno := b.getattr(f, true); errno != 0 || in.Mode&0o777 != 0o600 {
		t.Fatalf("setattr not applied: %+v %v", in, errno)
	}
	if a.stats.salvaged.Load() != 1 || a.stats.sharedOutside.Load() != 1 {
		t.Fatalf("salvaged %d shared %d, want 1 and 1", a.stats.salvaged.Load(), a.stats.sharedOutside.Load())
	}
}

// A crash right after the prefix of a rejected batch committed (before the
// commit line reached the journal and before the rest was sent): the
// restart replays the prefix under its original id, which metad answers from
// its record (x1 is not unlinked twice), and sends the rest on its own:
// metad finds the setattr outside the lease again, the replay applies it in
// shared mode and the unlinks after it as a batch. Nothing is lost.
func TestRejectedBatchPrefixCrashReplay(t *testing.T) {
	e := newHenv(t, 3*time.Second)
	cache := t.TempDir()
	a := e.client("a", cache, false, 2*time.Second)
	out := sharedMkdir(t, a, 1, "outside")
	d := sharedMkdir(t, a, 1, "inside")
	fi, errno := a.call(wire2.Req{Op: wire2.OCreate, Parent: out, Name: "f", Mode: 0o644, Excl: true})
	if errno != 0 {
		t.Fatal(errno)
	}
	f := fi.Inode.Ino
	li, errno := a.call(wire2.Req{Op: wire2.OLink, Ino: f, Parent: d, Name: "g"})
	if errno != 0 {
		t.Fatal(errno)
	}
	a.settle(li.Stamp)
	for _, n := range []string{"x1", "x2", "x3"} {
		if _, errno := a.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: n, Mode: 0o644, Excl: true}); errno != 0 {
			t.Fatal(errno)
		}
	}
	a.requestLease(d, "test")
	waitLease(t, a, d)
	a.mu.Lock()
	a.inodes[f] = li.Inode
	a.mu.Unlock()
	a.setParent(f, d)
	l := a.leaseFor(d)
	l.mu.Lock()
	jp := l.j.path
	l.mu.Unlock()
	testSalvageStop.Store(true)
	defer testSalvageStop.Store(false)
	if h, errno := a.leasedUnlink(d, "x1"); !h || errno != 0 {
		t.Fatal(h, errno)
	}
	if _, h, errno := a.leasedSetattr(wire2.Req{Op: wire2.OSetattr, Ino: f, Set: wire2.SetMode, Mode: 0o600}); !h || errno != 0 {
		t.Fatal(h, errno)
	}
	for _, n := range []string{"x2", "x3"} {
		if h, errno := a.leasedUnlink(d, n); !h || errno != 0 {
			t.Fatal(n, h, errno)
		}
	}
	a.flushFor(d)
	waitFor(t, func() bool { return a.stats.salvaged.Load() == 1 })
	a.Close() // the process dies after the prefix committed
	testSalvageStop.Store(false)
	// and its commit line for the prefix never reached the journal
	raw, _ := os.ReadFile(jp)
	var keep []string
	for _, ln := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if !strings.HasPrefix(ln, `{"c":`) {
			keep = append(keep, ln)
		}
	}
	os.WriteFile(jp, []byte(strings.Join(keep, "\n")+"\n"), 0o600)
	a2 := e.client("a", cache, false, 2*time.Second)
	waitFor(t, func() bool { return a2.stats.replayedOps.Load() > 0 || len(a2.Losses()) > 0 })
	if len(a2.Losses()) != 0 {
		t.Fatalf("losses after replay: %v", a2.Losses())
	}
	if n := a2.stats.replayedOps.Load(); n != 4 {
		t.Fatalf("replayed %d ops, want 4 (the prefix answered from its record, the setattr, two unlinks)", n)
	}
	b := e.client("b", "", false, 2*time.Second)
	if got := strings.Join(names(t, b, d), ","); got != "g" {
		t.Fatalf("names in the dir: %s", got)
	}
	if in, errno := b.getattr(f, true); errno != 0 || in.Mode&0o777 != 0o600 {
		t.Fatalf("setattr not applied: %+v %v", in, errno)
	}
}
