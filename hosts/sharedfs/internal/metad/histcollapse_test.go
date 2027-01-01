package metad

import (
	"bufio"
	"errors"
	"fmt"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func volHead(t *testing.T, e *tenv, vol string) []byte {
	t.Helper()
	v, _, err := e.s.volume(vol, false)
	if err != nil {
		t.Fatal(err)
	}
	h, err := v.head()
	if err != nil {
		t.Fatal(err)
	}
	return h
}

// After GC collapses every key whose last history row equals its live row,
// time travel to a point after the cutoff, readdir at that point (paged),
// forks at that point and live reads all still see the right state, also
// after keys are changed again (writers put the old value back in history).
func TestHistCollapse(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("hc", "A", false, "")
	d := c.ok(mkdir(root, "d")).Inode.Ino
	inos := map[string]uint64{}
	for i := 0; i < 300; i++ {
		n := fmt.Sprintf("f%03d", i)
		inos[n] = c.ok(create(d, n)).Inode.Ino
		pub(c, inos[n], "v1-"+n)
	}
	pub(c, inos["f001"], "v2-f001") // two versions: the older row is plain GC
	cut := volHead(t, e, "hc")
	st, err := GC(e.kv, e.prefix, "hc", cut, false)
	if err != nil || st.Collapsed < 600 {
		t.Fatalf("gc %+v %v", st, err)
	}
	cnt := func(tag string) int {
		k := existingKeys(e.kv, e.prefix, "hc")
		b, en := prefixRange(cat(k.p, pack(tag)))
		r, _ := e.kv.Read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(b, en, 0)), nil })
		return len(r.([]KVPair))
	}
	if n := cnt("dh"); n != 0 {
		t.Fatalf("%d dentry history rows left", n)
	}
	at := stampHex(cut)
	check := func(who string, s *tc, wantNames []string, wantData map[string]string) {
		t.Helper()
		for _, lim := range []int{1000, 7, 1} {
			if got := strings.Join(s.names(d, lim), ","); got != strings.Join(wantNames, ",") {
				t.Fatalf("%s limit %d: %d names (%.60s...) want %d", who, lim, len(strings.Split(got, ",")), got, len(wantNames))
			}
		}
		for n, data := range wantData {
			in := s.look(d, n)
			if in == nil || string(in.Inline) != data {
				t.Fatalf("%s: %s = %+v want %q", who, n, in, data)
			}
		}
	}
	var base []string
	for n := range inos {
		base = append(base, n)
	}
	sort.Strings(base)
	old := map[string]string{"f000": "v1-f000", "f001": "v2-f001", "f150": "v1-f150", "f299": "v1-f299"}
	check("tt before changes", e.dialAt("hc", at, ""), base, old)

	// change things after the collapse
	pub(c, inos["f000"], "v3-f000")
	c.ok(wire2.Req{Op: wire2.OUnlink, Parent: d, Name: "f150"})
	c.ok(create(d, "g-new"))
	c.ok(wire2.Req{Op: wire2.ORename, Parent: d, Name: "f299", Parent2: d, Name2: "a-moved"})
	pub(c, inos["f001"], "v4-f001")
	pub(c, inos["f001"], "v5-f001")
	// and through a lease batch (group commit: the deferred path)
	gen := c.lease(d).Gen
	if r := c.batch(d, gen,
		wire2.Req{Op: wire2.OPublish, Ino: inos["f002"], Size: 7, Data: []byte("v2-f002")},
		wire2.Req{Op: wire2.OUnlink, Parent: d, Name: "f010"},
		wire2.Req{Op: wire2.OPublish, Ino: inos["f003"], Size: 7, Data: []byte("v2-f003")},
		wire2.Req{Op: wire2.OPublish, Ino: inos["f003"], Size: 7, Data: []byte("v3-f003")}); r.Errno != 0 {
		t.Fatalf("batch: %d %s", r.Errno, r.Detail)
	}
	c.unlease(d, gen)
	old["f002"], old["f003"], old["f010"] = "v1-f002", "v1-f003", "v1-f010"

	check("tt after changes", e.dialAt("hc", at, ""), base, old)
	kidStamp := c.fork("hc-kid", at)
	if kidStamp != at {
		t.Fatalf("fork stamp %s want %s", kidStamp, at)
	}
	check("fork at cutoff", e.dial("hc-kid", "K", false, ""), base, old)

	var now []string
	for _, n := range base {
		if n != "f150" && n != "f299" && n != "f010" {
			now = append(now, n)
		}
	}
	now = append(now, "a-moved", "g-new")
	sort.Strings(now)
	check("live", c, now, map[string]string{"f000": "v3-f000", "f001": "v5-f001", "a-moved": "v1-f299", "f002": "v2-f002", "f003": "v3-f003", "f004": "v1-f004"})

	// a second GC at a later cutoff collapses again; live is unchanged
	cut2 := volHead(t, e, "hc")
	if _, err := GC(e.kv, e.prefix, "hc", cut2, false); err != nil {
		t.Fatal(err)
	}
	check("live after gc2", c, now, map[string]string{"f000": "v3-f000", "f001": "v5-f001", "a-moved": "v1-f299"})
	check("tt at cutoff2", e.dialAt("hc", stampHex(cut2), ""), now, map[string]string{"f000": "v3-f000", "a-moved": "v1-f299"})
	// the fork's pin kept what the child reads
	check("fork after gc2", e.dial("hc-kid", "K2", false, ""), base, old)
}

// Resuming a subscription from before the trimmed log floor resyncs.
func TestTrimLogResync(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("tl", "A", false, "")
	first := stampHex(volHead(t, e, "tl"))
	for i := 0; i < 50; i++ {
		c.ok(create(root, fmt.Sprintf("x%d", i)))
	}
	cut := volHead(t, e, "tl")
	defer func(r time.Duration) { OpRetain = r }(OpRetain)
	OpRetain = 0
	n, err := TrimLog(e.kv, e.prefix, "tl", cut)
	if err != nil || n < 50 {
		t.Fatalf("trim %d %v", n, err)
	}
	if n, err := TrimOps(e.kv, e.prefix, "tl", cut); err != nil || n < 50 {
		t.Fatalf("trim ops %d %v", n, err)
	}
	c.ok(create(root, "after-trim")) // new requests still work
	s := e.dial("tl", "S", true, first)
	select {
	case <-s.rsync:
	case ev := <-s.evs:
		t.Fatalf("event %+v instead of resync", ev)
	case <-time.After(3 * time.Second):
		t.Fatal("no resync")
	}
}

// A fork's tombstone that GC collapsed survives the key's next change: a
// read of the child at a point between the delete and the re-create (time
// travel, or a grandchild forked there) must not fall through to the
// parent's row.
func TestCollapseForkTombstone(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("ft", "A", false, "")
	pd := p.ok(mkdir(root, "d")).Inode.Ino
	x := p.ok(create(pd, "x")).Inode.Ino
	pub(p, x, "parent-x")
	p.fork("ft-kid", "")
	k := e.dial("ft-kid", "K", false, "")
	k.ok(wire2.Req{Op: wire2.OUnlink, Parent: pd, Name: "x"})
	gone := volHead(t, e, "ft-kid")
	if st, err := GC(e.kv, e.prefix, "ft-kid", gone, false); err != nil || st.Collapsed == 0 {
		t.Fatalf("gc %+v %v", st, err)
	}
	nx := k.ok(create(pd, "x")).Inode.Ino
	pub(k, nx, "kid-x2")
	at := stampHex(gone)
	tt := e.dialAt("ft-kid", at, "")
	if in := tt.look(pd, "x"); in != nil {
		t.Fatalf("time travel to the delete sees x: %+v", in)
	}
	if n := tt.names(pd, 100); len(n) != 0 {
		t.Fatalf("time travel to the delete lists %v", n)
	}
	k.fork("ft-grand", at)
	g := e.dial("ft-grand", "G", false, "")
	if in := g.look(pd, "x"); in != nil {
		t.Fatalf("grandchild forked at the delete sees x: %+v", in)
	}
	if n := g.names(pd, 100); len(n) != 0 {
		t.Fatalf("grandchild forked at the delete lists %v", n)
	}
	if in := k.look(pd, "x"); in == nil || in.Ino != nx {
		t.Fatalf("live child: %+v", in)
	}
}

func helloAtErr(e *tenv, vol, at string) error {
	nc := mustDial(e.t, e.ops)
	defer nc.Close()
	wire.WriteFrame(nc, wire2.FHello, wire2.HelloAt{Hello: wire2.Hello{Volume: vol, ClientID: "TT", Epoch: "e"}, AtStamp: at})
	typ, js, _, err := wire.ReadFrame(bufio.NewReader(nc))
	if err != nil {
		return err
	}
	if typ != wire2.FHelloOK {
		return errors.New(string(js))
	}
	return nil
}

// After GC, a point below its cutoff is no longer a legitimate read point:
// time travel and forks there are refused (ESTALE) instead of answering
// from collapsed keys (current values) or pruned rows; snapshots and fork
// stamps stay readable; a session opened before GC fails its next read.
func TestHistFloorRefusesOldReads(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("hf", "A", false, "")
	d := c.ok(mkdir(root, "d")).Inode.Ino
	f := c.ok(create(d, "f")).Inode.Ino
	pub(c, f, "v1")
	early := stampHex(volHead(t, e, "hf"))
	c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OSnapshot, Name: "s1"}})
	pub(c, f, "v2")
	c.ok(create(d, "late"))
	open := e.dialAt("hf", early, "")
	if in := open.look(d, "f"); in == nil || string(in.Inline) != "v1" {
		t.Fatalf("before gc: %+v", in)
	}
	cut := volHead(t, e, "hf")
	if _, err := GC(e.kv, e.prefix, "hf", cut, false); err != nil {
		t.Fatal(err)
	}
	if r := open.do(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "f"}); r.Errno != wire2.ESTALE {
		t.Fatalf("session opened before gc, read after: %+v", r)
	}
	if r := open.do(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "late"}); r.Errno != wire2.ESTALE {
		t.Fatalf("session opened before gc sees a later file: %+v", r)
	}
	if err := helloAtErr(e, "hf", early); err == nil {
		t.Fatal("time travel below the gc cutoff accepted")
	}
	if r := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OFork, Name2: "hf-kid"}, AtStamp: early}); r.Errno != wire2.ESTALE {
		t.Fatalf("fork below the gc cutoff: %+v", r)
	}
	s := e.dialAt("hf", "", "s1")
	if in := s.look(d, "f"); in == nil || string(in.Inline) != "v1" {
		t.Fatalf("snapshot after gc: %+v", in)
	}
	if in := s.look(d, "late"); in != nil {
		t.Fatalf("snapshot after gc sees a later file: %+v", in)
	}
	tt := e.dialAt("hf", stampHex(cut), "")
	if in := tt.look(d, "f"); in == nil || string(in.Inline) != "v2" {
		t.Fatalf("at the cutoff: %+v", in)
	}
}

// TrimOps keeps the idempotency records of a client epoch that still holds
// a lease row: its batch may be resent (partition, journal replay) after any
// delay, and must be answered as replayed, not applied again.
func TestTrimOpsKeepsLeaseHolders(t *testing.T) {
	e := newEnv(t, nil)
	defer func(r time.Duration) { OpRetain = r }(OpRetain)
	OpRetain = 0
	a := e.dial("to", "A", false, "")
	d := a.ok(mkdir(root, "w")).Inode.Ino
	for i := 0; i < 5; i++ {
		a.ok(create(root, fmt.Sprintf("s%d", i)))
	}
	gen := a.mustLease(d)
	cr := create(d, "once")
	cr.NewIno = a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	q := wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch, ID: 991}, Lease: d, Gen: gen, Ops: []wire2.Req{cr}}
	if r := a.doLID(q); r.Errno != 0 {
		t.Fatalf("batch: %+v", r)
	}
	b := e.dial("to", "B", false, "")
	for i := 0; i < 5; i++ {
		b.ok(create(root, fmt.Sprintf("b%d", i)))
	}
	n, err := TrimOps(e.kv, e.prefix, "to", volHead(t, e, "to"))
	if err != nil || n < 5 {
		t.Fatalf("trim: %d %v", n, err)
	}
	if r := a.doLID(q); r.Errno != 0 || r.Detail != "replayed" {
		t.Fatalf("resent batch after trim: %+v", r)
	}
	if names := b.names(d, 100); strings.Join(names, ",") != "once" {
		t.Fatalf("dir: %v", names)
	}
	a.unlease(d, gen)
	if n, err := TrimOps(e.kv, e.prefix, "to", volHead(t, e, "to")); err != nil || n == 0 {
		t.Fatalf("trim after release: %d %v", n, err)
	}
	// and the retention floor: nothing younger than OpRetain goes
	OpRetain = time.Hour
	a.ok(create(root, "young"))
	if n, err := TrimOps(e.kv, e.prefix, "to", volHead(t, e, "to")); err != nil || n != 0 {
		t.Fatalf("trim inside the retention floor: %d %v", n, err)
	}
}

// A lease holder's records below the Done its renew carries are trimmed;
// the ones at or above it still answer a resend.
func TestTrimOpsBelowHolderDone(t *testing.T) {
	e := newEnv(t, nil)
	defer func(r time.Duration) { OpRetain = r }(OpRetain)
	OpRetain = 0
	a := e.dial("td", "A", false, "")
	d := a.ok(mkdir(root, "w")).Inode.Ino
	gen := a.mustLease(d)
	batch := func(id uint64, name string) wire2.ReqL {
		cr := create(d, name)
		cr.NewIno = a.ok(wire2.Req{Op: wire2.OAllocInos}).First
		q := wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch, ID: id}, Lease: d, Gen: gen, Ops: []wire2.Req{cr}}
		if r := a.doLID(q); r.Errno != 0 {
			t.Fatalf("batch %d: %+v", id, r)
		}
		return q
	}
	batch(9001, "one")
	q2 := batch(9002, "two")
	count := func() int {
		r, err := e.kv.Read(func(tx Tx) (any, error) {
			k, _ := volKeysTx(tx, e.prefix, "td", false)
			b, en := prefixRange(cat(k.p, pack("op", "A", "e1")))
			return len(mustRange(tx.GetRange(b, en, 0))), nil
		})
		if err != nil {
			t.Fatal(err)
		}
		return r.(int)
	}
	before := count()
	// no Done yet: a lease holder keeps everything
	if n, err := TrimOps(e.kv, e.prefix, "td", volHead(t, e, "td")); err != nil || n != 0 {
		t.Fatalf("trim without Done: %d %v", n, err)
	}
	if r := a.doLID(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew, ID: 9500, Done: 9002}}); r.Errno != 0 {
		t.Fatalf("renew: %+v", r)
	}
	n, err := TrimOps(e.kv, e.prefix, "td", volHead(t, e, "td"))
	if err != nil || n == 0 {
		t.Fatalf("trim below Done: %d %v", n, err)
	}
	if after := count(); after >= before {
		t.Fatalf("records %d -> %d", before, after)
	}
	// 9002 is at Done: kept, so its resend is answered, not applied again
	if r := a.doLID(q2); r.Errno != 0 || r.Detail != "replayed" {
		t.Fatalf("resent batch at Done: %+v", r)
	}
	if names := a.names(d, 100); strings.Join(names, ",") != "one,two" {
		t.Fatalf("dir: %v", names)
	}
}

// A reader whose position the log trim passed after it subscribed gets
// errLogTrimmed from readLog (the conn then resyncs), never a gap.
func TestReadLogBelowFloor(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("rl", "A", false, "")
	pos := volHead(t, e, "rl")
	for i := 0; i < 20; i++ {
		c.ok(create(root, fmt.Sprintf("x%d", i)))
	}
	v, _, _ := e.s.volume("rl", false)
	if _, _, _, err := readLog(e.kv, v.k, pos, tailBatch); err != nil {
		t.Fatal(err)
	}
	if _, err := TrimLog(e.kv, e.prefix, "rl", volHead(t, e, "rl")); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := readLog(e.kv, v.k, pos, tailBatch); !errors.Is(err, errLogTrimmed) {
		t.Fatalf("readLog below the floor: %v", err)
	}
}

// Log retention keeps the parent's log after a live child's fork stamp:
// land still sees the parent's changes since the fork and reports the
// conflict (it failed with "log trimmed", and before readLog checked the
// floor it silently missed them).
func TestTrimLogKeepsForkChildLog(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("tk", "P", false, "")
	f := p.ok(create(root, "f")).Inode.Ino
	pub(p, f, "base")
	p.fork("tk-kid", "")
	k := e.dial("tk-kid", "K", false, "")
	pub(k, f, "kid")
	pub(p, f, "parent") // a parent change since the fork: land must see it
	for i := 0; i < 20; i++ {
		p.ok(create(root, fmt.Sprintf("x%d", i)))
	}
	cut := volHead(t, e, "tk")
	if _, err := GC(e.kv, e.prefix, "tk", cut, false); err != nil {
		t.Fatal(err)
	}
	if _, err := TrimLog(e.kv, e.prefix, "tk", cut); err != nil {
		t.Fatal(err)
	}
	r := p.landOp("tk-kid", wire2.LandCheck, "")
	if r.Errno != 0 || len(r.Conflicts) == 0 {
		t.Fatalf("land check after log trim: errno %d %s conflicts %v", r.Errno, r.Detail, r.Conflicts)
	}
}

// One batch request twice in one group transaction (the client's
// connection resent it on reconnect while its flusher retried the same id):
// it is applied once and both copies get success, never EEXIST for a batch
// that committed (client2 TestPartitionLongerThanTTLNoWriterReplays reported
// 3 acknowledged creates lost that were in metad).
func TestGroupDuplicateRequestAppliedOnce(t *testing.T) {
	e := newEnv(t, nil)
	a := dialEp(t, e.ops, "gd", "A", "e1")
	d := a.ok(mkdir(root, "w")).Inode.Ino
	gen := a.mustLease(d)
	cr := create(d, "once")
	cr.NewIno = a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	q := wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch, ID: 4242}, Lease: d, Gen: gen, Ops: []wire2.Req{cr}}
	v, _, err := e.s.volume("gd", false)
	if err != nil {
		t.Fatal(err)
	}
	mk := func() *gbatch {
		r := q
		return &gbatch{cid: "A", ep: "e1", r: &r, opKey: v.k.op("A", "e1", q.ID), done: make(chan struct{})}
	}
	g1, g2 := mk(), mk()
	v.runGroup([]*gbatch{g1, g2})
	if g1.res.Errno != 0 || g2.res.Errno != 0 {
		t.Fatalf("duplicate in one group: %+v / %+v", g1.res, g2.res)
	}
	if names := a.names(d, 10); strings.Join(names, ",") != "once" {
		t.Fatalf("dir %v", names)
	}
}

func TestIdleHeadBelowHistoryFloor(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("idle", "A", false, "")
	f := c.ok(create(root, "f")).Inode.Ino
	pub(c, f, "before")
	head := volHead(t, e, "idle")
	other := e.dial("active", "B", false, "")
	other.ok(create(root, "x"))
	cut := volHead(t, e, "active")
	if compareStamp(cut, head) <= 0 {
		t.Fatal("cutoff must pass idle head")
	}
	if _, err := GC(e.kv, e.prefix, "idle", cut, false); err != nil {
		t.Fatal(err)
	}
	if err := helloAtErr(e, "idle", stampHex(head)); err != nil {
		t.Fatalf("idle head unavailable: %v", err)
	}
	reader := e.dialAt("idle", stampHex(head), "")
	if in := reader.look(root, "f"); in == nil || string(in.Inline) != "before" {
		t.Fatalf("wrong content after GC: %+v", in)
	}
	pub(c, f, "after")
	if r := reader.do(wire2.Req{Op: wire2.OLookup, Parent: root, Name: "f"}); r.Errno != wire2.ESTALE {
		t.Fatalf("old unpinned session after head moved: %+v", r)
	}
}
