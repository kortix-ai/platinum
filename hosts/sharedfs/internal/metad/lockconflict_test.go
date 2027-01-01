package metad

import (
	"bytes"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// recKV records, per read-write transaction, the keys and ranges it reads
// with a conflict and the keys and ranges it writes: what FoundationDB
// checks at commit (a transaction aborts if a key it read with a conflict
// was written by one committed after its read version; snapshot reads and
// atomic adds read nothing).
type recKV struct {
	KV
	mu  sync.Mutex
	txs []*recTx
}

type krange struct{ b, e []byte } // e nil: the single key b

func (r krange) meets(o krange) bool {
	end := func(x krange) []byte {
		if x.e == nil {
			return append(append([]byte(nil), x.b...), 0)
		}
		return x.e
	}
	return bytes.Compare(r.b, end(o)) < 0 && bytes.Compare(o.b, end(r)) < 0
}

type recTx struct {
	Tx
	reads, writes []krange
}

func (k *recKV) wrap(fn func(Tx) (any, error)) func(Tx) (any, error) {
	return func(tx Tx) (any, error) {
		rt := &recTx{Tx: tx}
		res, err := fn(rt)
		if err == nil {
			k.mu.Lock()
			k.txs = append(k.txs, rt)
			k.mu.Unlock()
		}
		return res, err
	}
}

func (k *recKV) Update(fn func(Tx) (any, error)) (any, []byte, int, error) {
	return k.KV.Update(k.wrap(fn))
}

func (k *recKV) UpdateHi(fn func(Tx) (any, error)) (any, []byte, int, error) {
	return k.KV.UpdateHi(k.wrap(fn))
}

func (k *recKV) take() []*recTx {
	k.mu.Lock()
	defer k.mu.Unlock()
	out := k.txs
	k.txs = nil
	return out
}

func cp(b []byte) []byte { return append([]byte(nil), b...) }

func (t *recTx) Get(key []byte) Future {
	t.reads = append(t.reads, krange{b: cp(key)})
	return t.Tx.Get(key)
}
func (t *recTx) GetRange(b, e []byte, limit int) RangeFuture {
	t.reads = append(t.reads, krange{cp(b), cp(e)}) // the whole range: a bound
	return t.Tx.GetRange(b, e, limit)
}
func (t *recTx) GetRangeRev(b, e []byte, limit int) RangeFuture {
	t.reads = append(t.reads, krange{cp(b), cp(e)})
	return t.Tx.GetRangeRev(b, e, limit)
}
func (t *recTx) AddReadConflictKey(key []byte) {
	t.reads = append(t.reads, krange{b: cp(key)})
	t.Tx.AddReadConflictKey(key)
}
func (t *recTx) AddReadConflictRange(b, e []byte) {
	t.reads = append(t.reads, krange{cp(b), cp(e)})
	t.Tx.AddReadConflictRange(b, e)
}
func (t *recTx) Set(k, v []byte) { t.writes = append(t.writes, krange{b: cp(k)}); t.Tx.Set(k, v) }
func (t *recTx) Clear(k []byte)  { t.writes = append(t.writes, krange{b: cp(k)}); t.Tx.Clear(k) }
func (t *recTx) Add(k []byte, d int64) {
	t.writes = append(t.writes, krange{b: cp(k)})
	t.Tx.Add(k, d)
}
func (t *recTx) Max(k []byte, v int64) {
	t.writes = append(t.writes, krange{b: cp(k)})
	t.Tx.Max(k, v)
}
func (t *recTx) ClearRange(b, e []byte) {
	t.writes = append(t.writes, krange{cp(b), cp(e)})
	t.Tx.ClearRange(b, e)
}

func (t *recTx) wrote(key []byte) bool {
	for _, w := range t.writes {
		if w.e == nil && bytes.Equal(w.b, key) {
			return true
		}
	}
	return false
}

// conflictsWith: t read (with a conflict) a key or range u writes.
func (t *recTx) conflictsWith(u *recTx) []byte {
	for _, r := range t.reads {
		for _, w := range u.writes {
			if r.meets(w) {
				return w.b
			}
		}
	}
	return nil
}

// One host client takes and drops locks for many sandboxes at once. Its
// locks and unlocks on different files read nothing another of them
// writes, so on FoundationDB none aborts another (no retries), however
// many run at once; the lease and the sums are read as snapshots and the
// sums move by atomic adds.
func TestLockSameClientNoConflict(t *testing.T) {
	rk := &recKV{KV: NewMemKV()}
	e := newEnvOn(t, rk, "sfstest", nil)
	a := e.dial("lv", "A", false, "")
	v, _, err := e.s.volume("lv", false)
	if err != nil {
		t.Fatal(err)
	}
	var inos []uint64
	for i := 0; i < 3; i++ {
		inos = append(inos, a.ok(create(root, fmt.Sprintf("f%d", i))).Inode.Ino)
	}
	if r := a.doL(lockReq(inos[0], wire2.LockFlock, "w", 0, 0, 1, false)); r.Errno != 0 { // the lease
		t.Fatal(r.Detail)
	}
	op := func(req wire2.ReqL) *recTx {
		rk.take()
		if r := a.doL(req); r.Errno != 0 {
			t.Fatalf("%s: errno %d %s", req.Op, r.Errno, r.Detail)
		}
		for _, tx := range rk.take() {
			if tx.wrote(v.k.lk(req.Ino)) {
				return tx
			}
		}
		t.Fatalf("%s ino %d: no transaction wrote its lock row", req.Op, req.Ino)
		return nil
	}
	l1 := op(lockReq(inos[1], wire2.LockFlock, "w", 0, 0, 2, false))
	l2 := op(lockReq(inos[2], wire2.LockPosix, "w", 0, 10, 3, false))
	u1 := op(unlockReq(inos[1], wire2.LockFlock, 0, 0, 2))
	u2 := op(unlockReq(inos[2], wire2.LockPosix, 0, 10, 3))
	pairs := [][2]*recTx{{l1, l2}, {l1, u2}, {u1, l2}, {u1, u2}}
	names := []string{"lock/lock", "lock/unlock", "unlock/lock", "unlock/unlock"}
	for i, p := range pairs {
		if k := p[0].conflictsWith(p[1]); k != nil {
			t.Errorf("%s on two files: the first reads %q, which the second writes", names[i], k)
		}
		if k := p[1].conflictsWith(p[0]); k != nil {
			t.Errorf("%s on two files: the second reads %q, which the first writes", names[i], k)
		}
	}
	// the renew writes the lease, which the steady path only snapshots
	rk.take()
	if r := a.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}}); r.Errno != 0 {
		t.Fatal(r.Detail)
	}
	for _, rt := range rk.take() {
		if rt.wrote(v.k.lkl("A", "e1")) {
			if k := l1.conflictsWith(rt); k != nil {
				t.Errorf("a lock reads %q, which the renew writes", k)
			}
		}
	}
}

// The bounds hold for locks a host client sends at once, and its sums stay
// those of its rows: as many files as the bound, and after it unlocks them
// all, no lock key left.
func TestLockSameClientConcurrentBound(t *testing.T) {
	defer func(n int) { maxLockedInodes = n }(maxLockedInodes)
	maxLockedInodes = 200
	e := newEnv(t, nil)
	a := e.dial("lv", "A", false, "")
	const n = 300
	var cs []func() *wire2.Resp
	for i := 0; i < n; i++ {
		cs = append(cs, a.send(create(root, fmt.Sprintf("f%d", i))))
	}
	inos := make([]uint64, n)
	for i, w := range cs {
		inos[i] = w().Inode.Ino
	}
	var ws []func() *wire2.RespL
	for i, ino := range inos {
		ws = append(ws, a.sendL(lockReq(ino, wire2.LockFlock, "w", 0, 0, uint64(i+1), false)))
	}
	var held []int
	for i, w := range ws {
		switch r := w(); r.Errno {
		case 0:
			held = append(held, i)
		case wire2.ENOLCK:
		default:
			t.Fatalf("lock %d: errno %d %s", i, r.Errno, r.Detail)
		}
	}
	if len(held) != maxLockedInodes {
		t.Fatalf("%d locks of one client granted, want the bound %d", len(held), maxLockedInodes)
	}
	v, _, _ := e.s.volume("lv", false)
	sums := func() (lockCount, int) {
		r, _ := e.kv.Read(func(tx Tx) (any, error) {
			b, en := prefixRange(v.k.lkbyPrefix("A", "e1"))
			return [2]any{readCount(tx, v.k, "A", "e1")(), len(mustRange(tx.GetRange(b, en, 0)))}, nil
		})
		x := r.([2]any)
		return x[0].(lockCount), x[1].(int)
	}
	if c, rows := sums(); c.files != len(held) || c.ents != len(held) || rows != len(held) {
		t.Fatalf("sums %+v, %d rows; want %d files, %d entries, %d rows", c, rows, len(held), len(held), len(held))
	}
	var us []func() *wire2.RespL
	for _, i := range held {
		us = append(us, a.sendL(unlockReq(inos[i], wire2.LockFlock, 0, 0, uint64(i+1))))
	}
	for _, w := range us {
		if r := w(); r.Errno != 0 {
			t.Fatalf("unlock: errno %d", r.Errno)
		}
	}
	if got := lockKeys(t, e, v); len(got) != 0 {
		t.Fatalf("after its last unlock the client left %d lock keys: %v", len(got), got)
	}
}

// lockKeys: the volume's lock keys, by tag.
func lockKeys(t *testing.T, e *tenv, v *Volume) map[string]int {
	t.Helper()
	b, en := v.k.all()
	r, err := e.kv.Read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(b, en, 0)), nil })
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]int{}
	for _, kv := range r.([]KVPair) {
		switch tag := keyTag(kv.Key); tag {
		case "lk", "lkby", "lkl", "lkn", "lkd":
			out[tag]++
		}
	}
	return out
}

// Clients that lock and die (never renew or unlock again) leave nothing
// once their leases expired and the GC pass ran TrimLocks: no lease, sums,
// rows or entries. A live client's locks stay.
func TestTrimLocksDeadEpochs(t *testing.T) {
	const ttl = 500 * time.Millisecond
	e := newEnv(t, func(c *Config) { c.LeaseTTL = ttl })
	live := e.dial("lv", "L", false, "")
	lf := live.ok(create(root, "live")).Inode.Ino
	if r := live.doL(lockReq(lf, wire2.LockFlock, "w", 0, 0, 1, false)); r.Errno != 0 {
		t.Fatal(r.Detail)
	}
	const dead, perDead = 20, 3
	for d := 0; d < dead; d++ {
		c := e.dial("lv", fmt.Sprintf("D%d", d), false, "")
		for f := 0; f < perDead; f++ {
			ino := c.ok(create(root, fmt.Sprintf("d%d-%d", d, f))).Inode.Ino
			if r := c.doL(lockReq(ino, wire2.LockPosix, "w", int64(f), 1, 1, false)); r.Errno != 0 {
				t.Fatal(r.Detail)
			}
		}
		c.nc.Close()
	}
	v, _, _ := e.s.volume("lv", false)
	if got := lockKeys(t, e, v); got["lkl"] != dead+1 {
		t.Fatalf("before: %v, want %d leases", got, dead+1)
	}
	for end := time.Now().Add(ttl + 300*time.Millisecond); time.Now().Before(end); {
		time.Sleep(ttl / 4)
		live.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}})
	}
	if _, err := TrimLocks(e.kv, e.prefix, "lv", time.Now().UnixNano()); err != nil {
		t.Fatal(err)
	}
	got := lockKeys(t, e, v)
	want := map[string]int{"lk": 1, "lkby": 1, "lkl": 1, "lkn": 2} // the live client's
	for tag, n := range want {
		if got[tag] != n {
			t.Fatalf("after expiry and one TrimLocks: %v, want %v", got, want)
		}
	}
	b := e.dial("lv", "B", false, "")
	if r := b.doL(lockReq(lf, wire2.LockFlock, "w", 0, 0, 1, false)); r.Errno != wire2.EAGAIN {
		t.Fatalf("the live client's lock after TrimLocks: B got errno %d, want EAGAIN", r.Errno)
	}
}
