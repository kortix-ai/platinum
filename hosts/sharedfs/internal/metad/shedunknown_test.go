package metad

import (
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// sendID: one request under the id it carries (no shed retry).
func (c *tc) sendID(r wire2.ReqL) *wire2.RespL {
	ch := make(chan *wire2.RespL, 1)
	c.mu.Lock()
	c.resps[r.ID] = ch
	c.mu.Unlock()
	c.wmu.Lock()
	err := wire.WriteFrame(c.nc, wire2.FReq, r)
	c.wmu.Unlock()
	if err != nil {
		c.t.Fatal(err)
	}
	select {
	case resp := <-ch:
		return resp
	case <-time.After(30 * time.Second):
		c.t.Fatalf("timeout waiting for %s", r.Op)
		return nil
	}
}

// A rename whose store commit timed out but applied, then a retry round that
// admission sheds: metad must not answer "shed, nothing done" (EBUSY: the
// client would re-send under a fresh id, find the source gone and believe
// the rename failed); it answers EUNKNOWN, and the same id re-sent gets the
// stored result.
func TestShedAfterUnknownCommitIsUnknown(t *testing.T) {
	e := newEnv(t, nil)
	m := memOf(t, e)
	c := e.dial("su", "C", false, "")
	c.ok(create(root, "ref.lock"))
	SetShedHook(func(round int) bool { return round > 0 })
	defer func() { SetShedHook(nil) }()
	m.CommitThenTimeout.Store(1)
	req := wire2.ReqL{Req: wire2.Req{Op: wire2.ORename, Parent: root, Name: "ref.lock", Parent2: root, Name2: "ref"}}
	req.ID = c.id.Add(1000)
	r := &c.sendID(req).Resp
	if r.Errno != wire2.EUNKNOWN {
		t.Fatalf("rename after an applied-but-timed-out commit and a shed retry: errno %d %q, want EUNKNOWN", r.Errno, r.Detail)
	}
	SetShedHook(nil)
	r2 := &c.sendID(req).Resp
	if r2.Errno != 0 {
		t.Fatalf("the same id re-sent: errno %d %q, want the stored success", r2.Errno, r2.Detail)
	}
	if c.look(root, "ref") == nil || c.look(root, "ref.lock") != nil {
		t.Fatal("rename not applied exactly once")
	}
}
