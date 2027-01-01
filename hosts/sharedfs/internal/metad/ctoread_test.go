package metad

import (
	"bytes"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// An open's check of a small file five dirs deep, with a lease held
// elsewhere in the volume (so the lease walk runs): with the client's hints
// it answers the same record and bytes, and on Postgres it takes one read
// round trip instead of one per level.
func TestCTOCheckHints(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("v", "c1", false, "")
	h := e.dial("v", "holder", false, "")
	h.mustLease(h.mkdir(wire2.RootIno, "other"))
	anc := []uint64{wire2.RootIno}
	d := uint64(wire2.RootIno)
	for _, n := range []string{"data", "sets", "train", "d000", "d001"} {
		d = c.mkdir(d, n)
		anc = append([]uint64{d}, anc...)
	}
	body := bytes.Repeat([]byte("x"), 4000)
	ino := c.ok(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "f", Mode: 0o644, NewIno: 0, Size: int64(len(body)), Data: body}).Inode.Ino
	plain := c.ok(wire2.Req{Op: wire2.OGetattr, Ino: ino, CTO: true}).Inode
	if plain.C1 == "" || !bytes.Equal(plain.Inline, body) {
		t.Fatalf("the check's answer: c1 %q, %d bytes; want a small chunk and its bytes", plain.C1, len(plain.Inline))
	}
	hinted := c.ok(wire2.Req{Op: wire2.OGetattr, Ino: ino, CTO: true, Anc: anc, HC1: plain.C1}).Inode
	if hinted.Ver != plain.Ver || hinted.C1 != plain.C1 || !bytes.Equal(hinted.Inline, body) {
		t.Fatalf("hinted answer %+v differs from %+v", hinted, plain)
	}
	if _, ok := e.kv.(*pgKV); !ok {
		return
	}
	trips := func(req wire2.Req) (int64, time.Duration) {
		const n = 200
		r0 := pgTrips.read.Load()
		t0 := time.Now()
		for i := 0; i < n; i++ {
			c.ok(req)
		}
		return (pgTrips.read.Load() - r0) / n, time.Since(t0) / n
	}
	np, tp := trips(wire2.Req{Op: wire2.OGetattr, Ino: ino, CTO: true})
	nh, th := trips(wire2.Req{Op: wire2.OGetattr, Ino: ino, CTO: true, Anc: anc, HC1: plain.C1})
	t.Logf("open's check, 5 dirs deep: %d read round trips, %v each without hints; %d, %v with", np, tp, nh, th)
	if nh > 1 || nh >= np {
		t.Fatalf("hinted check took %d read round trips (unhinted %d), want 1", nh, np)
	}
}
