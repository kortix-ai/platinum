package hostd

import (
	"bufio"
	"bytes"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/checker"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// rig: metads on one in-memory KV (so either can serve the volume) and a
// hostd in front of them.
type rig struct {
	t      *testing.T
	kv     metad.KV
	mds    []*metad.Server
	mdOps  []string
	mdHTTP []string
	h      *Server
	hOps   string
	hHTTP  string
	sl     *stallListener // hostd's ops listener: its guest connections can be stalled
}

func newRig(t *testing.T, nMetad int, mod func(*Config)) *rig {
	r := &rig{t: t, kv: metad.NewMemKV()}
	for i := 0; i < nMetad; i++ {
		cfg := metad.DefaultConfig()
		cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
		cfg.LeaseTTL = 3 * time.Second
		s, err := metad.New(cfg, r.kv)
		if err != nil {
			t.Fatal(err)
		}
		ol, _ := net.Listen("tcp", "127.0.0.1:0")
		hl, _ := net.Listen("tcp", "127.0.0.1:0")
		s.Serve(ol, hl)
		r.mds = append(r.mds, s)
		r.mdOps = append(r.mdOps, ol.Addr().String())
		r.mdHTTP = append(r.mdHTTP, hl.Addr().String())
	}
	hc := Config{Metad: strings.Join(r.mdOps, ","), MetadHTTP: strings.Join(r.mdHTTP, ","), ID: "hostd/test",
		CacheDir: t.TempDir(), CacheMax: 64 << 20, NoFilter: true} // filter_test.go turns it on
	if mod != nil {
		mod(&hc)
	}
	r.startHostd(hc)
	t.Cleanup(func() {
		r.h.Close()
		for _, s := range r.mds {
			s.Close()
		}
	})
	return r
}

func (r *rig) startHostd(hc Config) {
	h, err := New(hc)
	if err != nil {
		r.t.Fatal(err)
	}
	var ol, hl net.Listener
	if r.hOps == "" {
		ol, _ = net.Listen("tcp", "127.0.0.1:0")
		hl, _ = net.Listen("tcp", "127.0.0.1:0")
		r.hOps, r.hHTTP = ol.Addr().String(), hl.Addr().String()
	} else {
		var err error
		for i := 0; i < 50; i++ {
			if ol, err = net.Listen("tcp", r.hOps); err == nil {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		if err != nil {
			r.t.Fatal(err)
		}
		hl, _ = net.Listen("tcp", r.hHTTP)
	}
	r.sl = newStallListener(ol)
	h.Serve(r.sl, hl, nil)
	r.h = h
}

func (r *rig) guest(cid string, sub bool, onEv func([]wire2.Event, string)) *checker.Client {
	c := checker.Dial(r.hOps, "hv", cid, sub, onEv)
	r.t.Cleanup(c.Close)
	return c
}

func do(t *testing.T, c *checker.Client, req wire2.ReqL) *wire2.RespL {
	t.Helper()
	resp, _ := c.Do(req, 10*time.Second)
	if resp == nil {
		t.Fatalf("%s %s: no response", c.Cid, req.Op)
	}
	return resp
}

func mustOK(t *testing.T, c *checker.Client, req wire2.ReqL) *wire2.RespL {
	t.Helper()
	r := do(t, c, req)
	if r.Errno != 0 {
		t.Fatalf("%s %s %q: errno %d %s", c.Cid, req.Op, req.Name, r.Errno, r.Detail)
	}
	return r
}

func create(name string, parent uint64) wire2.ReqL {
	return wire2.ReqL{Req: wire2.Req{Op: wire2.OCreate, Parent: parent, Name: name, Mode: 0o644, Excl: true}}
}

func mkdir(name string) wire2.ReqL {
	return wire2.ReqL{Req: wire2.Req{Op: wire2.OMkdir, Parent: 1, Name: name, Mode: 0o755}}
}

func names(t *testing.T, c *checker.Client, dir uint64) map[string]bool {
	out := map[string]bool{}
	cur := ""
	for {
		r := mustOK(t, c, wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: dir, Cursor: cur, Limit: 1000}})
		for _, d := range r.Dirents {
			out[d.Name] = true
		}
		if r.Cursor == "" {
			return out
		}
		cur = r.Cursor
	}
}

func waitFor(t *testing.T, what string, f func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !f() {
		if time.Now().After(deadline) {
			t.Fatalf("timeout waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// Every checker client numbers its requests 1, 2, 3...: many guests with the
// same ids through one upstream must each get their own answers, and metad
// must see one connection.
func TestIDRewriteManyGuestsOneUpstream(t *testing.T) {
	r := newRig(t, 1, nil)
	var wg sync.WaitGroup
	const G, N = 20, 30
	cs := make([]*checker.Client, G)
	for i := range cs {
		cs[i] = r.guest(fmt.Sprintf("g%d", i), false, nil)
	}
	d := mustOK(t, cs[0], mkdir("d")).Inode.Ino
	errs := make(chan error, G*N)
	for i, c := range cs {
		wg.Add(1)
		go func(i int, c *checker.Client) {
			defer wg.Done()
			for j := 0; j < N; j++ {
				name := fmt.Sprintf("g%d-%d", i, j)
				resp, _ := c.Do(create(name, d), 10*time.Second)
				if resp == nil || resp.Errno != 0 {
					errs <- fmt.Errorf("%s: %+v", name, resp)
					continue
				}
				// the lookup answer must be this guest's file
				lr, _ := c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OLookup, Parent: d, Name: name}}, 10*time.Second)
				if lr == nil || lr.Inode == nil || lr.Inode.Ino != resp.Inode.Ino {
					errs <- fmt.Errorf("%s: lookup answer mismatch %+v", name, lr)
				}
			}
		}(i, c)
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Error(e)
	}
	if got := len(names(t, cs[0], d)); got != G*N {
		t.Fatalf("dir has %d entries, want %d", got, G*N)
	}
	st := r.mds[0].Stats()
	if st["conns"].(int64) != 1 || st["mux_conns"].(int64) != 1 {
		t.Fatalf("metad conns=%v mux=%v, want 1", st["conns"], st["mux_conns"])
	}
}

// A retried guest request (same guest id) is applied once: metad's
// idempotency key is the guest's (ClientID, Epoch, id), not hostd's id.
func TestIdempotentRetryThroughHostd(t *testing.T) {
	r := newRig(t, 1, nil)
	nc, err := net.Dial("tcp", r.hOps)
	if err != nil {
		t.Fatal(err)
	}
	defer nc.Close()
	br := bufio.NewReader(nc)
	wire.WriteFrame(nc, wire2.FHello, wire2.Hello{Volume: "hv", ClientID: "raw", Epoch: "e1", Create: true})
	if typ, _, _, err := wire.ReadFrame(br); err != nil || typ != wire2.FHelloOK {
		t.Fatalf("hello: %d %v", typ, err)
	}
	req := wire2.ReqL{Req: wire2.Req{ID: 77, Op: wire2.OMkdir, Parent: 1, Name: "once", Mode: 0o755}}
	var stamps []string
	for i := 0; i < 2; i++ {
		wire.WriteFrame(nc, wire2.FReq, req)
		_, js, _, err := wire.ReadFrame(br)
		if err != nil {
			t.Fatal(err)
		}
		var resp wire2.RespL
		jsonUnmarshal(js, &resp)
		if resp.ID != 77 || resp.Errno != 0 {
			t.Fatalf("try %d: %+v", i, resp)
		}
		stamps = append(stamps, resp.Stamp)
	}
	if stamps[0] != stamps[1] || stamps[0] == "" {
		t.Fatalf("retry was applied again: stamps %v", stamps)
	}
}

// Pipelined dependent ops of one guest keep their order through hostd.
func TestPerGuestOrdering(t *testing.T) {
	r := newRig(t, 1, nil)
	c := r.guest("ord", false, nil)
	d := mustOK(t, c, mkdir("o")).Inode.Ino
	for round := 0; round < 50; round++ {
		a, b := fmt.Sprintf("a%d", round), fmt.Sprintf("b%d", round)
		res := make([]*wire2.RespL, 3)
		reqs := []wire2.ReqL{
			{Req: wire2.Req{Op: wire2.OCreate, Parent: d, Name: a, Mode: 0o644, Excl: true, NewIno: uint64(1<<40 + round)}},
			{Req: wire2.Req{Op: wire2.OPublish, Ino: uint64(1<<40 + round), Size: 3, Data: []byte("abc")}},
			{Req: wire2.Req{Op: wire2.ORename, Parent: d, Name: a, Parent2: d, Name2: b}},
		}
		// Pipelined: each is on the wire before the next is sent, none waits
		// for the previous reply.
		replies := make([]<-chan *wire2.RespL, len(reqs))
		for i := range reqs {
			replies[i] = c.Go(reqs[i], 10*time.Second)
		}
		for i := range replies {
			res[i] = <-replies[i]
		}
		for i, x := range res {
			if x == nil || x.Errno != 0 {
				t.Fatalf("round %d op %d: %+v", round, i, x)
			}
		}
	}
	got := names(t, c, d)
	for round := 0; round < 50; round++ {
		if !got[fmt.Sprintf("b%d", round)] || got[fmt.Sprintf("a%d", round)] {
			t.Fatalf("round %d: tree %v", round, got)
		}
	}
}

type evLog struct {
	mu      sync.Mutex
	stamps  []string
	resyncs int
}

func (l *evLog) on(es []wire2.Event, head string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if head == "RESYNC" {
		l.resyncs++
		return
	}
	for _, e := range es {
		l.stamps = append(l.stamps, e.Stamp+" "+e.Name)
	}
}

func (l *evLog) names() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	var out []string
	for _, s := range l.stamps {
		out = append(out, strings.SplitN(s, " ", 2)[1])
	}
	return out
}

func checkStream(t *testing.T, what string, got []string, want []string) {
	t.Helper()
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("%s: got %v want %v", what, got, want)
	}
}

// rawSub is a subscriber that resumes only when told to (the checker client
// reconnects on its own, too fast for the ring to move past it).
type rawSub struct {
	l    evLog
	nc   net.Conn
	last string
	mu   sync.Mutex
}

func (r *rig) rawSub(t *testing.T, cid, ep, from string) *rawSub {
	s := &rawSub{last: from}
	s.connect(t, r.hOps, cid, ep)
	return s
}

func (s *rawSub) connect(t *testing.T, addr, cid, ep string) {
	nc, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	from := s.last
	s.nc = nc
	s.mu.Unlock()
	wire.WriteFrame(nc, wire2.FHello, wire2.Hello{Volume: "hv", ClientID: cid, Epoch: ep, Create: true, Subscribe: true, FromStamp: from})
	br := bufio.NewReader(nc)
	if typ, js, _, err := wire.ReadFrame(br); err != nil || typ != wire2.FHelloOK {
		t.Fatalf("hello: %d %v", typ, err)
	} else if from == "" {
		var ok wire2.HelloOK
		jsonUnmarshal(js, &ok)
		s.mu.Lock()
		s.last = ok.Head
		s.mu.Unlock()
	}
	go func() {
		for {
			typ, js, _, err := wire.ReadFrame(br)
			if err != nil {
				return
			}
			switch typ {
			case wire2.FEvents:
				var es wire2.Events
				jsonUnmarshal(js, &es)
				s.l.on(es.Events, es.Head)
				s.mu.Lock()
				if es.Head != "" {
					s.last = es.Head
				}
				s.mu.Unlock()
			case wire2.FResync:
				s.l.on(nil, "RESYNC")
			}
		}
	}()
}

// A guest that drops its connection resumes from its last stamp: it gets
// every event it missed, once, in order (from the ring, and from metad's log
// when the ring has moved past it; also across a hostd restart).
func TestResumeAfterGuestReconnect(t *testing.T) {
	for _, mode := range []string{"ring", "catchup", "hostd-restart"} {
		t.Run(mode, func(t *testing.T) {
			r := newRig(t, 1, func(c *Config) {
				if mode == "catchup" {
					// Keep the initial five writes even if the subscriber is
					// descheduled. The 55 disconnected writes must still evict
					// its cursor, as the metad catch-up assertion below checks.
					c.RingBytes = 16 << 10
				}
			})
			w := r.guest("w", false, nil)
			s := r.rawSub(t, "s", "e1", "")
			var want []string
			add := func(c *checker.Client, i int) {
				n := fmt.Sprintf("x%d", i)
				mustOK(t, c, create(n, 1))
				want = append(want, n)
			}
			for i := 0; i < 5; i++ {
				add(w, i)
			}
			waitFor(t, "first events", func() bool { return len(s.l.names()) == 5 })
			s.nc.Close()
			time.Sleep(20 * time.Millisecond)
			if mode == "hostd-restart" {
				hc := r.h.cfg
				r.h.Close()
				direct := checker.Dial(r.mdOps[0], "hv", "direct", false, nil)
				for i := 5; i < 10; i++ {
					add(direct, i) // written while hostd is down
				}
				direct.Close()
				r.startHostd(hc)
				w = r.guest("w2", false, nil)
			} else {
				for i := 5; i < 60; i++ {
					add(w, i)
				}
			}
			s.connect(t, r.hOps, "s", "e1")
			for i := 60; i < 65; i++ {
				add(w, i)
			}
			waitFor(t, "all events", func() bool { return len(s.l.names()) >= len(want) })
			time.Sleep(50 * time.Millisecond)
			checkStream(t, mode, s.l.names(), want)
			if s.l.resyncs != 0 {
				t.Fatalf("resyncs=%d", s.l.resyncs)
			}
			if mode != "ring" && r.h.st.catchups.Load() == 0 {
				t.Fatalf("expected a catch-up from metad")
			}
			if mode == "ring" && r.h.st.catchups.Load() != 0 {
				t.Fatalf("resume inside the ring went to metad")
			}
		})
	}
}

// A guest that stops reading must not delay or drop anything for the other
// guests, nor grow hostd's memory; once it reads again it must resync and
// end with the same tree as a guest that never fell behind. The stuck guest
// is a real client whose connection accepts no bytes (stall_test.go), held
// stuck until the fast guest has every event of the burst, so neither
// property depends on timing. Both stream kinds: full and interest-filtered.
func TestSlowGuestIsolation(t *testing.T) {
	for _, filtered := range []bool{false, true} {
		name := "full"
		if filtered {
			name = "filtered"
		}
		t.Run(name, func(t *testing.T) {
			r := newRig(t, 1, func(c *Config) {
				c.RingBytes, c.GuestLag = 256<<10, 64<<10
				if filtered {
					c.NoFilter, c.Heartbeat = false, 5*time.Millisecond
				}
			})
			w := r.guest("w", false, nil)
			d := mustOK(t, w, mkdir("big")).Inode.Ino
			dial := func(cid string, m *treeModel) *checker.Client {
				c := &checker.Client{Addr: r.hOps, Vol: "hv", Cid: cid, Sub: true, OnEvents: m.on}
				if filtered {
					c.Interest = func() ([]uint64, []uint64) { return nil, []uint64{d} }
				}
				checker.DialWith(c)
				t.Cleanup(c.Close)
				return c
			}
			fastM, slowM := newTreeModel(d), newTreeModel(d)
			fast := dial("fast", fastM)
			r.sl.drain()
			slow := dial("slow", slowM)
			sc := r.sl.next(t)
			sc.stall()

			long := strings.Repeat("n", 200)
			const N = 2000
			var last string
			var lmu sync.Mutex
			note := func(st string) {
				lmu.Lock()
				if st > last {
					last = st
				}
				lmu.Unlock()
			}
			t0 := time.Now()
			var wg sync.WaitGroup
			for k := 0; k < 8; k++ {
				wg.Add(1)
				go func(k int) {
					defer wg.Done()
					for i := k; i < N; i += 8 {
						note(mustOK(t, w, create(fmt.Sprintf("%s-%d", long, i), d)).Stamp)
					}
				}(k)
			}
			wg.Wait()
			sc.waitBlocked(t)
			// the slow guest is stuck in hostd's Write and stays stuck: the
			// fast guest gets the whole burst and its requests are answered
			waitFor(t, "fast guest has every event", func() bool { return fastM.at() >= last && fastM.len() == N })
			mustOK(t, fast, wire2.ReqL{Req: wire2.Req{Op: wire2.OGetattr, Ino: d}})
			t.Logf("fast guest got %d events in %v while the slow guest was stuck", N, time.Since(t0))
			el, by, _, _ := r.h.vols["hv"].ring.stats()
			if by > 256<<10+64<<10 {
				t.Fatalf("ring grew to %d bytes (%d elems)", by, el)
			}
			if slowM.resyncs() != 0 {
				t.Fatalf("stuck guest got a resync while stuck")
			}

			// it reads again: FResync, then it re-lists (a client drops its
			// cache and revalidates) and applies the events after the resync
			sc.release()
			waitFor(t, "slow guest resyncs", func() bool { return slowM.resyncs() > 0 })
			if r.h.st.resyncsOut.Load() == 0 {
				t.Fatalf("resyncs_out = 0")
			}
			slowM.relist(names(t, slow, d))

			// more changes after the resync: half the burst removed, new names
			for i := 0; i < N; i += 2 {
				note(mustOK(t, w, wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlink, Parent: d, Name: fmt.Sprintf("%s-%d", long, i)}}).Stamp)
			}
			for i := 0; i < 100; i++ {
				note(mustOK(t, w, create(fmt.Sprintf("after-%d", i), d)).Stamp)
			}
			want := names(t, w, d)
			waitFor(t, "both guests caught up", func() bool { return fastM.at() >= last && slowM.at() >= last })
			if slowM.stale() {
				t.Fatalf("slow guest resynced again after its re-list (%d resyncs)", slowM.resyncs())
			}
			if err := fastM.same(want); err != nil {
				t.Fatalf("fast guest: %v", err)
			}
			if err := slowM.same(want); err != nil {
				t.Fatalf("slow guest after resync: %v", err)
			}
		})
	}
}

// treeModel: a subscriber's view of one directory's names, kept from the
// event stream as a client cache is: on FResync the view is stale until it
// re-lists; events that arrive meanwhile are applied on top of the listing
// (names are created and removed once each here, so applying an event the
// listing already reflects changes nothing).
type treeModel struct {
	dir   uint64
	mu    sync.Mutex
	names map[string]bool
	head  string
	nres  int
	isOld bool
	since []wire2.Event // events after the last resync, before the re-list
}

func newTreeModel(dir uint64) *treeModel { return &treeModel{dir: dir, names: map[string]bool{}} }

func (m *treeModel) apply(e wire2.Event) {
	if e.Parent != m.dir {
		return
	}
	switch e.Kind {
	case wire2.EvCreate:
		m.names[e.Name] = true
	case wire2.EvUnlink:
		delete(m.names, e.Name)
	}
}

func (m *treeModel) on(es []wire2.Event, head string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if head == "RESYNC" {
		m.nres++
		m.isOld, m.since = true, nil
		return
	}
	for _, e := range es {
		if m.isOld {
			m.since = append(m.since, e)
		} else {
			m.apply(e)
		}
		if e.Stamp > m.head {
			m.head = e.Stamp
		}
	}
	if head > m.head {
		m.head = head
	}
}

func (m *treeModel) relist(ls map[string]bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.names = ls
	for _, e := range m.since {
		m.apply(e)
	}
	m.isOld, m.since = false, nil
}

func (m *treeModel) at() string   { m.mu.Lock(); defer m.mu.Unlock(); return m.head }
func (m *treeModel) len() int     { m.mu.Lock(); defer m.mu.Unlock(); return len(m.names) }
func (m *treeModel) resyncs() int { m.mu.Lock(); defer m.mu.Unlock(); return m.nres }
func (m *treeModel) stale() bool  { m.mu.Lock(); defer m.mu.Unlock(); return m.isOld }

func (m *treeModel) same(want map[string]bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for n := range want {
		if !m.names[n] {
			return fmt.Errorf("missing %q (has %d names, want %d)", n, len(m.names), len(want))
		}
	}
	for n := range m.names {
		if !want[n] {
			return fmt.Errorf("extra %q (has %d names, want %d)", n, len(m.names), len(want))
		}
	}
	return nil
}

// metad dies with requests in flight: hostd reconnects to the other metad and
// resends them; every request is answered and applied exactly once.
func TestUpstreamReconnectInflight(t *testing.T) {
	r := newRig(t, 2, nil)
	var l evLog
	r.guest("sub", true, l.on)
	cs := []*checker.Client{r.guest("a", false, nil), r.guest("b", false, nil), r.guest("c", false, nil)}
	d := mustOK(t, cs[0], mkdir("rc")).Inode.Ino
	first := r.h.vols["hv"].ups[0].addr
	var wg sync.WaitGroup
	errs := make(chan string, 1000)
	const N = 150
	for gi, c := range cs {
		wg.Add(1)
		go func(gi int, c *checker.Client) {
			defer wg.Done()
			var iw sync.WaitGroup
			for i := 0; i < N; i++ {
				iw.Add(1)
				go func(i int) { // pipelined: many in flight at once
					defer iw.Done()
					resp, _ := c.Do(create(fmt.Sprintf("%s-%d", c.Cid, i), d), 20*time.Second)
					if resp == nil || resp.Errno != 0 {
						errs <- fmt.Sprintf("%s-%d: %+v", c.Cid, i, resp)
					}
				}(i)
				if i == N/3 && gi == 0 {
					for k, a := range r.mdOps {
						if a == first {
							r.mds[k].Close()
						}
					}
				}
				time.Sleep(time.Millisecond)
			}
			iw.Wait()
		}(gi, c)
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Error(e)
	}
	if got := len(names(t, cs[1], d)); got != 3*N {
		t.Fatalf("dir has %d entries, want %d", got, 3*N)
	}
	if now := r.h.vols["hv"].ups[0].addr; now == first {
		t.Fatalf("hostd did not move to the other metad")
	}
	if cs[0].Reconns+cs[1].Reconns+cs[2].Reconns != 0 {
		t.Fatalf("guests saw reconnects: the failover must be invisible to them")
	}
	// the stream continued without a gap or duplicates
	waitFor(t, "stream", func() bool { return len(l.names()) >= 3*N+1 })
	seen := map[string]bool{}
	for _, s := range l.stamps {
		if seen[s] {
			t.Fatalf("duplicate event %s", s)
		}
		seen[s] = true
	}
	if l.resyncs != 0 {
		t.Fatalf("resyncs=%d", l.resyncs)
	}
	t.Logf("resent=%d up_lost=%d", r.h.st.resent.Load(), r.h.st.upLost.Load())
}

// Leases through hostd: two guests on the same host racing a grant (one
// wins); the other guest's op in the leased dir recalls the holder, which
// is delivered to the holder's session only, and proceeds after release.
func TestLeaseGrantRecallThroughHostd(t *testing.T) {
	r := newRig(t, 1, nil)
	a := r.guest("la", false, nil)
	b := r.guest("lb", false, nil)
	d := mustOK(t, a, mkdir("ld")).Inode.Ino
	var wins int
	var gen uint64
	var winner, loser *checker.Client
	var wg sync.WaitGroup
	var mu sync.Mutex
	for _, c := range []*checker.Client{a, b} {
		wg.Add(1)
		go func(c *checker.Client) {
			defer wg.Done()
			resp := do(t, c, wire2.ReqL{Req: wire2.Req{Op: wire2.OLease, Ino: d}})
			mu.Lock()
			defer mu.Unlock()
			if resp.Errno == 0 {
				wins++
				gen, winner = resp.Gen, c
			} else {
				loser = c
			}
		}(c)
	}
	wg.Wait()
	if wins != 1 {
		t.Fatalf("%d guests won the lease", wins)
	}
	recalled := make(chan wire2.Recall, 4)
	winner.OnRecall = func(rc wire2.Recall) {
		recalled <- rc
		do(t, winner, wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlease, Ino: rc.Ino}, Gen: rc.Gen})
	}
	loser.OnRecall = func(rc wire2.Recall) { t.Errorf("recall delivered to the wrong guest: %+v", rc) }
	t0 := time.Now()
	mustOK(t, loser, create("after-recall", d))
	select {
	case rc := <-recalled:
		if rc.Ino != d || rc.Gen != gen {
			t.Fatalf("recall %+v, want ino=%d gen=%d", rc, d, gen)
		}
	default:
		t.Fatalf("holder got no recall")
	}
	t.Logf("recall + release + op in %v", time.Since(t0))
	if d := time.Since(t0); d > time.Second {
		// the holder's release must not queue behind the loser's op (which
		// waits for that release): ordering is per session, not per mux conn
		t.Fatalf("recall + release took %v (lease TTL 3 s): release ordered behind another session", d)
	}
	// a batch under the released lease is fenced (ESTALE)
	resp := do(t, winner, wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch}, Lease: d, Gen: gen,
		Ops: []wire2.Req{{Op: wire2.OCreate, Parent: d, Name: "late", Mode: 0o644, NewIno: 1<<41 + 1}}})
	if resp.Errno == 0 {
		t.Fatalf("batch under a released lease committed")
	}
}

// Locks through hostd: owners are per guest session even when two guests
// use the same owner number.
func TestLockOwnershipThroughHostd(t *testing.T) {
	r := newRig(t, 1, nil)
	a := r.guest("ka", false, nil)
	b := r.guest("kb", false, nil)
	f := mustOK(t, a, create("lockme", 1)).Inode.Ino
	lk := func(ino uint64) wire2.ReqL {
		return wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: ino}, LockKind: wire2.LockPosix, LockType: wire2.LockWrite, LockOwner: 42}
	}
	mustOK(t, a, lk(f))
	if resp := do(t, b, lk(f)); resp.Errno != wire2.EAGAIN || resp.Lock == nil || resp.Lock.Cid != "ka" {
		t.Fatalf("second guest with the same owner id got %+v, want EAGAIN held by ka", resp)
	}
	// same guest, same owner: re-lock is fine (it owns it)
	mustOK(t, a, lk(f))
	mustOK(t, a, wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlock, Ino: f}, LockKind: wire2.LockPosix, LockOwner: 42})
	mustOK(t, b, lk(f))
}

// Chunks: read through the shared cache (one upstream fetch for many
// guests), PUT write-through.
func TestChunkCacheShared(t *testing.T) {
	r := newRig(t, 1, nil)
	data := []byte(strings.Repeat("chunk-data-", 5000))
	sha := shaHex(data)
	put := func(base string) int {
		req, _ := newReq("PUT", "http://"+base+"/chunk/"+sha, data)
		resp, err := httpc.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	if code := put(r.hHTTP); code != 200 {
		t.Fatalf("put via hostd: %d", code)
	}
	r.h.chunks.mu.Lock()
	r.h.chunks.idx = map[string]*listElem{}
	r.h.chunks.lru.Init()
	r.h.chunks.bytes = 0
	r.h.chunks.mu.Unlock()
	var wg sync.WaitGroup
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			b, code := get("http://" + r.hHTTP + "/chunk/" + sha)
			if raw, err := dedupe.Verify(sha, b); code != 200 || err != nil || !bytes.Equal(raw, data) {
				t.Errorf("get: %d %v", code, err)
			}
		}()
	}
	wg.Wait()
	stored := int64(len(dedupe.Encode(data))) // metad compresses a bare body
	if f := r.h.st.upFetchBytes.Load(); f != stored {
		t.Fatalf("upstream fetched %d bytes for 32 readers, want one stored chunk (%d)", f, stored)
	}
	if _, code := get("http://" + r.hHTTP + "/chunk/" + strings.Repeat("0", 64)); code != 404 {
		t.Fatalf("missing chunk: %d", code)
	}
}

// Compressed chunks (codec envelope, named by the raw sha) pass through
// hostd: PUT with the codec header, GET from the cache and from upstream;
// a corrupted body is rejected on the way in and from upstream.
func TestChunkCacheCompressed(t *testing.T) {
	r := newRig(t, 1, nil)
	raw := []byte(strings.Repeat("export const x = 1;\n", 4000))
	sha := shaHex(raw)
	env := dedupe.Encode(raw)
	if len(env) >= len(raw) {
		t.Fatal("test data did not compress")
	}
	req, _ := newReq("PUT", "http://"+r.hHTTP+"/chunk/"+sha, env)
	req.Header.Set(codecHeader, "1")
	resp, err := httpc.Do(req)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("put compressed via hostd: %v %v", err, resp)
	}
	resp.Body.Close()
	check := func(what string) {
		b, code := get("http://" + r.hHTTP + "/chunk/" + sha)
		got, err := dedupe.Verify(sha, b) // what a guest does with the body
		if code != 200 || err != nil || !bytes.Equal(got, raw) || len(b) != len(env) {
			t.Fatalf("%s: code %d err %v stored %d", what, code, err, len(b))
		}
	}
	check("from hostd cache")
	r.h.chunks.mu.Lock()
	r.h.chunks.idx = map[string]*listElem{}
	r.h.chunks.lru.Init()
	r.h.chunks.bytes = 0
	r.h.chunks.mu.Unlock()
	check("from upstream")
	// corrupted on the way in
	bad := append([]byte(nil), env...)
	bad[len(bad)/2] ^= 0xff
	req, _ = newReq("PUT", "http://"+r.hHTTP+"/chunk/"+sha, bad)
	req.Header.Set(codecHeader, "1")
	if resp, err := httpc.Do(req); err != nil || resp.StatusCode != 400 {
		t.Fatalf("corrupted PUT accepted: %v %v", err, resp)
	}
	// corrupted from upstream
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.Write(bad) }))
	defer fake.Close()
	cc, err := newChunkCache(r.h, t.TempDir(), 64<<20, fake.URL)
	if err != nil {
		t.Fatal(err)
	}
	if _, code, _ := cc.fetch("", sha, ""); code != 502 {
		t.Fatalf("corrupted upstream chunk: code %d, want 502", code)
	}
	if cc.has("", sha) {
		t.Fatal("corrupted chunk was cached")
	}
	// org isolation: a chunk cached under org_a is never visible to org_b
	cc.put("org_a", sha, []byte("alpha"))
	if !cc.has("org_a", sha) {
		t.Fatal("org_a chunk missing")
	}
	if cc.has("org_b", sha) || cc.get("org_b", sha) != nil {
		t.Fatal("org_b read org_a cached chunk")
	}
}
