package client2

import (
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A file hard-linked into a leased dir from outside it (git local clones
// link every object) keeps its stored parent outside the lease. An op on
// it under the lease must never be dropped: metad refuses it in the batch
// (FailOutside), and the client then applies it in shared mode, keeping
// the batch's other ops and their order. Normally the op never enters a
// batch (multiLinked); the test forces it there too.
func TestHardlinkIntoLeaseNeverLosesOps(t *testing.T) {
	for _, forced := range []bool{false, true} {
		name := "shared-mode"
		if forced {
			name = "forced-into-batch"
		}
		t.Run(name, func(t *testing.T) {
			a, b, _ := realPair(t, nil)
			shared := sharedMkdir(t, a, 1, "shared")
			oi, _ := a.allocIno()
			r, errno := a.call(wire2.Req{Op: wire2.OCreate, Parent: shared, Name: "o1", Mode: 0o644, NewIno: oi})
			if errno != 0 {
				t.Fatal(errno)
			}
			a.settle(r.Stamp)
			a.setParent(oi, shared)
			mine := sharedMkdir(t, a, 1, "mine")
			a.requestLease(mine, "test")
			l := waitLease(t, a, mine)
			if _, errno := a.linkEntry(oi, mine, "o1"); errno != 0 {
				t.Fatalf("link: %v", errno)
			}
			a.setParent(oi, mine) // the name used from here on: inside the lease
			if _, _, h, errno := a.leasedNew(wire2.OCreate, mine, "before", 0o644, 0, 0, true, ""); !h || errno != 0 {
				t.Fatalf("before: %v %v", h, errno)
			}
			mt := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC).UnixNano()
			req := wire2.Req{Op: wire2.OSetattr, Ino: oi, Set: wire2.SetMtime, Mtime: mt}
			if forced {
				if _, h, errno := a.leasedSetattr(req); !h || errno != 0 {
					t.Fatalf("leased setattr: %v %v", h, errno)
				}
			} else if _, errno := a.setattrEntry(req); errno != 0 {
				t.Fatalf("setattr: %v", errno)
			}
			if _, _, h, errno := a.leasedNew(wire2.OCreate, mine, "after", 0o644, 0, 0, true, ""); !h || errno != 0 {
				t.Fatalf("after: %v %v", h, errno)
			}
			if _, _, h, errno := a.leasedNew(wire2.OMkdir, mine, "sub", 0o755, 0, 0, false, ""); !h || errno != 0 {
				t.Fatalf("sub: %v %v", h, errno)
			}
			if errno := a.syncLease(l, time.Now().Add(10*time.Second)); errno != 0 {
				t.Fatalf("sync: %v", errno)
			}
			if n := a.stats.lostOps.Load(); n != 0 {
				t.Fatalf("%d acknowledged ops lost", n)
			}
			if got := a.stats.sharedOutside.Load(); forced != (got > 0) {
				t.Fatalf("shared_outside %d (forced %v)", got, forced)
			}
			names := map[string]bool{}
			for i := 0; i < 200 && len(names) < 4; i++ { // B's view follows the event stream
				time.Sleep(10 * time.Millisecond)
				ents, _ := b.readdir(mine)
				names = map[string]bool{}
				for _, e := range ents {
					names[e.Name] = true
				}
			}
			srv, _ := a.call(wire2.Req{Op: wire2.OReaddir, Ino: mine, Limit: 100})
			for _, n := range []string{"before", "o1", "after", "sub"} {
				if !names[n] {
					t.Fatalf("B misses %s: %v; metad lists %v", n, names, srv.Dirents)
				}
			}
			in, errno := b.getattr(oi, true)
			if errno != 0 || in.Mtime != mt {
				t.Fatalf("B: o1 mtime %v (want 2020): %v", in, errno)
			}
		})
	}
}
