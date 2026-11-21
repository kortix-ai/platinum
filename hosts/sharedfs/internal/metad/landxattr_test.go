package metad

import (
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func xlist(c *tc, ino uint64) string {
	var s []string
	for _, x := range c.ok(wire2.Req{Op: wire2.OGetxattrs, Ino: ino}).Xattrs {
		s = append(s, x.Name+"="+string(x.Value))
	}
	return strings.Join(s, ",")
}

func xset(c *tc, ino uint64, n, v string) {
	c.ok(wire2.Req{Op: wire2.OSetxattr, Ino: ino, Name: n, Data: []byte(v)})
}

func xrm(c *tc, ino uint64, n string) {
	c.ok(wire2.Req{Op: wire2.ORemovexattr, Ino: ino, Name: n})
}

// An xattr set, replaced or removed in a fork is a change of the fork: land
// applies it (and the dry run counts it), a key the parent changed too is a
// conflict, keys changed on one side only merge.
func TestLandXattrs(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("xp", "P", false, "")
	f := p.ok(create(root, "f")).Inode.Ino
	g := p.ok(create(root, "g")).Inode.Ino
	h := p.ok(create(root, "h")).Inode.Ino
	xset(p, f, "user.keep", "k")
	xset(p, f, "user.rep", "old")
	xset(p, f, "user.gone", "x")
	xset(p, h, "user.only", "1")
	p.fork("xk", "")
	k := e.dial("xk", "K", false, "")
	xset(k, f, "user.new", "n")   // set
	xset(k, f, "user.rep", "new") // replace
	xrm(k, f, "user.gone")        // remove
	xset(k, g, "user.first", "1") // first xattr of an inode
	xrm(k, h, "user.only")        // remove the last one
	ck := p.landOp("xk", wire2.LandCheck, "")
	if ck.Errno != 0 || len(ck.Conflicts) != 0 || ck.Land.XattrChanges != 3 {
		t.Fatalf("check: %d %s conflicts %+v land %+v", ck.Errno, ck.Detail, ck.Conflicts, ck.Land)
	}
	if ap := p.landOp("xk", wire2.LandApply, ""); ap.Errno != 0 {
		t.Fatalf("apply: %d %s", ap.Errno, ap.Detail)
	}
	if got := xlist(p, f); got != "user.keep=k,user.new=n,user.rep=new" {
		t.Fatalf("f after land: %q", got)
	}
	if got := xlist(p, g); got != "user.first=1" {
		t.Fatalf("g after land: %q", got)
	}
	if got := xlist(p, h); got != "" {
		t.Fatalf("h after land: %q", got)
	}
}

func TestLandXattrKeyConflicts(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("xc", "P", false, "")
	f := p.ok(create(root, "f")).Inode.Ino
	xset(p, f, "user.a", "0")
	xset(p, f, "user.b", "0")
	xset(p, f, "user.c", "0")
	p.fork("xck", "")
	k := e.dial("xck", "K", false, "")
	xset(k, f, "user.a", "kid") // both change a: conflict
	xset(p, f, "user.a", "par")
	xset(k, f, "user.b", "kid") // only the child changes b: merges
	xset(p, f, "user.c", "par") // only the parent changes c: kept
	xset(p, f, "user.d", "par")
	xset(k, f, "user.d", "par") // same value on both sides: no conflict
	ck := p.landOp("xck", wire2.LandCheck, "")
	if len(ck.Conflicts) != 1 || ck.Conflicts[0].Kind != "xattr" || ck.Conflicts[0].Ino != f || ck.Conflicts[0].Name != "user.a" {
		t.Fatalf("conflicts %+v", ck.Conflicts)
	}
	if ap := p.landOp("xck", wire2.LandApply, wire2.ConflictFail); ap.Errno != wire2.ESTALE {
		t.Fatalf("apply with a conflict: %+v", ap.Resp)
	}
	if got := xlist(p, f); got != "user.a=par,user.b=0,user.c=par,user.d=par" {
		t.Fatalf("a failed land wrote xattrs: %q", got)
	}
	if ap := p.landOp("xck", wire2.LandApply, wire2.ConflictParentWins); ap.Errno != 0 {
		t.Fatalf("parent-wins: %d %s", ap.Errno, ap.Detail)
	}
	if got := xlist(p, f); got != "user.a=par,user.b=kid,user.c=par,user.d=par" {
		t.Fatalf("parent-wins: %q", got)
	}
	// child-wins on a fresh fork
	p.fork("xck2", "")
	k2 := e.dial("xck2", "K2", false, "")
	xset(k2, f, "user.a", "kid2")
	xrm(k2, f, "user.c")
	xset(p, f, "user.a", "par2")
	xset(p, f, "user.c", "par2")
	if ap := p.landOp("xck2", wire2.LandApply, wire2.ConflictChildWins); ap.Errno != 0 {
		t.Fatalf("child-wins: %d %s", ap.Errno, ap.Detail)
	}
	if got := xlist(p, f); got != "user.a=kid2,user.b=kid,user.d=par" {
		t.Fatalf("child-wins: %q", got)
	}
}
