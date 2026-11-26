package hostd

import (
	"bufio"
	"encoding/json"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/checker"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// fguest: a raw filtered guest that records every frame it gets, in order.
type fguest struct {
	t      *testing.T
	nc     net.Conn
	mu     sync.Mutex
	frames []string // "ev <kind> <ino>" / "head <stamp>" / "resp <id>" / "resync"
	head   string
	resps  map[uint64]chan *wire2.RespL
	id     uint64
}

func (r *rig) fguest(t *testing.T, cid string, h wire2.Hello) *fguest {
	nc, err := net.Dial("tcp", r.hOps)
	if err != nil {
		t.Fatal(err)
	}
	h.Volume, h.ClientID, h.Create, h.Subscribe = "hv", cid, true, true
	if h.Epoch == "" {
		h.Epoch = "e1"
	}
	wire.WriteFrame(nc, wire2.FHello, h)
	br := bufio.NewReader(nc)
	typ, js, _, err := wire.ReadFrame(br)
	if err != nil || typ != wire2.FHelloOK {
		t.Fatalf("hello: %d %v", typ, err)
	}
	var ok wire2.HelloOK
	json.Unmarshal(js, &ok)
	head := ok.Head
	if h.FromStamp != "" {
		head = h.FromStamp // the position is what the stream says, not the hello
	}
	g := &fguest{t: t, nc: nc, head: head, resps: map[uint64]chan *wire2.RespL{}, id: 100}
	t.Cleanup(func() { nc.Close() })
	go func() {
		for {
			typ, js, _, err := wire.ReadFrame(br)
			if err != nil {
				return
			}
			g.mu.Lock()
			switch typ {
			case wire2.FEvents:
				var es wire2.Events
				json.Unmarshal(js, &es)
				for _, e := range es.Events {
					ino := e.Ino
					if e.Inode != nil {
						ino = e.Inode.Ino
					}
					g.frames = append(g.frames, "ev "+e.Kind+" "+itoa(ino))
				}
				if es.Head != "" {
					g.head = es.Head
				}
			case wire2.FResync:
				g.frames = append(g.frames, "resync")
			case wire2.FResp:
				var rr wire2.RespL
				json.Unmarshal(js, &rr)
				g.frames = append(g.frames, "resp "+itoa(rr.ID))
				if ch := g.resps[rr.ID]; ch != nil {
					ch <- &rr
				}
			}
			g.mu.Unlock()
		}
	}()
	return g
}

func itoa(x uint64) string { b, _ := json.Marshal(x); return string(b) }

func (g *fguest) do(req wire2.ReqL) *wire2.RespL {
	g.mu.Lock()
	g.id++
	req.ID = g.id
	ch := make(chan *wire2.RespL, 1)
	g.resps[req.ID] = ch
	g.mu.Unlock()
	wire.WriteFrame(g.nc, wire2.FReq, req)
	select {
	case r := <-ch:
		return r
	case <-time.After(10 * time.Second):
		g.t.Fatalf("no response to %s", req.Op)
		return nil
	}
}

func (g *fguest) got(substr string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, f := range g.frames {
		if f == substr {
			return true
		}
	}
	return false
}

func (g *fguest) clear() {
	g.mu.Lock()
	g.frames = nil
	g.mu.Unlock()
}

func (g *fguest) position() string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.head
}

func filteredRig(t *testing.T, mod func(*Config)) *rig {
	return newRig(t, 1, func(c *Config) {
		c.NoFilter = false
		c.Heartbeat = 5 * time.Millisecond
		if mod != nil {
			mod(c)
		}
	})
}

// settle: g's position passed stamp (head-only frames carry it too).
func (g *fguest) settle(t *testing.T, stamp string) {
	waitFor(t, "position "+stamp, func() bool { return g.position() >= stamp })
}

func TestFilterOnlyInterestingEvents(t *testing.T) {
	r := filteredRig(t, nil)
	w := r.guest("w", false, nil)
	a := mustOK(t, w, mkdir("a")).Inode.Ino
	b := mustOK(t, w, mkdir("b")).Inode.Ino
	g := r.fguest(t, "g", wire2.Hello{InterestDirs: []uint64{a}})
	fa := mustOK(t, w, create("fa", a))
	fb := mustOK(t, w, create("fb", b))
	g.settle(t, fb.Stamp)
	if !g.got("ev create "+itoa(fa.Inode.Ino)) || g.got("ev create "+itoa(fb.Inode.Ino)) {
		t.Fatalf("frames %v", g.frames)
	}
	// the child created in a cached dir joined the set: its setattr arrives
	st := mustOK(t, w, wire2.ReqL{Req: wire2.Req{Op: wire2.OSetattr, Ino: fa.Inode.Ino, Set: wire2.SetMode, Mode: 0o600}})
	g.settle(t, st.Stamp)
	if !g.got("ev attr " + itoa(fa.Inode.Ino)) {
		t.Fatalf("setattr of a child learnt from an event missing: %v", g.frames)
	}
	// escape hatch: All gets everything
	all := r.fguest(t, "all", wire2.Hello{All: true})
	x := mustOK(t, w, create("x", b))
	all.settle(t, x.Stamp)
	if !all.got("ev create " + itoa(x.Inode.Ino)) {
		t.Fatalf("All guest missed an event: %v", all.frames)
	}
}

// Ancestor rename / unlink, cross-directory rename, hard link: the guest
// caches /p/q/f (it looked each step up).
func TestFilterAncestorsRenamesLinks(t *testing.T) {
	r := filteredRig(t, nil)
	w := r.guest("w", false, nil)
	p := mustOK(t, w, mkdir("p")).Inode.Ino
	q := mustOK(t, w, wire2.ReqL{Req: wire2.Req{Op: wire2.OMkdir, Parent: p, Name: "q", Mode: 0o755}}).Inode.Ino
	f := mustOK(t, w, create("f", q)).Inode.Ino
	om := mustOK(t, w, mkdir("other"))
	other := om.Inode.Ino
	// start g once hostd's ring holds the setup: the ring may lag the acks
	// above (metad's tailer polls a busy log), and a guest joining from a
	// ring head before them would learn "other" from the mkdir and see noise
	sync := r.fguest(t, "sync", wire2.Hello{All: true})
	sync.settle(t, om.Stamp)
	g := r.fguest(t, "g", wire2.Hello{})
	for _, l := range []wire2.Req{{Op: wire2.OLookup, Parent: 1, Name: "p"}, {Op: wire2.OLookup, Parent: p, Name: "q"}, {Op: wire2.OLookup, Parent: q, Name: "f"}} {
		if resp := g.do(wire2.ReqL{Req: l}); resp.Errno != 0 {
			t.Fatalf("lookup: %+v", resp)
		}
	}
	// hard link of f from a dir the guest never saw: f's nlink changes
	ln := mustOK(t, w, wire2.ReqL{Req: wire2.Req{Op: wire2.OLink, Ino: f, Parent: other, Name: "f2"}})
	// ancestor rename: p moves under other (other's listing is not cached)
	rn := mustOK(t, w, wire2.ReqL{Req: wire2.Req{Op: wire2.ORename, Parent: 1, Name: "p", Parent2: other, Name2: "p2"}})
	// cross-dir rename of the file itself out of q
	rf := mustOK(t, w, wire2.ReqL{Req: wire2.Req{Op: wire2.ORename, Parent: q, Name: "f", Parent2: other, Name2: "f3"}})
	// unlink of the second link elsewhere
	ul := mustOK(t, w, wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlink, Parent: other, Name: "f2"}})
	noise := mustOK(t, w, create("noise", other))
	g.settle(t, noise.Stamp)
	for _, want := range []string{"ev link " + itoa(f), "ev rename " + itoa(p), "ev rename " + itoa(f), "ev unlink " + itoa(f)} {
		if !g.got(want) {
			t.Fatalf("missing %q (link %s rename %s %s unlink %s): %v", want, ln.Stamp, rn.Stamp, rf.Stamp, ul.Stamp, g.frames)
		}
	}
	if g.got("ev create " + itoa(noise.Inode.Ino)) {
		t.Fatalf("got an event for a dir it never listed: %v", g.frames)
	}
}

// The race: a response brings a new inode while an event about it has already
// been filtered out for this guest. hostd must send that event before the
// response.
func TestFilterResponseRaceLateEvent(t *testing.T) {
	r := filteredRig(t, nil)
	w := r.guest("w", false, nil)
	d := mustOK(t, w, mkdir("d")).Inode.Ino
	f := mustOK(t, w, create("f", d)).Inode.Ino
	g := r.fguest(t, "g", wire2.Hello{})
	hold := make(chan struct{})
	held := make(chan struct{}, 1)
	testHoldResp = func(cid string) chan struct{} {
		if cid == "g" {
			held <- struct{}{}
			return hold
		}
		return nil
	}
	defer func() { testHoldResp = nil }()
	res := make(chan *wire2.RespL, 1)
	go func() { res <- g.do(wire2.ReqL{Req: wire2.Req{Op: wire2.OGetattr, Ino: f}}) }()
	<-held // metad answered; hostd holds the answer
	testHoldResp = nil
	st := mustOK(t, w, wire2.ReqL{Req: wire2.Req{Op: wire2.OSetattr, Ino: f, Set: wire2.SetMode, Mode: 0o600}})
	g.settle(t, st.Stamp) // the guest's position passed the setattr (filtered)
	if g.got("ev attr " + itoa(f)) {
		t.Fatalf("event delivered before the guest knew the inode")
	}
	close(hold)
	resp := <-res
	g.mu.Lock()
	fr := append([]string(nil), g.frames...)
	g.mu.Unlock()
	ie, ir := -1, -1
	for i, x := range fr {
		if x == "ev attr "+itoa(f) {
			ie = i
		}
		if x == "resp "+itoa(resp.ID) {
			ir = i
		}
	}
	if ie < 0 || ie > ir {
		t.Fatalf("late event not sent before the response: %v", fr)
	}
	if r.h.st.lateEvents.Load() == 0 {
		t.Fatalf("late_events = 0")
	}
}

// Reconnect with a filtered history: the position advanced over filtered
// events (head-only frames); resuming from it gets only what is missing.
// Interest shrinks: on reconnect to the declared set, and by OUninterest.
func TestFilterResumeAndShrink(t *testing.T) {
	r := filteredRig(t, nil)
	w := r.guest("w", false, nil)
	a := mustOK(t, w, mkdir("a")).Inode.Ino
	b := mustOK(t, w, mkdir("b")).Inode.Ino
	g := r.fguest(t, "g", wire2.Hello{Epoch: "e1", InterestDirs: []uint64{a, b}})
	var last string
	for i := 0; i < 20; i++ {
		last = mustOK(t, w, create("n"+itoa(uint64(i)), b)).Stamp
	}
	g.settle(t, last)
	pos := g.position()
	g.nc.Close()
	x := mustOK(t, w, create("x", a))
	y := mustOK(t, w, create("y", b))
	// reconnect declaring only a: b's events stop
	g2 := r.fguest(t, "g", wire2.Hello{Epoch: "e1", FromStamp: pos, InterestDirs: []uint64{a}})
	g2.settle(t, y.Stamp)
	if !g2.got("ev create "+itoa(x.Inode.Ino)) || g2.got("ev create "+itoa(y.Inode.Ino)) {
		t.Fatalf("resume: %v", g2.frames)
	}
	for i := 0; i < 20; i++ {
		if g2.got("ev create " + itoa(uint64(i))) {
			t.Fatalf("replayed old events")
		}
	}
	// explicit shrink
	if resp := g2.do(wire2.ReqL{Req: wire2.Req{Op: wire2.OUninterest}, MuxReq: wire2.MuxReq{Inos: []uint64{a}}}); resp.Errno != 0 {
		t.Fatalf("uninterest: %+v", resp)
	}
	z := mustOK(t, w, create("z", a))
	z2 := mustOK(t, w, create("z2", b))
	g2.settle(t, z2.Stamp)
	if g2.got("ev create " + itoa(z.Inode.Ino)) {
		t.Fatalf("event for an uninterested dir: %v", g2.frames)
	}
}

// A filtered guest that stops reading still gets FResync (it was owed
// elements the ring dropped), and a guest whose set overflows MaxInterest
// falls back to the full stream. The stuck guest's connection accepts no
// bytes while the burst runs (stall_test.go: a small receive buffer does not
// make a stuck guest on Linux, whose send buffer auto-tunes to megabytes).
func TestFilterResyncAndOverflow(t *testing.T) {
	r := filteredRig(t, func(c *Config) { c.RingBytes = 256 << 10; c.GuestLag = 32 << 10; c.MaxInterest = 50 })
	w := r.guest("w", false, nil)
	d := mustOK(t, w, mkdir("d")).Inode.Ino
	r.sl.drain()
	slow, _ := net.Dial("tcp", r.hOps)
	defer slow.Close()
	wire.WriteFrame(slow, wire2.FHello, wire2.Hello{Volume: "hv", ClientID: "slow", Epoch: "e", Create: true, Subscribe: true, InterestDirs: []uint64{d}})
	br := bufio.NewReader(slow)
	if typ, _, _, err := wire.ReadFrame(br); err != nil || typ != wire2.FHelloOK {
		t.Fatalf("hello: %d %v", typ, err)
	}
	sc := r.sl.next(t)
	sc.stall()
	big := strings.Repeat("n", 200)
	var wg sync.WaitGroup
	for k := 0; k < 8; k++ {
		wg.Add(1)
		go func(k int) {
			defer wg.Done()
			for i := k; i < 3000; i += 8 {
				mustOK(t, w, create(big+itoa(uint64(i)), d))
			}
		}(k)
	}
	wg.Wait()
	sc.waitBlocked(t)
	sc.release()
	slow.SetReadDeadline(time.Now().Add(10 * time.Second))
	saw := false
	for {
		typ, _, _, err := wire.ReadFrame(br)
		if err != nil {
			break
		}
		if typ == wire2.FResync {
			saw = true
			break
		}
	}
	if !saw {
		t.Fatalf("filtered slow guest got no FResync")
	}
	// overflow: the creates' children joined the set (> 50) -> full stream
	g := r.fguest(t, "ov", wire2.Hello{InterestDirs: []uint64{d}})
	lr := g.do(wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: d, Limit: 1000}})
	if lr.Errno != 0 {
		t.Fatalf("readdir %+v", lr)
	}
	other := mustOK(t, w, mkdir("other"))
	g.settle(t, other.Stamp)
	if !g.got("ev mkdir "+itoa(other.Inode.Ino)) || r.h.st.interestOverflows.Load() == 0 {
		t.Fatalf("overflowed guest not on the full stream (overflows=%d)", r.h.st.interestOverflows.Load())
	}
	// a client whose set overflows while it lists, then keeps its cache from
	// the stream: after more changes its tree is the volume's
	m := newTreeModel(d)
	m.isOld = true // events before its listing are applied on top of it
	oc := checker.DialWith(&checker.Client{Addr: r.hOps, Vol: "hv", Cid: "ov2", Sub: true, OnEvents: m.on,
		Interest: func() ([]uint64, []uint64) { return nil, []uint64{d} }})
	defer oc.Close()
	before := r.h.st.interestOverflows.Load()
	m.relist(names(t, oc, d))
	if r.h.st.interestOverflows.Load() == before {
		t.Fatalf("listing did not overflow the set")
	}
	var last string
	for i := 0; i < 3000; i += 3 {
		last = mustOK(t, w, wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlink, Parent: d, Name: big + itoa(uint64(i))}}).Stamp
	}
	for i := 0; i < 50; i++ {
		last = mustOK(t, w, create("late"+itoa(uint64(i)), d)).Stamp
	}
	waitFor(t, "overflowed guest caught up", func() bool { return m.at() >= last })
	if err := m.same(names(t, w, d)); err != nil {
		t.Fatalf("overflowed guest: %v", err)
	}
}
