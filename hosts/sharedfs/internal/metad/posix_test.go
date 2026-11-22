package metad

import (
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func TestXattrsAndMknod(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("v", "A", true, "")
	f := a.ok(create(root, "f")).Inode.Ino
	set := func(name, val string, flags uint32) *wire2.Resp {
		return a.do(wire2.Req{Op: wire2.OSetxattr, Ino: f, Name: name, Data: []byte(val), Flags: flags})
	}
	if r := set("user.a", "1", 0); r.Errno != 0 {
		t.Fatal(r)
	}
	if r := set("user.a", "2", wire2.XattrCreate); r.Errno != wire2.EEXIST {
		t.Fatal(r)
	}
	if r := set("user.b", "2", wire2.XattrReplace); r.Errno != wire2.ENODATA {
		t.Fatal(r)
	}
	if r := set("security.x", "2", 0); r.Errno != wire2.ENOTSUP {
		t.Fatal(r)
	}
	if r := set("user.big", string(make([]byte, wire2.XattrSizeMax+1)), 0); r.Errno != wire2.E2BIG {
		t.Fatal(r)
	}
	set("user.b", "bee", 0)
	r := a.ok(wire2.Req{Op: wire2.OGetxattrs, Ino: f})
	if len(r.Xattrs) != 2 || r.Xattrs[0].Name != "user.a" || string(r.Xattrs[1].Value) != "bee" {
		t.Fatalf("%+v", r.Xattrs)
	}
	if ev := a.event(wire2.EvAttr); ev.Ino != f {
		t.Fatalf("event %+v", ev)
	}
	a.ok(wire2.Req{Op: wire2.ORemovexattr, Ino: f, Name: "user.a"})
	if r := a.ok(wire2.Req{Op: wire2.OGetxattrs, Ino: f}); len(r.Xattrs) != 1 {
		t.Fatalf("%+v", r.Xattrs)
	}
	a.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "f"})
	f2 := a.ok(create(root, "f2")).Inode.Ino
	if r := a.ok(wire2.Req{Op: wire2.OGetxattrs, Ino: f2}); len(r.Xattrs) != 0 {
		t.Fatal("xattrs leaked")
	}
	p := a.ok(wire2.Req{Op: wire2.OMknod, Parent: root, Name: "fifo", Mode: 0o010644}).Inode
	if p.Type != "p" || p.Mode != 0o644 {
		t.Fatalf("%+v", p)
	}
	if s := a.ok(wire2.Req{Op: wire2.OMknod, Parent: root, Name: "sock", Mode: 0o140755}).Inode; s.Type != "s" {
		t.Fatalf("%+v", s)
	}
	if r := a.do(wire2.Req{Op: wire2.OMknod, Parent: root, Name: "dev", Mode: 0o020644}); r.Errno != EPERM {
		t.Fatal(r)
	}
	if in := a.ok(wire2.Req{Op: wire2.OLookup, Parent: root, Name: "fifo"}).Inode; in.Type != "p" {
		t.Fatal(in)
	}
}

// Unlinking the last link of an inode with xattrs drops its xattr rows; a
// volume that never had an xattr does not issue the per-inode range clear.
func TestUnlinkClearsXattrsOnlyWhenUsed(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("v", "A", false, "")
	g := a.ok(create(root, "g")).Inode.Ino
	a.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "g"})
	k := existingKeys(e.kv, e.prefix, "v")
	used := func() bool {
		r, _ := e.kv.Read(func(tx Tx) (any, error) { return must(tx.Get(k.xused())), nil })
		return r.([]byte) != nil
	}
	if used() {
		t.Fatal("xused set without any xattr")
	}
	f := a.ok(create(root, "f")).Inode.Ino
	a.ok(wire2.Req{Op: wire2.OSetxattr, Ino: f, Name: "user.a", Data: []byte("1")})
	if !used() {
		t.Fatal("xused not set by setxattr")
	}
	a.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "f"})
	b, en := prefixRange(k.xattrPrefix(f))
	r, _ := e.kv.Read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(b, en, 0)), nil })
	if n := len(r.([]KVPair)); n != 0 {
		t.Fatalf("%d xattr rows left after unlink", n)
	}
	_ = g
}
