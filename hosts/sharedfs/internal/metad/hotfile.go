package metad

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/clist"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Hot files: many writers on one inode.
//
// A shared log that thousands of sandboxes append to, or a ref they all
// compare-and-swap, used to serialise per inode three times over: the
// client held the file lock across the publish round trip, each append was
// a conditional publish of the WHOLE file (BaseVer) that lost to every other
// writer's commit (ESTALE, then getattr + rebase + resend), and metad ran
// the survivors one transaction at a time behind a per-key mutex. Measured:
// 1,000 appends/s onto 8 files and 1,000 CAS/s onto 16 refs saturated four
// metads on retry traffic.
//
// Here metad keeps one queue per hot inode. One runner per inode takes
// everything queued (up to hotMaxOps, all of one kind) and commits it as ONE
// transaction, in arrival order:
//   - OAppend: metad assigns the offsets. The inode and its bytes are read
//     once, every append of the group is laid down after the previous one,
//     the inode, one history row and one content row are written once, and
//     each append gets its own idempotency record, its own event and its
//     own offset. Appends never conflict with each other, so there is no
//     retry at all.
//   - conditional OPublish (BaseVer, inline data): evaluated one after the
//     other inside the transaction; the first whose BaseVer matches wins,
//     the others get ESTALE with the CURRENT inode and bytes (as of their
//     place in the order), so a loser recomputes and resends without a
//     getattr, and it waits in the queue instead of racing in FoundationDB.
//
// Contract: every op keeps its single-op semantics and is linearized at the
// group's commit in queue order (Resp.Seq = its place among the group's
// committed ops; its event is at that place under the shared Stamp). An op
// fenced by another client's lease leaves the group and runs through the
// classic path (recall, wait). A queue longer than hotMaxQueue, or whose
// head has waited hotMaxWait, sheds new arrivals with EBUSY "shed" and a
// retry hint (Resp.RetryMs): nothing done, the client waits and resends.

var (
	hotOn       = envInt("SFS_HOTFILE", 1) == 1
	hotMaxOps   = envInt("SFS_HOT_OPS", 512)
	hotMaxQueue = envInt("SFS_HOT_QUEUE", 4096)
	hotMaxWait  = time.Duration(envInt("SFS_HOT_WAIT_MS", 2000)) * time.Millisecond
	hotTurns    = envInt("SFS_HOT_TURNS", 1) == 1
)

type hotOp struct {
	cid, ep   string
	req       *wire2.Req
	opKey     []byte
	t0        time.Time
	resp      *wire2.Resp
	fallback  bool // fenced by a lease: run it through the classic path
	attempts  int
	done      chan struct{}
	turn      chan struct{} // parked compare-and-swap loser: closed at its turn
	turnState *wire2.Resp   // its answer, when the win that released it knew the state
}

type hotQ struct {
	q       []*hotOp
	running bool
	// compare-and-swap turns: one loser at a time is answered and may
	// retry (the turn); the others wait here (parked) instead of retrying
	// blind into versions they will lose again. A win on the inode, or the
	// turn running out, answers the next parked loser with the current
	// value. Advisory only: every compare-and-swap is still checked
	// against the version at commit, so a turn never decides a winner.
	tmu       sync.Mutex
	turnUntil time.Time
	turnAt    time.Time // when the current turn was granted
	turnNs    int64     // EWMA of grant -> win
	parked    []*hotOp
	idle      time.Time // when the runner last went idle (v.hmu)
}

// hotPrune drops queues idle for 10 s once there are many. v.hmu held.
func (v *Volume) hotPrune() {
	if len(v.hot) < 1024 || time.Since(v.hotPruned) < time.Second {
		return
	}
	v.hotPruned = time.Now()
	for ino, hq := range v.hot {
		hq.tmu.Lock()
		parked := len(hq.parked)
		hq.tmu.Unlock()
		if !hq.running && len(hq.q) == 0 && parked == 0 && time.Since(hq.idle) > 10*time.Second {
			delete(v.hot, ino)
		}
	}
}

// hotTurn: how long a loser that was answered has to come back before the
// next parked loser is answered; hotParkMax: the longest a loser is parked.
var (
	hotTurn    = time.Duration(envInt("SFS_HOT_TURN_MS", 20)) * time.Millisecond
	hotParkMax = time.Duration(envInt("SFS_HOT_PARK_MS", 5000)) * time.Millisecond
)

// casDone: a compare-and-swap on hq finished with resp. A win passes the
// turn on; a loss either takes the free turn (answered now) or parks until
// it is its turn, and is then answered with the value current at that
// moment. Returns the answer to send.
func (v *Volume) casDone(ino uint64, hq *hotQ, op *hotOp, resp *wire2.Resp) *wire2.Resp {
	if !hotTurns {
		return resp
	}
	switch resp.Errno {
	case 0:
		if resp.Detail == "replayed" {
			// a resend of an earlier win: the state it left may be long
			// gone, so it is no news for a parked loser
			return resp
		}
		hq.tmu.Lock()
		if !hq.turnAt.IsZero() { // grant -> win: how long a turn takes
			d := int64(time.Since(hq.turnAt))
			hq.turnNs += (d - hq.turnNs) / 4
			hq.turnAt = time.Time{}
		}
		hq.turnUntil = time.Time{}
		next := hq.popParked()
		if next != nil && resp.Inode != nil {
			// the next loser is answered with the state this win left: it
			// was parked before the winning group's transaction started,
			// so that state is current at a point inside its window
			cp := *resp.Inode
			cp.Inline = append([]byte(nil), op.req.Data...)
			next.turnState = &wire2.Resp{Errno: wire2.ESTALE, Detail: fmt.Sprintf("base ver %d, current %d (after its turn)", next.req.BaseVer, cp.Ver), Inode: &cp, At: resp.Stamp}
		}
		hq.tmu.Unlock()
		if next != nil {
			close(next.turn)
		}
		return resp
	case wire2.ESTALE:
	default:
		return resp
	}
	now := time.Now()
	hq.tmu.Lock()
	if now.After(hq.turnUntil) {
		hq.grant(now)
		hq.tmu.Unlock()
		return resp
	}
	op.turn = make(chan struct{})
	hq.parked = append(hq.parked, op)
	wait := hq.turnUntil.Sub(now)
	hq.tmu.Unlock()
	hotParked.Add(1)
	limit := time.NewTimer(hotParkMax)
	defer limit.Stop()
	if op.req.Dl != 0 {
		if d := time.Until(time.Unix(0, op.req.Dl)) - 50*time.Millisecond; d < hotParkMax {
			limit.Reset(max(d, 0))
		}
	}
	for {
		t := time.NewTimer(wait)
		select {
		case <-op.turn:
			t.Stop()
		case <-limit.C:
			t.Stop()
			hq.tmu.Lock()
			hq.unpark(op)
			hq.tmu.Unlock()
			return v.casCurrent(ino, op, resp)
		case <-t.C:
			// the turn ran out (its holder did not come back): take it
			// if we are first in line, else wait on
			hq.tmu.Lock()
			now := time.Now()
			if now.After(hq.turnUntil) && len(hq.parked) > 0 && hq.parked[0] == op {
				hq.parked = hq.parked[1:]
			} else {
				wait = max(hq.turnUntil.Sub(now), time.Millisecond)
				hq.tmu.Unlock()
				continue
			}
			hq.tmu.Unlock()
		}
		break
	}
	hq.tmu.Lock()
	hq.grant(time.Now())
	st := op.turnState
	hq.tmu.Unlock()
	if st != nil {
		return st
	}
	return v.casCurrent(ino, op, resp)
}

// grant gives the turn to the loser being answered now: it lasts about
// three observed turns (answer, the client's retry, its commit), within
// [hotTurn, 10 hotTurn]. hq.tmu held.
func (hq *hotQ) grant(now time.Time) {
	hq.turnAt = now
	hq.turnUntil = now.Add(min(max(3*time.Duration(hq.turnNs), hotTurn), 10*hotTurn))
}

func (hq *hotQ) popParked() *hotOp {
	if len(hq.parked) == 0 {
		return nil
	}
	o := hq.parked[0]
	hq.parked = hq.parked[1:]
	return o
}

func (hq *hotQ) unpark(op *hotOp) {
	for i, o := range hq.parked {
		if o == op {
			hq.parked = append(hq.parked[:i], hq.parked[i+1:]...)
			return
		}
	}
}

// casCurrent answers a parked loser ESTALE with the inode as a read that
// starts now sees it (current at a point inside its window); old is its
// first answer, sent if the read fails.
func (v *Volume) casCurrent(ino uint64, op *hotOp, old *wire2.Resp) *wire2.Resp {
	r, err := v.clientRead(time.Now())(func(tx Tx) (any, error) {
		c := &txc{v: v, k: v.k, tx: tx, req: op.req, now: time.Now().UnixNano()}
		in := c.inode(ino)
		if in == nil {
			return nil, fail(wire2.ENOENT, "ino %d", ino)
		}
		return &wire2.Resp{Inode: c.withBytes(in), At: stampHex(must(tx.SnapGet(v.k.head())))}, nil
	})
	cur := result(r, err)
	switch {
	case err != nil:
		return old
	case cur.Errno != 0:
		return cur
	case cur.Inode.Ver == op.req.BaseVer:
		return old // cannot happen: its base lost and versions only grow
	}
	return &wire2.Resp{Errno: wire2.ESTALE, Detail: fmt.Sprintf("base ver %d, current %d (after its turn)", op.req.BaseVer, cur.Inode.Ver), Inode: cur.Inode, At: cur.At}
}

// testHotGroup: tests only: called by a hot runner before a group is admitted
// ("admit") and once its transaction's start time is taken ("txn").
var testHotGroup func(stage string)

// hot-file stats (process-wide)
var hotGroups, hotOps, hotShed, hotFallback, hotFastFail, hotParked atomic.Int64

// hotRoundUs: EWMA of a group transaction's duration (retry hints).
var hotRoundUs atomic.Int64

func hotEligible(req *wire2.Req) bool {
	if !hotOn {
		return false
	}
	switch req.Op {
	case wire2.OAppend:
		return true
	case wire2.OPublish:
		return req.BaseVer != 0 && len(req.Chunks) == 0 && req.HeldVer == 0
	}
	return false
}

func hotKind(req *wire2.Req) byte {
	if req.Op == wire2.OAppend {
		return 'a'
	}
	return 'p'
}

// hotDo queues req on its inode and waits for the group that commits it.
// ok = false: the op was fenced by a lease; run it through the classic path.
func (v *Volume) hotDo(cid, ep string, req *wire2.Req) (*wire2.Resp, int, bool) {
	op := &hotOp{cid: cid, ep: ep, req: req, opKey: v.k.op(cid, ep, req.ID), t0: time.Now(), done: make(chan struct{})}
	v.hmu.Lock()
	if v.hot == nil {
		v.hot = map[uint64]*hotQ{}
	}
	hq := v.hot[req.Ino]
	if hq == nil {
		v.hotPrune()
		hq = &hotQ{}
		v.hot[req.Ino] = hq
	}
	if n := len(hq.q); n >= hotMaxQueue || (n > 0 && time.Since(hq.q[0].t0) > hotMaxWait) {
		v.hmu.Unlock()
		hotShed.Add(1)
		v.srv.live.shed.Add(1)
		// drain estimate: the rounds the queue ahead needs
		rounds := int64(n/hotMaxOps + 1)
		ms := int(min(max(rounds*hotRoundUs.Load()/1000, 10), 1000))
		return &wire2.Resp{Errno: wire2.EBUSY, Detail: fmt.Sprintf("metad overloaded: hot inode %d queue %d, shed", req.Ino, n), RetryMs: ms}, 0, true
	}
	hq.q = append(hq.q, op)
	start := !hq.running
	hq.running = true
	v.hmu.Unlock()
	if start {
		go v.hotRunner(req.Ino, hq)
	}
	<-op.done
	if op.fallback {
		hotFallback.Add(1)
		return nil, 0, false
	}
	if hotKind(req) == 'p' {
		return v.casDone(req.Ino, hq, op, op.resp), op.attempts, true
	}
	return op.resp, op.attempts, true
}

func (v *Volume) hotRunner(ino uint64, hq *hotQ) {
	// the state the last compare-and-swap group left (with its bytes),
	// when its transaction started, and its commit stamp
	var last *wire2.Inode
	var lastStart time.Time
	var lastStamp string
	for {
		v.hmu.Lock()
		if len(hq.q) == 0 {
			hq.running = false
			// the queue (and its turn state) stays while the inode is
			// hot; idle ones are dropped by hotPrune
			hq.idle = time.Now()
			v.hmu.Unlock()
			return
		}
		k := hotKind(hq.q[0].req)
		n := 0
		for n < len(hq.q) && n < hotMaxOps && hotKind(hq.q[n].req) == k {
			n++
		}
		ops := append([]*hotOp(nil), hq.q[:n]...)
		hq.q = append(hq.q[:0], hq.q[n:]...)
		v.hmu.Unlock()
		if k == 'p' && last != nil {
			// losers answered without a transaction: an op that arrived
			// before the last group's transaction started and names an
			// older version cannot win; the state that group left is
			// the current value at a point inside its window (that
			// commit, after its arrival). It retries with it at once
			// instead of riding a transaction it is bound to lose.
			// An op that arrived later but names a version older than
			// that state can never win either; it only needs the current
			// value, from a read that starts after it arrived. Those
			// reads run beside the runner (read-only: nothing to order),
			// so the next group is free for the resends that can win.
			// Either may be a resend of a compare-and-swap that already
			// won (its answer lost with a connection: a guest or hostd
			// reconnect, a metad failover): its base version is old
			// BECAUSE it won, so the same read looks up its idempotency
			// record first and answers that.
			keep := ops[:0]
			var stale []*hotOp
			for _, o := range ops {
				switch {
				case o.t0.Before(lastStart) && o.req.BaseVer != last.Ver:
					cp := *last
					o.resp = &wire2.Resp{Errno: wire2.ESTALE, Detail: fmt.Sprintf("base ver %d, current %d", o.req.BaseVer, last.Ver), Inode: &cp, At: lastStamp}
					stale = append(stale, o)
				case o.req.BaseVer < last.Ver:
					stale = append(stale, o)
				default:
					keep = append(keep, o)
				}
			}
			if len(stale) > 0 {
				go v.hotStale(ino, stale)
			}
			if ops = keep; len(ops) == 0 {
				continue
			}
		}
		if testHotGroup != nil {
			testHotGroup("admit")
		}
		l := &v.srv.live
		if !l.shared.acquire(v.tenant(), sharedMaxWait) {
			l.shed.Add(1)
			for _, o := range ops {
				o.resp = &wire2.Resp{Errno: wire2.EBUSY, Detail: "metad overloaded: shared op shed, retry", RetryMs: 100}
				close(o.done)
			}
			continue
		}
		t0 := time.Now()
		if testHotGroup != nil {
			testHotGroup("txn")
		}
		fin, stamp := v.runHot(k, ops)
		last, lastStart, lastStamp = nil, time.Time{}, ""
		if k == 'p' && fin != nil {
			last, lastStart, lastStamp = fin, t0, stamp
		}
		us := time.Since(t0).Microseconds()
		o := hotRoundUs.Load()
		hotRoundUs.Store(o + (us-o)/8)
		l.shared.release(v.tenant())
		for _, o := range ops {
			close(o.done)
		}
	}
}

// hotStale answers compare-and-swaps that cannot win (their base version
// is older than one already committed) from one read-only transaction that
// starts after they all arrived: an op whose idempotency record exists
// committed earlier (a resend) and gets that answer; any other loses, with
// the answer it already has (o.resp: the state the last group left) or else
// ESTALE and the current inode.
func (v *Volume) hotStale(ino uint64, ops []*hotOp) {
	type staleRead struct {
		cur  *wire2.Resp
		recs [][]byte
		gone []*wire2.Resp // forgotten
	}
	r, err := v.clientRead(time.Now())(func(tx Tx) (any, error) {
		recF := make([]Future, len(ops))
		for i, o := range ops {
			recF[i] = tx.SnapGet(o.opKey)
		}
		sr := &staleRead{recs: make([][]byte, len(ops)), gone: make([]*wire2.Resp, len(ops))}
		c := &txc{v: v, k: v.k, tx: tx, req: ops[0].req, now: time.Now().UnixNano()}
		if in := c.inode(ino); in == nil {
			sr.cur = &wire2.Resp{Errno: wire2.ENOENT, Detail: fmt.Sprintf("ino %d", ino)}
		} else {
			var hd []byte
			if f := tx.SnapGet(v.k.head()); f != nil {
				hd = must(f)
			}
			sr.cur = &wire2.Resp{Inode: c.withBytes(in), At: stampHex(hd)}
		}
		for i, o := range ops {
			if sr.recs[i] = must(recF[i]); sr.recs[i] == nil {
				sr.gone[i] = v.k.forgotten(tx, o.req)
			}
		}
		return sr, nil
	})
	sr, _ := r.(*staleRead)
	for i, o := range ops {
		var rr wire2.Resp
		switch {
		case err != nil || sr == nil:
			// the read failed (store busy or recovering): this may be a
			// resend whose first copy committed, so "nothing done" would
			// be a lie; the client re-sends the same id
			rr = wire2.Resp{Errno: wire2.EUNKNOWN, Detail: "metad overloaded: hot inode read failed, outcome unknown, re-send"}
		case sr.recs[i] != nil:
			rr = *hotReplay(sr.recs[i])
		case sr.gone[i] != nil:
			rr = *sr.gone[i]
		case o.resp != nil: // the state the last group left
			rr = *o.resp
		case sr.cur.Errno != 0:
			rr = *sr.cur
		case sr.cur.Inode.Ver == o.req.BaseVer: // cannot happen (versions only grow); be exact anyway
			rr = wire2.Resp{Errno: wire2.EBUSY, Detail: "metad overloaded: hot inode raced, shed", RetryMs: 1}
		default:
			cp := *sr.cur.Inode
			rr = wire2.Resp{Errno: wire2.ESTALE, Detail: fmt.Sprintf("base ver %d, current %d", o.req.BaseVer, cp.Ver), Inode: &cp, At: sr.cur.At}
		}
		o.resp = &rr
		hotFastFail.Add(1)
		close(o.done)
	}
}

// hotReplay: the answer a committed hot op's idempotency record holds.
func hotReplay(prev []byte) *wire2.Resp {
	var rec hotRec
	if json.Unmarshal(prev[stampLen:], &rec) != nil {
		return &wire2.Resp{Errno: wire2.EIO, Detail: "bad op record"}
	}
	return &wire2.Resp{Inode: rec.Inode, Off: rec.Off, Seq: rec.Seq, Stamp: stampHex(prev[:stampLen]), Detail: "replayed", Errno: rec.Errno, Void: rec.Void}
}

var errHotRetry = errors.New("hot: an op left the group; rerun without it")

// runHot commits one group. For a compare-and-swap group it returns the
// file as the transaction left it, with its bytes (nil if unknown), and the
// commit stamp ("" if nothing committed).
func (v *Volume) runHot(kind byte, all []*hotOp) (*wire2.Inode, string) {
	// one request can be queued twice (a resend after a reconnect while
	// the first copy still waits): run it once, copies get its answer
	ops := all[:0:0]
	dup := map[*hotOp]*hotOp{}
	first := map[string]*hotOp{}
	for _, o := range all {
		if f := first[string(o.opKey)]; f != nil {
			dup[o] = f
			continue
		}
		first[string(o.opKey)] = o
		ops = append(ops, o)
	}
	defer func() {
		for d, o := range dup {
			if o.fallback {
				d.fallback = true
				continue
			}
			r := *o.resp
			d.resp = &r
		}
	}()
	excluded := map[*hotOp]bool{}
	var res any
	var stamp []byte
	var n int
	var err error
	open := false // a commit whose outcome the store did not say (do)
	for kvTries := 0; ; {
		res, stamp, n, err = v.srv.kv.Update(func(rtx Tx) (out any, ferr error) {
			defer func() {
				if p := recover(); p != nil {
					if kvRetryPanic(p) {
						panic(p)
					}
					e, ok := p.(error)
					if !ok {
						e = fmt.Errorf("%v", p)
					}
					out, ferr = nil, &groupPanic{e}
				}
			}()
			return v.hotTxn(rtx, kind, ops, excluded)
		})
		for _, o := range ops {
			o.attempts += n
		}
		if errors.Is(err, errHotRetry) {
			continue
		}
		open = open || err != nil && kvErrno(err) == wire2.EUNKNOWN
		var gp *groupPanic
		if err == nil || errors.As(err, &gp) || kvTries >= 8 {
			break
		}
		kvTries++
		v.srv.stats.kvRetries.Add(1)
		time.Sleep(time.Duration(kvTries*kvTries) * 50 * time.Millisecond)
	}
	hotGroups.Add(1)
	hotOps.Add(int64(len(ops)))
	ht, _ := res.(*hotResult)
	var results map[*hotOp]*wire2.Resp
	var fin *wire2.Inode
	if ht != nil {
		results, fin = ht.results, ht.final
	}
	if err != nil {
		fin = nil
	}
	for _, o := range ops {
		if excluded[o] {
			o.fallback = true
			continue
		}
		if err != nil {
			if o.resp = result(nil, err); open {
				o.resp.Errno = wire2.EUNKNOWN
			} else if o.resp.Errno == 0 {
				o.resp.Errno = wire2.EIO
			}
			if errors.As(err, new(*groupPanic)) {
				log.Printf("metad hot ino=%d: %v", o.req.Ino, err)
			}
			continue
		}
		r := results[o]
		if r.Errno == 0 && r.Detail != "replayed" && stamp != nil {
			r.Stamp = stampHex(stamp)
		}
		o.resp = r
	}
	st := ""
	if stamp != nil {
		st = stampHex(stamp)
	}
	return fin, st
}

type hotResult struct {
	results map[*hotOp]*wire2.Resp
	final   *wire2.Inode // compare-and-swap groups: the file after the txn, with its bytes
}

// hotRec is what a committed hot op's idempotency record holds (its
// answer, minus the file bytes).
type hotRec struct {
	Inode *wire2.Inode `json:"in,omitempty"`
	Off   int64        `json:"off,omitempty"`
	Seq   int          `json:"sq,omitempty"`
	Errno int          `json:"e,omitempty"` // with Void: it was asked for before it came (wire2.Req.Void)
	Void  bool         `json:"vd,omitempty"`
}

func (v *Volume) hotTxn(rtx Tx, kind byte, ops []*hotOp, excluded map[*hotOp]bool) (any, error) {
	tx := newCacheTx(rtx)
	now := time.Now().UnixNano()
	results := map[*hotOp]*wire2.Resp{}
	fence := tx.Get(v.k.conversion()) // prefetch alongside operation records
	opF := make([]Future, len(ops))
	for i, o := range ops {
		if !excluded[o] {
			opF[i] = tx.Get(o.opKey)
		}
	}
	must(fence) // cache for roCheck
	lead := &txc{v: v, k: v.k, tx: tx, now: now, batch: true, req: ops[0].req}
	lead.deferUncollapse()
	var live []*hotOp
	var cs []*txc
	var headF Future
	failed := func(o *hotOp, r *wire2.Resp) {
		if headF == nil {
			headF = tx.SnapGet(v.k.head())
		}
		results[o] = r
	}
	for i, o := range ops {
		if excluded[o] {
			continue
		}
		if prev := must(opF[i]); prev != nil {
			results[o] = hotReplay(prev)
			continue
		}
		if fr := v.k.forgotten(tx, o.req); fr != nil {
			failed(o, fr)
			continue
		}
		// the client gave up at Dl: never commit after it
		if o.req.Dl != 0 && now > o.req.Dl {
			failed(o, &wire2.Resp{Errno: wire2.ETIMEDOUT, Detail: "client deadline passed: not applied"})
			continue
		}
		c := &txc{v: v, k: v.k, tx: tx, req: o.req, cid: o.cid, ep: o.ep, now: now, batch: true, uc: lead.uc}
		if err := c.roCheck(); err != nil {
			failed(o, result(nil, err))
			continue
		}
		c.mut = true
		if err := c.fenceOp(); err != nil {
			var le *leasedErr
			if errors.As(err, &le) {
				excluded[o] = true
				return nil, errHotRetry
			}
			failed(o, result(nil, err))
			continue
		}
		live = append(live, o)
		cs = append(cs, c)
	}
	seq := 0
	var final *wire2.Inode
	commit := func(o *hotOp, c *txc, r *wire2.Resp, rec hotRec) {
		r.Seq, rec.Seq = seq, seq
		seq++
		b, _ := json.Marshal(rec)
		tx.SetVersionstampedValue(o.opKey, cat(make([]byte, stampLen), b), 0)
		lead.events = append(lead.events, c.events...)
		lead.dBytes += c.dBytes
		lead.dFiles += c.dFiles
		lead.takeGrow(c)
		results[o] = r
	}
	if len(live) > 0 && kind == 'a' {
		t, err := cs[0].appendLoad(ops[0].req.Ino)
		if err != nil {
			for _, o := range live {
				failed(o, result(nil, err))
			}
			live = nil
		}
		type app struct {
			o   *hotOp
			c   *txc
			off int64
		}
		var apps []app
		for i, o := range live {
			if e := t.fits(len(o.req.Data)); e != nil {
				failed(o, e)
				continue
			}
			apps = append(apps, app{o, cs[i], t.end()})
			t.content = append(t.content, o.req.Data...)
		}
		if len(apps) > 0 {
			last := apps[len(apps)-1]
			writer := last.c.cid
			for _, a := range apps {
				if a.c.cid != writer {
					writer = "" // one record for versions of several clients: no one's own (onlyOwn)
				}
			}
			in, content := t.in, t.content
			prev, oldSize := in.Ver, in.Size
			fin, err := cs[0].appendCommit(t, len(apps), last.o.req.Mtime, writer)
			if err != nil {
				return nil, err
			}
			ev := *fin
			ev.Inline = nil
			if fin.NChunks == 0 {
				ev.Inline = fin.Inline
			}
			for i, a := range apps {
				evIn := ev
				a.c.logEvent(&wire2.Event{Kind: wire2.EvPublish, Ino: fin.Ino, Inode: &evIn, Prev: prev + uint64(i)})
				out := *fin
				out.Inline = nil
				if fin.NChunks == 0 {
					out.Inline = content // the bytes ride the answer, not the record
				}
				commit(a.o, a.c, &wire2.Resp{Inode: &out, Off: a.off}, hotRec{Inode: &ev, Off: a.off})
			}
			lead.dBytes += fin.Size - oldSize
			for _, a := range apps {
				lead.addGrow(a.c.cid, int64(len(a.o.req.Data)))
			}
		}
	} else {
		for i, o := range live {
			c := cs[i]
			r, err := c.publish()
			if err != nil {
				rr := result(nil, err)
				if rr.Errno == wire2.ESTALE && rr.Inode != nil && rr.Inode.Ino == o.req.Ino {
					fcp := *rr.Inode
					final = &fcp
				}
				failed(o, rr)
				continue
			}
			rin := *r.Inode
			commit(o, c, r, hotRec{Inode: &rin})
			fcp := *r.Inode
			fcp.Inline = append([]byte(nil), o.req.Data...)
			final = &fcp
		}
	}
	if headF != nil {
		at := stampHex(must(headF))
		for _, r := range results {
			if r.Errno != 0 {
				r.At = at
			}
		}
	}
	lead.finishUncollapse()
	lead.flushBatchEvents()
	return &hotResult{results: results, final: final}, nil
}

// appendTail is what a group of appends to one file is laid down on:
// content holds the file's bytes from offset base on (the whole file while
// it is inline; once it has chunks, its last chunk unless that one is full,
// so first is the chunk index content starts at).
type appendTail struct {
	in      *wire2.Inode
	content []byte
	base    int64
	first   int
	chunked bool
}

// end: the file offset the next append lands at.
func (t *appendTail) end() int64 { return t.base + int64(len(t.content)) }

// appendChunkMax bounds one append metad places in a file with chunks (the
// client sends longer ones as a publish of its own): a group rewrites its
// file's last chunk and the bytes appended after it, so this bounds what
// one append costs every other in its group.
const appendChunkMax = 64 << 10

// fits: nil if n more bytes can be appended here, else the EFBIG answer
// (nothing done; the client publishes the bytes itself).
func (t *appendTail) fits(n int) *wire2.Resp {
	if !t.chunked && len(t.content)+n > wire2.InlineMax {
		// the client makes an inline file chunks (it uploads them and
		// keeps them cached); metad appends to it once it has them
		return &wire2.Resp{Errno: wire2.EFBIG, Detail: fmt.Sprintf("append of %d bytes at %d would pass %d inline bytes: publish it", n, len(t.content), wire2.InlineMax)}
	}
	if n > appendChunkMax {
		return &wire2.Resp{Errno: wire2.EFBIG, Detail: fmt.Sprintf("append of %d bytes: past %d, publish it", n, appendChunkMax)}
	}
	if t.end()+int64(n) > maxListChunks*wire2.ChunkSize {
		return &wire2.Resp{Errno: wire2.EFBIG, Detail: fmt.Sprintf("append of %d bytes at %d: past the largest file", n, t.end())}
	}
	return nil
}

// appendLoad reads a file's inode and the bytes appends are laid down on:
// inline bytes, a small one-chunk version's blob row, or the last chunk of
// a file with chunks (none when it is full: the appends start a new one).
func (c *txc) appendLoad(ino uint64) (*appendTail, error) {
	in := c.inode(ino)
	if in == nil {
		return nil, fail(wire2.ENOENT, "ino %d", ino)
	}
	if in.Type != "f" {
		return nil, fail(wire2.EISDIR, "append to non-file")
	}
	switch {
	case in.NChunks == 0:
		return &appendTail{in: in, content: append([]byte(nil), in.Inline...)}, nil
	case c1Only(in) && in.Size <= wire2.InlineMax:
		raw, err := hex.DecodeString(in.C1)
		if err == nil && len(raw) == 32 {
			// blob rows are immutable (content-addressed): no conflict needed
			if b := c.blobSnap(raw); b != nil {
				if data, err := dedupe.Verify(in.C1, b); err == nil && int64(len(data)) == in.Size {
					return &appendTail{in: in, content: data}, nil
				}
			}
		}
	}
	n := in.NChunks
	if n != nchunks(in.Size) {
		return nil, fail(wire2.EFBIG, "ino %d: %d bytes but %d chunks: publish it", ino, in.Size, n)
	}
	t := &appendTail{in: in, chunked: true, base: in.Size, first: n}
	if in.Size%wire2.ChunkSize == 0 {
		return t, nil // the last chunk is full: the appends start the next
	}
	t.first, t.base = n-1, int64(n-1)*wire2.ChunkSize
	want := int(in.Size - t.base)
	l, err := c.listRange(in, n-1, n)
	if err != nil || len(l) != 1 {
		return nil, fail(wire2.EIO, "append: last chunk of ino %d: %v", ino, err)
	}
	t.content = make([]byte, want, want+4<<10) // a hole reads as zeros
	if l[0] != "" {
		b, err := c.chunkRaw(l[0])
		if err != nil {
			// not readable here (another metad wrote it and it is not in
			// the shared tier yet, or the store failed): the client, which
			// reads chunks from any metad, publishes the bytes itself
			return nil, fail(wire2.EFBIG, "append: last chunk of ino %d not readable here (%v): publish it", ino, err)
		}
		copy(t.content, b) // bytes past a chunk's end read as zeros up to Size
	}
	return t, nil
}

// appendCommit makes the file's new version after n appends laid down on
// t: one history row, Ver += n, one inode write; the bytes inline (or as
// one blob row), or for a file with chunks the rewritten last chunk and any
// new ones, stored before the commit names them and patched into the chunk
// list. Returns the inode as committed.
func (c *txc) appendCommit(t *appendTail, n int, mtime int64, writer string) (*wire2.Inode, error) {
	in, content := t.in, t.content
	old := *in
	c.newVersion(in)
	in.Ver += uint64(n - 1)
	in.Size = t.end()
	if mtime != 0 {
		in.Mtime = mtime
	} else {
		in.Mtime = c.now
	}
	in.Ctime = c.now
	in.Writer = writer
	if !t.chunked {
		in.Inline, in.NChunks, in.C1, in.LR = append([]byte(nil), content...), 0, "", ""
		if sha := c.smallChunk(content); sha != "" {
			c.setSmall(in, sha)
		}
		c.putInode(in)
		return in, nil
	}
	cs, err := c.v.chunks()
	if err != nil {
		return nil, fail(wire2.EIO, "append: chunk store: %v", err)
	}
	var ents []clist.Ent
	for i := 0; i*wire2.ChunkSize < len(content); i++ {
		b := content[i*wire2.ChunkSize : min((i+1)*wire2.ChunkSize, len(content))]
		sha := shaHex(b)
		if err := cs.putRaw(sha, b); err != nil {
			return nil, fail(wire2.EIO, "append: store chunk: %v", err)
		}
		h, _ := clist.Parse(sha)
		ents = append(ents, clist.Ent{I: t.first + i, H: h})
	}
	if err := c.setList(in, &old, nchunks(in.Size), ents, false); err != nil {
		return nil, err
	}
	c.putInode(in)
	return in, nil
}

// appendOne: OAppend outside a hot group (SFS_HOTFILE=0, or a lease batch).
func (c *txc) appendOne() (*wire2.Resp, error) {
	r := c.req
	t, err := c.appendLoad(r.Ino)
	if err != nil {
		return nil, err
	}
	if e := t.fits(len(r.Data)); e != nil {
		return nil, &errnoErr{r: e}
	}
	off := t.end()
	t.content = append(t.content, r.Data...)
	prev := t.in.Ver
	c.statAdd("bytes", int64(len(r.Data)))
	fin, err := c.appendCommit(t, 1, r.Mtime, c.cid)
	if err != nil {
		return nil, err
	}
	ev := *fin
	if fin.NChunks != 0 {
		ev.Inline = nil
	}
	c.logEvent(&wire2.Event{Kind: wire2.EvPublish, Ino: fin.Ino, Inode: &ev, Prev: prev})
	out := *fin
	out.Inline = nil
	if fin.NChunks == 0 {
		out.Inline = fin.Inline
	}
	return &wire2.Resp{Inode: &out, Off: off}, nil
}
