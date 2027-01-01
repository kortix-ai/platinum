package client2

import (
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A shared-mode mutation waits only for the lease batches it depends on
// (client2 shared, metad/conn.go mustWait): with a batch of lease d parked
// at metad, a mkdir elsewhere is answered at once, while a rename out of d
// waits for that batch and then applies on top of it.
func TestSharedOpOvertakesUnrelatedLeaseBatch(t *testing.T) {
	e := newHenv(t, 3*time.Second)
	a := e.client("a", "", false, 2*time.Second)
	b := e.client("b", "", false, 2*time.Second)
	d := leasedDir(t, a, "slow")
	s := sharedMkdir(t, b, 1, "shared")   // b made it: no lease of a's covers it
	entered, release := holdBatches(t, d) // before the create: its batch leaves by itself soon
	ino, errno := lcreate(t, a, d, "f", "x")
	if errno != 0 {
		t.Fatal(errno)
	}
	go a.flushFor(d)
	waitClosed(t, entered, "batch parked")

	mk := make(chan syscall.Errno, 1)
	go func() {
		nino, _ := a.allocIno()
		_, errno := a.call(wire2.Req{Op: wire2.OMkdir, Parent: s, Name: "m", Mode: 0o755, NewIno: nino})
		mk <- errno
	}()
	select {
	case errno := <-mk:
		if errno != 0 {
			t.Fatalf("mkdir elsewhere: %v", errno)
		}
	case <-time.After(1500 * time.Millisecond):
		t.Fatal("a mkdir in another dir waited for the session's parked lease batch")
	}

	ren := make(chan syscall.Errno, 1)
	go func() { ren <- a.Rename(d, "f", s, "f", 0) }()
	select {
	case errno := <-ren:
		t.Fatalf("rename out of the lease answered (%v) before the batch with the create committed", errno)
	case <-time.After(300 * time.Millisecond):
	}
	release()
	if errno := <-ren; errno != 0 {
		t.Fatalf("rename out of the lease: %v", errno)
	}
	for _, c := range []*Client{a, b} {
		if in, errno := c.lookupAt(s, "f", true); errno != 0 || in.Ino != ino {
			t.Fatalf("%s: server lookup of the renamed file: %v %+v", c.cfg.ID, errno, in)
		}
		if _, errno := c.lookupAt(d, "f", true); errno != syscall.ENOENT {
			t.Fatalf("%s: the renamed name is still in the leased dir: %v", c.cfg.ID, errno)
		}
	}
}
