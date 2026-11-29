package metad

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// KV abstracts the strictly serializable store (FoundationDB in production,
// memKV in unit tests). Every mutation is one Update; Update retries fn on
// conflicts / unknown commit results, so fn must be a pure function of reads.
type KV interface {
	// Update runs fn in a read-write transaction and commits it unless fn
	// returns an error. stamp is the transaction's versionstamp when it used a
	// versionstamped mutation (nil otherwise). attempts counts fn invocations.
	Update(fn func(Tx) (any, error)) (res any, stamp []byte, attempts int, err error)
	// Read runs fn in a read-only snapshot transaction.
	Read(fn func(Tx) (any, error)) (any, error)
	// UpdateHi / ReadHi: the same at high priority (FDB: system-immediate
	// read version, ahead of ratekeeper's queue) for the small transactions
	// liveness depends on: lease renewal, the stream tail, and a recall's
	// two transactions (the requester's post, the holder's release), which
	// a requester waits on while the load that caused the recall queues.
	UpdateHi(fn func(Tx) (any, error)) (res any, stamp []byte, attempts int, err error)
	ReadHi(fn func(Tx) (any, error)) (any, error)
	// ReadAt runs fn read-only at a read version requested no earlier than
	// notBefore (unix ns), shared with other reads (readver.go); it returns
	// the version read.
	ReadAt(notBefore int64, fn func(Tx) (any, error)) (any, int64, error)
	// Watch returns a channel that is closed once key's value differs from cur
	// (possibly immediately), and a cancel func.
	Watch(key, cur []byte) (<-chan struct{}, func())
	// ReadVersion is the store's current version (FDB: ≈1e6 per second);
	// the first 8 bytes of a versionstamp are a commit version.
	ReadVersion() (int64, error)
	Close()
}

type Future interface{ Get() ([]byte, error) }

type KVPair struct{ Key, Value []byte }

type RangeFuture interface {
	Get() ([]KVPair, error)
}

type Tx interface {
	Get(key []byte) Future // nil value = missing
	GetRange(begin, end []byte, limit int) RangeFuture
	GetRangeRev(begin, end []byte, limit int) RangeFuture  // descending
	SnapGet(key []byte) Future                             // snapshot read: no read conflict
	SnapGetRange(begin, end []byte, limit int) RangeFuture // snapshot range read
	AddReadConflictKey(key []byte)                         // conflict as if key had been read
	AddReadConflictRange(begin, end []byte)                // conflict as if [begin, end) had been read
	Set(key, val []byte)
	Clear(key []byte)
	ClearRange(begin, end []byte)
	Add(key []byte, delta int64) // little-endian atomic add, no read conflict
	Max(key []byte, v int64)     // little-endian atomic max (v >= 0), no read conflict
	// SetVersionstampedKey sets key (whose bytes [off, off+10) are replaced by
	// the versionstamp) to val.
	SetVersionstampedKey(key []byte, off int, val []byte)
	// SetVersionstampedValue sets key to val with bytes [off, off+10) replaced.
	SetVersionstampedValue(key []byte, val []byte, off int)
}

// kvRetryPanic reports whether a panic value is a KV error the backend's
// retry loop handles (FDB: fdb.Error); set by the backend.
var kvRetryPanic = func(any) bool { return false }

// ---- backend registry (the FDB backend registers itself under build tag fdb) ----

var kvOpeners = map[string]func(arg string) (KV, error){
	"mem": func(string) (KV, error) { return NewMemKV(), nil },
}

func RegisterKV(name string, open func(arg string) (KV, error)) { kvOpeners[name] = open }

func OpenKV(name, arg string) (KV, error) {
	o := kvOpeners[name]
	if o == nil {
		return nil, fmt.Errorf("kv backend %q not compiled in (build with -tags fdb for FoundationDB)", name)
	}
	return o(arg)
}

// ---- memKV: one global lock = trivially serializable; for tests ----
//
// Priority: normal transactions queue on lo before taking mu, so at most
// one of them competes for mu with high-priority ones (UpdateHi, ReadHi):
// a high-priority transaction waits for the one running and at most one
// more, never for the whole queue (FDB: system-immediate read versions are
// not queued behind default-priority ones). LoDelay (tests) holds every
// normal transaction that long before it queues: a store whose default
// lane is backed up.

type memKV struct {
	mu      sync.Mutex
	lo      sync.Mutex
	LoDelay atomic.Int64 // ns; tests only
	data    map[string][]byte
	sorted  []string // sorted keys (rebuilt lazily)
	adds    []string // keys added since the list was last read (mergeAdds)
	dirty   bool
	version uint64
	watches map[string][]chan struct{}

	// FailAfterCommit: the next N commits apply but report an unknown result,
	// so Update retries fn (tests the idempotency records).
	FailAfterCommit atomic.Int32
	// TimeoutAfter: when >= 0, the update after that many more successful ones fails with errStoreTimeout and
	// commits nothing (a store that did not answer in time); -1 = off. Tests only.
	TimeoutAfter atomic.Int32
	// TimeoutNext: the next N transactions (updates and reads) fail with errStoreTimeout, committing nothing.
	// CommitThenTimeout: the next N commits apply but report errStoreTimeout (a timeout that DID commit). Tests.
	TimeoutNext       atomic.Int32
	CommitThenTimeout atomic.Int32
	ThenTimeoutNext   atomic.Int32 // set TimeoutNext to this when a CommitThenTimeout fires (the store stays sick)
}

// InjectCommitThenTimeout: tests only: the next n commits apply but report a
// store timeout (an unknown outcome that did commit).
func (kv *memKV) InjectCommitThenTimeout(n int32) { kv.CommitThenTimeout.Store(n) }

func NewMemKV() *memKV {
	kv := &memKV{data: map[string][]byte{}, watches: map[string][]chan struct{}{}}
	kv.TimeoutAfter.Store(-1)
	return kv
}

var errCommitUnknown = errors.New("commit_unknown_result (simulated)")

// errStoreTimeout is the in-memory store's stand-in for a transaction that timed out (tests).
var errStoreTimeout = errors.New("transaction_timed_out (simulated)")

// storeRetryable reports whether err means the store did not finish the transaction in time or could not say
// whether it committed: the caller should re-run the operation, not treat it as failed. The FDB backend adds its
// error codes (kv_fdb.go); the in-memory backend reports its simulated errors.
var storeRetryable = func(err error) bool {
	return errors.Is(err, errCommitUnknown) || errors.Is(err, errStoreTimeout)
}

// kvErrno is the wire status for a store error that is not an errno result: EUNKNOWN when the store could not
// say whether the transaction committed (the client re-sends the same id), EIO otherwise.
func kvErrno(err error) int {
	if storeRetryable(err) {
		return wire2.EUNKNOWN
	}
	return wire2.EIO
}

type memOp struct {
	kind     byte // s set, c clear, r clearrange, a add, k vskey, v vsval
	key, val []byte
	end      []byte
	off      int
	delta    int64
}

type memTx struct {
	kv      *memKV
	ops     []memOp
	write   map[string][]byte // overlay: nil value = cleared
	cleared [][2][]byte
	ro      bool
	usedVS  bool
}

type memFut struct {
	v   []byte
	err error
}

func (f memFut) Get() ([]byte, error) { return f.v, f.err }

type memRange struct{ kvs []KVPair }

func (f memRange) Get() ([]KVPair, error) { return f.kvs, nil }

func (t *memTx) Get(key []byte) Future {
	if v, ok := t.write[string(key)]; ok {
		return memFut{v: v}
	}
	for _, r := range t.cleared {
		if bytes.Compare(key, r[0]) >= 0 && bytes.Compare(key, r[1]) < 0 {
			return memFut{}
		}
	}
	v := t.kv.data[string(key)]
	if v == nil {
		return memFut{}
	}
	return memFut{v: append([]byte(nil), v...)}
}

func (t *memTx) SnapGet(key []byte) Future { return t.Get(key) }

func (t *memTx) SnapGetRange(b, e []byte, limit int) RangeFuture { return t.GetRange(b, e, limit) }

func (t *memTx) AddReadConflictKey([]byte) {} // one global lock: nothing conflicts

func (t *memTx) AddReadConflictRange(_, _ []byte) {}

func (t *memTx) GetRangeRev(begin, end []byte, limit int) RangeFuture {
	all := t.GetRange(begin, end, 0).(memRange).kvs
	out := make([]KVPair, 0, len(all))
	for i := len(all) - 1; i >= 0 && (limit <= 0 || len(out) < limit); i-- {
		out = append(out, all[i])
	}
	return memRange{out}
}

func (t *memTx) GetRange(begin, end []byte, limit int) RangeFuture {
	kv := t.kv
	kv.sortKeys()
	i := sort.SearchStrings(kv.sorted, string(begin))
	if limit > 0 && len(t.cleared) == 0 && len(t.write) == 0 {
		// nothing of this transaction's own to merge: the first limit keys
		// as stored (a page of a large range without copying all of it)
		var out []KVPair
		for ; i < len(kv.sorted) && kv.sorted[i] < string(end) && len(out) < limit; i++ {
			out = append(out, KVPair{Key: []byte(kv.sorted[i]), Value: append([]byte(nil), kv.data[kv.sorted[i]]...)})
		}
		return memRange{out}
	}
	m := map[string][]byte{}
	for ; i < len(kv.sorted) && kv.sorted[i] < string(end); i++ {
		m[kv.sorted[i]] = kv.data[kv.sorted[i]]
	}
	for _, r := range t.cleared {
		for k := range m {
			if k >= string(r[0]) && k < string(r[1]) {
				delete(m, k)
			}
		}
	}
	for k, v := range t.write {
		if k >= string(begin) && k < string(end) {
			if v == nil {
				delete(m, k)
			} else {
				m[k] = v
			}
		}
	}
	ks := make([]string, 0, len(m))
	for k := range m {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	if limit > 0 && len(ks) > limit {
		ks = ks[:limit]
	}
	out := make([]KVPair, len(ks))
	for j, k := range ks {
		out[j] = KVPair{Key: []byte(k), Value: append([]byte(nil), m[k]...)}
	}
	return memRange{out}
}

func (t *memTx) mut(op memOp) {
	if t.ro {
		panic("write in read transaction")
	}
	t.ops = append(t.ops, op)
	n := len(op.key) + len(op.val)
	if op.kind == 'a' || op.kind == 'm' {
		n += 8
	}
	noteMut(op.key, n)
}

func (t *memTx) Set(key, val []byte) {
	t.mut(memOp{kind: 's', key: key, val: val})
	t.write[string(key)] = append([]byte(nil), val...)
}

func (t *memTx) Clear(key []byte) {
	t.mut(memOp{kind: 'c', key: key})
	t.write[string(key)] = nil
}

func (t *memTx) ClearRange(b, e []byte) {
	t.mut(memOp{kind: 'r', key: b, end: e})
	for k := range t.write {
		if k >= string(b) && k < string(e) {
			delete(t.write, k)
		}
	}
	t.cleared = append(t.cleared, [2][]byte{b, e})
}

func (t *memTx) Add(key []byte, d int64) {
	t.mut(memOp{kind: 'a', key: key, delta: d})
	// read-your-writes for adds
	cur := t.Get(key)
	v, _ := cur.Get()
	t.write[string(key)] = leBytes(leInt(v) + d)
}

func (t *memTx) Max(key []byte, v int64) {
	t.mut(memOp{kind: 'm', key: key, delta: v})
	cur, _ := t.Get(key).Get()
	if c := leInt(cur); c > v {
		v = c
	}
	t.write[string(key)] = leBytes(v)
}

func (t *memTx) SetVersionstampedKey(key []byte, off int, val []byte) {
	t.usedVS = true
	t.mut(memOp{kind: 'k', key: append([]byte(nil), key...), val: val, off: off})
}

func (t *memTx) SetVersionstampedValue(key []byte, val []byte, off int) {
	t.usedVS = true
	t.mut(memOp{kind: 'v', key: key, val: append([]byte(nil), val...), off: off})
}

func (kv *memKV) sortKeys() {
	if !kv.dirty && kv.sorted != nil {
		kv.mergeAdds()
		return
	}
	kv.adds = kv.adds[:0]
	kv.sorted = kv.sorted[:0]
	for k := range kv.data {
		kv.sorted = append(kv.sorted, k)
	}
	sort.Strings(kv.sorted)
	kv.dirty = false
}

func (kv *memKV) set(k string, v []byte) {
	if _, ok := kv.data[k]; !ok {
		kv.sortedAdd(k)
	}
	old := kv.data[k]
	kv.data[k] = v
	if !bytes.Equal(old, v) {
		kv.fire(k)
	}
}

func (kv *memKV) del(k string) {
	if _, ok := kv.data[k]; ok {
		delete(kv.data, k)
		kv.sortedDel(k)
		kv.fire(k)
	}
}

// sortedAdd / sortedDel keep the sorted key list current while it is valid
// (a range read after every write no longer re-sorts every key).
func (kv *memKV) sortedAdd(k string) {
	if kv.dirty || kv.sorted == nil {
		kv.dirty = true
		return
	}
	kv.adds = append(kv.adds, k) // merged in one pass before the next range read
}

// mergeAdds folds the keys added since the last range read into the sorted
// list: O(n + k log k) per read instead of an O(n) copy per inserted key
// (a 10k-file land inserted 30k keys into a list of ~100k, one copy each).
func (kv *memKV) mergeAdds() {
	if len(kv.adds) == 0 {
		return
	}
	if len(kv.adds) <= 4 { // a few keys: insert in place
		for _, k := range kv.adds {
			i := sort.SearchStrings(kv.sorted, k)
			kv.sorted = append(kv.sorted, "")
			copy(kv.sorted[i+1:], kv.sorted[i:])
			kv.sorted[i] = k
		}
		kv.adds = kv.adds[:0]
		return
	}
	sort.Strings(kv.adds)
	out := make([]string, 0, len(kv.sorted)+len(kv.adds))
	i, j := 0, 0
	for i < len(kv.sorted) || j < len(kv.adds) {
		if j == len(kv.adds) || (i < len(kv.sorted) && kv.sorted[i] < kv.adds[j]) {
			out = append(out, kv.sorted[i])
			i++
		} else {
			out = append(out, kv.adds[j])
			j++
		}
	}
	kv.sorted, kv.adds = out, kv.adds[:0]
}

func (kv *memKV) sortedDel(k string) {
	if kv.dirty || kv.sorted == nil {
		kv.dirty = true
		return
	}
	kv.mergeAdds()
	i := sort.SearchStrings(kv.sorted, k)
	if i < len(kv.sorted) && kv.sorted[i] == k {
		kv.sorted = append(kv.sorted[:i], kv.sorted[i+1:]...)
	}
}

func (kv *memKV) fire(k string) {
	for _, ch := range kv.watches[k] {
		close(ch)
	}
	delete(kv.watches, k)
}

func (kv *memKV) commit(t *memTx) []byte {
	kv.version++
	stamp := make([]byte, stampLen)
	binary.BigEndian.PutUint64(stamp, kv.version)
	for _, op := range t.ops {
		switch op.kind {
		case 's':
			kv.set(string(op.key), append([]byte(nil), op.val...))
		case 'c':
			kv.del(string(op.key))
		case 'r':
			kv.sortKeys()
			// the keys are one run of the sorted list: cut it out once (one
			// sortedDel per key copied the list's tail per key)
			i := sort.SearchStrings(kv.sorted, string(op.key))
			j := i
			for ; j < len(kv.sorted) && kv.sorted[j] < string(op.end); j++ {
				delete(kv.data, kv.sorted[j])
				kv.fire(kv.sorted[j])
			}
			kv.sorted = append(kv.sorted[:i], kv.sorted[j:]...)
		case 'a':
			kv.set(string(op.key), leBytes(leInt(kv.data[string(op.key)])+op.delta))
		case 'm':
			v := op.delta
			if c := leInt(kv.data[string(op.key)]); c > v {
				v = c
			}
			kv.set(string(op.key), leBytes(v))
		case 'k':
			k := append([]byte(nil), op.key...)
			copy(k[op.off:], stamp)
			kv.set(string(k), append([]byte(nil), op.val...))
		case 'v':
			v := append([]byte(nil), op.val...)
			copy(v[op.off:], stamp)
			kv.set(string(op.key), v)
		}
	}
	if t.usedVS {
		return stamp
	}
	return nil
}

func (kv *memKV) Update(fn func(Tx) (any, error)) (any, []byte, int, error) {
	return kv.update(fn, false)
}

func (kv *memKV) update(fn func(Tx) (any, error), hi bool) (any, []byte, int, error) {
	for attempts := 1; ; attempts++ {
		res, stamp, err, retry := kv.attempt(fn, hi)
		if !retry {
			txStats.updates.Add(1) // /stats "txn": transactions per op on this store too
			if attempts > 1 {
				txStats.retries.Add(int64(attempts - 1))
			}
			return res, stamp, attempts, err
		}
	}
}

// lock takes the store lock in the normal lane (hi=false) or ahead of it.
func (kv *memKV) lock(hi bool) {
	if hi {
		kv.mu.Lock()
		return
	}
	if d := kv.LoDelay.Load(); d > 0 {
		time.Sleep(time.Duration(d))
	}
	kv.lo.Lock()
	kv.mu.Lock()
	kv.lo.Unlock()
}

func (kv *memKV) attempt(fn func(Tx) (any, error), hi bool) (any, []byte, error, bool) {
	kv.lock(hi)
	defer kv.mu.Unlock()
	t := &memTx{kv: kv, write: map[string][]byte{}}
	if kv.TimeoutNext.Load() > 0 {
		kv.TimeoutNext.Add(-1)
		return nil, nil, errStoreTimeout, false
	}
	res, err := fn(t)
	if n := kv.TimeoutAfter.Load(); n >= 0 { // before the early return: reads and no-op updates time out too
		kv.TimeoutAfter.Add(-1)
		if n == 0 {
			return nil, nil, errStoreTimeout, false
		}
	}
	if err != nil {
		return res, nil, err, false
	}
	stamp := kv.commit(t)
	if kv.CommitThenTimeout.Load() > 0 {
		kv.CommitThenTimeout.Add(-1)
		kv.TimeoutNext.Store(kv.ThenTimeoutNext.Load())
		return nil, nil, errStoreTimeout, false // applied, but the caller is told the store timed out
	}
	if kv.FailAfterCommit.Load() > 0 {
		kv.FailAfterCommit.Add(-1)
		return nil, nil, nil, true // applied, but the caller "doesn't know": retry
	}
	return res, stamp, nil, false
}

func (kv *memKV) UpdateHi(fn func(Tx) (any, error)) (any, []byte, int, error) {
	return kv.update(fn, true)
}
func (kv *memKV) ReadHi(fn func(Tx) (any, error)) (any, error) { return kv.read(fn, true) }
func (kv *memKV) Read(fn func(Tx) (any, error)) (any, error)   { return kv.read(fn, false) }

func (kv *memKV) read(fn func(Tx) (any, error), hi bool) (any, error) {
	kv.lock(hi)
	defer kv.mu.Unlock()
	if kv.TimeoutNext.Load() > 0 {
		kv.TimeoutNext.Add(-1)
		return nil, errStoreTimeout
	}
	return fn(&memTx{kv: kv, write: map[string][]byte{}, ro: true})
}

func (kv *memKV) ReadAt(notBefore int64, fn func(Tx) (any, error)) (any, int64, error) {
	kv.lock(false)
	defer kv.mu.Unlock()
	readStats.cached.Add(1)
	r, err := fn(&memTx{kv: kv, write: map[string][]byte{}, ro: true})
	return r, int64(kv.version), err
}

func (kv *memKV) Watch(key, cur []byte) (<-chan struct{}, func()) {
	kv.mu.Lock()
	defer kv.mu.Unlock()
	ch := make(chan struct{})
	if !bytes.Equal(kv.data[string(key)], cur) {
		close(ch)
		return ch, func() {}
	}
	kv.watches[string(key)] = append(kv.watches[string(key)], ch)
	return ch, func() {
		kv.mu.Lock()
		defer kv.mu.Unlock()
		ws := kv.watches[string(key)]
		for i, c := range ws {
			if c == ch {
				kv.watches[string(key)] = append(ws[:i], ws[i+1:]...)
				break
			}
		}
	}
}

func (kv *memKV) Close() {}

// Clone: tests only: a copy of every key and of the version, as a store
// copy that carries the heads over and starts its target at or above the
// source's version (metad-kvcopy) leaves it.
func (kv *memKV) Clone() KV {
	kv.mu.Lock()
	defer kv.mu.Unlock()
	c := NewMemKV()
	for k, v := range kv.data {
		c.data[k] = append([]byte(nil), v...)
	}
	c.dirty, c.version = true, kv.version
	return c
}

func (kv *memKV) ReadVersion() (int64, error) {
	kv.mu.Lock()
	defer kv.mu.Unlock()
	return int64(kv.version), nil
}
