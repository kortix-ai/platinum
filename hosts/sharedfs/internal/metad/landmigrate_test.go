package metad

import (
	"fmt"
	"sort"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A fork made before family inode allocation that ALREADY landed before
// renumbering existed (its created inodes went into the parent under the
// fork's own numbers) lands again with renumbering on. The parent must end
// as it does for a fork made the current way through the same history: no
// second copy of a file under a fresh number, no inode left behind without a
// name, the parent's own edit after the first land still reachable (as a
// conflict the policy decides, never hidden in an orphan), the fork's
// delete of a file it had landed applied.
func TestPreFixLandedForkLandsAgain(t *testing.T) {
	for _, pol := range []string{wire2.ConflictChildWins, wire2.ConflictParentWins} {
		t.Run("policy="+pol, func(t *testing.T) {
			want := migrateScenario(t, false, pol)
			got := migrateScenario(t, true, pol)
			if bad := sibDiff(got, want); len(bad) > 0 {
				t.Fatalf("pre-fix landed fork, landed again, differs from a current fork:\n%s", strings.Join(bad, "\n"))
			}
		})
	}
}

// migrateScenario: fork, work, land, parent edit, more fork work, land again.
// legacy: the fork predates family allocation and its first land ran
// without renumbering (the old build). Returns the parent's tree.
func migrateScenario(t *testing.T, legacy bool, pol string) map[string]lkEntry {
	t.Helper()
	testLegacyFork = legacy
	defer func() { testLegacyFork = false }()
	e := newEnv(t, nil)
	p := sibBase(t, e, "mp")
	p.fork("mc", "")
	c := e.dial("mc", "C", false, "")
	f := c.ok(create(root, "f")).Inode.Ino
	pub(c, f, "child one")
	d := c.ok(mkdir(root, "d")).Inode.Ino
	g := c.ok(create(d, "g")).Inode.Ino
	pub(c, g, "child g")
	gone := c.ok(create(d, "gone")).Inode.Ino
	pub(c, gone, "to be removed")
	sub := c.ok(mkdir(d, "sub")).Inode.Ino
	h := c.ok(create(sub, "h")).Inode.Ino
	pub(c, h, "child h")

	testNoRemap = legacy // the first land as the old build ran it
	r := p.landOp("mc", wire2.LandApply, pol)
	testNoRemap = false
	if r.Errno != 0 {
		t.Fatalf("first land: %d %s", r.Errno, r.Detail)
	}
	if legacy && p.look(root, "f").Ino != f {
		t.Fatalf("old-build land renumbered")
	}
	// the parent edits a file the fork had landed; the fork keeps working
	pg := p.look(p.look(root, "d").Ino, "g").Ino
	pub(p, pg, "parent edit of g")
	pub(c, f, "child two")
	c.ok(wire2.Req{Op: wire2.OUnlink, Parent: d, Name: "gone"})
	nw := c.ok(create(sub, "new")).Inode.Ino
	pub(c, nw, "child new")
	pub(c, g, "child g again")

	r = p.landOp("mc", wire2.LandApply, pol)
	if r.Errno != 0 {
		t.Fatalf("second land: %d %s conflicts %+v", r.Errno, r.Detail, r.Conflicts)
	}
	t.Logf("legacy=%v policy=%s: second land conflicts %v", legacy, pol, kinds(r.Conflicts))
	if bad := ppCheck(t, e, "mp"); len(bad) > 0 {
		t.Fatalf("legacy=%v: parent pointers: %v", legacy, bad)
	}
	if orph := liveOrphans(t, e, "mp"); len(orph) > 0 {
		t.Fatalf("legacy=%v: inodes in the parent with no name: %v", legacy, orph)
	}
	return treeOf(t, e, p)
}

// liveOrphans: live inode rows of vol (own rows) that no live dentry names.
func liveOrphans(t *testing.T, e *tenv, vol string) []string {
	t.Helper()
	dents, _ := ppState(t, e, vol)
	named := map[uint64]bool{root: true}
	for _, d := range dents {
		named[d.ino] = true
	}
	v, _, err := e.s.volume(vol, false)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	_, err = v.srv.kv.Read(func(tx Tx) (any, error) {
		pre := cat(v.k.p, pack("i"))
		b, en := prefixRange(pre)
		for _, kv := range mustRange(tx.GetRange(b, en, 0)) {
			ino, _, err := decodeInt(kv.Key[len(pre):])
			if err != nil || isTomb(kv.Value) || named[ino] {
				continue
			}
			in, _ := decInode(kv.Value)
			desc := fmt.Sprintf("ino %d", ino)
			if in != nil {
				desc += fmt.Sprintf(" (%s, %d bytes %q)", in.Type, in.Size, in.Inline)
			}
			out = append(out, desc)
		}
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(out)
	return out
}

// Siblings made before family allocation share inode numbers. One landed
// with the old build (its numbers went into the parent as they were); the
// other lands now: none of the parent's inodes from the first is taken as
// the second's own (the second's files get fresh numbers), and the parent
// holds both trees with no orphan.
func TestPreFixLandedSiblingNotTaken(t *testing.T) {
	testLegacyFork = true
	defer func() { testLegacyFork = false }()
	e := newEnv(t, nil)
	p := sibBase(t, e, "sp")
	p.fork("sa", "")
	p.fork("sb", "")
	a, b := e.dial("sa", "A", false, ""), e.dial("sb", "B", false, "")
	sibWork(t, e, a, "A")
	sibWork(t, e, b, "B")
	if a.look(root, "A-small").Ino != b.look(root, "B-small").Ino {
		t.Fatalf("legacy siblings should share numbers")
	}
	ta, tb := treeOf(t, e, a), treeOf(t, e, b)
	testNoRemap = true
	sibLand(t, p, "sa")
	testNoRemap = false
	before := landMigrated.Load()
	sibLand(t, p, "sb")
	if n := landMigrated.Load() - before; n != 0 {
		t.Fatalf("%d of the sibling's inodes taken as the lander's own", n)
	}
	sibCheck(t, e, p, "sp", union(ta, tb), sibLinks("A", "B"))
	if orph := liveOrphans(t, e, "sp"); len(orph) > 0 {
		t.Fatalf("orphans: %v", orph)
	}
}

// lmapRows: the parent's inode map rows for child.
func lmapRows(t *testing.T, e *tenv, parent, child string) map[uint64]uint64 {
	t.Helper()
	v, _, err := e.s.volume(parent, false)
	if err != nil {
		t.Fatal(err)
	}
	out := map[uint64]uint64{}
	pre := v.k.lmapPre(child)
	b, en := prefixRange(pre)
	if _, err := e.kv.Read(func(tx Tx) (any, error) {
		for _, kv := range mustRange(tx.GetRange(b, en, 0)) {
			if ino, _, err := decodeInt(kv.Key[len(pre):]); err == nil {
				out[ino] = uint64(leInt(kv.Value))
			}
		}
		return nil, nil
	}); err != nil {
		t.Fatal(err)
	}
	return out
}

// The inode map of a pre-family fork shrinks as its files go: a row is
// dropped at the first land after the file is deleted in the fork AND its
// renumbered copy is gone from the parent (an open handle on either side
// keeps it); the rows of a fork that no longer exists are removed by GC
// (the fork deleted, or its name re-used by a fork made the current way).
// Lands before and after keep the parent's tree right.
func TestLandMapCleanup(t *testing.T) {
	testLegacyFork = true
	defer func() { testLegacyFork = false }()
	e := newEnv(t, nil)
	p := sibBase(t, e, "lp")
	p.fork("lc", "")
	c := e.dial("lc", "C", false, "")
	var fs []uint64
	for i := 0; i < 4; i++ {
		f := c.ok(create(root, fmt.Sprintf("f%d", i))).Inode.Ino
		pub(c, f, fmt.Sprintf("file %d", i))
		fs = append(fs, f)
	}
	sibLand(t, p, "lc")
	m := lmapRows(t, e, "lp", "lc")
	if len(m) != 4 {
		t.Fatalf("map rows %v, want 4", m)
	}
	// f0 deleted in the fork; f1 deleted in the fork, but the parent keeps
	// its copy live under another name (as an open handle keeps a removed
	// file live, in the client's trash); f2 removed from its name in the
	// fork but still live there under another
	c.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "f0"})
	p1 := p.look(root, "f1").Ino
	p.ok(wire2.Req{Op: wire2.OLink, Ino: p1, Parent: root, Name: "kept"})
	c.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "f1"})
	c.ok(wire2.Req{Op: wire2.OLink, Ino: fs[2], Parent: root, Name: "f2b"})
	c.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "f2"})
	sibPolicy = wire2.ConflictParentWins // f1: the parent's link wins over the fork's delete
	defer func() { sibPolicy = "" }()
	sibLand(t, p, "lc") // applies the deletes; f0's copy is gone only now
	sibLand(t, p, "lc") // f0: deleted on both sides -> its row goes
	m = lmapRows(t, e, "lp", "lc")
	if _, ok := m[fs[0]]; ok || len(m) != 3 {
		t.Fatalf("after the deletes landed: rows %v (want f1, f2, f3: f0 dropped)", m)
	}
	for _, n := range []string{"f0", "f2"} {
		if p.look(root, n) != nil {
			t.Fatalf("%s still in the parent", n)
		}
	}
	if k, f2b := p.look(root, "kept"), p.look(root, "f2b"); k == nil || k.Ino != p1 || f2b == nil || f2b.Ino != m[fs[2]] {
		t.Fatalf("kept %+v f2b %+v map %v", k, f2b, m)
	}
	if in := p.look(root, "f3"); in == nil || in.Ino != m[fs[3]] {
		t.Fatalf("f3: %+v, map %v", in, m)
	}
	// a land after the trim changes nothing
	r := sibLand(t, p, "lc")
	t.Logf("land after trim: %+v", r.Land)
	if p.look(root, "f3") == nil || len(liveOrphans(t, e, "lp")) != 0 {
		t.Fatalf("parent changed after the trim: orphans %v", liveOrphans(t, e, "lp"))
	}
	// GC keeps the rows of a live pre-family fork
	cut, _ := StampAtAge(e.kv, 0)
	if st, err := GC(e.kv, e.prefix, "lp", cut, false); err != nil || st.LandMapsSwept != 0 {
		t.Fatalf("GC with the fork alive: %+v %v", st, err)
	}
	if len(lmapRows(t, e, "lp", "lc")) != 3 {
		t.Fatalf("GC dropped a live fork's rows")
	}
	// the fork deleted and its name re-used by a fork made the current way
	// (which never reads the map; the old rows are not its own): GC removes
	// them. A deleted fork whose name is free: likewise.
	if err := Wipe(e.kv, e.prefix, "lc"); err != nil {
		t.Fatal(err)
	}
	e.s.mu.Lock()
	delete(e.s.vols, "lc")
	e.s.mu.Unlock()
	testLegacyFork = false
	p.fork("lc", "")
	pv, _, _ := e.s.volume("lp", false)
	if _, _, _, err := e.kv.Update(func(tx Tx) (any, error) {
		tx.Set(pv.k.lmap("ghost", 99), leBytes(98)) // rows of a fork deleted by an older build
		return nil, nil
	}); err != nil {
		t.Fatal(err)
	}
	if st, err := GC(e.kv, e.prefix, "lp", cut, false); err != nil || st.LandMapsSwept != 2 {
		t.Fatalf("GC after the fork was deleted: %+v %v", st, err)
	}
	if n, g := len(lmapRows(t, e, "lp", "lc")), len(lmapRows(t, e, "lp", "ghost")); n+g != 0 {
		t.Fatalf("rows left: %d of lc, %d of ghost", n, g)
	}
	if p.look(root, "f3") == nil {
		t.Fatalf("parent lost f3")
	}
}
