package metad

import (
	"bufio"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// dialAt opens a time-travel session (HelloAt).
func (e *tenv) dialAt(vol, at, snap string) *tc {
	nc := mustDial(e.t, e.ops)
	wire.WriteFrame(nc, wire2.FHello, wire2.HelloAt{Hello: wire2.Hello{Volume: vol, ClientID: "TT", Epoch: "e"}, AtStamp: at, AtSnap: snap})
	// reuse dialNC's reader by faking the hello exchange: read HelloOK here
	br := bufio.NewReader(nc)
	typ, js, _, err := wire.ReadFrame(br)
	if err != nil || typ != wire2.FHelloOK {
		e.t.Fatalf("hello at: %v %d %s", err, typ, js)
	}
	c := &tc{t: e.t, nc: nc, resps: map[uint64]chan *wire2.RespL{}, evs: make(chan wire2.Event, 16),
		rcall: make(chan wire2.Recall, 4), cid: "TT"}
	json.Unmarshal(js, &c.hok)
	go func() {
		for {
			typ, js, pl, err := wire.ReadFrame(br)
			if err != nil {
				return
			}
			if typ == wire2.FResp {
				var r wire2.RespL
				json.Unmarshal(js, &r)
				if r.DataLen > 0 {
					r.Data = pl[:r.DataLen]
				}
				c.mu.Lock()
				ch := c.resps[r.ID]
				c.mu.Unlock()
				ch <- &r
			}
		}
	}()
	return c
}

func (c *tc) fork(child, at string) string {
	c.t.Helper()
	r := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OFork, Name2: child}, AtStamp: at})
	if r.Errno != 0 || r.Stamp == "" {
		c.t.Fatalf("fork: %d %s", r.Errno, r.Detail)
	}
	return r.Stamp
}

func (c *tc) look(p uint64, n string) *wire2.Inode {
	r := c.do(wire2.Req{Op: wire2.OLookup, Parent: p, Name: n})
	if r.Errno != 0 {
		return nil
	}
	return r.Inode
}

func (c *tc) names(dir uint64, limit int) []string {
	c.t.Helper()
	var out []string
	cur := ""
	for i := 0; i < 10000; i++ {
		r := c.ok(wire2.Req{Op: wire2.OReaddir, Ino: dir, Cursor: cur, Limit: limit})
		for _, d := range r.Dirents {
			out = append(out, d.Name)
		}
		if r.Cursor == "" {
			return out
		}
		cur = r.Cursor
	}
	c.t.Fatal("readdir did not terminate")
	return nil
}

func pub(c *tc, ino uint64, s string) *wire2.Resp {
	return c.ok(wire2.Req{Op: wire2.OPublish, Ino: ino, Size: int64(len(s)), Data: []byte(s)})
}

func TestForkIsolation(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("par", "P", false, "")
	d := p.ok(mkdir(root, "d")).Inode.Ino
	a := p.ok(create(d, "a")).Inode.Ino
	b := p.ok(create(d, "b")).Inode.Ino
	pub(p, a, "parent-a")
	pub(p, b, "parent-b")
	p.fork("kid", "")
	k := e.dial("kid", "K", false, "")
	if in := k.look(d, "a"); in == nil || string(in.Inline) != "parent-a" {
		t.Fatalf("child read-through %+v", in)
	}
	// both sides change
	pub(k, a, "kid-a")
	kc := k.ok(create(d, "c")).Inode.Ino
	k.ok(wire2.Req{Op: wire2.OUnlink, Parent: d, Name: "b"})
	pub(p, b, "parent-b2")
	pc := p.ok(create(d, "p2")).Inode.Ino
	// parent and fork allocate from one family counter: never the same number
	if kc == pc || p.do(wire2.Req{Op: wire2.OGetattr, Ino: kc}).Errno == 0 {
		t.Fatalf("child ino %d also used by the parent (%d)", kc, pc)
	}
	if got := strings.Join(k.names(d, 1000), ","); got != "a,c" {
		t.Fatalf("child sees %s", got)
	}
	if got := strings.Join(p.names(d, 1000), ","); got != "a,b,p2" {
		t.Fatalf("parent sees %s", got)
	}
	if string(p.look(d, "a").Inline) != "parent-a" || string(k.look(d, "a").Inline) != "kid-a" {
		t.Fatal("publish leaked across the fork")
	}
	if k.look(d, "b") != nil || string(p.look(d, "b").Inline) != "parent-b2" {
		t.Fatal("delete/modify leaked")
	}
	// rmdir in the child sees inherited entries; rename of an inherited dir stays in the child
	k.errno(wire2.Req{Op: wire2.ORmdir, Parent: root, Name: "d"}, wire2.ENOTEMPTY)
	k.ok(wire2.Req{Op: wire2.ORename, Parent: root, Name: "d", Parent2: root, Name2: "d-renamed"})
	if p.look(root, "d") == nil || p.look(root, "d-renamed") != nil {
		t.Fatal("child rename leaked to parent")
	}
	for _, n := range []string{"a", "c"} {
		k.ok(wire2.Req{Op: wire2.OUnlink, Parent: d, Name: n})
	}
	k.ok(wire2.Req{Op: wire2.ORmdir, Parent: root, Name: "d-renamed"})
	if len(p.names(d, 1000)) != 3 {
		t.Fatal("child rmdir affected parent")
	}
	// statfs inherited at fork time
	if st := k.ok(wire2.Req{Op: wire2.OStatfs}); st.Statfs.Files < 0 {
		t.Fatal("statfs")
	}
	p.errno(wire2.Req{Op: wire2.OFork, Name2: "kid"}, wire2.EEXIST)
}

func TestTimeTravelOldBytes(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("tt", "A", false, "")
	f := c.ok(create(root, "f")).Inode.Ino
	v1 := []byte(strings.Repeat("1", wire2.ChunkSize+10))
	putChunk(t, e.http, v1[:wire2.ChunkSize])
	putChunk(t, e.http, v1[wire2.ChunkSize:])
	sh1 := []string{shaHex(v1[:wire2.ChunkSize]), shaHex(v1[wire2.ChunkSize:])}
	p1 := c.ok(wire2.Req{Op: wire2.OPublish, Ino: f, Size: int64(len(v1)), Chunks: sh1})
	snap := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OSnapshot, Name: "before"}})
	if snap.Errno != 0 {
		t.Fatal(snap.Detail)
	}
	pub(c, f, "v2")
	c.ok(create(root, "later"))
	c.ok(wire2.Req{Op: wire2.ORename, Parent: root, Name: "f", Parent2: root, Name2: "g"})
	// live
	if c.look(root, "f") != nil || string(c.look(root, "g").Inline) != "v2" {
		t.Fatal("live")
	}
	for _, s := range []*tc{e.dialAt("tt", "", "before"), e.dialAt("tt", p1.Stamp, "")} {
		in := s.look(root, "f")
		if in == nil || in.Ver != 2 || in.NChunks != 2 {
			t.Fatalf("time travel lookup %+v", in)
		}
		gc := s.ok(wire2.Req{Op: wire2.OGetChunks, Ino: f, Ver: in.Ver})
		if len(gc.Chunks) != 2 || gc.Chunks[0] != sh1[0] || gc.Chunks[1] != sh1[1] {
			t.Fatalf("old chunks %v", gc.Chunks)
		}
		if got := strings.Join(s.names(root, 100), ","); got != "f" {
			t.Fatalf("readdir at snapshot %s", got)
		}
		s.errno(create(root, "x"), wire2.EROFS)
		if r := s.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLease, Ino: root}}); r.Errno != wire2.EROFS {
			t.Fatal("lease in time travel")
		}
	}
	ss := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OSnapshots}})
	if len(ss.Snaps) != 1 || ss.Snaps[0].Name != "before" {
		t.Fatalf("snapshots %+v", ss.Snaps)
	}
	// fork at a past stamp
	c.fork("tt-past", p1.Stamp)
	k := e.dial("tt-past", "K", false, "")
	if in := k.look(root, "f"); in == nil || in.Ver != 2 || k.look(root, "later") != nil {
		t.Fatal("fork at past stamp")
	}
}

func TestForkOfFork(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("g0", "P", false, "")
	x := p.ok(create(root, "x")).Inode.Ino
	pub(p, x, "x0")
	p.ok(create(root, "y"))
	p.fork("g1", "")
	c1 := e.dial("g1", "C1", false, "")
	c1.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "y"})
	c1.ok(create(root, "z1"))
	pub(c1, x, "x1")
	c1.fork("g2", "")
	c1.ok(create(root, "after-g2")) // not visible in g2
	p.ok(create(root, "p-late"))    // not visible in g1 or g2
	c2 := e.dial("g2", "C2", false, "")
	if got := strings.Join(c2.names(root, 2), ","); got != "x,z1" {
		t.Fatalf("g2 sees %s", got)
	}
	if string(c2.look(root, "x").Inline) != "x1" {
		t.Fatal("g2 x")
	}
	c2.ok(create(root, "z2"))
	if got := strings.Join(c1.names(root, 1000), ","); got != "after-g2,x,z1" {
		t.Fatalf("g1 sees %s", got)
	}
	if got := strings.Join(p.names(root, 1000), ","); got != "p-late,x,y" {
		t.Fatalf("g0 sees %s", got)
	}
}

func TestForkReaddirMergePaging(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("big", "P", false, "")
	d := p.ok(mkdir(root, "d")).Inode.Ino
	var ws []func() *wire2.Resp
	for i := 0; i < 2500; i++ {
		ws = append(ws, p.send(create(d, fmt.Sprintf("f%05d", i))))
	}
	for _, w := range ws {
		w()
	}
	p.fork("big-kid", "")
	k := e.dial("big-kid", "K", false, "")
	want := map[string]bool{}
	for i := 0; i < 2500; i++ {
		want[fmt.Sprintf("f%05d", i)] = true
	}
	for i := 0; i < 2500; i += 7 { // child deletes every 7th, adds interleaved names
		k.ok(wire2.Req{Op: wire2.OUnlink, Parent: d, Name: fmt.Sprintf("f%05d", i)})
		delete(want, fmt.Sprintf("f%05d", i))
		k.ok(create(d, fmt.Sprintf("f%05d-k", i)))
		want[fmt.Sprintf("f%05d-k", i)] = true
	}
	var exp []string
	for n := range want {
		exp = append(exp, n)
	}
	sort.Strings(exp)
	for _, lim := range []int{1000, 333, 10000} {
		if got := k.names(d, lim); strings.Join(got, ",") != strings.Join(exp, ",") {
			t.Fatalf("limit %d: got %d names want %d", lim, len(got), len(exp))
		}
	}
	if len(p.names(d, 1000)) != 2500 {
		t.Fatal("parent changed")
	}
}

func TestGCKeepsPinned(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("gcv", "A", false, "")
	f := c.ok(create(root, "f")).Inode.Ino
	pub(c, f, "v1")
	pub(c, f, "v2")
	c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OSnapshot, Name: "s2"}})
	pub(c, f, "v3")
	c.fork("gcv-kid", "")
	pub(c, f, "v4")
	pub(c, f, "v5")
	c.ok(create(root, "gone"))
	c.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "gone"})
	// cutoff = now: everything older than now is collectable unless pinned
	head, _ := c.s_head(e)
	st, err := GC(e.kv, e.prefix, "gcv", head, false)
	if err != nil || st.Deleted == 0 || st.Pins != 2 {
		t.Fatalf("gc %+v %v", st, err)
	}
	if s := e.dialAt("gcv", "", "s2"); string(s.look(root, "f").Inline) != "v2" {
		t.Fatal("snapshot lost its version")
	}
	if k := e.dial("gcv-kid", "K", false, ""); string(k.look(root, "f").Inline) != "v3" {
		t.Fatal("fork lost its version")
	}
	if string(c.look(root, "f").Inline) != "v5" || c.look(root, "gone") != nil {
		t.Fatal("live state changed by GC")
	}
	// a second GC finds nothing more to delete
	if st2, _ := GC(e.kv, e.prefix, "gcv", head, false); st2.Deleted != 0 {
		t.Fatalf("second gc deleted %d", st2.Deleted)
	}
}

// s_head reads the volume head stamp (test helper).
func (c *tc) s_head(e *tenv) ([]byte, error) {
	v, _, err := e.s.volume("gcv", false)
	if err != nil {
		return nil, err
	}
	return v.head()
}

// A fork sees its parent's xattrs as of the fork stamp; later changes on
// either side stay on that side (kX is versioned like inodes and dirents).
func TestForkXattrs(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("par", "P", false, "")
	f := p.ok(create(root, "f")).Inode.Ino
	set := func(c *tc, n, v string) { c.ok(wire2.Req{Op: wire2.OSetxattr, Ino: f, Name: n, Data: []byte(v)}) }
	list := func(c *tc) string {
		var s []string
		for _, x := range c.ok(wire2.Req{Op: wire2.OGetxattrs, Ino: f}).Xattrs {
			s = append(s, x.Name+"="+string(x.Value))
		}
		return strings.Join(s, ",")
	}
	set(p, "user.a", "1")
	set(p, "user.b", "2")
	p.fork("kid", "")
	k := e.dial("kid", "K", false, "")
	if got := list(k); got != "user.a=1,user.b=2" {
		t.Fatalf("fork sees %q", got)
	}
	set(p, "user.a", "9")
	p.ok(wire2.Req{Op: wire2.ORemovexattr, Ino: f, Name: "user.b"})
	if got := list(k); got != "user.a=1,user.b=2" {
		t.Fatalf("parent change leaked into the fork: %q", got)
	}
	k.ok(wire2.Req{Op: wire2.ORemovexattr, Ino: f, Name: "user.a"})
	k.ok(wire2.Req{Op: wire2.ORemovexattr, Ino: f, Name: "user.b"})
	if got := list(k); got != "" {
		t.Fatalf("fork after removing all: %q", got)
	}
	if got := list(p); got != "user.a=9" {
		t.Fatalf("parent sees %q", got)
	}
	// a fork of the fork (made after its removals) sees none; one made from the parent sees a=9
	k.fork("kid2", "")
	if got := list(e.dial("kid2", "K2", false, "")); got != "" {
		t.Fatalf("grandchild sees %q", got)
	}
	p.fork("kid3", "")
	if got := list(e.dial("kid3", "K3", false, "")); got != "user.a=9" {
		t.Fatalf("second fork sees %q", got)
	}
}

// Rows written before kX (one per name) are still read, and a set folds them in.
func TestXattrLegacyRows(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("v", "A", false, "")
	f := a.ok(create(root, "f")).Inode.Ino
	k := existingKeys(e.kv, e.prefix, "v")
	e.kv.Update(func(tx Tx) (any, error) {
		tx.Set(k.xattr(f, "user.old"), []byte("o"))
		tx.Set(k.xused(), []byte{1})
		return nil, nil
	})
	if r := a.ok(wire2.Req{Op: wire2.OGetxattrs, Ino: f}); len(r.Xattrs) != 1 || r.Xattrs[0].Name != "user.old" {
		t.Fatalf("legacy row not read: %+v", r.Xattrs)
	}
	a.ok(wire2.Req{Op: wire2.OSetxattr, Ino: f, Name: "user.new", Data: []byte("n")})
	r := a.ok(wire2.Req{Op: wire2.OGetxattrs, Ino: f})
	if len(r.Xattrs) != 2 || r.Xattrs[0].Name != "user.new" || r.Xattrs[1].Name != "user.old" {
		t.Fatalf("after fold: %+v", r.Xattrs)
	}
	b, en := prefixRange(k.xattrPrefix(f))
	rr, _ := e.kv.Read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(b, en, 0)), nil })
	if n := len(rr.([]KVPair)); n != 0 {
		t.Fatalf("%d legacy rows left after a set", n)
	}
}

// A file modified in a fork keeps its xattrs there (the fork used to drop
// them), and the parent's copy is untouched.
func TestForkXattrsSurviveModify(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("pm", "P", false, "")
	f := p.ok(create(root, "f")).Inode.Ino
	p.ok(wire2.Req{Op: wire2.OSetxattr, Ino: f, Name: "user.a", Data: []byte("1")})
	pub(p, f, "parent-v1")
	p.fork("pm-kid", "")
	k := e.dial("pm-kid", "K", false, "")
	pub(k, f, "kid-v2")
	k.ok(wire2.Req{Op: wire2.OSetattr, Ino: f, Set: wire2.SetMode, Mode: 0o600})
	for _, c := range []*tc{k, p} {
		x := c.ok(wire2.Req{Op: wire2.OGetxattrs, Ino: f}).Xattrs
		if len(x) != 1 || x[0].Name != "user.a" || string(x[0].Value) != "1" {
			t.Fatalf("%s: xattrs after a modify in the fork: %+v", c.cid, x)
		}
	}
	if in := p.look(root, "f"); in == nil || string(in.Inline) != "parent-v1" {
		t.Fatalf("parent data: %+v", in)
	}
}
