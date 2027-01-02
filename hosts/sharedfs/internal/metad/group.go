package metad

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Group commit of lease batches. A host client holds many leases (one per
// sandbox dir) and each flushes small batches every few ms, so the batch
// stream is thousands of tiny FDB transactions per second, each paying a
// read version, a prefetch round and a commit. The combiner runs up to
// groupConc group transactions per volume; batches that arrive while those
// are busy queue up and the next free runner commits all of them (up to
// groupMaxOps / groupMaxBytes) in ONE transaction.
//
// Adaptive window. Thousands of leases each flushing a few ops means that
// batches arrive one by one, and with free runners every batch became its
// own transaction (measured: 1.04 batches per transaction, 1.3 ops per
// batch). So a batch that arrives while a group transaction is already in
// flight does not start a new runner at once: it waits up to
// min(commit latency EWMA / 2, groupWinMax) for company, or until
// groupWinBatches batches (or groupMaxOps ops) are queued, and then one
// runner commits them together. It waits only when company is expected:
// batches arrive at least two per window (arrival interval EWMA); a batch
// that arrives when no group transaction is running, or into a sparse
// stream, starts one immediately (no added latency where waiting would not
// group anything). The window costs a batch at most half a commit, and
// saves transactions exactly when commits are slow and batches dense.
//
// Semantics per batch are unchanged: each batch is checked against its own
// lease and idempotency record, applies all-or-nothing, and gets its own
// result. A batch whose op fails is taken out of the group and the group's
// transaction is rerun without it, so nothing of a rejected batch commits.
// Batches of one group share a versionstamp; their events go to one log
// bucket as consecutive parts, in group order. Different leases cover
// disjoint subtrees, so the batches of a group commute and never conflict
// with each other.

const groupWinBatches = 16

var (
	groupWinMax   = 2 * time.Millisecond // tests only change it
	groupConc     = envInt("SFS_GROUP_CONC", 32)
	groupMaxOps   = envInt("SFS_GROUP_OPS", 500)
	groupMaxBytes = envInt("SFS_GROUP_BYTES", 2<<20)
)

func envInt(name string, def int) int {
	if v, err := strconv.Atoi(os.Getenv(name)); err == nil && v > 0 {
		return v
	}
	return def
}

type gbatch struct {
	cid, ep  string
	r        *wire2.ReqL
	opKey    []byte
	bytes    int
	res      *wire2.RespL
	attempts int
	done     chan struct{}
	// cs: the store r.Needs are waited for in the transaction (nil: none,
	// or already stored; chunkwait.go)
	cs *ChunkStore
}

type combiner struct {
	mu      sync.Mutex
	q       []*gbatch
	qops    int            // ops queued (admission: groupMaxQueued)
	sqops   map[string]int // ops queued per client session (sessQueued)
	room    *sync.Cond
	running int
	win     *time.Timer // pending adaptive window (nil = none)
	lastArr time.Time   // last batch arrival
	arrNs   int64       // batch arrival interval EWMA (ns, alpha 1/8)
}

// window: how long a batch may wait for company when a group transaction is
// already in flight.
func groupWindow() time.Duration {
	return min(time.Duration(commitEWMAus.Load())*time.Microsecond/2, groupWinMax)
}

func (v *Volume) submitBatch(g *gbatch) {
	v.combMu.Lock()
	if v.comb == nil {
		v.comb = &combiner{}
		v.comb.room = sync.NewCond(&v.comb.mu)
	}
	cb := v.comb
	v.combMu.Unlock()
	cb.mu.Lock()
	if cb.sqops == nil {
		cb.sqops = map[string]int{}
	}
	sk := g.cid + "\x00" + g.ep
	full := func() bool {
		// per session first (one busy guest of a host waits alone), then
		// the volume-wide bound
		return (cb.sqops[sk] > 0 && cb.sqops[sk]+len(g.r.Ops) > sessQueued) ||
			(cb.qops > 0 && cb.qops+len(g.r.Ops) > groupMaxQueued)
	}
	if full() {
		// backpressure: the sender waits (slower ack) instead of the
		// queue, and every lease's wait in it, growing without bound
		t0 := time.Now()
		for full() {
			cb.room.Wait()
		}
		v.srv.live.batchWaitUs.Add(time.Since(t0).Microseconds())
	}
	cb.q = append(cb.q, g)
	cb.qops += len(g.r.Ops)
	cb.sqops[sk] += len(g.r.Ops)
	now := time.Now()
	if !cb.lastArr.IsZero() {
		d := int64(min(now.Sub(cb.lastArr), time.Second))
		cb.arrNs += (d - cb.arrNs) / 8
	}
	cb.lastArr = now
	start := false
	if lim := int(v.srv.live.groups.limit()); cb.running < lim {
		win := groupWindow()
		switch {
		case cb.running == 0 || win <= 0 || 2*time.Duration(cb.arrNs) > win ||
			len(cb.q) >= groupWinBatches || cb.qops >= groupMaxOps:
			start = true // idle volume, or the window is full: commit now
		case cb.win == nil:
			cb.win = time.AfterFunc(win, func() { v.windowDone(cb) })
		}
	}
	if start {
		cb.running++
		if cb.win != nil {
			cb.win.Stop()
			cb.win = nil
		}
	}
	cb.mu.Unlock()
	if start {
		go v.groupRunner(cb)
	}
	<-g.done
}

// windowDone: the adaptive window ended; commit what queued up (unless a
// runner already took it).
func (v *Volume) windowDone(cb *combiner) {
	cb.mu.Lock()
	cb.win = nil
	start := len(cb.q) > 0 && cb.running < int(v.srv.live.groups.limit())
	if start {
		cb.running++
	}
	cb.mu.Unlock()
	if start {
		v.groupRunner(cb)
	}
}

func (v *Volume) groupRunner(cb *combiner) {
	for {
		cb.mu.Lock()
		if len(cb.q) == 0 || cb.running > int(v.srv.live.groups.limit()) {
			cb.running-- // queue empty, or the admission limit shrank
			cb.mu.Unlock()
			return
		}
		n, ops, bytes := 0, 0, 0
		for n < len(cb.q) {
			g := cb.q[n]
			if n > 0 && (ops+len(g.r.Ops) > groupMaxOps || bytes+g.bytes > groupMaxBytes) {
				break
			}
			ops += len(g.r.Ops)
			bytes += g.bytes
			n++
		}
		gs := append([]*gbatch(nil), cb.q[:n]...)
		cb.q = append(cb.q[:0], cb.q[n:]...)
		cb.qops -= ops
		for _, g := range gs {
			k := g.cid + "\x00" + g.ep
			if cb.sqops[k] -= len(g.r.Ops); cb.sqops[k] <= 0 {
				delete(cb.sqops, k)
			}
		}
		cb.room.Broadcast()
		cb.mu.Unlock()
		v.runGroup(gs)
		for _, g := range gs {
			close(g.done)
		}
	}
}

var errGroupRetry = errors.New("group: a batch failed; rerun without it")

// groupHalvings: lease groups that ran out of time and were run in halves
// ("group_halvings" in /stats).
var groupHalvings atomic.Int64

// groupExclude: the attempt found batch g failing; the runner reruns the
// group without it. The failure travels in the error, not in a map the
// attempt writes: an attempt the store discards (a retry, or a run whose
// reads went stale) must leave no trace.
type groupExclude struct {
	g  *gbatch
	rl *wire2.RespL
}

func (e *groupExclude) Error() string { return errGroupRetry.Error() }
func (e *groupExclude) Unwrap() error { return errGroupRetry }

type groupPanic struct{ err error }

func (g *groupPanic) Error() string { return g.err.Error() }

func (v *Volume) runGroup(all []*gbatch) {
	// one request can be in the queue twice (the client's connection resent
	// it on reconnect while its flusher retried the same id): in one
	// transaction both copies would miss the op record, the second would
	// apply the batch again (EEXIST), and the client got that failure for
	// a batch that committed. Run each request once; copies get its answer.
	gs := all[:0:0]
	dup := map[*gbatch]*gbatch{}
	first := map[string]*gbatch{}
	for _, g := range all {
		if o := first[string(g.opKey)]; o != nil {
			dup[g] = o
			continue
		}
		first[string(g.opKey)] = g
		gs = append(gs, g)
	}
	defer func() {
		for d, o := range dup {
			r := *o.res
			if r.Errno == 0 {
				r.Detail = "replayed"
			}
			d.res = &r
		}
	}()
	excluded := map[*gbatch]*wire2.RespL{}
	t0 := time.Now()
	var tPre, tApply time.Time
	var res any
	var stamp []byte
	var n int
	var err error
	nops := 0
	for _, g := range gs {
		nops += len(g.r.Ops)
	}
	for kvTries := 0; ; {
		res, stamp, n, err = v.srv.kv.Update(func(rtx Tx) (out any, ferr error) {
			defer func() {
				if p := recover(); p != nil {
					if kvRetryPanic(p) {
						panic(p) // the retry loop handles FDB errors
					}
					e, ok := p.(error)
					if !ok {
						e = fmt.Errorf("%v", p)
					}
					out, ferr = nil, &groupPanic{e}
				}
			}()
			return v.groupTxn(rtx, gs, excluded, &tPre, &tApply)
		})
		for _, g := range gs {
			g.attempts += n
		}
		var ge *groupExclude
		if errors.As(err, &ge) {
			excluded[ge.g] = ge.rl
			continue
		}
		if errors.Is(err, errTxnTime) {
			// the store cannot apply this much in one transaction's time
			// (nothing of it committed): the batches run in halves, each
			// half on its own; a lone batch is answered, and its client
			// sends it in halves ("too large", client2 tooBig)
			var rest []*gbatch
			for _, g := range gs {
				if r := excluded[g]; r != nil {
					g.res = r
				} else {
					rest = append(rest, g)
				}
			}
			if len(rest) > 1 {
				groupHalvings.Add(1)
				log.Printf("metad group of %d batches (%d ops) ran out of time: running it in halves", len(rest), nops)
				v.runGroup(rest[:len(rest)/2])
				v.runGroup(rest[len(rest)/2:])
				return
			}
			break
		}
		var gp *groupPanic
		if err == nil || errors.As(err, &gp) || kvTries >= 8 {
			break
		}
		// KV failure (txn timeout, cluster recovering): retry; the op
		// records make a retry after an unknown commit return the
		// stored results
		kvTries++
		v.srv.stats.kvRetries.Add(1)
		time.Sleep(time.Duration(kvTries*kvTries) * 50 * time.Millisecond)
	}
	if d := time.Since(t0); d > slowTxn {
		log.Printf("metad slow group: %d batches %d ops %v attempts=%d err=%v pre=%v apply=%v commit=%v",
			len(gs), nops, d.Round(time.Millisecond), n, err, tPre.Sub(t0).Round(time.Millisecond),
			tApply.Sub(tPre).Round(time.Millisecond), time.Since(tApply).Round(time.Millisecond))
	}
	v.srv.stats.groups.Add(1)
	v.srv.stats.groupBatches.Add(int64(len(gs)))
	results, _ := res.(map[*gbatch]*wire2.RespL)
	for _, g := range gs {
		if r := excluded[g]; r != nil {
			g.res = r
			continue
		}
		if err != nil {
			g.res = resultL(nil, err)
			continue
		}
		r := results[g]
		if r.Errno == 0 && r.Detail != "replayed" && stamp != nil {
			r.Stamp = stampHex(stamp)
		}
		if r.Errno == 0 {
			v.srv.stats.batchOps.Add(int64(len(g.r.Ops)))
			if r.Detail != "replayed" {
				for i := range g.r.Ops {
					if i < len(r.Results) {
						v.afterCommit(&g.r.Ops[i], &r.Results[i])
					}
				}
			}
		}
		g.res = r
	}
}

// groupTxn is one attempt of a group transaction.
func (v *Volume) groupTxn(rtx Tx, gs []*gbatch, excluded map[*gbatch]*wire2.RespL, tPre, tApply *time.Time) (any, error) {
	tx := newCacheTx(rtx)
	now := time.Now().UnixNano()
	results := map[*gbatch]*wire2.RespL{}
	type pend struct {
		op  Future
		lf  leaseFut
		rqt Future // recallOverdue's read, with the others
	}
	fence := tx.Get(v.k.conversion()) // prefetch alongside operation records
	ps := make([]pend, len(gs))
	rqts := map[*gbatch]Future{}
	for i, g := range gs {
		if excluded[g] == nil {
			ps[i] = pend{tx.Get(g.opKey), leaseGet(tx, v.k, g.r.Lease, true), v.recallTimeFut(tx, g.r.Lease)}
			rqts[g] = ps[i].rqt
		}
	}
	must(fence) // cache for roCheck
	var live []*gbatch
	var opss [][]wire2.Req
	var leases []uint64
	for i, g := range gs {
		if excluded[g] != nil {
			continue
		}
		if prev := must(ps[i].op); prev != nil {
			var pr wire2.RespL
			json.Unmarshal(prev[stampLen:], &pr)
			pr.Stamp = stampHex(prev[:stampLen])
			pr.Detail = "replayed"
			results[g] = &pr
			continue
		}
		l, _ := ps[i].lf.get()
		if h := testHookGroupRead; h != nil {
			h(g.r.Lease)
		}
		if l == nil || l.Cid != g.cid || l.Ep != g.ep || l.Gen != g.r.Gen {
			// released, or broken by another client's change after it
			// expired (sticky leases, lease.go): the server state wins
			results[g] = &wire2.RespL{Resp: wire2.Resp{Errno: wire2.ESTALE, Detail: fmt.Sprintf("lease %d gen %d not held", g.r.Lease, g.r.Gen)}}
			continue
		}
		// the row is intact, so nobody else changed the subtree since the
		// grant: commit; the batch renews the lease (reclaims an expired one)
		live = append(live, g)
		opss = append(opss, g.r.Ops)
		leases = append(leases, g.r.Lease)
	}
	lead := &txc{v: v, k: v.k, tx: tx, now: now, batch: true}
	lead.deferUncollapse()
	if len(live) > 0 {
		lead.batchLease = live[0].r.Lease
		lead.cid, lead.ep = live[0].cid, live[0].ep
		lead.prefetchMany(opss, leases)
	}
	*tPre = time.Now()
	for _, g := range live {
		r := g.r
		c := &txc{v: v, k: v.k, tx: tx, cid: g.cid, ep: g.ep, now: now, batch: true, batchLease: r.Lease, uc: lead.uc}
		out := &wire2.RespL{Results: make([]wire2.Resp, 0, len(r.Ops)), Gen: r.Gen}
		for i := range r.Ops {
			c.req = &r.Ops[i]
			rr, err := c.mutate()
			if err != nil {
				var ee *errnoErr
				if errors.As(err, &ee) && ee.r.Errno != 0 {
					rl := &wire2.RespL{Resp: *ee.r, FailAt: i, FailOutside: ee.outside}
					rl.Detail = fmt.Sprintf("batch op %d (%s %s): %s", i, c.req.Op, c.req.Name, ee.r.Detail)
					return nil, &groupExclude{g, rl}
				}
				if errors.As(err, &ee) { // no-op success (e.g. rename onto itself)
					out.Results = append(out.Results, *ee.r)
					continue
				}
				return nil, err
			}
			rr.ID = r.Ops[i].ID
			out.Results = append(out.Results, *rr)
		}
		lead.events = append(lead.events, c.events...)
		lead.dFiles += c.dFiles
		lead.dBytes += c.dBytes
		lead.takeGrow(c)
		rec, _ := json.Marshal(wire2.RespL{Gen: r.Gen})
		tx.SetVersionstampedValue(g.opKey, cat(make([]byte, stampLen), rec), 0)
		// a committed batch is proof the holder is alive: it renews its
		// lease, and reclaims an expired but intact one (sticky leases);
		// atomic max: never lowers, no read, a write conflict for fencing
		if !v.recallOverdueAt(rqts[g], r.Gen, now) { // a release overdue a TTL: no extension (lease.go)
			out.Expires = now + int64(v.ttl())
			tx.Max(v.k.lexp(r.Lease), out.Expires)
		}
		results[g] = out
	}
	*tApply = time.Now()
	// batches that name chunks still being PUT commit only once they are
	// stored (chunkwait.go): wait here, after the work, before the commit
	budget := needsInTxn
	if len(live) > 1 {
		budget = needsInGroup
	}
	until := time.Now().Add(budget)
	for _, g := range live {
		if g.cs != nil && results[g] != nil && results[g].Errno == 0 && !g.cs.awaitAcked(g.r.Needs, until) {
			return nil, &groupExclude{g, needsResp}
		}
	}
	lead.finishUncollapse()
	lead.flushBatchEvents()
	return results, nil
}
