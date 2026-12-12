package metad

import (
	"fmt"
	"net"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Store round trips of a lease batch. On Postgres every read a transaction
// waits for is one network round trip (kv_pg.go resolve: the reads issued
// so far go out together), and a lease batch holds its volume's lock for
// all of them: a batch whose reads depend one on another, op after op,
// takes ops x RTT. With a remote database (17 ms) a client's 1,000-op batch
// of creates and first publishes needed ~9 s, past the group transaction's
// 5 s, failed, and was re-run (store, metad, client journal) with the same
// result: the volume stopped taking writes from every mount.

// rttKV counts the dependent read rounds of its update transactions: a
// read future's Get that waits answers every read issued before it, as
// Postgres's pipelined batch does.
type rttKV struct {
	KV
	rounds atomic.Int64
}

func (k *rttKV) wrap(fn func(Tx) (any, error)) func(Tx) (any, error) {
	return func(tx Tx) (any, error) { return fn(&rttTx{Tx: tx, k: k}) }
}

func (k *rttKV) Update(fn func(Tx) (any, error)) (any, []byte, int, error) {
	return k.KV.Update(k.wrap(fn))
}

func (k *rttKV) UpdateHi(fn func(Tx) (any, error)) (any, []byte, int, error) {
	return k.KV.UpdateHi(k.wrap(fn))
}

type rttTx struct {
	Tx
	k    *rttKV
	mu   sync.Mutex
	pend []*bool
}

func (t *rttTx) issue() *bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	p := new(bool)
	t.pend = append(t.pend, p)
	return p
}

// wait: the read p is needed now; unless an earlier round answered it, this
// is a round, answering every read issued so far.
func (t *rttTx) wait(p *bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if *p {
		return
	}
	t.k.rounds.Add(1)
	for _, q := range t.pend {
		*q = true
	}
	t.pend = nil
}

type rttFut struct {
	t *rttTx
	p *bool
	f Future
}

func (f rttFut) Get() ([]byte, error) { f.t.wait(f.p); return f.f.Get() }

type rttRange struct {
	t *rttTx
	p *bool
	f RangeFuture
}

func (f rttRange) Get() ([]KVPair, error) { f.t.wait(f.p); return f.f.Get() }

func (t *rttTx) Get(k []byte) Future     { return rttFut{t, t.issue(), t.Tx.Get(k)} }
func (t *rttTx) SnapGet(k []byte) Future { return rttFut{t, t.issue(), t.Tx.SnapGet(k)} }
func (t *rttTx) GetRange(b, e []byte, l int) RangeFuture {
	return rttRange{t, t.issue(), t.Tx.GetRange(b, e, l)}
}
func (t *rttTx) GetRangeRev(b, e []byte, l int) RangeFuture {
	return rttRange{t, t.issue(), t.Tx.GetRangeRev(b, e, l)}
}
func (t *rttTx) SnapGetRange(b, e []byte, l int) RangeFuture {
	return rttRange{t, t.issue(), t.Tx.SnapGetRange(b, e, l)}
}

// TestLeaseBatchCreateReadRounds: a lease batch of new files (create, then
// the first publish of each) reads the store in a few rounds, however many
// files it carries.
func TestLeaseBatchCreateReadRounds(t *testing.T) {
	kv := &rttKV{KV: NewMemKV()}
	cfg := DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	s, err := New(cfg, kv)
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	t.Cleanup(s.Close)
	e := &tenv{t: t, s: s, kv: kv, prefix: cfg.Prefix, ops: ol.Addr().String(), http: hl.Addr().String()}
	x := e.dial("v", "X", false, "")
	d := x.ok(mkdir(root, "bulk")).Inode.Ino
	gen := x.mustLease(d)
	for _, n := range []int{50, 500} { // 500: a client's largest batch (1,000 ops)
		first := x.ok(wire2.Req{Op: wire2.OAllocInos}).First
		var ops []wire2.Req
		for i := 0; i < n; i++ {
			c := create(d, fmt.Sprintf("n%d-f%d", n, i))
			c.NewIno = first + uint64(i)
			ops = append(ops, c, wire2.Req{Op: wire2.OPublish, Ino: c.NewIno, Size: 100 << 10, Chunks: []string{fakeSha(i, fmt.Sprint(n))}})
		}
		a := kv.rounds.Load()
		if r := x.batch(d, gen, ops...); r.Errno != 0 {
			t.Fatalf("batch: %d %s", r.Errno, r.Detail)
		}
		got := kv.rounds.Load() - a
		t.Logf("batch of %d creates + %d first publishes: %d read rounds", n, n, got)
		if got > 12 {
			t.Fatalf("batch of %d new files: %d dependent read rounds (store round trips under the volume lock), want a few", n, got)
		}
	}
}

// TestSharedOpReadRounds: a shared-mode op that runs alone in its group
// transaction (one client writing file after file) reads its own keys, the
// lease counter and its idempotency record in one round, not one round
// after another: on FoundationDB each round is a storage round trip
// (~60-70 us on one box) inside every create, publish and setattr.
func TestSharedOpReadRounds(t *testing.T) {
	kv := &rttKV{KV: NewMemKV()}
	cfg := DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	s, err := New(cfg, kv)
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	t.Cleanup(s.Close)
	e := &tenv{t: t, s: s, kv: kv, prefix: cfg.Prefix, ops: ol.Addr().String(), http: hl.Addr().String()}
	x := e.dial("v", "X", false, "")
	d := x.ok(mkdir(root, "d")).Inode.Ino
	first := x.ok(wire2.Req{Op: wire2.OAllocInos}).First
	rounds := func(what string, r wire2.Req, want int64) {
		t.Helper()
		a := kv.rounds.Load()
		x.ok(r)
		if got := kv.rounds.Load() - a; got > want {
			t.Fatalf("%s: %d dependent read rounds, want at most %d", what, got, want)
		} else {
			t.Logf("%s: %d read rounds", what, got)
		}
	}
	for i := 0; i < 3; i++ {
		c := create(d, fmt.Sprintf("f%d", i))
		c.NewIno = first + uint64(i)
		rounds("create", c, 1)
		rounds("publish", wire2.Req{Op: wire2.OPublish, Ino: c.NewIno, Size: 4096, Chunks: []string{fakeSha(i, "r")}}, 2)
		rounds("setattr", wire2.Req{Op: wire2.OSetattr, Ino: c.NewIno, Set: wire2.SetMode, Mode: 0o600}, 2)
	}
}
