package client2

import (
	"fmt"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// rm -rf under a lease: the queued unlinks of each dir collapse into one
// trash rename; another client sees the final namespace; the trash is
// hidden, retired to the global trash at release, and metad reclaims it.
func TestTreeDeleteCollapsesAndReclaims(t *testing.T) {
	t.Setenv("SFS_EXP", "rmtree")
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "w")
	a.requestLease(d, "test")
	l := waitLease(t, a, d)
	if errno := a.syncLease(l, a.deadline()); errno != 0 {
		t.Fatal(errno)
	}
	mk := func(kind string, p uint64, n string) uint64 {
		in, _, h, errno := a.leasedNew(kind, p, n, 0o755, 0, 0, true, "")
		if !h || errno != 0 {
			t.Fatalf("%s %s: %v %v", kind, n, h, errno)
		}
		return in.Ino
	}
	top := mk(wire2.OMkdir, d, "t")
	var subs []uint64
	for i := 0; i < 4; i++ {
		s := mk(wire2.OMkdir, top, fmt.Sprintf("s%d", i))
		subs = append(subs, s)
		for j := 0; j < 25; j++ {
			mk(wire2.OCreate, s, fmt.Sprintf("f%d", j))
		}
	}
	if errno := a.syncLease(l, a.deadline()); errno != 0 { // the tree is in metad: deletes cannot cancel creates
		t.Fatal(errno)
	}
	for i, s := range subs {
		for j := 0; j < 25; j++ {
			if h, errno := a.leasedUnlink(s, fmt.Sprintf("f%d", j)); !h || errno != 0 {
				t.Fatalf("unlink: %v %v", h, errno)
			}
		}
		if h, errno := a.leasedRmdir(top, fmt.Sprintf("s%d", i)); !h || errno != 0 {
			t.Fatalf("rmdir s%d: %v %v", i, h, errno)
		}
	}
	if h, errno := a.leasedRmdir(d, "t"); !h || errno != 0 {
		t.Fatalf("rmdir t: %v %v", h, errno)
	}
	// every rmdir collapses its dir; unlinks a 5 ms batch already sent are
	// not dropped (a loaded -race box flushes some mid-loop: 80-99 of 100)
	if a.stats.treeDeletes.Load() < 4 || a.stats.treeDropped.Load() == 0 {
		t.Fatalf("tree deletes %d, dropped %d", a.stats.treeDeletes.Load(), a.stats.treeDropped.Load())
	}
	if errno := a.syncLease(l, a.deadline()); errno != 0 {
		t.Fatal(errno)
	}
	waitFor(t, func() bool { _, errno := b.lookup(d, "t"); return errno != 0 })
	ents, _ := b.readdir(d)
	for _, e := range ents {
		if !isTrashName(e.Name) {
			t.Fatalf("w still lists %q", e.Name)
		}
	}
	if errno := a.release(l, "test", a.deadline()); errno != 0 { // retires the trash
		t.Fatal(errno)
	}
	gt, errno := b.lookup(wire2.RootIno, globalTrash)
	if errno != 0 {
		t.Fatalf("no global trash: %v", errno)
	}
	deadline := time.Now().Add(15 * time.Second)
	for {
		r, errno := b.call(wire2.Req{Op: wire2.OReaddir, Ino: gt.Ino, Limit: 10})
		if errno == 0 && len(r.Dirents) == 0 {
			break // metad reclaimed it
		}
		if time.Now().After(deadline) {
			t.Fatalf("global trash not reclaimed: %+v %v", r, errno)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// Tree delete is on in a mount that names no experiments, and -rmtree
// turns it off.
func TestTreeDeleteOnByDefault(t *testing.T) {
	if c := (&Client{}); !c.exp("rmtree") {
		t.Fatal("rmtree off by default")
	}
	if c := (&Client{cfg: Config{Exp: "-rmtree"}}); c.exp("rmtree") {
		t.Fatal("-rmtree does not turn it off")
	}
}
