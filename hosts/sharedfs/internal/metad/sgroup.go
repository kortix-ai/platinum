package metad

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Group commit of shared-mode mutations. Writers of one directory that
// many clients share (no lease is granted) send every create and publish
// as its own request, and each was its own transaction: one read version,
// one round of reads and one commit per op, while it held one of the
// shared slots the whole time. Here the shared mutations of a volume queue
// in a combiner, as lease batches do (group.go: the same runners limit and
// adaptive window), and one runner commits up to sgroupMaxOps of them (and
// sgroupMaxBytes) in ONE transaction that holds ONE shared slot.
//
// Semantics per op are the single-op path's:
//   - The ops run one after another in arrival order, each on the state the
//     ops before it left, so ops of one group never conflict with each
//     other (and two ops on one inode or dentry never meet in one group:
//     each holds its keys' queues, liveness.go keyq, until it is answered).
//   - Each op runs in its own write layer over the group's transaction
//     (wlayer.go): an op that fails (errno, a lease that fences it, a
//     store-independent error) leaves nothing behind and gets its own
//     answer; the others commit.
//   - Each committed op writes its own idempotency record; a group whose
//     commit outcome is unknown runs again (the store's retry), and ops
//     that did commit find their records. An op whose group failed in the
//     store is answered as a store error, which do() retries (the record
//     answers it if the group did commit).
//   - Events: every committed op's events go to one log entry of the
//     group's versionstamp as consecutive parts (lease.go
//     flushBatchEvents), in group order. Every op of the group answers with
//     that stamp and its place among the committed ops (Resp.Seq), as hot
//     file groups do. A failed or no-op answer of an op that ran after a
//     committed one rests on that op's writes: its At is the group's stamp.
//   - Fencing is the single op's (leases read with their expiry in the
//     conflict set), not a lease batch's.
//
// Postgres groups every Update of a volume itself (SFS_PG_STAMP=group,
// kv_pgs.go: per-fn write layers in one transaction under the volume
// lock); grouping here as well would hand it one fn of many ops, which
// serialises them in one connection and loses its pre-run parallelism.
// The SERIALIZABLE modes would see a group abort for any op's predicate
// conflict. So shared groups run on stores that commit each transaction
// on its own (FoundationDB, memory).

var (
	// ops per shared group transaction; 1: every op its own transaction
	sgroupMaxOps   = envInt("SFS_SHARED_GROUP_OPS", 128)
	sgroupMaxBytes = envInt("SFS_SHARED_GROUP_BYTES", 1<<20)
)

var sharedGroups, sharedGroupOps atomic.Int64

// testSharedWindow: tests only (also from other packages): every shared
// mutation waits this long (ns) for company, so a fast store forms groups.
var testSharedWindow atomic.Int64

// SetTestSharedWindow: tests only: hold shared mutations d for company
// (0: the adaptive window).
func SetTestSharedWindow(d time.Duration) { testSharedWindow.Store(int64(d)) }

// testSharedHold: tests only: runs in each shared group transaction's slot
// (a slow store's commit).
var testSharedHold atomic.Pointer[func(vol string)]

// testNoCasSolo: tests of the hot-file queue: every conditional publish
// goes to it, a lone one too.
var testNoCasSolo atomic.Bool

// SharedGroupStats: shared group transactions and the ops they carried.
func SharedGroupStats() (groups, ops int64) { return sharedGroups.Load(), sharedGroupOps.Load() }

type sgOp struct {
	cid, ep string
	req     *wire2.Req
	opKey   []byte
	bytes   int
	done    chan struct{}

	// answer
	resp      *wire2.Resp
	committed bool // applied by this group (afterCommit runs)
	after     bool // ran after a committed op of its group (At = stamp)
	le        *leasedErr
	kv        bool // a store error: nothing is known to have committed
	shed      bool // no slot in time: nothing done
	attempts  int
}

type sgComb struct {
	mu      sync.Mutex
	q       []*sgOp
	running int
	win     *time.Timer
	lastArr time.Time
	arrNs   int64
}

// sharedGroupOn: shared mutations of this volume run in groups.
func (v *Volume) sharedGroupOn() bool {
	if sgroupMaxOps <= 1 {
		return false
	}
	_, pg := v.srv.kv.(*pgKV)
	return !pg
}

// casSolo: a conditional publish (a hot-file op, hotfile.go) on an inode
// that no other op is writing on this metad runs as one op of a shared
// group: a sandbox's publish of its own file is the common case, and as a
// hot-file group of one it was a transaction of its own. The inode turns
// hot (its queue, its turns) as soon as a second writer meets the first:
// a publish that finds one in flight here, or a queue, goes to the queue.
func (v *Volume) casSolo(req *wire2.Req) bool {
	if req.Op != wire2.OPublish || !v.sharedGroupOn() || testNoCasSolo.Load() {
		return false
	}
	v.hmu.Lock()
	defer v.hmu.Unlock()
	if v.hot[req.Ino] != nil || v.casPend[req.Ino] > 0 {
		return false
	}
	if v.casPend == nil {
		v.casPend = map[uint64]int{}
	}
	v.casPend[req.Ino]++
	return true
}

func (v *Volume) casSoloDone(ino uint64) {
	v.hmu.Lock()
	if v.casPend[ino]--; v.casPend[ino] <= 0 {
		delete(v.casPend, ino)
	}
	v.hmu.Unlock()
}

func sgOpBytes(r *wire2.Req) int {
	return 256 + len(r.Data) + len(r.Name) + len(r.Name2) + len(r.Target)
}

// sharedGroupDo runs one shared mutation through the volume's group
// combiner; the answer has attempt()'s shape.
func (v *Volume) sharedGroupDo(cid, ep string, req *wire2.Req, opKey []byte) (*kvResp, int, *leasedErr) {
	o := &sgOp{cid: cid, ep: ep, req: req, opKey: opKey, bytes: sgOpBytes(req), done: make(chan struct{})}
	v.submitShared(o)
	<-o.done
	if o.le != nil {
		return nil, o.attempts, o.le
	}
	if o.shed {
		return &kvResp{shed: true}, o.attempts, nil
	}
	r := &kvResp{Resp: *o.resp, KV: o.kv}
	if o.committed {
		v.afterCommit(req, &r.Resp)
	}
	return r, o.attempts, nil
}

func (v *Volume) submitShared(o *sgOp) {
	v.combMu.Lock()
	if v.scomb == nil {
		v.scomb = &sgComb{}
	}
	cb := v.scomb
	v.combMu.Unlock()
	cb.mu.Lock()
	cb.q = append(cb.q, o)
	now := time.Now()
	if !cb.lastArr.IsZero() {
		d := int64(min(now.Sub(cb.lastArr), time.Second))
		cb.arrNs += (d - cb.arrNs) / 8
	}
	cb.lastArr = now
	start := false
	if lim := int(v.srv.live.groups.limit()); cb.running < lim {
		win := groupWindow()
		forced := false
		if w := testSharedWindow.Load(); w > 0 {
			win, forced = time.Duration(w), true
		}
		switch {
		case !forced && (cb.running == 0 || win <= 0 || 2*time.Duration(cb.arrNs) > win) || len(cb.q) >= sgroupMaxOps:
			start = true // idle, sparse, or a full group: commit now
		case cb.win == nil:
			cb.win = time.AfterFunc(win, func() { v.sharedWindowDone(cb) })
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
		go v.sharedRunner(cb)
	}
}

func (v *Volume) sharedWindowDone(cb *sgComb) {
	cb.mu.Lock()
	cb.win = nil
	start := len(cb.q) > 0 && cb.running < int(v.srv.live.groups.limit())
	if start {
		cb.running++
	}
	cb.mu.Unlock()
	if start {
		v.sharedRunner(cb)
	}
}

func (v *Volume) sharedRunner(cb *sgComb) {
	for {
		cb.mu.Lock()
		if len(cb.q) == 0 || cb.running > int(v.srv.live.groups.limit()) {
			cb.running--
			cb.mu.Unlock()
			return
		}
		n, bytes := 0, 0
		for n < len(cb.q) && n < sgroupMaxOps {
			if n > 0 && bytes+cb.q[n].bytes > sgroupMaxBytes {
				break
			}
			bytes += cb.q[n].bytes
			n++
		}
		os := append([]*sgOp(nil), cb.q[:n]...)
		cb.q = append(cb.q[:0], cb.q[n:]...)
		cb.mu.Unlock()
		v.runShared(os)
		for _, o := range os {
			close(o.done)
		}
	}
}

// runShared commits one group (one shared slot for the whole transaction).
func (v *Volume) runShared(os []*sgOp) {
	l := &v.srv.live
	t0 := time.Now()
	org := v.tenant()
	ok := l.shared.acquire(org, sharedMaxWait)
	l.sharedWaitUs.Add(time.Since(t0).Microseconds())
	if !ok {
		for _, o := range os {
			o.shed = true
		}
		return
	}
	defer l.shared.release(org)
	if h := testSharedHold.Load(); h != nil {
		(*h)(v.name) // a slow commit, holding the slot
	}
	// a request queued twice (resent on reconnect while the first copy
	// waits): run it once, the copy gets its answer
	run := os[:0:0]
	dup := map[*sgOp]*sgOp{}
	first := map[string]*sgOp{}
	for _, o := range os {
		if f := first[string(o.opKey)]; f != nil {
			dup[o] = f
			continue
		}
		first[string(o.opKey)] = o
		run = append(run, o)
	}
	res, stamp, n, err := v.srv.kv.Update(func(rtx Tx) (out any, ferr error) {
		defer func() {
			if p := recover(); p != nil {
				if kvRetryPanic(p) {
					panic(p) // the store's retry loop handles it
				}
				e, ok := p.(error)
				if !ok {
					e = fmt.Errorf("%v", p)
				}
				out, ferr = nil, &groupPanic{e}
			}
		}()
		return v.sharedTxn(rtx, run)
	})
	if err != nil && errors.Is(err, errTxnTime) && len(run) > 1 {
		// nothing committed; run the ops in halves
		log.Printf("metad shared group of %d ops ran out of time: running it in halves", len(run))
		v.runShared(run[:len(run)/2])
		v.runShared(run[len(run)/2:])
		v.sharedDups(dup)
		return
	}
	sharedGroups.Add(1)
	sharedGroupOps.Add(int64(len(run)))
	outs, _ := res.(map[*sgOp]*sgOut)
	st := ""
	if stamp != nil {
		st = stampHex(stamp)
	}
	for _, o := range run {
		o.attempts += n
		if err != nil {
			o.resp, o.kv = result(nil, err), !errors.As(err, new(*groupPanic))
			if o.resp.Errno == 0 {
				o.resp.Errno = wire2.EIO
			}
			continue
		}
		out := outs[o]
		o.resp, o.le, o.committed, o.kv = out.resp, out.le, out.committed, out.kv
		if o.resp == nil {
			o.resp = &wire2.Resp{}
		}
		switch {
		case out.committed && st != "":
			o.resp.Stamp = st
		case out.after && st != "" && o.le == nil:
			// the answer rests on writes of ops committed before it in
			// this group: as of the group's stamp
			o.resp.At = st
		}
	}
	v.sharedDups(dup)
}

func (v *Volume) sharedDups(dup map[*sgOp]*sgOp) {
	for d, f := range dup {
		d.attempts, d.le, d.kv, d.shed = f.attempts, f.le, f.kv, f.shed
		if f.resp != nil {
			r := *f.resp
			if r.Errno == 0 && f.committed {
				r.Detail = "replayed"
			}
			d.resp = &r
		}
	}
}

type sgOut struct {
	resp      *wire2.Resp
	committed bool
	after     bool
	le        *leasedErr
	kv        bool
}

// sharedTxn is one attempt of a group transaction (pure: the store may run
// it again).
func (v *Volume) sharedTxn(rtx Tx, os []*sgOp) (any, error) {
	tx := newCacheTx(rtx)
	now := time.Now().UnixNano()
	outs := make(map[*sgOp]*sgOut, len(os))
	fence := tx.Get(v.k.conversion()) // prefetch alongside operation records
	recF := make([]Future, len(os))
	for i, o := range os {
		recF[i] = tx.Get(o.opKey)
	}
	lead := &txc{v: v, k: v.k, tx: tx, now: now, grouped: true}
	lead.deferUncollapse()
	reqs := make([]wire2.Req, 0, len(os))
	for _, o := range os {
		reqs = append(reqs, *o.req)
	}
	if len(os) > 1 {
		lead.cid, lead.ep = os[0].cid, os[0].ep
		lead.prefetchMany([][]wire2.Req{reqs}, nil)
	} else {
		lead.prefetchOne(reqs[0])
	}
	must(fence) // cache for roCheck
	var headF Future
	head := func() string {
		if headF == nil {
			headF = tx.SnapGet(v.k.head())
		}
		return stampHex(must(headF))
	}
	seq, committed := 0, false
	for i, o := range os {
		out := &sgOut{after: committed}
		outs[o] = out
		if prev := must(recF[i]); prev != nil {
			var pr wire2.Resp
			if json.Unmarshal(prev[stampLen:], &pr) != nil {
				out.resp = &wire2.Resp{Errno: wire2.EIO, Detail: "bad op record"}
				continue
			}
			pr.Stamp = stampHex(prev[:stampLen])
			out.resp, out.after = &pr, false
			continue
		}
		if fr := v.k.forgotten(tx, o.req); fr != nil {
			fr.At = head()
			out.resp = fr
			continue
		}
		if o.req.Dl != 0 && time.Now().UnixNano() > o.req.Dl {
			out.resp = &wire2.Resp{Errno: wire2.ETIMEDOUT, Detail: "client deadline passed: not applied", At: head()}
			continue
		}
		layer := newWlayer(tx)
		c := &txc{v: v, k: v.k, tx: layer, req: o.req, cid: o.cid, ep: o.ep, now: now, grouped: true}
		c.uc = &ucState{seen: map[string]bool{}, deferred: true, parent: lead.uc, hist: lead.uc.hist}
		res, err, panicked := sharedOne(c)
		if err != nil {
			var le *leasedErr
			var ee *errnoErr
			switch {
			case errors.As(err, &le):
				out.le = le
			case errors.As(err, &ee):
				r := *ee.r
				if r.At == "" {
					r.At = head()
				}
				out.resp = &r
			default:
				// a store error a fresh attempt may not repeat (do()
				// retries it); a panic is this op's own failure
				out.resp, out.kv = result(nil, err), !panicked
				if out.resp.Errno == 0 {
					out.resp.Errno = wire2.EIO
				}
			}
			continue
		}
		if !res.Void {
			res.Seq = seq
			seq++
		}
		b, _ := json.Marshal(res)
		layer.SetVersionstampedValue(o.opKey, cat(make([]byte, stampLen), b), 0)
		layer.merge()
		if out.resp = res; res.Void { // nothing but its record: no event has this stamp
			continue
		}
		c.uc.mergeUp()
		lead.events = append(lead.events, c.events...)
		lead.dFiles += c.dFiles
		lead.dBytes += c.dBytes
		lead.takeGrow(c)
		out.resp, out.committed, out.after = res, true, false
		committed = true
	}
	lead.finishUncollapse()
	lead.flushBatchEvents()
	return outs, nil
}

// sharedOne runs one op of a group in its layer (c.tx). A store error
// (FoundationDB retryable) goes on up to the store's retry loop; any other
// panic is this op's failure alone.
func sharedOne(c *txc) (res *wire2.Resp, err error, panicked bool) {
	defer func() {
		if p := recover(); p != nil {
			if kvRetryPanic(p) {
				panic(p)
			}
			e, ok := p.(error)
			if !ok {
				e = fmt.Errorf("%v", p)
			}
			if kp, ok := p.(kvPanic); ok {
				e = kp.err
			}
			res, err, panicked = nil, e, true
		}
	}()
	res, err = c.mutate()
	if err != nil {
		return nil, err, false
	}
	c.finishUncollapse()
	return res, nil, false
}
