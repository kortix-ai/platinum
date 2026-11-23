package client2

import (
	"fmt"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A long-held lease frees deleted trees on the background cadence: its
// trash dir is retired while the lease stays held, metad reclaims it, and
// the reclaim does not recall the lease.
func TestTrashReclaimedWhileLeaseHeld(t *testing.T) {
	t.Setenv("SFS_EXP", "rmtree")
	old := trashRotate
	trashRotate = 300 * time.Millisecond
	t.Cleanup(func() { trashRotate = old })
	a, _, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "w")
	a.requestLease(d, "test")
	l := waitLease(t, a, d)
	for round := 0; round < 2; round++ {
		top, _, h, errno := a.leasedNew(wire2.OMkdir, d, fmt.Sprintf("t%d", round), 0o755, 0, 0, true, "")
		if !h || errno != 0 {
			t.Fatal(h, errno)
		}
		for j := 0; j < 30; j++ {
			if _, _, h, errno := a.leasedNew(wire2.OCreate, top.Ino, fmt.Sprintf("f%d", j), 0o644, 0, 0, true, ""); !h || errno != 0 {
				t.Fatal(h, errno)
			}
		}
		if errno := a.syncLease(l, a.deadline()); errno != 0 {
			t.Fatal(errno)
		}
		for j := 0; j < 30; j++ {
			if h, errno := a.leasedUnlink(top.Ino, fmt.Sprintf("f%d", j)); !h || errno != 0 {
				t.Fatal(h, errno)
			}
		}
		if h, errno := a.leasedRmdir(d, fmt.Sprintf("t%d", round)); !h || errno != 0 {
			t.Fatal(h, errno)
		}
		want := int64(round + 1)
		waitFor(t, func() bool { return a.stats.trashRotations.Load() >= want })
	}
	if a.leaseFor(d) != l || a.stats.recalls.Load() != 0 {
		t.Fatalf("lease lost or recalled (recalls %d)", a.stats.recalls.Load())
	}
	gt, errno := a.call(wire2.Req{Op: wire2.OLookup, Parent: wire2.RootIno, Name: globalTrash})
	if errno != 0 {
		t.Fatalf("no global trash: %v", errno)
	}
	deadline := time.Now().Add(15 * time.Second)
	for {
		r, errno := a.call(wire2.Req{Op: wire2.OReaddir, Ino: gt.Inode.Ino, Limit: 10})
		if errno == 0 && len(r.Dirents) == 0 {
			break // metad reclaimed it
		}
		if time.Now().After(deadline) {
			t.Fatalf("global trash not reclaimed: %+v %v", r, errno)
		}
		time.Sleep(200 * time.Millisecond)
	}
	if a.leaseFor(d) != l || a.stats.recalls.Load() != 0 {
		t.Fatalf("the reclaim recalled the lease (recalls %d)", a.stats.recalls.Load())
	}
	ents, errno := a.readdir(d)
	if errno != 0 {
		t.Fatal(errno)
	}
	for _, e := range ents {
		if isTrashName(e.Name) {
			t.Fatalf("dir still holds trash dir %q", e.Name)
		}
	}
}
