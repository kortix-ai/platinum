package metad

import (
	"fmt"
	"sort"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Sibling forks of one parent each create new files; landing them one after
// the other must give the parent all of both, each name with its own inode.

// sibCheck: the parent's tree equals want (files: type, content, nlink,
// xattrs; dirs: type, xattrs); no inode is named under two paths unless
// want says they are hard links (same link group); every inode's nlink is
// its number of names; parent pointers name a live dentry.
func sibCheck(t *testing.T, e *tenv, c *tc, vol string, want map[string]lkEntry, links map[string]string) {
	t.Helper()
	got := map[string]lkEntry{}
	lkTree(t, e, c, root, "", got)
	var bad []string
	for p, w := range want {
		g, ok := got[p]
		if !ok {
			bad = append(bad, "missing "+p)
			continue
		}
		if g.typ != w.typ || g.xattrs != w.xattrs || (w.typ != "d" && (g.hash != w.hash || g.nlink != w.nlink || g.target != w.target)) {
			bad = append(bad, fmt.Sprintf("%s: got %+v want %+v", p, g, w))
		}
	}
	for p := range got {
		if _, ok := want[p]; !ok {
			bad = append(bad, "extra "+p)
		}
	}
	// inode identity: walk the dentries straight from the KV
	dents, _ := ppState(t, e, vol)
	byIno := map[uint64][]string{}
	paths := sibPaths(dents)
	for _, d := range dents {
		byIno[d.ino] = append(byIno[d.ino], paths[[2]uint64{d.p, 0}]+d.name)
	}
	for ino, ns := range byIno {
		sort.Strings(ns)
		if len(ns) > 1 {
			grp := map[string]bool{}
			for _, n := range ns {
				g := links[n]
				if g == "" {
					g = "solo:" + n
				}
				grp[g] = true
			}
			if len(grp) > 1 {
				bad = append(bad, fmt.Sprintf("ino %d named by unrelated %v", ino, ns))
			}
		}
		if in := c.ok(wire2.Req{Op: wire2.OGetattr, Ino: ino}).Inode; in.Type != "d" && int(in.Nlink) != len(ns) {
			bad = append(bad, fmt.Sprintf("ino %d nlink %d, names %v", ino, in.Nlink, ns))
		}
	}
	bad = append(bad, ppCheck(t, e, vol)...)
	if len(bad) > 0 {
		sort.Strings(bad)
		t.Fatalf("%d problems:\n%s", len(bad), strings.Join(bad, "\n"))
	}
}

// sibPaths: dir ino -> "path/" for every live directory dentry.
func sibPaths(dents []ppDent) map[[2]uint64]string {
	par := map[uint64]ppDent{}
	for _, d := range dents {
		if d.typ == "d" {
			par[d.ino] = d
		}
	}
	out := map[[2]uint64]string{{root, 0}: ""}
	var path func(ino uint64, depth int) string
	path = func(ino uint64, depth int) string {
		if ino == root || depth > 64 {
			return ""
		}
		d, ok := par[ino]
		if !ok {
			return fmt.Sprintf("?%d/", ino)
		}
		return path(d.p, depth+1) + d.name + "/"
	}
	for ino := range par {
		out[[2]uint64{ino, 0}] = path(ino, 0)
	}
	return out
}

// sibWork: the changes one sibling makes, all under names unique to tag.
var sibXattrs = true

func sibWork(t *testing.T, e *tenv, k *tc, tag string) {
	t.Helper()
	xset := func(c *tc, ino uint64, n, v string) {
		if sibXattrs {
			c.ok(wire2.Req{Op: wire2.OSetxattr, Ino: ino, Name: n, Data: []byte(v)})
		}
	}
	f := k.ok(create(root, tag+"-small")).Inode.Ino
	pub(k, f, "inline content of "+tag)
	xset(k, f, "user.who", tag)
	data := []byte(strings.Repeat(tag, 1500))
	putChunk(t, e.http, data)
	g := k.ok(create(root, tag+"-big")).Inode.Ino
	k.ok(wire2.Req{Op: wire2.OPublish, Ino: g, Size: int64(len(data)), Chunks: []string{shaHex(data)}})
	d := k.ok(mkdir(root, tag+"-dir")).Inode.Ino
	xset(k, d, "user.dir", tag)
	for i := 0; i < 3; i++ {
		h := k.ok(create(d, fmt.Sprintf("f%d", i))).Inode.Ino
		pub(k, h, fmt.Sprintf("%s file %d", tag, i))
	}
	k.ok(wire2.Req{Op: wire2.OLink, Ino: f, Parent: d, Name: "hl"})
	k.ok(wire2.Req{Op: wire2.OSymlink, Parent: d, Name: "sl", Target: "../" + tag + "-small"})
}

func sibLinks(tags ...string) map[string]string {
	m := map[string]string{}
	for _, tag := range tags {
		m[tag+"-small"] = tag
		m[tag+"-dir/hl"] = tag
	}
	return m
}

func sibBase(t *testing.T, e *tenv, vol string) *tc {
	p := e.dial(vol, "P", false, "")
	a := p.ok(create(root, "base-a")).Inode.Ino
	pub(p, a, "base a")
	d := p.ok(mkdir(root, "base-d")).Inode.Ino
	b := p.ok(create(d, "b")).Inode.Ino
	pub(p, b, "base b")
	xset(p, b, "user.base", "1")
	return p
}

var sibPolicy = ""

func sibLand(t *testing.T, p *tc, child string) *wire2.RespL {
	t.Helper()
	r := p.landOp(child, wire2.LandApply, sibPolicy)
	if r.Errno != 0 {
		t.Fatalf("land %s: %d %s conflicts %+v", child, r.Errno, r.Detail, r.Conflicts)
	}
	return r
}

func treeOf(t *testing.T, e *tenv, c *tc) map[string]lkEntry {
	m := map[string]lkEntry{}
	lkTree(t, e, c, root, "", m)
	return m
}

func union(ms ...map[string]lkEntry) map[string]lkEntry {
	out := map[string]lkEntry{}
	for _, m := range ms {
		for k, v := range m {
			out[k] = v
		}
	}
	return out
}

// sibDiff: what differs between two trees (files: type, content, nlink,
// target, xattrs; dirs: type, xattrs).
func sibDiff(got, want map[string]lkEntry) []string {
	var bad []string
	for p, w := range want {
		g, ok := got[p]
		if !ok {
			bad = append(bad, "missing "+p)
			continue
		}
		if g.typ != w.typ || g.xattrs != w.xattrs || (w.typ != "d" && (g.hash != w.hash || g.nlink != w.nlink || g.target != w.target)) {
			bad = append(bad, fmt.Sprintf("%s: got %+v want %+v", p, g, w))
		}
	}
	for p := range got {
		if _, ok := want[p]; !ok {
			bad = append(bad, "extra "+p)
		}
	}
	sort.Strings(bad)
	return bad
}

// sibModes runs f for forks made the current way and as made before family
// inode allocation (existing volumes: siblings share inode numbers).
func sibModes(t *testing.T, f func(t *testing.T, legacy bool)) {
	for _, legacy := range []bool{false, true} {
		t.Run(fmt.Sprintf("legacy=%v", legacy), func(t *testing.T) {
			testLegacyFork = legacy
			defer func() { testLegacyFork = false }()
			f(t, legacy)
		})
	}
}

// Two siblings forked from the same parent state, each creating new files,
// landed one after the other.
func TestSiblingLandsTwo(t *testing.T) {
	sibModes(t, func(t *testing.T, legacy bool) {
		for _, x := range []bool{true, false} {
			for _, pol := range []string{"", wire2.ConflictChildWins} {
				t.Run(fmt.Sprintf("xattrs=%v/policy=%q", x, pol), func(t *testing.T) {
					sibXattrs, sibPolicy = x, pol
					defer func() { sibXattrs, sibPolicy = true, "" }()
					sibTwo(t, legacy)
				})
			}
		}
	})
}

func sibTwo(t *testing.T, legacy bool) {
	e := newEnv(t, nil)
	p := sibBase(t, e, "sp")
	base := treeOf(t, e, p)
	p.fork("sa", "")
	p.fork("sb", "")
	a, b := e.dial("sa", "A", false, ""), e.dial("sb", "B", false, "")
	sibWork(t, e, a, "A")
	sibWork(t, e, b, "B")
	ta, tb := treeOf(t, e, a), treeOf(t, e, b)
	want := union(ta, tb)
	sa := sibLand(t, p, "sa").Stamp
	sibCheck(t, e, p, "sp", ta, sibLinks("A"))
	sb := sibLand(t, p, "sb").Stamp
	sibCheck(t, e, p, "sp", want, sibLinks("A", "B"))
	// a fork's file keeps its inode number through land (a pre-family
	// fork's created files are renumbered)
	for _, n := range []string{"A-small", "B-small", "A-dir", "B-big"} {
		c := a
		if n[0] == 'B' {
			c = b
		}
		ci, pi := c.look(root, n).Ino, p.look(root, n).Ino
		if (ci == pi) == legacy {
			t.Fatalf("%s: ino %d in the fork, %d in the parent (legacy %v)", n, ci, pi, legacy)
		}
	}
	// time travel on the parent: before, between and after the two lands
	for _, x := range []struct {
		at   string
		want map[string]lkEntry
	}{{sa, ta}, {sb, want}} {
		got := treeOf(t, e, e.dialAt("sp", x.at, ""))
		if bad := sibDiff(got, x.want); len(bad) > 0 {
			t.Fatalf("parent at %s: %s", x.at, strings.Join(bad, "\n"))
		}
	}
	_ = base
	// the parent keeps working: new files get numbers no fork used
	f := p.ok(create(root, "after")).Inode.Ino
	for _, c := range []*tc{a, b} {
		if c.do(wire2.Req{Op: wire2.OGetattr, Ino: f}).Errno == 0 {
			t.Fatalf("new parent ino %d exists in a fork", f)
		}
	}
}

// N siblings, one forked after another landed, landed in a shuffled order.
func TestSiblingLandsMany(t *testing.T) {
	sibModes(t, func(t *testing.T, legacy bool) {
		e := newEnv(t, nil)
		p := sibBase(t, e, "mp")
		names := []string{"m0", "m1", "m2", "m3"}
		cs := map[string]*tc{}
		for _, n := range names[:3] {
			p.fork(n, "")
			cs[n] = e.dial(n, strings.ToUpper(n), false, "")
			sibWork(t, e, cs[n], strings.ToUpper(n))
		}
		want := treeOf(t, e, p)
		land := func(n string) {
			want = union(want, treeOf(t, e, cs[n]))
			sibLand(t, p, n)
			var tags []string
			for k := range cs {
				if _, landed := want[strings.ToUpper(k)+"-small"]; landed {
					tags = append(tags, strings.ToUpper(k))
				}
			}
			sibCheck(t, e, p, "mp", want, sibLinks(tags...))
		}
		land("m1")
		// forked after a sibling landed: sees it, adds its own
		p.fork("m3", "")
		cs["m3"] = e.dial("m3", "M3", false, "")
		sibWork(t, e, cs["m3"], "M3")
		land("m2")
		land("m3")
		land("m0")
	})
}

// Forks of a fork: siblings at the second level land into their parent,
// which lands with its own sibling into the root.
func TestSiblingLandsForkOfFork(t *testing.T) {
	sibModes(t, func(t *testing.T, legacy bool) {
		e := newEnv(t, nil)
		p := sibBase(t, e, "fp")
		p.fork("fa", "")
		p.fork("fb", "")
		a, b := e.dial("fa", "A", false, ""), e.dial("fb", "B", false, "")
		sibWork(t, e, a, "A")
		a.fork("fa1", "")
		a.fork("fa2", "")
		a1, a2 := e.dial("fa1", "A1", false, ""), e.dial("fa2", "A2", false, "")
		sibWork(t, e, a1, "A1")
		sibWork(t, e, a2, "A2")
		sibWork(t, e, b, "B")
		wa := union(treeOf(t, e, a), treeOf(t, e, a1), treeOf(t, e, a2))
		sibLand(t, a, "fa2")
		sibLand(t, a, "fa1")
		sibCheck(t, e, a, "fa", wa, sibLinks("A", "A1", "A2"))
		want := union(wa, treeOf(t, e, b))
		sibLand(t, p, "fb")
		sibLand(t, p, "fa")
		sibCheck(t, e, p, "fp", want, sibLinks("A", "A1", "A2", "B"))
	})
}

// A fork landed, worked on and landed again, with a sibling landing in
// between: the second land updates what the first one landed (no copies).
func TestSiblingReland(t *testing.T) {
	sibModes(t, func(t *testing.T, legacy bool) {
		e := newEnv(t, nil)
		p := sibBase(t, e, "rp")
		p.fork("ra", "")
		p.fork("rb", "")
		a, b := e.dial("ra", "A", false, ""), e.dial("rb", "B", false, "")
		sibWork(t, e, a, "A")
		sibWork(t, e, b, "B")
		sibLand(t, p, "ra")
		sibLand(t, p, "rb")
		pub(a, a.look(root, "A-small").Ino, "edited after the first land")
		a.ok(wire2.Req{Op: wire2.OUnlink, Parent: a.look(root, "A-dir").Ino, Name: "f1"})
		sibWork(t, e, a, "A2")
		sibLand(t, p, "ra")
		sibCheck(t, e, p, "rp", union(treeOf(t, e, a), treeOf(t, e, b)), sibLinks("A", "A2", "B"))
	})
}

// Two siblings change the same existing file: the second land must see the
// first one's change as the parent's (a conflict), not overwrite it.
func TestSiblingLandsSameFile(t *testing.T) {
	e := newEnv(t, nil)
	p := sibBase(t, e, "qp")
	f := p.look(root, "base-a").Ino
	p.fork("qa", "")
	p.fork("qb", "")
	a, b := e.dial("qa", "A", false, ""), e.dial("qb", "B", false, "")
	pub(a, f, "from A")
	pub(b, f, "from B")
	a.ok(create(root, "same-name"))
	b.ok(create(root, "same-name"))
	sibLand(t, p, "qa")
	r := p.landOp("qb", wire2.LandApply, "")
	if r.Errno != wire2.ESTALE || kinds(r.Conflicts) != "dentry,inode" {
		t.Fatalf("second land: errno %d conflicts %+v; parent base-a now %q", r.Errno, r.Conflicts, p.look(root, "base-a").Inline)
	}
	if got := string(p.look(root, "base-a").Inline); got != "from A" {
		t.Fatalf("base-a %q", got)
	}
}
