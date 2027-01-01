package client2

import (
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Two loads of one leased dir overlap: the first has read metad's listing
// when the second finishes, and a mkdir is then applied locally under the
// lease (its batch parked at metad, so the listing the first holds lacks
// it). The first load must not install its older listing over the cache:
// the mkdir's event, being our batch's, is skipped, so a wiped entry was
// never put back and the name answered ENOENT for good.
func TestOverlappingLeaseLoadsKeepLocalMkdir(t *testing.T) {
	e := newHenv(t, 3*time.Second)
	a := e.client("a", "", false, 2*time.Second)
	d := leasedDir(t, a, "rl")
	l := a.leaseFor(d)
	a.unload(d) // the next op in d loads it again
	inHook, goOn := make(chan struct{}), make(chan struct{})
	var once sync.Once
	h := func(c *Client, dir uint64) {
		if c != a || dir != d {
			return
		}
		first := false
		once.Do(func() { first = true })
		if first {
			close(inHook)
			<-goOn // listing read; install held back
		}
	}
	testLoadHook.Store(&h)
	defer testLoadHook.Store(nil)
	firstDone := make(chan syscall.Errno, 1)
	go func() { firstDone <- a.loadDir(l, d) }()
	waitClosed(t, inHook, "first load read its listing")
	if errno := a.loadDir(l, d); errno != 0 { // the second load, installed
		t.Fatalf("second load: %v", errno)
	}
	entered, release := holdBatches(t, d) // before the mkdir: its batch leaves by itself soon
	in, _, handled, errno := a.leasedNew(wire2.OMkdir, d, "b035", 0o755, 0, 0, false, "")
	if !handled || errno != 0 {
		t.Fatalf("leased mkdir: handled=%v errno=%v", handled, errno)
	}
	go a.flushFor(d)
	waitClosed(t, entered, "batch parked")
	close(goOn) // the first load goes on to its install
	if errno := <-firstDone; errno != 0 {
		t.Fatalf("first load: %v", errno)
	}
	release()
	if errno := a.flushFor(d); errno != 0 {
		t.Fatal(errno)
	}
	time.Sleep(200 * time.Millisecond) // the batch's event applied (and skipped as ours)
	if !a.isLoaded(d) {
		t.Fatal("d not loaded")
	}
	got, errno := a.lookupAt(d, "b035", false)
	if errno != 0 || got.Ino != in.Ino {
		t.Fatalf("lookup of the leased mkdir after the overlapping loads: %v %+v", errno, got)
	}
}
