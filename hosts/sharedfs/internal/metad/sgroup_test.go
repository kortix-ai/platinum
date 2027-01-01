package metad

import (
	"bytes"
	"fmt"
	"math/rand"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func sgOps(v *Volume, cid string, reqs ...wire2.Req) []*sgOp {
	var out []*sgOp
	for i := range reqs {
		r := reqs[i]
		r.ID = uint64(7000 + rand.Intn(1<<30))
		out = append(out, &sgOp{cid: cid, ep: "e1", req: &r, opKey: v.k.op(cid, "e1", r.ID), bytes: sgOpBytes(&r), done: make(chan struct{})})
	}
	return out
}

// Shared ops of several clients in ONE transaction: each keeps its own
// answer (one EEXIST and one no-op among them commit nothing and fail no
// one else), later ops see earlier ones' writes, committed ops share the
// stamp in group order, and the stream carries their events in that order.
func TestSharedGroupOneTransaction(t *testing.T) {
	e := newEnv(t, nil)
	sub := e.dial("v", "S", true, "")
	a := e.dial("v", "A", false, "")
	d := a.ok(mkdir(root, "one")).Inode.Ino
	a.ok(create(d, "dup"))
	v := e.s.vols["v"]
	first := a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	cr := func(name string, ino uint64, excl bool, data []byte) wire2.Req {
		return wire2.Req{Op: wire2.OCreate, Parent: d, Name: name, Mode: 0o644, Excl: excl, NewIno: ino, Data: data, Size: int64(len(data))}
	}
	var g []*sgOp
	g = append(g, sgOps(v, "A", cr("a", first, true, nil))...)
	g = append(g, sgOps(v, "B", cr("b", first+1, true, []byte("bee")))...)
	g = append(g, sgOps(v, "C", cr("dup", first+2, true, nil))...)  // EEXIST
	g = append(g, sgOps(v, "A", cr("dup", first+3, false, nil))...) // exists: no-op answer
	g = append(g, sgOps(v, "C", wire2.Req{Op: wire2.OPublish, Ino: first, Size: 2, Data: []byte("hi")})...)
	mk, _ := e.kv.(*memKV)
	var v0 uint64
	if mk != nil {
		v0 = mk.version
	}
	f0 := a.ok(wire2.Req{Op: wire2.OStatfs}).Statfs.Files
	g0 := sharedGroups.Load()
	v.runShared(g)
	if n := sharedGroups.Load() - g0; n != 1 {
		t.Fatalf("%d group transactions, want 1", n)
	}
	if mk != nil && mk.version-v0 != 1 {
		t.Fatalf("%d commits for one group", mk.version-v0)
	}
	st := g[0].resp.Stamp
	for i, want := range []int{0, 0, wire2.EEXIST, 0, 0} {
		o := g[i]
		if o.resp.Errno != want || o.le != nil || o.kv || o.shed {
			t.Fatalf("op %d: %+v", i, o.resp)
		}
	}
	for i, seq := range map[int]int{0: 0, 1: 1, 4: 2} {
		if !g[i].committed || g[i].resp.Stamp != st || g[i].resp.Seq != seq {
			t.Fatalf("op %d: committed=%v stamp %s seq %d, want %s seq %d", i, g[i].committed, g[i].resp.Stamp, g[i].resp.Seq, st, seq)
		}
	}
	for _, i := range []int{2, 3} {
		if g[i].committed || g[i].resp.Stamp != "" || g[i].resp.At != st {
			t.Fatalf("op %d after a committed op: committed=%v stamp %q at %q (want at %s)", i, g[i].committed, g[i].resp.Stamp, g[i].resp.At, st)
		}
	}
	if !g[3].resp.Existed || g[3].resp.Inode == nil {
		t.Fatalf("no-op create answer %+v", g[3].resp)
	}
	if in := a.ok(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "a"}).Inode; in.Size != 2 || string(in.Inline) != "hi" {
		t.Fatalf("a after the group's publish: %+v", in)
	}
	if r := a.do(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "b"}); r.Errno != 0 || string(r.Inode.Inline) != "bee" {
		t.Fatalf("b: %+v", r)
	}
	// the ino of the EEXIST op was never used
	if r := a.do(wire2.Req{Op: wire2.OGetattr, Ino: first + 2}); r.Errno != wire2.ENOENT {
		t.Fatalf("failed op left inode %d: %+v", first+2, r)
	}
	sub.event(wire2.EvMkdir)
	sub.event(wire2.EvCreate) // dup
	for _, want := range []string{"a", "b", ""} {
		ev := sub.event("")
		if ev.Stamp != st || ev.Name != want {
			t.Fatalf("event %+v, want %q at %s", ev, want, st)
		}
	}
	// the files count moved by the two creates only
	if f := a.ok(wire2.Req{Op: wire2.OStatfs}).Statfs.Files; f != f0+2 {
		t.Fatalf("files %d -> %d, want +2", f0, f)
	}
}

// A group whose commit outcome is unknown runs again: every op answers
// from its record (no EEXIST for its own create) and its events are logged
// once.
func TestSharedGroupUnknownCommit(t *testing.T) {
	if os.Getenv("SFS_FDB") != "" || os.Getenv("SFS_PG") != "" {
		t.Skip("uses memKV fault injection")
	}
	e := newEnv(t, nil)
	sub := e.dial("v", "S", true, "")
	a := e.dial("v", "A", false, "")
	v := e.s.vols["v"]
	first := a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	var g []*sgOp
	for i := 0; i < 3; i++ {
		g = append(g, sgOps(v, fmt.Sprintf("C%d", i), wire2.Req{Op: wire2.OCreate, Parent: root, Name: fmt.Sprintf("u%d", i), Excl: true, NewIno: first + uint64(i)})...)
	}
	e.kv.(*memKV).FailAfterCommit.Store(1)
	v.runShared(g)
	for i, o := range g {
		if o.resp.Errno != 0 || o.resp.Stamp == "" || o.resp.Inode == nil || o.resp.Inode.Ino != first+uint64(i) {
			t.Fatalf("op %d after an unknown commit: %+v", i, o.resp)
		}
	}
	for i := 0; i < 3; i++ {
		if ev := sub.event(""); ev.Name != fmt.Sprintf("u%d", i) {
			t.Fatalf("event %d: %+v", i, ev)
		}
	}
	a.ok(create(root, "marker"))
	if ev := sub.event(""); ev.Name != "marker" {
		t.Fatalf("duplicate event from the re-run: %+v", ev)
	}
}

// An op fenced by another client's lease leaves the group (its caller
// recalls and runs it again); the others commit.
func TestSharedGroupLeasedOpLeaves(t *testing.T) {
	e := newEnv(t, nil)
	h := e.dial("v", "H", false, "")
	d := h.ok(mkdir(root, "held")).Inode.Ino
	h.mustLease(d)
	b := e.dial("v", "B", false, "")
	v := e.s.vols["v"]
	first := b.ok(wire2.Req{Op: wire2.OAllocInos}).First
	g := sgOps(v, "B",
		wire2.Req{Op: wire2.OCreate, Parent: d, Name: "x", Excl: true, NewIno: first},
		wire2.Req{Op: wire2.OCreate, Parent: root, Name: "y", Excl: true, NewIno: first + 1})
	v.runShared(g)
	if g[0].le == nil || g[0].committed {
		t.Fatalf("fenced op: le=%v resp=%+v", g[0].le, g[0].resp)
	}
	if !g[1].committed || g[1].resp.Errno != 0 {
		t.Fatalf("other op: %+v", g[1].resp)
	}
	if r := b.do(wire2.Req{Op: wire2.OGetattr, Ino: first}); r.Errno != wire2.ENOENT {
		t.Fatalf("fenced op left its inode: %+v", r)
	}
}

// Concurrent creates and publishes of many clients in one directory (no
// lease: shared mode) cost far fewer store transactions than ops.
// SFS_SHARED_GROUP_OPS=1 (every op its own transaction) fails it.
func TestSharedGroupFewerTransactions(t *testing.T) {
	if os.Getenv("SFS_PG") != "" {
		t.Skip("Postgres groups every update itself")
	}
	SetTestSharedWindow(3 * time.Millisecond)
	defer SetTestSharedWindow(0)
	e := newEnv(t, nil)
	const n = 48
	var cs []*tc
	for i := 0; i < n; i++ {
		cs = append(cs, e.dial("v", fmt.Sprintf("W%d", i), false, ""))
	}
	d := cs[0].ok(mkdir(root, "one")).Inode.Ino
	u0 := txStats.updates.Load()
	var wg sync.WaitGroup
	for i, c := range cs {
		wg.Add(1)
		go func(i int, c *tc) {
			defer wg.Done()
			in := c.ok(create(d, fmt.Sprintf("f%d", i))).Inode
			c.ok(wire2.Req{Op: wire2.OPublish, Ino: in.Ino, BaseVer: in.Ver, Size: 1, Data: []byte("x")})
		}(i, c)
	}
	wg.Wait()
	txns := txStats.updates.Load() - u0
	t.Logf("%d ops in %d store transactions", 2*n, txns)
	if txns > n/2 {
		t.Fatalf("%d ops took %d store transactions", 2*n, txns)
	}
	for i := 0; i < n; i++ {
		if in := cs[0].ok(wire2.Req{Op: wire2.OLookup, Parent: d, Name: fmt.Sprintf("f%d", i)}).Inode; string(in.Inline) != "x" {
			t.Fatalf("f%d: %+v", i, in)
		}
	}
}

// A conditional publish nobody else is writing joins the shared groups;
// ESTALE still answers with the current inode, and an inode that two
// writers meet on goes to its hot-file queue.
func TestCasSoloPublishInGroup(t *testing.T) {
	if os.Getenv("SFS_PG") != "" {
		t.Skip("no shared groups on Postgres: it groups every update itself")
	}
	e := newEnv(t, nil)
	a := e.dial("v", "A", false, "")
	in := a.ok(create(root, "own")).Inode
	h0, g0 := hotGroups.Load(), sharedGroupOps.Load()
	r := a.ok(wire2.Req{Op: wire2.OPublish, Ino: in.Ino, BaseVer: in.Ver, Size: 2, Data: []byte("v2")})
	if hotGroups.Load() != h0 || sharedGroupOps.Load() == g0 {
		t.Fatalf("solo publish: hot groups +%d, shared group ops +%d", hotGroups.Load()-h0, sharedGroupOps.Load()-g0)
	}
	stale := a.do(wire2.Req{Op: wire2.OPublish, Ino: in.Ino, BaseVer: in.Ver, Size: 2, Data: []byte("v3")})
	if stale.Errno != wire2.ESTALE || stale.Inode == nil || stale.Inode.Ver != r.Inode.Ver || string(stale.Inode.Inline) != "v2" {
		t.Fatalf("stale publish: %+v", stale)
	}
	// a writer in flight on the inode sends the next one to the hot queue
	v := e.s.vols["v"]
	if !v.casSolo(&wire2.Req{Op: wire2.OPublish, Ino: in.Ino, BaseVer: 1}) {
		t.Fatal("first writer not solo")
	}
	if v.casSolo(&wire2.Req{Op: wire2.OPublish, Ino: in.Ino, BaseVer: 1}) {
		t.Fatal("second writer on the inode taken as solo")
	}
	v.casSoloDone(in.Ino)
	if !v.casSolo(&wire2.Req{Op: wire2.OPublish, Ino: in.Ino, BaseVer: 1}) {
		t.Fatal("not solo after the first finished")
	}
	v.casSoloDone(in.Ino)
}

// The write layer reads and commits what the transaction under it would.
func TestWlayerMatchesTx(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	key := func() []byte { return []byte(fmt.Sprintf("k%02d", rng.Intn(40))) }
	for round := 0; round < 300; round++ {
		a, b := NewMemKV(), NewMemKV()
		var seed []KVPair
		for i := 0; i < 20; i++ {
			seed = append(seed, KVPair{key(), leBytes(int64(rng.Intn(100)))})
		}
		for _, kv := range []*memKV{a, b} {
			kv.Update(func(tx Tx) (any, error) {
				for _, p := range seed {
					tx.Set(p.Key, p.Value)
				}
				return nil, nil
			})
		}
		type step struct {
			op   int
			k, e []byte
			n    int64
			lim  int
		}
		var steps []step
		for i := 0; i < 30; i++ {
			s := step{op: rng.Intn(9), k: key(), n: int64(rng.Intn(50)), lim: rng.Intn(6)}
			s.e = key()
			if bytes.Compare(s.e, s.k) < 0 {
				s.k, s.e = s.e, s.k
			}
			steps = append(steps, s)
		}
		run := func(kv *memKV, layered bool) []string {
			var out []string
			kv.Update(func(tx Tx) (any, error) {
				var t2 Tx = tx
				var l *wlayer
				if layered {
					l = newWlayer(tx)
					t2 = l
				}
				for _, s := range steps {
					switch s.op {
					case 0:
						t2.Set(s.k, leBytes(s.n))
					case 1:
						t2.Clear(s.k)
					case 2:
						t2.ClearRange(s.k, s.e)
					case 3:
						t2.Add(s.k, s.n)
					case 4:
						t2.Max(s.k, s.n)
					case 5, 6:
						out = append(out, fmt.Sprint(leInt(must(t2.Get(s.k))), must(t2.Get(s.k)) == nil))
					case 7:
						for _, p := range mustRange(t2.GetRange(s.k, s.e, s.lim)) {
							out = append(out, string(p.Key)+"="+fmt.Sprint(leInt(p.Value)))
						}
						out = append(out, "|")
					case 8:
						for _, p := range mustRange(t2.GetRangeRev(s.k, s.e, s.lim)) {
							out = append(out, string(p.Key)+"="+fmt.Sprint(leInt(p.Value)))
						}
						out = append(out, "|")
					}
				}
				if l != nil {
					l.merge()
				}
				return nil, nil
			})
			kv.Read(func(tx Tx) (any, error) {
				for _, p := range mustRange(tx.GetRange([]byte("k"), []byte("l"), 0)) {
					out = append(out, string(p.Key)+"="+fmt.Sprint(leInt(p.Value)))
				}
				return nil, nil
			})
			return out
		}
		x, y := run(a, false), run(b, true)
		if fmt.Sprint(x) != fmt.Sprint(y) {
			t.Fatalf("round %d:\n tx    %v\n layer %v", round, x, y)
		}
	}
}
