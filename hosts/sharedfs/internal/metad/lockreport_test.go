package metad

import (
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A renew asked for its lock report (ReqL.LockReport) names the lock lease
// it extended (LockGen, the one every grant of the epoch rode on), or 0
// once that lease lapsed; LockNone when the epoch holds no entry. A renew
// that does not ask (a client that predates the report) gets the answer it
// always got.
func TestRenewReportsLockLease(t *testing.T) {
	for _, full := range []bool{false, true} {
		t.Run(map[bool]string{false: "no-done", true: "done-moves"}[full], func(t *testing.T) { renewReport(t, full) })
	}
}

// full: the client's Done moves at every renew (its ids do), so the renew
// always runs its lock transaction; otherwise one holding no entry skips it.
func renewReport(t *testing.T, full bool) {
	e := newEnv(t, func(c *Config) { c.LeaseTTL = time.Second })
	a := e.dial("lv", "A", false, "")
	f := a.ok(create(root, "f")).Inode.Ino
	g := a.ok(create(root, "g")).Inode.Ino
	var done uint64
	report := func() *wire2.RespL {
		t.Helper()
		if full {
			done++
		}
		r := a.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew, Done: done}, LockReport: true})
		if r.Errno != 0 {
			t.Fatalf("renew: errno %d %s", r.Errno, r.Detail)
		}
		return r
	}
	if r := report(); !r.LockRep || !r.LockNone || r.LockGen != 0 || r.LockTTL != int64(time.Second) {
		t.Fatalf("report with no locks: %+v", r)
	}
	gr := a.doL(lockReq(f, wire2.LockFlock, "w", 0, 0, 1, false))
	if gr.Errno != 0 || gr.LockGen == 0 || gr.LockTTL != int64(time.Second) || gr.LockWait < 0 {
		t.Fatalf("grant: %+v", gr)
	}
	gen := gr.LockGen
	if r := a.doL(lockReq(g, wire2.LockOFD, "w", 0, 0, 3, false)); r.Errno != 0 || r.LockGen != gen {
		t.Fatalf("second grant: %+v, want generation %d", r, gen)
	}
	if r := report(); !r.LockRep || r.LockNone || r.LockGen != gen {
		t.Fatalf("report: %+v, want generation %d", r, gen)
	}
	// a renew that does not ask: no report
	if r := a.renew(); r.Errno != 0 || r.LockRep || r.LockGen != 0 || r.LockTTL != 0 {
		t.Fatalf("renew without LockReport: %+v", r)
	}
	// one entry released: the lease still named; the last: the lease goes
	a.doL(unlockReq(f, wire2.LockFlock, 0, 0, 1))
	if r := report(); !r.LockRep || r.LockNone || r.LockGen != gen {
		t.Fatalf("report after one unlock: %+v, want generation %d", r, gen)
	}
	a.doL(unlockReq(g, wire2.LockOFD, 0, 0, 3))
	if r := report(); !r.LockRep || !r.LockNone || r.LockGen != 0 {
		t.Fatalf("report after the last unlock: %+v, want none held, no lease", r)
	}
	// a lapsed lease: reported gone; the next lock rides on a new one
	gr = a.doL(lockReq(f, wire2.LockFlock, "w", 0, 0, 1, false))
	if gr.Errno != 0 || gr.LockGen == 0 {
		t.Fatalf("lock: %+v", gr)
	}
	gen = gr.LockGen
	time.Sleep(1500 * time.Millisecond) // no renew: the lease lapses
	if r := report(); !r.LockRep || r.LockGen != 0 {
		t.Fatalf("report after the lease lapsed: %+v, want generation 0", r)
	}
	b := e.dial("lv", "B", false, "")
	if r := b.doL(lockReq(f, wire2.LockFlock, "w", 0, 0, 9, false)); r.Errno != 0 {
		t.Fatalf("another client's lock of the expired flock: errno %d", r.Errno)
	}
	if r := a.doL(lockReq(g, wire2.LockFlock, "w", 0, 0, 1, false)); r.Errno != 0 || r.LockGen == 0 || r.LockGen == gen {
		t.Fatalf("lock after the lapse: %+v, want a new generation", r)
	}
}
