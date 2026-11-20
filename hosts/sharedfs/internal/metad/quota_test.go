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
	if err != nil || u.Bytes != 5*mib || u.Files != 1 || u.Max != 8*mib || !u.StoredExact || u.Stored != 1*mib {
		t.Fatalf("usage %+v %v (5 identical MiB store one chunk)", u, err)
	}
	// no quota: grants answer none
	SetQuota(e.kv, e.prefix, "qv", 0)
	if q := grant(a, 5*mib, mib); q.Max != 0 {
		t.Fatalf("after clearing %+v", q)
	}
}
