package metad

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func (c *tc) lease(dir uint64) *wire2.RespL {
	return c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLease, Ino: dir}})
}

func (c *tc) mustLease(dir uint64) uint64 {
	c.t.Helper()
	r := c.lease(dir)
	if r.Errno != 0 || r.Gen == 0 {
		c.t.Fatalf("lease %d: %d %s", dir, r.Errno, r.Detail)
	}
	return r.Gen
}

func (c *tc) batch(dir, gen uint64, ops ...wire2.Req) *wire2.RespL {
	return c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch}, Lease: dir, Gen: gen, Ops: ops})
}

func (c *tc) unlease(dir, gen uint64) {
	c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlease, Ino: dir}, Gen: gen})
}

// fakeHolder answers recalls like a real holder: flush the pending local ops
// as one batch, then release.
func fakeHolder(t *testing.T, c *tc, dir, gen uint64, pending []wire2.Req, flushed chan<- *wire2.RespL) {
	go func() {
		select {
		case rc := <-c.rcall:
			if rc.Ino != dir || rc.Gen != gen {
				t.Errorf("recall %+v, want dir %d gen %d", rc, dir, gen)
			}
			r := c.batch(dir, gen, pending...)
			c.unlease(dir, gen)
			flushed <- r
		case <-time.After(20 * time.Second):
			flushed <- nil
		}
	}()
}

func shortLeases(c *Config) { c.LeaseTTL, c.Cool = 1500*time.Millisecond, 3*time.Second }

func TestLeaseGrantRaceOneWinner(t *testing.T) {
	e := newEnv(t, nil)
	x := e.dial("v", "X", false, "")
	d := x.ok(mkdir(root, "d")).Inode.Ino
	sub := x.ok(mkdir(d, "sub")).Inode.Ino
	var wins atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		c := e.dial("v", fmt.Sprintf("C%d", i), false, "")
		wg.Add(1)
		go func() {
			defer wg.Done()
			switch r := c.lease(d); r.Errno {
			case 0:
				wins.Add(1)
			case wire2.EBUSY:
			default:
				t.Errorf("errno %d %s", r.Errno, r.Detail)
			}
		}()
	}
	wg.Wait()
	if wins.Load() != 1 {
		t.Fatalf("%d grants", wins.Load())
	}
	// ancestor held by someone else → EBUSY for the subdir; descendant held → EBUSY for the parent
	y := e.dial("v", "Y", false, "")
	if r := y.lease(sub); r.Errno != wire2.EBUSY {
		t.Fatalf("lease under another's lease: %+v", r)
	}
	z := e.dial("v", "Z", false, "")
	d2 := x.ok(mkdir(root, "d2")).Inode.Ino
	s2 := x.ok(mkdir(d2, "s2")).Inode.Ino
	z.mustLease(s2)
	if r := y.lease(d2); r.Errno != wire2.EBUSY {
		t.Fatalf("lease over another's descendant lease: %+v", r)
	}
	if r := z.lease(d2); r.Errno != 0 {
		t.Fatalf("own descendant should not block: %+v", r)
	}
}

func TestRecallFlushThenVisible(t *testing.T) {
	e := newEnv(t, shortLeases)
	a := e.dial("v", "A", false, "")
	b := e.dial("v", "B", false, "")
	d := a.ok(mkdir(root, "work")).Inode.Ino
	gen := a.mustLease(d)
	first := a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	// A's unflushed local state: two files and a subdir
	var pending []wire2.Req
	for i := 0; i < 2; i++ {
		r := create(d, fmt.Sprintf("a%d", i))
		r.NewIno = first + uint64(i)
		pending = append(pending, r)
	}
	pending = append(pending, wire2.Req{Op: wire2.OPublish, Ino: first, Size: 2, Data: []byte("hi")})
	md := mkdir(d, "sub")
	md.NewIno = first + 10
	pending = append(pending, md)
	flushed := make(chan *wire2.RespL, 1)
	fakeHolder(t, a, d, gen, pending, flushed)

	t0 := time.Now()
	r := b.do(create(d, "from-b")) // inside A's lease: recall first
	blocked := time.Since(t0)
	if r.Errno != 0 {
		t.Fatalf("B create: %d %s", r.Errno, r.Detail)
	}
	fr := <-flushed
	if fr == nil || fr.Errno != 0 || len(fr.Results) != 4 {
		t.Fatalf("flush %+v", fr)
	}
	if blocked > time.Second {
		t.Fatalf("B blocked %v although A answered the recall", blocked)
	}
	// B sees A's flushed files
	l := b.ok(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "a0"})
	if string(l.Inode.Inline) != "hi" {
		t.Fatalf("A's data %+v", l.Inode)
	}
	b.ok(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "from-b"})
	if s := b.ok(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "sub"}); s.Inode.Ino != first+10 {
		t.Fatal("A's subdir")
	}
	// cooldown after a recall
	if r := a.lease(d); r.Errno != wire2.EBUSY {
		t.Fatalf("re-grant during cooldown: %+v", r)
	}
	// ... except to the client whose op made the recall (it works here now)
	if r := b.lease(d); r.Errno != 0 {
		t.Fatalf("grant to the recaller during cooldown: %+v", r)
	}
	if r := a.lease(d); r.Errno != wire2.EBUSY {
		t.Fatalf("old holder got the recaller's lease: %+v", r)
	}
}

// Reads by another client inside a leased subtree are served the committed
// state and never recall: the holder's unflushed create is absent (ENOENT),
// its committed files are there, the lease stays intact (the holder's next
// batch commits), and only then does the reader see the new name.
func TestReadInsideLeaseNoRecall(t *testing.T) {
	e := newEnv(t, shortLeases)
	a := e.dial("v", "A", false, "")
	b := e.dial("v", "B", false, "")
	d := a.ok(mkdir(root, "w")).Inode.Ino
	f := a.ok(create(d, "committed")).Inode.Ino
	gen := a.mustLease(d)
	first := a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	before := e.s.stats.recalls.Load()
	t0 := time.Now()
	for i := 0; i < 200; i++ {
		b.errno(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "late"}, wire2.ENOENT) // queued at A, not committed
		b.ok(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "committed"})
		b.ok(wire2.Req{Op: wire2.OGetattr, Ino: d})
		b.ok(wire2.Req{Op: wire2.OGetattr, Ino: f})
		b.ok(wire2.Req{Op: wire2.OGetChunks, Ino: f})
		b.ok(wire2.Req{Op: wire2.OGetxattrs, Ino: f})
		b.ok(wire2.Req{Op: wire2.OReaddir, Ino: d})
		if r := b.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: d}, Plus: true}); r.Errno != 0 || len(r.Dirents) != 1 {
			t.Fatalf("readdirplus %+v", r)
		}
		b.ok(wire2.Req{Op: wire2.OStatfs})
	}
	if n := e.s.stats.recalls.Load() - before; n != 0 {
		t.Fatalf("%d recalls from reads", n)
	}
	select {
	case rc := <-a.rcall:
		t.Fatalf("holder recalled by reads: %+v", rc)
	default:
	}
	if el := time.Since(t0); el > 5*time.Second {
		t.Fatalf("1800 reads took %v (blocked on the lease?)", el)
	}
	cr := create(d, "late")
	cr.NewIno = first
	if br := a.batch(d, gen, cr); br.Errno != 0 {
		t.Fatalf("holder batch after the reads: %+v (the reads disturbed the lease)", br)
	}
	b.ok(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "late"})
	// a foreign write still recalls
	flushed := make(chan *wire2.RespL, 1)
	fakeHolder(t, a, d, gen, nil, flushed)
	b.ok(create(d, "from-b"))
	if fr := <-flushed; fr == nil {
		t.Fatal("foreign create did not recall the holder")
	}
}

func TestDeadHolderBlocksUntilExpiryThenStale(t *testing.T) {
	e := newEnv(t, shortLeases)
	a := e.dial("v", "A", false, "")
	b := e.dial("v", "B", false, "")
	d := a.ok(mkdir(root, "w")).Inode.Ino
	gen := a.mustLease(d)
	t0 := time.Now()
	r := b.do(create(d, "x")) // A never answers the recall (killed)
	blocked := time.Since(t0)
	if r.Errno != 0 {
		t.Fatalf("B: %d %s", r.Errno, r.Detail)
	}
	if blocked < time.Second || blocked > 4*time.Second {
		t.Fatalf("B blocked %v, want ≈ the 1.5 s lease TTL", blocked)
	}
	// A comes back with its unflushed batch: the whole batch is rejected
	cr := create(d, "lost")
	cr.NewIno = a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	if br := a.batch(d, gen, cr); br.Errno != wire2.ESTALE {
		t.Fatalf("stale batch: %+v", br)
	}
	b.errno(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "lost"}, wire2.ENOENT)
}

func TestBatchAfterExpiryAndRenew(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.LeaseTTL = 400 * time.Millisecond })
	a := e.dial("v", "A", false, "")
	d := a.ok(mkdir(root, "w")).Inode.Ino
	gen := a.mustLease(d)
	first := a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	time.Sleep(250 * time.Millisecond)
	rn := a.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}})
	if len(rn.Leases) != 1 || rn.Leases[0].Lost {
		t.Fatalf("renew %+v", rn.Leases)
	}
	time.Sleep(250 * time.Millisecond) // 500 ms after grant, 250 after renew: still live
	cr := create(d, "ok")
	cr.NewIno = first
	if br := a.batch(d, gen, cr); br.Errno != 0 {
		t.Fatalf("batch within renewed lease: %+v", br)
	}
	time.Sleep(600 * time.Millisecond)
	cr2 := create(d, "late")
	cr2.NewIno = first + 1
	// expired, but nobody else touched the subtree: the batch still commits
	// (sticky leases) and renews the lease
	if br := a.batch(d, gen, cr2); br.Errno != 0 || br.Expires == 0 {
		t.Fatalf("batch after expiry, untouched subtree: %+v", br)
	}
	if rn := a.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}}); len(rn.Leases) != 1 || rn.Leases[0].Lost {
		t.Fatalf("renew after reclaim %+v", rn.Leases)
	}
	if br := a.batch(d, gen+1, cr2); br.Errno != wire2.ESTALE {
		t.Fatal("wrong gen accepted")
	}
}

func TestRenameOfLeasedDirRecallsFirst(t *testing.T) {
	e := newEnv(t, shortLeases)
	a := e.dial("v", "A", false, "")
	b := e.dial("v", "B", false, "")
	d := a.ok(mkdir(root, "proj")).Inode.Ino
	gen := a.mustLease(d)
	cr := create(d, "inner")
	cr.NewIno = a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	flushed := make(chan *wire2.RespL, 1)
	fakeHolder(t, a, d, gen, []wire2.Req{cr}, flushed)
	if r := b.do(wire2.Req{Op: wire2.ORename, Parent: root, Name: "proj", Parent2: root, Name2: "proj2"}); r.Errno != 0 {
		t.Fatalf("rename %d %s", r.Errno, r.Detail)
	}
	if fr := <-flushed; fr == nil || fr.Errno != 0 {
		t.Fatalf("no flush before rename: %+v", fr)
	}
	if l := b.do(wire2.Req{Op: wire2.OLookup, Parent: root, Name: "proj2"}); l.Errno != 0 || l.Inode.Ino != d {
		t.Fatal("renamed dir")
	}
	b.ok(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "inner"})
	// a lease below a dir moved by its own holder stays indexed under the new ancestors
	c := e.dial("v", "C", false, "")
	p := c.ok(mkdir(root, "p")).Inode.Ino
	q := c.ok(mkdir(p, "q")).Inode.Ino
	c.mustLease(q)
	np := c.ok(mkdir(root, "np")).Inode.Ino
	c.ok(wire2.Req{Op: wire2.ORename, Parent: root, Name: "p", Parent2: np, Name2: "p"})
	if r := b.lease(np); r.Errno != wire2.EBUSY {
		t.Fatalf("lsub index not moved: %+v", r)
	}
	if r := b.lease(root); r.Errno != wire2.EBUSY {
		t.Fatalf("root over leases: %+v", r)
	}
}

func TestBatchSemanticsAndEvents(t *testing.T) {
	e := newEnv(t, nil)
	sub := e.dial("v", "S", true, "")
	a := e.dial("v", "A", false, "")
	d := a.ok(mkdir(root, "w")).Inode.Ino
	other := a.ok(mkdir(root, "other")).Inode.Ino
	gen := a.mustLease(d)
	f := a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	c1 := create(d, "x.lock")
	c1.NewIno = f
	m := mkdir(d, "dir")
	m.NewIno = f + 1
	c2 := create(f+1, "deep")
	c2.NewIno = f + 2
	ops := []wire2.Req{c1,
		{Op: wire2.OPublish, Ino: f, Size: 3, Data: []byte("ref")},
		{Op: wire2.ORename, Parent: d, Name: "x.lock", Parent2: d, Name2: "x"},
		m, c2,
		{Op: wire2.OPublish, Ino: f + 2, Size: 4, Data: []byte("data")}}
	br := a.batch(d, gen, ops...)
	if br.Errno != 0 || len(br.Results) != len(ops) || br.Stamp == "" {
		t.Fatalf("batch %+v", br)
	}
	if string(a.ok(wire2.Req{Op: wire2.OLookup, Parent: f + 1, Name: "deep"}).Inode.Inline) != "data" {
		t.Fatal("nested data")
	}
	want := []string{wire2.EvMkdir, wire2.EvMkdir, wire2.EvCreate, wire2.EvPublish, wire2.EvRename, wire2.EvMkdir, wire2.EvCreate, wire2.EvPublish}
	for i, k := range want {
		ev := sub.event("")
		if ev.Kind != k || (i >= 2 && ev.Stamp != br.Stamp) {
			t.Fatalf("event %d: %s %s want %s stamp %s", i, ev.Kind, ev.Stamp, k, br.Stamp)
		}
	}
	// outside the lease → whole batch rejected, nothing committed
	c3 := create(d, "fine")
	c3.NewIno = f + 3
	c4 := create(other, "outside")
	c4.NewIno = f + 4
	if r := a.batch(d, gen, c3, c4); r.Errno != wire2.EINVAL || r.FailAt != 1 {
		t.Fatalf("outside lease: %+v", r)
	}
	a.errno(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "fine"}, wire2.ENOENT)
	// a failing op aborts everything before it too
	c5 := create(d, "x")
	c5.NewIno = f + 5
	if r := a.batch(d, gen, c3, c5); r.Errno != wire2.EEXIST || r.FailAt != 1 {
		t.Fatalf("failing op: %+v", r)
	}
	a.errno(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "fine"}, wire2.ENOENT)
	// another client's batch on A's lease
	b := e.dial("v", "B", false, "")
	if r := b.batch(d, gen, c3); r.Errno != wire2.ESTALE {
		t.Fatalf("foreign batch: %+v", r)
	}
	// 1,000 creates in one batch
	var big []wire2.Req
	for i := 0; i < 1000; i++ {
		r := create(d, fmt.Sprintf("bulk-%04d", i))
		r.NewIno = f + 100 + uint64(i)
		big = append(big, r)
	}
	if r := a.batch(d, gen, big...); r.Errno != 0 || len(r.Results) != 1000 {
		t.Fatalf("bulk %d %s", r.Errno, r.Detail)
	}
	n := 0
	for ev := sub.event(""); ; ev = sub.event("") {
		if ev.Kind == wire2.EvCreate && len(ev.Name) == 9 && ev.Name[:5] == "bulk-" {
			n++
			if n == 1000 {
				break
			}
		}
	}
	a.unlease(d, gen)
	// unleased: shared mode again, no recall
	a.ok(create(d, "after"))
}

// Resuming a stream exactly at a batch's stamp must not redeliver the batch
// (batch log keys carry a 2-byte part suffix after the stamp).
func TestResumeAtBatchStampNoDuplicate(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("v", "A", false, "")
	d := a.ok(mkdir(root, "w")).Inode.Ino
	gen := a.mustLease(d)
	f := a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	c1 := create(d, "x")
	c1.NewIno = f
	br := a.batch(d, gen, c1)
	if br.Errno != 0 {
		t.Fatal(br.Detail)
	}
	a.ok(create(root, "after"))
	s := e.dial("v", "S", true, br.Stamp)
	ev := s.event("")
	if ev.Stamp == br.Stamp || ev.Name != "after" {
		t.Fatalf("resume after batch stamp redelivered %+v", ev)
	}
	evs, next, _, err := readLog(e.kv, existingKeys(e.kv, e.prefix, "v"), mustStamp(br.Stamp), tailBatch)
	if err != nil || len(evs) != 1 || evs[0].Name != "after" || next == nil {
		t.Fatalf("readLog after batch stamp: %+v %v", evs, err)
	}
}

func mustStamp(s string) []byte { b, _ := parseStamp(s); return b }

// Two holders, each on its own connection, each with a shared write into the
// OTHER's leased dir in flight (parked in metad waiting for a recall) when
// its own recall arrives. The recall answer (flush + release) must not queue
// behind the holder's own parked request: both writes finish in about one
// flush + release, not after the lease TTL (they deadlocked until the TTL
// when a batch and a release waited for every earlier request of the
// connection).
func TestCrossRecallNoTTLWait(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.LeaseTTL, c.Cool = 3*time.Second, 3*time.Second })
	a := e.dial("v", "A", false, "")
	b := e.dial("v", "B", false, "")
	da := a.ok(mkdir(root, "a")).Inode.Ino
	db := b.ok(mkdir(root, "b")).Inode.Ino
	ga, gb := a.mustLease(da), b.mustLease(db)
	ca := create(da, "a-local")
	ca.NewIno = a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	cb := create(db, "b-local")
	cb.NewIno = b.ok(wire2.Req{Op: wire2.OAllocInos}).First
	fa, fb := make(chan *wire2.RespL, 1), make(chan *wire2.RespL, 1)
	fakeHolder(t, a, da, ga, []wire2.Req{ca}, fa)
	fakeHolder(t, b, db, gb, []wire2.Req{cb}, fb)
	t0 := time.Now()
	wa, wb := a.send(create(db, "from-a")), b.send(create(da, "from-b"))
	ra, rb := wa(), wb()
	took := time.Since(t0)
	if ra.Errno != 0 || rb.Errno != 0 {
		t.Fatalf("cross writes: %+v %+v", ra, rb)
	}
	if r := <-fa; r == nil || r.Errno != 0 {
		t.Fatalf("A's flush %+v", r)
	}
	if r := <-fb; r == nil || r.Errno != 0 {
		t.Fatalf("B's flush %+v", r)
	}
	if took > time.Second {
		t.Fatalf("cross recalls took %v (lease TTL 3 s): a recall answer waited behind the holder's own parked request", took)
	}
	if n := e.s.stats.recallTimeouts.Load(); n != 0 {
		t.Fatalf("%d recall timeouts", n)
	}
	b.ok(wire2.Req{Op: wire2.OLookup, Parent: da, Name: "a-local"})
	a.ok(wire2.Req{Op: wire2.OLookup, Parent: db, Name: "b-local"})
	t.Logf("two crossed recalls answered in %v", took)
}

// Recall latency under load: 20 "hosts" (connections) hold 5 leases each;
// every host writes into every other host's dirs at once, so each lease is
// recalled while its holder has foreign writes of its own parked in metad.
// Holders answer each recall with flush + release. The requester's wait per
// recall (metad's recall_wait histogram) stays at about one flush + release.
func TestRecallLatencyUnderLoad(t *testing.T) {
	// the holders never renew, so the TTL must outlast the setup (100
	// mkdirs + grants, ~2 s on a loaded FDB): with 3 s the first grants
	// were near expiry when the load began and their recalls ended as
	// "timeouts" that measured the setup, not the recall
	e := newEnv(t, func(c *Config) { c.LeaseTTL, c.Cool = 30*time.Second, 30*time.Second })
	const hosts, per = 20, 5
	type host struct {
		c    *tc
		dirs map[uint64]uint64 // dir -> gen
		mu   sync.Mutex
	}
	hs := make([]*host, hosts)
	var all []uint64
	for i := range hs {
		h := &host{c: e.dial("v", fmt.Sprintf("H%d", i), false, ""), dirs: map[uint64]uint64{}}
		for j := 0; j < per; j++ {
			d := h.c.ok(mkdir(root, fmt.Sprintf("h%d-s%d", i, j))).Inode.Ino
			h.dirs[d] = h.c.mustLease(d)
			all = append(all, d)
		}
		hs[i] = h
		go func() { // the holder: flush (nothing queued) + release on every recall, each on its own goroutine (as client2 does)
			for rc := range h.c.rcall {
				h.mu.Lock()
				gen, ok := h.dirs[rc.Ino]
				delete(h.dirs, rc.Ino)
				h.mu.Unlock()
				if ok {
					go func(dir, gen uint64) {
						h.c.batch(dir, gen)
						h.c.unlease(dir, gen)
					}(rc.Ino, gen)
				}
			}
		}()
	}
	t0 := time.Now()
	var wg sync.WaitGroup
	for i, h := range hs {
		for k, d := range all {
			if k/per == i {
				continue
			}
			wg.Add(1)
			go func(c *tc, d uint64, n int) {
				defer wg.Done()
				if r := c.do(create(d, fmt.Sprintf("x%d", n))); r.Errno != 0 {
					t.Errorf("create: %d %s", r.Errno, r.Detail)
				}
			}(h.c, d, i)
		}
	}
	wg.Wait()
	p := e.s.stats.recallLat.pcts()
	t.Logf("%d recalls in %v, requester wait p50 %d us p99 %d us, timeouts %d", e.s.stats.recalls.Load(), time.Since(t0).Round(time.Millisecond),
		p["p50_us"], p["p99_us"], e.s.stats.recallTimeouts.Load())
	// a recall costs the requester's post plus the holder's release: two
	// transactions in sequence (each a GRV and a commit). Bound: 100 ms, or
	// two transactions at this backend's measured GRV + commit p99 when
	// that is slower (a loaded FDB).
	bound := int64(100000 * raceSlow)
	c99, g99 := txStats.commit.pcts()["p99_us"], txStats.grv.pcts()["p99_us"]
	if 2*(c99+g99) > bound {
		bound = 2 * (c99 + g99)
	}
	t.Logf("bound %d us (commit p99 %d us, grv p99 %d us)", bound, c99, g99)
	if e.s.stats.recallTimeouts.Load() != 0 || p["p99_us"] > bound {
		t.Fatalf("recall wait p99 %d us, timeouts %d (bound %d us, none)", p["p99_us"], e.s.stats.recallTimeouts.Load(), bound)
	}
}

// A recall's two transactions (the requester's post, the holder's release)
// run ahead of the store's backed-up normal lane: with every normal
// transaction held 300 ms before it queues, a recall finishes well inside
// one such delay. Before they ran at high priority the recall waited two
// of them (>= 600 ms by construction): the load that causes recalls is
// what fills that lane.
func TestRecallAheadOfQueuedLoad(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.LeaseTTL, c.Cool = 10*time.Second, 10*time.Second })
	mk, ok := e.kv.(*memKV)
	if !ok {
		t.Skip("needs the in-memory store's lane delay")
	}
	h := e.dial("v", "H", false, "")
	r := e.dial("v", "R", false, "")
	d := h.ok(mkdir(root, "d")).Inode.Ino
	gen := h.mustLease(d)
	released := make(chan time.Duration, 1)
	go func() {
		rc := <-h.rcall
		t0 := time.Now()
		h.unlease(rc.Ino, rc.Gen) // nothing to flush: the release is the holder's one transaction
		released <- time.Since(t0)
	}()
	const lane = 300 * time.Millisecond
	mk.LoDelay.Store(int64(lane))
	defer mk.LoDelay.Store(0)
	if c := r.do(create(d, "x")); c.Errno != 0 { // fenced, recalls, then commits in the normal lane
		t.Fatalf("create: %d %s", c.Errno, c.Detail)
	}
	rel := <-released
	p := e.s.stats.recallLat.pcts()
	t.Logf("recall wait %d us (release %v) with the normal lane %v behind; gen %d", p["p99_us"], rel, lane, gen)
	if e.s.stats.recalls.Load() != 1 || p["p99_us"] >= lane.Microseconds() || rel >= lane {
		t.Fatalf("recall waited %d us, release %v: behind the normal lane (%v)", p["p99_us"], rel, lane)
	}
}

// A listing paged over several reads (name cursors, each page at its own
// read version) while the holder of the dir's lease creates and unlinks
// names between the pages: every entry that existed throughout the listing
// appears exactly once, nothing appears twice, names come in order, and the
// reader never recalls the lease. (Entries created or removed during the
// listing may or may not appear.)
func TestPagedReaddirUnderHolderChurn(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("v", "A", false, "")
	b := e.dial("v", "B", false, "")
	d := a.ok(mkdir(root, "big")).Inode.Ino
	keep := map[string]bool{}
	for i := 0; i < 120; i++ {
		n := fmt.Sprintf("k%03d", i)
		a.ok(create(d, n))
		keep[n] = true
	}
	gen := a.mustLease(d)
	next := a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	stop := make(chan struct{})
	churned := make(chan int)
	go func() { // holder: batches of creates and unlinks between the kept names
		n := 0
		var live []string
		for {
			select {
			case <-stop:
				churned <- n
				return
			default:
			}
			var ops []wire2.Req
			for j := 0; j < 5; j++ {
				name := fmt.Sprintf("k%03d-t%d", (n*7+j)%120, n)
				cr := create(d, name)
				cr.NewIno = next
				next++
				ops = append(ops, cr)
				live = append(live, name)
			}
			if len(live) > 10 {
				for _, x := range live[:5] {
					ops = append(ops, wire2.Req{Op: wire2.OUnlink, Parent: d, Name: x})
				}
				live = live[5:]
			}
			if r := a.batch(d, gen, ops...); r.Errno != 0 {
				t.Errorf("holder batch: %+v", r)
				churned <- n
				return
			}
			n++
		}
	}()
	before := e.s.stats.recalls.Load()
	for listing := 0; listing < 20; listing++ {
		seen := map[string]int{}
		prev, cur := "", ""
		for page := 0; ; page++ {
			r := b.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: d, Cursor: cur, Limit: 7}, Plus: listing%2 == 0})
			if r.Errno != 0 {
				t.Fatalf("page %d: %+v", page, r)
			}
			for _, de := range r.Dirents {
				if de.Name <= prev {
					t.Fatalf("listing %d: %q after %q (out of order or repeated)", listing, de.Name, prev)
				}
				prev = de.Name
				seen[de.Name]++
			}
			if r.Cursor == "" {
				break
			}
			cur = r.Cursor
			time.Sleep(200 * time.Microsecond)
		}
		for n := range keep {
			if seen[n] != 1 {
				t.Fatalf("listing %d: kept entry %s seen %d times", listing, n, seen[n])
			}
		}
	}
	close(stop)
	n := <-churned
	if r := e.s.stats.recalls.Load() - before; r != 0 {
		t.Fatalf("%d recalls from the listings", r)
	}
	t.Logf("20 paged listings (7 per page) under %d holder batches: kept entries exactly once each", n)
}

// A read whose client deadline (Req.Dl) has passed is not started: ETIMEDOUT.
func TestReadHonoursClientDeadline(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("v", "A", false, "")
	d := a.ok(mkdir(root, "dl")).Inode.Ino
	past := time.Now().Add(-time.Second).UnixNano()
	for _, q := range []wire2.Req{{Op: wire2.OLookup, Parent: d, Name: "x"}, {Op: wire2.OGetattr, Ino: d}, {Op: wire2.OReaddir, Ino: d}} {
		q.Dl = past
		if r := a.do(q); r.Errno != wire2.ETIMEDOUT {
			t.Fatalf("%s past its deadline: %+v", q.Op, r)
		}
	}
	if r := a.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: d, Dl: past}, Plus: true}); r.Errno != wire2.ETIMEDOUT {
		t.Fatalf("readdirplus past its deadline: %+v", r)
	}
	a.ok(wire2.Req{Op: wire2.OGetattr, Ino: d, Dl: time.Now().Add(time.Minute).UnixNano()})
}

func TestConversionFenceLeases(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("switch", "A", false, "")
	d := c.ok(mkdir(root, "leased")).Inode.Ino
	gen := c.mustLease(d)
	v, _, err := e.s.volume("switch", false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := v.changeFence("", true); err != errFenceBusy {
		t.Fatalf("freeze with delegated writes: %v", err)
	}
	c.unlease(d, gen)
	if _, err := v.changeFence("", true); err != nil {
		t.Fatal(err)
	}
	if got := c.lease(d); got.Errno != wire2.EROFS {
		t.Fatalf("delegation granted after freeze: %+v", got)
	}
}
