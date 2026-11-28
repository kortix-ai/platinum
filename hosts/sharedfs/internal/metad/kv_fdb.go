//go:build fdb

package metad

import (
	"bytes"
	"encoding/binary"
	"errors"
	"log"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/apple/foundationdb/bindings/go/src/fdb"
)

// FoundationDB backend. arg = cluster file path ("" = default).

var fdbAPIOnce sync.Once

// fdbRetryable: FDB errors that mean "not finished in time / outcome unknown / retry later" once the
// transaction's own retry loop gave up (5 s timeout, retry limit): transaction_too_old 1007, future_version 1009,
// not_committed 1020, commit_unknown_result 1021, transaction_timed_out 1031, process_behind 1037,
// tag_throttled 1213.
var fdbRetryable = map[int]bool{1007: true, 1009: true, 1020: true, 1021: true, 1031: true, 1037: true, 1213: true}

func init() {
	kvRetryPanic = func(p any) bool { _, ok := p.(fdb.Error); return ok }
	memRetryable := storeRetryable
	storeRetryable = func(err error) bool {
		var fe fdb.Error
		if errors.As(err, &fe) {
			return fdbRetryable[fe.Code]
		}
		return memRetryable(err)
	}
	RegisterKV("fdb", func(arg string) (KV, error) {
		var err error
		fdbAPIOnce.Do(func() { err = fdb.APIVersion(730) })
		if err != nil {
			return nil, err
		}
		var db fdb.Database
		if arg == "" {
			db, err = fdb.OpenDefault()
		} else {
			db, err = fdb.OpenDatabase(arg)
		}
		if err != nil {
			return nil, err
		}
		// 5 s per attempt; bounded retries so a sick cluster surfaces as EIO.
		db.Options().SetTransactionTimeout(5000)
		db.Options().SetTransactionRetryLimit(100)
		return &fdbKV{db: db}, nil
	})
}

type fdbKV struct{ db fdb.Database }

type fdbTx struct {
	rt     fdb.ReadTransaction
	t      fdb.Transaction
	ro     bool
	usedVS bool
}

type fdbFut struct{ f fdb.FutureByteSlice }

func (f fdbFut) Get() ([]byte, error) { return f.f.Get() }

type fdbRange struct {
	r   fdb.RangeResult
	tag *tagCount
}

func (f fdbRange) Get() ([]KVPair, error) {
	kvs, err := f.r.GetSliceWithError()
	if err != nil {
		return nil, err
	}
	out := make([]KVPair, len(kvs))
	var n int64
	for i, kv := range kvs {
		out[i] = KVPair{Key: kv.Key, Value: kv.Value}
		n += int64(len(kv.Key) + len(kv.Value))
	}
	if f.tag != nil {
		f.tag.rangeRows.Add(int64(len(kvs)))
		f.tag.rangeBytes.Add(n)
	}
	return out, nil
}

func rangeTag(b []byte) *tagCount {
	c := tagOf(b)
	c.rangeReads.Add(1)
	return c
}

func (t *fdbTx) Get(key []byte) Future {
	txStats.reads.Add(1)
	tagOf(key).gets.Add(1)
	return fdbFut{t.rt.Get(fdb.Key(key))}
}

func (t *fdbTx) GetRange(b, e []byte, limit int) RangeFuture {
	return fdbRange{t.rt.GetRange(fdb.KeyRange{Begin: fdb.Key(b), End: fdb.Key(e)},
		fdb.RangeOptions{Limit: limit, Mode: fdb.StreamingModeWantAll}), rangeTag(b)}
}

func (t *fdbTx) GetRangeRev(b, e []byte, limit int) RangeFuture {
	return fdbRange{t.rt.GetRange(fdb.KeyRange{Begin: fdb.Key(b), End: fdb.Key(e)},
		fdb.RangeOptions{Limit: limit, Reverse: true, Mode: fdb.StreamingModeWantAll}), rangeTag(b)}
}

func (t *fdbTx) SnapGetRange(b, e []byte, limit int) RangeFuture {
	return fdbRange{t.rt.Snapshot().GetRange(fdb.KeyRange{Begin: fdb.Key(b), End: fdb.Key(e)},
		fdb.RangeOptions{Limit: limit, Mode: fdb.StreamingModeWantAll}), rangeTag(b)}
}

func (t *fdbTx) AddReadConflictKey(k []byte) { t.w().AddReadConflictKey(fdb.Key(k)) }

func (t *fdbTx) AddReadConflictRange(b, e []byte) {
	t.w().AddReadConflictRange(fdb.KeyRange{Begin: fdb.Key(b), End: fdb.Key(e)})
}

func (t *fdbTx) SnapGet(key []byte) Future {
	tagOf(key).gets.Add(1)
	return fdbFut{t.rt.Snapshot().Get(fdb.Key(key))}
}

// VersionClock: FDB versions advance ≈ 1e6 per second of wall time.
func (k *fdbKV) VersionClock() bool { return true }

func (k *fdbKV) ReadVersion() (int64, error) {
	tr, err := k.db.CreateTransaction()
	if err != nil {
		return 0, err
	}
	return tr.GetReadVersion().Get()
}

func (t *fdbTx) w() fdb.Transaction {
	if t.ro {
		panic("write in read transaction")
	}
	return t.t
}

func (t *fdbTx) Set(k, v []byte) {
	txStats.writes.Add(1)
	txStats.writeBytes.Add(int64(len(k) + len(v)))
	noteMut(k, len(k)+len(v))
	t.w().Set(fdb.Key(k), v)
}
func (t *fdbTx) Clear(k []byte) { txStats.writes.Add(1); noteMut(k, len(k)); t.w().Clear(fdb.Key(k)) }
func (t *fdbTx) ClearRange(b, e []byte) {
	t.w().ClearRange(fdb.KeyRange{Begin: fdb.Key(b), End: fdb.Key(e)})
}
func (t *fdbTx) Max(k []byte, v int64) {
	txStats.writes.Add(1)
	noteMut(k, len(k)+8)
	t.w().Max(fdb.Key(k), leBytes(v))
}

func (t *fdbTx) Add(k []byte, d int64) { noteMut(k, len(k)+8); t.w().Add(fdb.Key(k), leBytes(d)) }

func le32(off int) []byte {
	b := make([]byte, 4)
	binary.LittleEndian.PutUint32(b, uint32(off))
	return b
}

func (t *fdbTx) SetVersionstampedKey(key []byte, off int, val []byte) {
	t.usedVS = true
	txStats.writes.Add(1)
	txStats.writeBytes.Add(int64(len(key) + len(val)))
	noteMut(key, len(key)+len(val))
	t.w().SetVersionstampedKey(fdb.Key(cat(key, le32(off))), val)
}

func (t *fdbTx) SetVersionstampedValue(key []byte, val []byte, off int) {
	t.usedVS = true
	txStats.writes.Add(1)
	txStats.writeBytes.Add(int64(len(key) + len(val)))
	noteMut(key, len(key)+len(val))
	t.w().SetVersionstampedValue(fdb.Key(key), cat(val, le32(off)))
}

func (k *fdbKV) Update(fn func(Tx) (any, error)) (any, []byte, int, error) {
	return k.update(fn, false)
}

func (k *fdbKV) UpdateHi(fn func(Tx) (any, error)) (any, []byte, int, error) {
	return k.update(fn, true)
}

func (k *fdbKV) ReadHi(fn func(Tx) (any, error)) (any, error) {
	tr, err := k.db.CreateTransaction()
	if err != nil {
		return nil, err
	}
	tr.Options().SetPrioritySystemImmediate()
	for {
		res, err := func() (ret any, e error) {
			defer func() {
				if r := recover(); r != nil {
					fe, ok := r.(fdb.Error)
					if !ok {
						panic(r)
					}
					e = fe
				}
			}()
			return fn(&fdbTx{rt: tr, ro: true})
		}()
		var fe fdb.Error
		if err == nil || !errors.As(err, &fe) {
			return res, err
		}
		if err := tr.OnError(fe).Get(); err != nil {
			return nil, err
		}
	}
}

func (k *fdbKV) update(fn func(Tx) (any, error), hi bool) (any, []byte, int, error) {
	tr, err := k.db.CreateTransaction()
	if err != nil {
		return nil, nil, 0, err
	}
	if hi {
		tr.Options().SetPrioritySystemImmediate()
	}
	if reportConflicts {
		tr.Options().SetReportConflictingKeys()
	}
	attempts := 0
	var vs fdb.FutureKey
	var used bool
	var fnEnd time.Time
	var prevRV int64
	once := func() (ret any, e error) {
		defer func() {
			if r := recover(); r != nil {
				fe, ok := r.(fdb.Error)
				if !ok {
					panic(r)
				}
				e = fe
			}
		}()
		attempts++
		t0 := time.Now()
		if rv, ok := recentRV(); hi && ok && rv > prevRV {
			// liveness lane: start from a read version another
			// transaction got < 1 s ago instead of queueing for a new
			// one, and read data the storage servers already have.
			// Serializable as any read-write txn: every read key is in
			// the conflict set, so a write to it after rv aborts us.
			tr.SetReadVersion(rv)
			prevRV = rv
		} else if v, err := tr.GetReadVersion().Get(); err != nil {
			return nil, err
		} else {
			readStats.grvs.Add(1)
			noteRV(v, t0.UnixNano())
			prevRV = v
		}
		t1 := time.Now()
		txStats.grv.add(t1.Sub(t0))
		t := &fdbTx{rt: tr, t: tr}
		ret, e = fn(t)
		used = t.usedVS
		fnEnd = time.Now()
		txStats.fn.add(fnEnd.Sub(t1))
		if e != nil {
			return ret, e
		}
		if used {
			vs = tr.GetVersionstamp()
		}
		return ret, tr.Commit().Get()
	}
	var res any
	for {
		res, err = once()
		if err == nil {
			break
		}
		var fe fdb.Error
		if !errors.As(err, &fe) {
			break
		}
		txStats.errCode(fe.Code)
		if fe.Code == 1020 && reportConflicts {
			logConflict(tr)
		}
		if err = tr.OnError(fe).Get(); err != nil {
			break
		}
	}
	txStats.updates.Add(1)
	if attempts > 1 {
		txStats.retries.Add(int64(attempts - 1))
	}
	if err != nil {
		return res, nil, attempts, err
	}
	txStats.commit.add(time.Since(fnEnd))
	txStats.observeCommit(time.Since(fnEnd))
	var stamp []byte
	if used && vs != nil {
		s, err := vs.Get()
		if err != nil {
			return res, nil, attempts, err
		}
		stamp = []byte(s)
	}
	return res, stamp, attempts, nil
}

func (k *fdbKV) Read(fn func(Tx) (any, error)) (any, error) {
	readStats.grvs.Add(1)
	return k.db.ReadTransact(func(rt fdb.ReadTransaction) (any, error) {
		return fn(&fdbTx{rt: rt, ro: true})
	})
}

func (k *fdbKV) Watch(key, cur []byte) (<-chan struct{}, func()) {
	ch := make(chan struct{})
	r, err := k.db.Transact(func(tr fdb.Transaction) (any, error) {
		v, err := tr.Get(fdb.Key(key)).Get()
		if err != nil {
			return nil, err
		}
		if !bytes.Equal(v, cur) {
			return nil, nil
		}
		return tr.Watch(fdb.Key(key)), nil
	})
	if err != nil || r == nil {
		close(ch)
		return ch, func() {}
	}
	w := r.(fdb.FutureNil)
	go func() {
		w.Get()
		close(ch)
	}()
	return ch, func() { w.Cancel() }
}

func (k *fdbKV) Close() { k.db.Close() }

// Locate returns the storage servers holding key.
func (k *fdbKV) Locate(key []byte) ([]string, error) {
	r, err := k.db.Transact(func(tr fdb.Transaction) (any, error) {
		return tr.LocalityGetAddressesForKey(fdb.Key(key)).Get()
	})
	if err != nil {
		return nil, err
	}
	return r.([]string), nil
}

// Shards returns the shard boundary keys inside [b, e).
func (k *fdbKV) Shards(b, e []byte) ([][]byte, error) {
	ks, err := k.db.LocalityGetBoundaryKeys(fdb.KeyRange{Begin: fdb.Key(b), End: fdb.Key(e)}, 0, 0)
	if err != nil {
		return nil, err
	}
	out := make([][]byte, len(ks))
	for i, x := range ks {
		out[i] = x
	}
	return out, nil
}

// SFS_CONFLICTS=1: log the key ranges of every conflict (profiling only).
var reportConflicts = os.Getenv("SFS_CONFLICTS") != ""

func logConflict(tr fdb.Transaction) {
	kvs, err := tr.GetRange(fdb.KeyRange{Begin: fdb.Key("\xff\xff/transaction/conflicting_keys/"),
		End: fdb.Key("\xff\xff/transaction/conflicting_keys/\xff")}, fdb.RangeOptions{}).GetSliceWithError()
	if err != nil {
		log.Printf("conflict: (keys unavailable: %v)", err)
		return
	}
	for _, kv := range kvs {
		log.Printf("conflict: %q = %q", kv.Key, kv.Value)
	}
}

// most recent read version this process obtained, and when
type rvAt struct{ v, at int64 }

var lastRVp atomic.Pointer[rvAt]

func lastRVGet() (int64, int64) {
	if p := lastRVp.Load(); p != nil {
		return p.v, p.at
	}
	return 0, 0
}

// noteRV records a read version and when it was requested (its age counts
// from the request: it includes every commit acknowledged before then).
// Version and time move together (one pointer), never backwards.
func noteRV(v, requested int64) {
	n := &rvAt{v, requested}
	for {
		o := lastRVp.Load()
		if o != nil && (v < o.v || (v == o.v && requested <= o.at)) {
			return
		}
		if lastRVp.CompareAndSwap(o, n) {
			return
		}
	}
}

// rvFlight: the GRV a client read is waiting for (singleflight).
var rvMu sync.Mutex
var rvFlight chan struct{}

// cachedRV returns a read version requested no earlier than notBefore,
// sharing the newest one any transaction of this process got, or the GRV in
// flight (force: a new one).
func (k *fdbKV) cachedRV(notBefore int64, force bool) (int64, error) {
	for {
		v, at := lastRVGet()
		if !force && v > 0 && at >= notBefore {
			readStats.cached.Add(1)
			return v, nil
		}
		rvMu.Lock()
		if ch := rvFlight; ch != nil {
			// share the GRV in flight; if it was requested before notBefore
			// it may not include what we need: the loop then takes another
			rvMu.Unlock()
			<-ch
			force = false
			continue
		}
		ch := make(chan struct{})
		t0 := time.Now()
		rvFlight = ch
		rvMu.Unlock()
		tr, err := k.db.CreateTransaction()
		if err == nil {
			v, err = tr.GetReadVersion().Get()
		}
		readStats.grvs.Add(1)
		readStats.fresh.Add(1)
		txStats.grv.add(time.Since(t0))
		if err == nil {
			noteRV(v, t0.UnixNano())
		}
		rvMu.Lock()
		rvFlight = nil
		rvMu.Unlock()
		close(ch)
		return v, err
	}
}

func (k *fdbKV) ReadAt(notBefore int64, fn func(Tx) (any, error)) (any, int64, error) {
	var last error
	for try := 0; try < 10; try++ {
		v, err := k.cachedRV(notBefore, try > 0)
		if err != nil {
			last = err
			continue
		}
		tr, err := k.db.CreateTransaction()
		if err != nil {
			return nil, 0, err
		}
		tr.SetReadVersion(v)
		res, err := func() (ret any, e error) {
			defer func() {
				if r := recover(); r != nil {
					fe, ok := r.(fdb.Error)
					if !ok {
						panic(r)
					}
					e = fe
				}
			}()
			return fn(&fdbTx{rt: tr, ro: true})
		}()
		var fe fdb.Error
		if err == nil || !errors.As(err, &fe) {
			return res, v, err
		}
		txStats.errCode(fe.Code)
		last = err
	}
	return nil, 0, last
}

func recentRV() (int64, bool) {
	v, at := lastRVGet()
	return v, v > 0 && time.Since(time.Unix(0, at)) < time.Second
}
