package metad

import (
	"bytes"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Grants against applied growth: a client's published growth stops counting
// as its outstanding grant, so another client can have the room it left
// (any store: mem, and SFS_PG for the delta-row adds).
func TestQuotaGrantsAndApplied(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("qv", "A", false, "")
	b := e.dial("qv", "B", false, "")
	const mib = 1 << 20
	if err := SetQuota(e.kv, e.prefix, "qv", 8*mib); err != nil {
		t.Fatal(err)
	}
	grant := func(c *tc, used, want int64) *wire2.Quota {
		t.Helper()
		r := c.ok(wire2.Req{Op: wire2.OQuota, QUsed: used, QWant: want})
		if r.Quota == nil {
			t.Fatalf("no quota in %+v", r)
		}
		return r.Quota
	}
	if q := grant(a, 0, 6*mib); q.Max != 8*mib || q.Grant != 6*mib {
		t.Fatalf("a's first grant %+v", q)
	}
	// b gets what a does not hold
	if q := grant(b, 0, 6*mib); q.Grant != 2*mib {
		t.Fatalf("b's grant %+v, want 2 MiB", q)
	}
	// a publishes 5 MiB (its consumed growth), then gives the rest back
	in := a.ok(create(root, "f")).Inode
	chunk := bytes.Repeat([]byte("x"), wire2.ChunkSize)
	putChunk(t, e.http, chunk)
	sh := shaHex(chunk)
	a.ok(wire2.Req{Op: wire2.OPublish, Ino: in.Ino, Size: 5 * mib, Chunks: []string{sh, sh, sh, sh, sh}})
	if q := grant(a, 5*mib, 0); q.Used != 5*mib || q.Grant != 5*mib {
		t.Fatalf("a's release %+v", q)
	}
	// 8 - 5 used - 0 outstanding (a's growth is applied)
	if q := grant(b, 0, 6*mib); q.Grant != 3*mib {
		t.Fatalf("b's grant after a's publish %+v, want 3 MiB", q)
	}
	st := a.ok(wire2.Req{Op: wire2.OStatfs}).Statfs
	if st.Max != 8*mib || st.Bytes != 5*mib {
		t.Fatalf("statfs %+v", st)
	}
	u, err := e.s.Usage("qv", true)
	if err != nil || u.Bytes != 5*mib || u.Files != 1 || u.Max == nil || *u.Max != 8*mib || !u.StoredExact || u.Stored != 1*mib {
		t.Fatalf("usage %+v %v (5 identical MiB store one chunk)", u, err)
	}
	// no quota: grants answer none
	SetQuota(e.kv, e.prefix, "qv", -1)
	if q := grant(a, 5*mib, mib); q.Max != 0 {
		t.Fatalf("after clearing %+v", q)
	}
}

// Extended attributes are bytes a volume holds in the store: they count in
// its bytes (statfs, usage, the byte quota, the metered stored bytes) like
// file contents. Before, a guest could keep setting 64 KiB lists on as many
// inodes as it liked: never counted, never refused, never billed.
func TestXattrBytesCountTowardQuota(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("xq", "A", false, "")
	f := a.ok(create(root, "f")).Inode.Ino
	g := a.ok(create(root, "g")).Inode.Ino
	set := func(ino uint64, name string, size int) *wire2.Resp {
		return a.do(wire2.Req{Op: wire2.OSetxattr, Ino: ino, Name: name, Data: bytes.Repeat([]byte("v"), size)})
	}
	used := func() int64 { return a.ok(wire2.Req{Op: wire2.OStatfs}).Statfs.Bytes }
	want := func(n int64) {
		t.Helper()
		if u := used(); u != n {
			t.Fatalf("volume bytes %d, want %d", u, n)
		}
	}
	// counted with no quota set, by the change in the inode's list
	if r := set(f, "user.a", 1000); r.Errno != 0 {
		t.Fatalf("set: errno %d %s", r.Errno, r.Detail)
	}
	want(6 + 1000)
	set(f, "user.a", 10) // replaced by a smaller value
	want(6 + 10)
	set(f, "user.bb", 100)
	want(6 + 10 + 7 + 100)
	a.ok(wire2.Req{Op: wire2.ORemovexattr, Ino: f, Name: "user.a"})
	want(7 + 100)
	u, err := e.s.Usage("xq", true)
	if err != nil || u.Bytes != 107 || !u.StoredExact || u.Stored != 107 {
		t.Fatalf("usage %+v %v: want bytes and stored 107", u, err)
	}
	// a byte quota refuses the set that would pass it, and nothing changes
	if err := SetQuota(e.kv, e.prefix, "xq", 4096); err != nil {
		t.Fatal(err)
	}
	if q := a.ok(wire2.Req{Op: wire2.OQuota}).Quota; q == nil || q.Max != 4096 {
		t.Fatalf("quota %+v", q)
	}
	if r := set(g, "user.c", 3000); r.Errno != 0 {
		t.Fatalf("set under the quota: errno %d %s", r.Errno, r.Detail)
	}
	want(107 + 6 + 3000)
	if r := set(g, "user.d", 1000); r.Errno != wire2.ENOSPC {
		t.Fatalf("set past the quota: errno %d (%s), want ENOSPC", r.Errno, r.Detail)
	}
	if xs := a.ok(wire2.Req{Op: wire2.OGetxattrs, Ino: g}).Xattrs; len(xs) != 1 {
		t.Fatalf("refused set left %d xattrs", len(xs))
	}
	want(107 + 3006)
	if r := set(g, "user.c", 2000); r.Errno != 0 { // smaller: no growth, never refused
		t.Fatalf("shrinking set at the quota: errno %d %s", r.Errno, r.Detail)
	}
	want(107 + 2006)
	// reaping an inode takes its list off: shared mode and in a lease batch
	a.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "f"})
	want(2006)
	d := a.ok(mkdir(root, "d")).Inode.Ino
	h := a.ok(create(d, "h")).Inode.Ino
	if r := set(h, "user.h", 500); r.Errno != 0 {
		t.Fatalf("set: errno %d %s", r.Errno, r.Detail)
	}
	want(2006 + 506)
	gen := a.mustLease(d)
	if r := a.batch(d, gen, wire2.Req{Op: wire2.OUnlink, Parent: d, Name: "h", ID: 1}); r.Errno != 0 {
		t.Fatalf("batch unlink: errno %d %s", r.Errno, r.Detail)
	}
	want(2006)
	a.unlease(d, gen)
	a.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "g"})
	want(0)
	if u, err := e.s.Usage("xq", true); err != nil || u.Bytes != 0 {
		t.Fatalf("usage after every xattr went: %+v %v", u, err)
	}
}
