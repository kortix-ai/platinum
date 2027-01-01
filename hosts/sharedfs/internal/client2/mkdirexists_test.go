package client2

import (
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A shared-mode mkdir by the lease holder itself (an op that fell back to
// shared mode while the lease was loading) commits between the load's
// listing read and its install. The installed listing must still have the
// name: a later mkdir of it under the lease is EEXIST locally, never an
// acknowledged op that metad then refuses ("logs exists") and that is lost
// with everything queued after it.
func TestLeaseLoadKeepsOwnSharedCreate(t *testing.T) {
	a, _, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "git")
	var once sync.Once
	lh := func(c *Client, dir uint64) {
		if c != a || dir != d {
			return
		}
		once.Do(func() {
			ino, _ := a.allocIno()
			r, errno := a.call(wire2.Req{Op: wire2.OMkdir, Parent: d, Name: "logs", Mode: 0o755, NewIno: ino})
			if errno != 0 {
				t.Errorf("shared mkdir: %v", errno)
				return
			}
			a.settle(r.Stamp)
		})
	}
	testLoadHook.Store(&lh)
	defer testLoadHook.Store(nil)
	a.requestLease(d, "busy")
	l := waitLease(t, a, d)
	for t0 := time.Now(); ; time.Sleep(10 * time.Millisecond) {
		l.mu.Lock()
		ok := l.loaded[d]
		l.mu.Unlock()
		if ok || time.Since(t0) > 5*time.Second {
			break
		}
		a.withLease([]uint64{d}, func(*lease) syscall.Errno { return 0 })
	}
	testLoadHook.Store(nil)
	_, _, h, errno := a.leasedNew(wire2.OMkdir, d, "logs", 0o755, 0, 0, false, "")
	if h && errno == 0 {
		// acknowledged: it must commit
		if e := a.syncLease(l, time.Now().Add(10*time.Second)); e != 0 || len(a.Losses()) != 0 {
			t.Fatalf("mkdir logs was acknowledged under the lease, then lost: %v %v", e, a.Losses())
		}
	} else if errno != syscall.EEXIST {
		t.Fatalf("mkdir of an existing name: handled=%v errno=%v", h, errno)
	}
	if n := len(a.Losses()); n != 0 {
		t.Fatalf("%d ops lost", n)
	}
}
