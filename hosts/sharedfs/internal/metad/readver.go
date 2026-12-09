package metad

import (
	"sync/atomic"
	"time"
)

// Read versions for client reads.
//
// A client read (lookup, getattr, readdir, getchunks, getxattrs, statfs) is
// not fenced by leases (lease.go) and does not take a read version of its
// own: it reads at a read version that was REQUESTED AFTER THE READ ARRIVED
// at metad, shared with every other read waiting at that moment (one GRV in
// flight per metad: reads that arrive while it is in flight wait for the
// next one). A read version requested after the read's invocation includes
// every commit acknowledged before it, so reads stay linearizable (the
// checker holds them to that), while the GRV rate is bounded by about one
// per GRV round trip per metad instead of one per read. Any other
// transaction's GRV is shared the same way.

// readStats: client reads served by a shared read version vs. ones whose
// read took a GRV itself, and GRVs taken by this process for any reason.
var readStats struct {
	cached, fresh, grvs atomic.Int64
}

func readStatsOut() map[string]int64 {
	return map[string]int64{"shared_rv": readStats.cached.Load(), "own_rv": readStats.fresh.Load(), "grvs": readStats.grvs.Load()}
}

// clientRead returns a read function for a client read that arrived at
// arrived: it runs at a read version requested no earlier than that.
func (v *Volume) clientRead(arrived time.Time) func(fn func(Tx) (any, error)) (any, error) {
	return func(fn func(Tx) (any, error)) (any, error) {
		res, _, err := v.srv.kv.ReadAt(monoNs(arrived), fn)
		return res, err
	}
}

// monoEpoch: the origin of monoNs (this process's start).
var monoEpoch = time.Now()

// monoNs: t as ns since monoEpoch on the monotonic clock. Read versions are
// timed by it, not by the wall clock (UnixNano drops the monotonic
// reading): a wall clock stepped back would make a read version requested
// before a read arrived look requested after it, and the read could miss a
// commit already acknowledged.
func monoNs(t time.Time) int64 { return int64(t.Sub(monoEpoch)) }
