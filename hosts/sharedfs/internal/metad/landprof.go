package metad

import (
	"fmt"
	"os"
	"sync/atomic"
	"time"
)

// Land profiling (SFS_LANDPROF=1): a Tx wrapper counting reads and
// mutations of each apply transaction, and a per-transaction time split.

var landProf = os.Getenv("SFS_LANDPROF") != ""

type profTx struct {
	Tx
	gets, ranges, muts, bytes atomic.Int64
}

func (t *profTx) Get(k []byte) Future { t.gets.Add(1); return t.Tx.Get(k) }
func (t *profTx) GetRange(b, e []byte, l int) RangeFuture {
	t.ranges.Add(1)
	return t.Tx.GetRange(b, e, l)
}
func (t *profTx) GetRangeRev(b, e []byte, l int) RangeFuture {
	t.ranges.Add(1)
	return t.Tx.GetRangeRev(b, e, l)
}
func (t *profTx) SnapGetRange(b, e []byte, l int) RangeFuture {
	t.ranges.Add(1)
	return t.Tx.SnapGetRange(b, e, l)
}
func (t *profTx) SnapGet(k []byte) Future { t.gets.Add(1); return t.Tx.SnapGet(k) }
func (t *profTx) mut(k, v []byte)         { t.muts.Add(1); t.bytes.Add(int64(len(k) + len(v))) }
func (t *profTx) Set(k, v []byte)         { t.mut(k, v); t.Tx.Set(k, v) }
func (t *profTx) Clear(k []byte)          { t.mut(k, nil); t.Tx.Clear(k) }
func (t *profTx) Add(k []byte, d int64) {
	t.mut(k, make([]byte, 8))
	t.Tx.Add(k, d)
}
func (t *profTx) SetVersionstampedKey(k []byte, off int, v []byte) {
	t.mut(k, v)
	t.Tx.SetVersionstampedKey(k, off, v)
}
func (t *profTx) SetVersionstampedValue(k, v []byte, off int) {
	t.mut(k, v)
	t.Tx.SetVersionstampedValue(k, v, off)
}

// landTxProf: one apply transaction's split.
type landTxProf struct {
	changes                   int
	read, build, body, total  time.Duration // read: waiting on reads; build: mutations; body: fn; total: Update
	gets, ranges, muts, bytes int64
	attempts                  int
}

func (p landTxProf) String() string {
	return fmt.Sprintf("changes=%d total=%v body=%v (reads %v, build %v) commit+grv=%v gets=%d ranges=%d muts=%d bytes=%d (%d B/change) attempts=%d",
		p.changes, p.total.Round(time.Microsecond), p.body.Round(time.Microsecond), p.read.Round(time.Microsecond),
		p.build.Round(time.Microsecond), (p.total - p.body).Round(time.Microsecond), p.gets, p.ranges, p.muts, p.bytes,
		p.bytes/int64(max(p.changes, 1)), p.attempts)
}
