package metad

import (
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// sendIDData: one request with its payload under the id it carries.
func (c *tc) sendIDData(r wire2.ReqL) *wire2.RespL {
	ch := make(chan *wire2.RespL, 1)
	c.mu.Lock()
	c.resps[r.ID] = ch
	c.mu.Unlock()
	r.DataLen = len(r.Data)
	c.wmu.Lock()
	err := wire.WriteFrame(c.nc, wire2.FReq, r, r.Data)
	c.wmu.Unlock()
	if err != nil {
		c.t.Error(err)
		return nil
	}
	return c.wait(ch, r.Op)
}

// hotQueueOnly: every conditional publish of the test goes through the
// hot-file queue, a lone one too (no shared group, sgroup.go casSolo).
func hotQueueOnly(t *testing.T) {
	testNoCasSolo.Store(true)
	t.Cleanup(func() { testNoCasSolo.Store(false) })
}

func (c *tc) wait(ch chan *wire2.RespL, op string) *wire2.RespL {
	select {
	case resp := <-ch:
		return resp
	case <-time.After(30 * time.Second):
		c.t.Errorf("timeout waiting for %s", op)
		return nil
	}
}

// A compare-and-swap that won, re-sent under the same id (its answer was
// lost with a connection: a guest reconnecting to hostd, hostd failing over
// or reconnecting to metad), must get its win back. Its base version is old
// because it won, so the hot runner classifies the resend as a loser that
// cannot win (it arrived before the last group's transaction started, or it
// names a version older than the state that group left) and answered it
// ESTALE without looking at its idempotency record: a committed write
// reported as lost, so the client's view (and the checker's model) misses
// a version of the file.
func TestHotCASResendOfWinGetsTheWin(t *testing.T) {
	hotQueueOnly(t)
	for _, stage := range []string{"admit", "txn"} { // fast-fail path, doomed path
		t.Run(stage, func(t *testing.T) {
			e := newEnv(t, nil)
			a := e.dial("hv", "A", false, "")
			b := e.dial("hv", "B", false, "")
			ino := a.ok(create(wire2.RootIno, "ref")).Inode.Ino
			v0 := a.ok(wire2.Req{Op: wire2.OGetattr, Ino: ino}).Inode.Ver
			w := wire2.ReqL{Req: wire2.Req{ID: 1000, Op: wire2.OPublish, Ino: ino, BaseVer: v0, Size: 2, Data: []byte("w;")}}
			first := a.sendIDData(w)
			if first.Errno != 0 {
				t.Fatalf("first copy: errno %d %s", first.Errno, first.Detail)
			}
			// the next group (B's compare-and-swap, which wins) holds at
			// stage until the resend of A's win is queued behind it
			held, release := make(chan struct{}), make(chan struct{})
			once := false
			testHotGroup = func(s string) {
				if s == stage && !once {
					once = true
					close(held)
					<-release
				}
			}
			t.Cleanup(func() { testHotGroup = nil })
			bw := b.send(wire2.Req{Op: wire2.OPublish, Ino: ino, BaseVer: first.Inode.Ver, Size: 2, Data: []byte("x;")})
			<-held
			a2 := e.dial("hv", "A", false, "") // A reconnected: same client, epoch and id
			resent := make(chan *wire2.RespL, 1)
			go func() { resent <- a2.sendIDData(w) }()
			vol := e.s.vols["hv"]
			deadline := time.Now().Add(5 * time.Second)
			for {
				vol.hmu.Lock()
				n := len(vol.hot[ino].q)
				vol.hmu.Unlock()
				if n == 1 {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("resend not queued")
				}
				time.Sleep(time.Millisecond)
			}
			close(release)
			if r := bw(); r.Errno != 0 {
				t.Fatalf("B: errno %d %s", r.Errno, r.Detail)
			}
			r := <-resent
			if r == nil {
				t.Fatal("no answer to the resend")
			}
			if r.Errno != 0 || r.Stamp != first.Stamp || r.Inode == nil || r.Inode.Ver != first.Inode.Ver {
				t.Fatalf("resend of a won compare-and-swap: errno %d %q stamp %s ver %v; first copy won at stamp %s ver %d",
					r.Errno, r.Detail, r.Stamp, r.Inode, first.Stamp, first.Inode.Ver)
			}
		})
	}
}

// A resent win that is answered from its idempotency record is not a win
// now: it must not pass the compare-and-swap turn to a parked loser with the
// state it left (that state can be older than the loser's whole window).
func TestHotCASReplayedWinDoesNotAnswerParkedLoser(t *testing.T) {
	old := hotTurn
	hotTurn = time.Second // a turn outlasts the test's steps: the loser stays parked
	t.Cleanup(func() { hotTurn = old })
	hotQueueOnly(t)
	e := newEnv(t, nil)
	a := e.dial("hv", "A", false, "")
	b := e.dial("hv", "B", false, "")
	c := e.dial("hv", "C", false, "")
	ino := a.ok(create(wire2.RootIno, "ref")).Inode.Ino
	v0 := a.ok(wire2.Req{Op: wire2.OGetattr, Ino: ino}).Inode.Ver
	w := wire2.ReqL{Req: wire2.Req{ID: 1000, Op: wire2.OPublish, Ino: ino, BaseVer: v0, Size: 2, Data: []byte("w;")}}
	first := a.sendIDData(w)
	if first == nil || first.Errno != 0 {
		t.Fatalf("first copy: %+v", first)
	}
	y := b.ok(wire2.Req{Op: wire2.OPublish, Ino: ino, BaseVer: first.Inode.Ver, Size: 2, Data: []byte("y;")})
	// a loser takes the free turn; the next one parks behind it
	if r := c.do(wire2.Req{Op: wire2.OPublish, Ino: ino, BaseVer: v0, Size: 2, Data: []byte("l;")}); r.Errno != wire2.ESTALE {
		t.Fatalf("loser 1: errno %d", r.Errno)
	}
	parked := c.send(wire2.Req{Op: wire2.OPublish, Ino: ino, BaseVer: v0, Size: 2, Data: []byte("m;")})
	hq := e.s.vols["hv"].hot[ino]
	deadline := time.Now().Add(5 * time.Second)
	for {
		hq.tmu.Lock()
		n := len(hq.parked)
		hq.tmu.Unlock()
		if n == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("loser 2 not parked")
		}
		time.Sleep(time.Millisecond)
	}
	a2 := e.dial("hv", "A", false, "")
	if r := a2.sendIDData(w); r == nil || r.Errno != 0 || r.Stamp != first.Stamp {
		t.Fatalf("resend: %+v", r)
	}
	r := parked()
	if r.Errno != wire2.ESTALE || r.Inode == nil || r.Inode.Ver != y.Inode.Ver || string(r.Inode.Inline) != "y;" {
		t.Fatalf("parked loser answered errno %d %q with %+v; current is ver %d \"y;\"", r.Errno, r.Detail, r.Inode, y.Inode.Ver)
	}
}
