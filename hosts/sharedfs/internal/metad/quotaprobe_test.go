package metad

import (
	"net"
	"sync/atomic"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

type probeCountKV struct {
	KV
	updates atomic.Int64
}

func (k *probeCountKV) Update(fn func(Tx) (any, error)) (any, []byte, int, error) {
	k.updates.Add(1)
	return k.KV.Update(fn)
}

// A mount of a volume without a quota asks for a grant every probe period;
// the ask is answered from a read and commits nothing (with thousands of
// mounts, these commits alone filled the volume's write queue). A quota set
// later is seen by the next ask, and a grant held when the quota is cleared
// is still cleared by one.
func TestQuotaProbeWithoutQuotaCommitsNothing(t *testing.T) {
	ckv := &probeCountKV{KV: NewMemKV()}
	cfg := DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	s, err := New(cfg, ckv)
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	t.Cleanup(s.Close)
	e := &tenv{t: t, s: s, kv: ckv, prefix: cfg.Prefix, ops: ol.Addr().String(), http: hl.Addr().String()}
	a := e.dial("pv", "A", false, "")
	ask := func() *wire2.Quota {
		t.Helper()
		r := a.ok(wire2.Req{Op: wire2.OQuota, QUsed: 0, QWant: 0})
		if r.Quota == nil {
			t.Fatalf("no quota in %+v", r)
		}
		return r.Quota
	}
	before := ckv.updates.Load()
	for i := 0; i < 50; i++ {
		if q := ask(); q.Max != 0 {
			t.Fatalf("a volume without a quota answered %+v", q)
		}
	}
	if n := ckv.updates.Load() - before; n != 0 {
		t.Fatalf("50 probes of a volume without a quota made %d commits", n)
	}
	const mib = 1 << 20
	if err := SetQuota(ckv, cfg.Prefix, "pv", 8*mib); err != nil {
		t.Fatal(err)
	}
	if q := a.ok(wire2.Req{Op: wire2.OQuota, QWant: mib}).Quota; q.Max != 8*mib || q.Grant < mib {
		t.Fatalf("after the quota was set: %+v", q)
	}
	SetQuota(ckv, cfg.Prefix, "pv", -1)
	if q := ask(); q.Max != 0 {
		t.Fatalf("after clearing: %+v", q)
	}
	// that ask cleared a's hold (an update); the next ones are reads again
	before = ckv.updates.Load()
	ask()
	ask()
	if n := ckv.updates.Load() - before; n != 0 {
		t.Fatalf("probes after the hold was cleared made %d commits", n)
	}
}
