package client2

import (
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A setattr of an inode whose last link this lease removed (the kernel
// flushing an evicted inode's times, after a permission check re-read the
// pre-unlink record from metad) is refused locally; queued, metad would
// reject the whole batch and every acknowledged op after it would be lost.
func TestLeasedSetattrOfUnlinkedInode(t *testing.T) {
	a, _, _ := realPair(t, nil)
	d := leasedDir(t, a, "dead")
	l := a.leaseFor(d)
	ino, errno := lcreate(t, a, d, "f", "x")
	if errno != 0 {
		t.Fatal(errno)
	}
	if errno := a.syncLease(l, a.deadline()); errno != 0 {
		t.Fatal(errno)
	}
	a.mu.Lock()
	stale := *a.inodes[ino]
	a.mu.Unlock()
	if h, errno := a.leasedUnlink(d, "f"); !h || errno != 0 {
		t.Fatal(h, errno)
	}
	a.mu.Lock()
	a.inodes[ino] = &stale // a stale re-read put the record back
	a.mu.Unlock()
	if _, h, errno := a.leasedSetattr(wire2.Req{Op: wire2.OSetattr, Ino: ino, Set: wire2.SetMtime, Mtime: 1}); h && errno == 0 {
		t.Fatal("setattr of an unlinked inode was queued")
	}
	if _, errno := lcreate(t, a, d, "g", "y"); errno != 0 {
		t.Fatal(errno)
	}
	if errno := a.syncLease(l, a.deadline()); errno != 0 {
		t.Fatal(errno)
	}
	if n := len(a.Losses()); n != 0 {
		t.Fatalf("%d acknowledged ops lost", n)
	}
}
