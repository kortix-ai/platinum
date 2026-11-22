package metad

import (
	"crypto/sha256"
	"fmt"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/clist"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func fakeSha(i int, salt string) string {
	h := sha256.Sum256([]byte(fmt.Sprintf("%s/%d", salt, i)))
	return fmt.Sprintf("%x", h)
}

func fakeList(n int, salt string) []string {
	l := make([]string, n)
	for i := range l {
		l[i] = fakeSha(i, salt)
	}
	return l
}

func (c *tc) allChunks(ino, ver uint64, n int) []string {
	c.t.Helper()
	var out []string
	for len(out) < n {
		r := c.ok(wire2.Req{Op: wire2.OGetChunks, Ino: ino, Ver: ver, From: len(out), Limit: 10000})
		if len(r.Chunks) == 0 {
			c.t.Fatalf("short list %d/%d", len(out), n)
		}
		out = append(out, r.Chunks...)
	}
	return out
}

func sameList(t *testing.T, got, want []string) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("list len %d, want %d", len(got), len(want))
	}
	for i := range got {
		if got[i] != want[i] {
			t.Fatalf("entry %d: %.12s, want %.12s", i, got[i], want[i])
		}
	}
}

func lbRows(t *testing.T, e *tenv) int64 {
	t.Helper()
	m, err := KVBytes(e.kv, "sfstest", "v")
	if err != nil {
		t.Fatal(err)
	}
	return m["lb*"][0]
}

// A file past the old 50,000-chunk cap publishes, a 1-chunk patch writes one
// leaf and the root, and every version keeps reading its own list.
func TestChunkListPatchBigFile(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("v", "A", false, "")
	f := c.ok(create(root, "big")).Inode.Ino
	n := 60000
	l := fakeList(n, "v1")
	p1 := c.ok(wire2.Req{Op: wire2.OPublish, Ino: f, Size: int64(n) * wire2.ChunkSize, Chunks: l}).Inode
	if p1.LR == "" || p1.NChunks != n {
		t.Fatalf("p1 %+v", p1)
	}
	if lb := lbRows(t, e); lb != int64((n+clist.Fanout-1)/clist.Fanout+1) {
		t.Fatalf("list blocks %d", lb)
	}
	before := lbRows(t, e)
	s := fakeSha(1, "edit")
	p2 := c.ok(wire2.Req{Op: wire2.OPublish, Ino: f, Size: int64(n) * wire2.ChunkSize, BaseRoot: p1.LR,
		Patch: []wire2.PatchEnt{{I: 31000, S: s}}}).Inode
	if got := lbRows(t, e) - before; got != 2 {
		t.Fatalf("1-chunk patch wrote %d list blocks, want 2", got)
	}
	want := append([]string(nil), l...)
	want[31000] = s
	sameList(t, c.allChunks(f, 0, n), want)
	sameList(t, c.allChunks(f, p1.Ver, n), l)
	// the list root is a function of the list: a copy shares every block
	g := c.ok(create(root, "copy")).Inode.Ino
	before = lbRows(t, e)
	pg := c.ok(wire2.Req{Op: wire2.OPublish, Ino: g, Size: int64(n) * wire2.ChunkSize, Chunks: want}).Inode
	if pg.LR != p2.LR || lbRows(t, e) != before {
		t.Fatalf("identical copy: root %v, new blocks %d", pg.LR == p2.LR, lbRows(t, e)-before)
	}
	// grow by truncate to 200 GiB (holes), then shrink into a chunk
	big := int64(200<<30) + 5
	tr := c.ok(wire2.Req{Op: wire2.OSetattr, Ino: f, Set: wire2.SetSize, Size: big}).Inode
	if tr.NChunks != nchunks(big) {
		t.Fatalf("grow %+v", tr)
	}
	tail := c.ok(wire2.Req{Op: wire2.OGetChunks, Ino: f, From: n - 1, Limit: 3}).Chunks
	if tail[0] != want[n-1] || tail[1] != "" || tail[2] != "" {
		t.Fatalf("grown tail %v", tail)
	}
	// a patch at the far end of a 200 GiB file
	last := tr.NChunks - 1
	p3 := c.ok(wire2.Req{Op: wire2.OPublish, Ino: f, Size: big, BaseRoot: tr.LR, Patch: []wire2.PatchEnt{{I: last, S: s}}}).Inode
	if got := c.ok(wire2.Req{Op: wire2.OGetChunks, Ino: f, From: last, Limit: 1}).Chunks; got[0] != s || p3.NChunks != tr.NChunks {
		t.Fatalf("far patch %v", got)
	}
	// bad patches do nothing
	c.errno(wire2.Req{Op: wire2.OPublish, Ino: f, Size: big, BaseRoot: p3.LR, Patch: []wire2.PatchEnt{{I: last + 1, S: s}}}, wire2.EINVAL)
	c.errno(wire2.Req{Op: wire2.OPublish, Ino: f, Size: big, BaseRoot: p3.LR, Patch: []wire2.PatchEnt{{I: 0, S: "zz"}}}, wire2.EINVAL)
}

// Two writers patch one file from the same base: the second gets ESTALE
// with the current inode, re-applies onto its root, and both edits stay.
func TestChunkListConcurrentPatch(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("v", "A", false, "")
	b := e.dial("v", "B", false, "")
	f := a.ok(create(root, "f")).Inode.Ino
	n := 3000
	l := fakeList(n, "base")
	p0 := a.ok(wire2.Req{Op: wire2.OPublish, Ino: f, Size: int64(n) * wire2.ChunkSize, Chunks: l}).Inode
	sa, sb := fakeSha(1, "A"), fakeSha(1, "B")
	a.ok(wire2.Req{Op: wire2.OPublish, Ino: f, Size: p0.Size, BaseRoot: p0.LR, Patch: []wire2.PatchEnt{{I: 10, S: sa}}})
	r := b.do(wire2.Req{Op: wire2.OPublish, Ino: f, Size: p0.Size, BaseRoot: p0.LR, Patch: []wire2.PatchEnt{{I: 2500, S: sb}}})
	if r.Errno != wire2.ESTALE || r.Inode == nil || r.Inode.LR == "" || r.Inode.LR == p0.LR {
		t.Fatalf("stale patch: %d %s %+v", r.Errno, r.Detail, r.Inode)
	}
	if cur := b.ok(wire2.Req{Op: wire2.OGetattr, Ino: f}).Inode; cur.Ver != p0.Ver+1 {
		t.Fatalf("stale patch changed the file: ver %d", cur.Ver)
	}
	b.ok(wire2.Req{Op: wire2.OPublish, Ino: f, Size: p0.Size, BaseRoot: r.Inode.LR, Patch: []wire2.PatchEnt{{I: 2500, S: sb}}})
	want := append([]string(nil), l...)
	want[10], want[2500] = sa, sb
	sameList(t, a.allChunks(f, 0, n), want)
}

// A version stored as per-chunk rows (before list trees) is read as before
// and patched by its computed root; the result is a tree.
func TestChunkListLegacyRowsBase(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("v", "A", false, "")
	f := c.ok(create(root, "old")).Inode.Ino
	n := 2500
	l := fakeList(n, "legacy")
	v := e.s.vols["v"]
	if _, _, _, err := e.kv.Update(func(tx Tx) (any, error) {
		x := &txc{v: v, k: v.k, tx: tx, req: &wire2.Req{}, ls: []layer{{k: v.k}}}
		in := x.inode(f)
		x.putHist(in)
		in.Ver++
		in.Size, in.NChunks, in.LR, in.C1 = int64(n)*wire2.ChunkSize, n, "", ""
		tx.Set(v.k.cver(f, in.Ver), []byte{1})
		for i, s := range l {
			x.setChunk(f, in.Ver, i, s)
		}
		x.putInode(in)
		return nil, nil
	}); err != nil {
		t.Fatal(err)
	}
	sameList(t, c.allChunks(f, 0, n), l)
	hs, _ := parseList(l)
	s := fakeSha(7, "x")
	in := c.ok(wire2.Req{Op: wire2.OPublish, Ino: f, Size: int64(n) * wire2.ChunkSize, BaseRoot: clist.Root(hs).String(),
		Patch: []wire2.PatchEnt{{I: 5, S: s}}}).Inode
	if in.LR == "" {
		t.Fatal("patched legacy version is not a tree")
	}
	want := append([]string(nil), l...)
	want[5] = s
	sameList(t, c.allChunks(f, 0, n), want)
	sameList(t, c.allChunks(f, in.Ver-1, n), l)
}

// Forks read the parent's tree through their fork point, patch on their
// own, and a land carries the child's version by its root (no copy).
func TestChunkListForkAndLand(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("v", "P", false, "")
	f := p.ok(create(root, "f")).Inode.Ino
	n := 4096
	l := fakeList(n, "fork")
	p0 := p.ok(wire2.Req{Op: wire2.OPublish, Ino: f, Size: int64(n) * wire2.ChunkSize, Chunks: l}).Inode
	p.fork("kid", "")
	k := e.dial("kid", "K", false, "")
	sameList(t, k.allChunks(f, 0, n), l)
	before := lbRows(t, e)
	s := fakeSha(3, "kid")
	k0 := k.ok(wire2.Req{Op: wire2.OPublish, Ino: f, Size: p0.Size, BaseRoot: p0.LR, Patch: []wire2.PatchEnt{{I: 4000, S: s}}}).Inode
	if got := lbRows(t, e) - before; got != 2 {
		t.Fatalf("child patch wrote %d blocks", got)
	}
	sameList(t, p.allChunks(f, 0, n), l)
	ap := p.landOp("kid", wire2.LandApply, "")
	if ap.Errno != 0 {
		t.Fatalf("land %d %s", ap.Errno, ap.Detail)
	}
	in := p.ok(wire2.Req{Op: wire2.OGetattr, Ino: f}).Inode
	if in.LR != k0.LR {
		t.Fatalf("landed root %.12s, child %.12s", in.LR, k0.LR)
	}
	want := append([]string(nil), l...)
	want[4000] = s
	sameList(t, p.allChunks(f, 0, n), want)
}

// Files of at most one chunk keep their old shape: no list blocks.
func TestChunkListSmallFilesUnchanged(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("v", "A", false, "")
	for i := 0; i < 20; i++ {
		f := c.ok(create(root, fmt.Sprintf("s%d", i))).Inode.Ino
		pub(c, f, fmt.Sprintf("small %d", i))
		in := c.ok(wire2.Req{Op: wire2.OPublish, Ino: f, Size: 500000, Chunks: []string{fakeSha(i, "one")}}).Inode
		if in.C1 == "" || in.LR != "" {
			t.Fatalf("one-chunk version %+v", in)
		}
	}
	if lb := lbRows(t, e); lb != 0 {
		t.Fatalf("small files wrote %d list blocks", lb)
	}
}
