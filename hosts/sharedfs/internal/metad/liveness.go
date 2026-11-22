package metad

import (
	"slices"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Lease liveness and admission control.
//
// Invariant: a renew that metad receives commits within renewBound
// (2 s = TTL/5) at any offered load metad accepts. Overload shows up as
// slower acknowledgements to the senders, never as lease loss.
//
// How:
//  1. Fast lane. A renew is not admitted through the connection's in-flight
//     window and never waits behind other requests (conn.go); its
//     transaction runs at system-immediate read-version priority, reads only
//     the holder's lease rows (snapshot index scan + identity rows) and moves
//     each expiry with an atomic max: it conflicts only with a grant or
//     release of that same lease. Lock renewal is a separate transaction.
//  2. Piggyback. Every committed batch extends its lease's expiry (atomic
//     max, in the group transaction), so a holder that is getting work
//     through cannot lose its lease even if a renew is lost.
//  3. Bounded commit path. Shared-mode transactions run under a global
//     concurrency limit (sharedSlots) and lease batches queue in the group
//     combiner up to groupMaxQueued ops, after which the sender's request
//     waits (its ack is slower; the client then batches more per request).
//     Shared mutations on the same key are ordered by a per-key queue
//     instead of racing in FoundationDB (keyq).
//
// Fencing is unchanged: a holder that sends nothing (dead, partitioned,
// stopped) is not renewed and its lease expires at TTL; a batch is checked
// against the lease row (conflict range) and the expiry at commit time, so
// a late batch is rejected with ESTALE.

var (
	sharedSlots    = envInt("SFS_SHARED_SLOTS", 256)
	groupMaxQueued = envInt("SFS_GROUP_QUEUED", 20000)
	sessQueued     = envInt("SFS_SESSION_QUEUED", 4000) // per client session
	renewBound     = 2 * time.Second
)

type liveness struct {
	shared *dynSem // global shared-mode admission (AIMD limit)
	groups aimd    // concurrent group-commit transactions per volume

	renewN, renewErr, renewSlow atomic.Int64 // slow: > renewBound
	renewMaxUs                  atomic.Int64
	renews                      tring
	sharedWaitUs                atomic.Int64
	readWaitUs                  atomic.Int64
	batchWaitUs                 atomic.Int64
	shed                        atomic.Int64

	kq    keyq
	sess  sessq // per-session in-flight shared ops
	reads sessq // per-session in-flight reads (apart from the shared ops)
}

// sessShared: shared ops one client session may have in flight at metad.
var sessShared = envInt("SFS_SESSION_SHARED", 64)

// sessReads: client reads one session may have in flight at metad.
var sessReads = envInt("SFS_SESSION_READS", 256)

// sessq: per-session counting semaphores (refcounted).
type sessq struct {
	mu sync.Mutex
	c  *sync.Cond
	n  map[string]int
}

func (q *sessq) acquire(k string, lim int, wait time.Duration) bool {
	end := time.Now().Add(wait)
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.n == nil {
		q.n, q.c = map[string]int{}, sync.NewCond(&q.mu)
	}
	for q.n[k] >= lim {
		if time.Now().After(end) {
			return false
		}
		t := time.AfterFunc(time.Until(end), func() { q.mu.Lock(); q.c.Broadcast(); q.mu.Unlock() })
		q.c.Wait()
		t.Stop()
	}
	q.n[k]++
	return true
}

func (q *sessq) release(k string) {
	q.mu.Lock()
	if q.n[k]--; q.n[k] <= 0 {
		delete(q.n, k)
	}
	q.c.Broadcast()
	q.mu.Unlock()
}

func (l *liveness) init() {
	l.shared = &dynSem{}
	l.shared.lim.init(int64(sharedSlots), 8, int64(sharedSlots))
	l.shared.c = sync.NewCond(&l.shared.mu)
	l.groups.init(int64(groupConc), 2, int64(groupConc))
	l.kq.m = map[string]*kqEntry{}
	go l.control()
}

// control: AIMD on the two admission limits, from the commit latency EWMA.
// Above commitTarget both shrink by a quarter (down to their floors); below
// half of it they grow by one. Work beyond the limits waits at metad (slower
// acks), so the commit path, which renew shares, stays near commitTarget.
func (l *liveness) control() {
	for range time.Tick(200 * time.Millisecond) {
		lat := time.Duration(commitEWMAus.Load()) * time.Microsecond
		switch {
		case lat > commitTarget:
			l.groups.dec()
			l.shared.lim.dec()
		case lat < commitTarget/2:
			l.groups.inc()
			l.shared.lim.inc()
		}
		l.shared.mu.Lock()
		l.shared.c.Broadcast()
		l.shared.mu.Unlock()
	}
}

var commitTarget = time.Duration(envInt("SFS_COMMIT_TARGET_MS", 300)) * time.Millisecond

type aimd struct {
	cur, lo, hi atomic.Int64
}

func (a *aimd) init(v, lo, hi int64) { a.cur.Store(v); a.lo.Store(lo); a.hi.Store(hi) }
func (a *aimd) limit() int64         { return a.cur.Load() }
func (a *aimd) dec()                 { a.cur.Store(max(a.lo.Load(), a.cur.Load()*3/4)) }
func (a *aimd) inc()                 { a.cur.Store(min(a.hi.Load(), a.cur.Load()+1)) }

// dynSem: a counting semaphore whose limit moves.
type dynSem struct {
	mu  sync.Mutex
	c   *sync.Cond
	n   int64
	lim aimd
}

// acquire waits for a slot up to wait (the control loop wakes waiters every
// 200 ms); false = shed.
func (s *dynSem) acquire(wait time.Duration) bool {
	end := time.Now().Add(wait)
	s.mu.Lock()
	defer s.mu.Unlock()
	for s.n >= s.lim.limit() {
		if time.Now().After(end) {
			return false
		}
		s.c.Wait()
	}
	s.n++
	return true
}

func (s *dynSem) release() {
	s.mu.Lock()
	s.n--
	s.c.Signal()
	s.mu.Unlock()
}

func (l *liveness) renewDone(d time.Duration, err error) {
	l.renewN.Add(1)
	if err != nil {
		l.renewErr.Add(1)
	}
	if d > renewBound {
		l.renewSlow.Add(1)
	}
	us := d.Microseconds()
	for {
		m := l.renewMaxUs.Load()
		if us <= m || l.renewMaxUs.CompareAndSwap(m, us) {
			break
		}
	}
	l.renews.add(d)
}

func (l *liveness) out() map[string]any {
	return map[string]any{
		"renews": l.renewN.Load(), "renew_errors": l.renewErr.Load(), "renew_over_bound": l.renewSlow.Load(),
		"renew_max_us": l.renewMaxUs.Load(), "renew": l.renews.pcts(),
		"shared_wait_us_total": l.sharedWaitUs.Load(), "read_wait_us_total": l.readWaitUs.Load(), "batch_wait_us_total": l.batchWaitUs.Load(),
		"shared_limit": l.shared.lim.limit(), "group_limit": l.groups.limit(),
		"commit_ewma_us": commitEWMAus.Load(), "shared_shed": l.shed.Load(),
	}
}

// admitShared runs fn under the global shared-mode limit and, for
// mutations, the per-key queues of the keys it writes.
func (v *Volume) admitShared(cid, ep string, req *wire2.Req, fn func()) bool {
	l := &v.srv.live
	t0 := time.Now()
	sk := cid + "\x00" + ep
	if isClientRead(req.Op) {
		// Reads never commit: they do not take the commit-path slots
		// (whose limit shrinks when commits are slow) nor the session's
		// shared-op quota, where they queued behind the session's
		// mutations (a host client's 100 sandboxes share one session).
		// They have their own per-session cap, and run at a shared read
		// version (readver.go).
		if !l.reads.acquire(sk, sessReads, sharedMaxWait) {
			l.shed.Add(1)
			return false
		}
		l.readWaitUs.Add(time.Since(t0).Microseconds())
		defer l.reads.release(sk)
		fn()
		return true
	}
	// per-session cap first: one guest flooding shared ops waits (and is
	// shed) on its own quota, not on the slots everyone shares
	if !l.sess.acquire(sk, sessShared, sharedMaxWait) {
		l.shed.Add(1)
		return false
	}
	defer l.sess.release(sk)
	var keys []string
	if isMutation(req.Op) {
		for _, k := range conflictKeys(req) {
			if k.mode == 'W' || k.mode == 'C' {
				keys = append(keys, k.k)
			}
		}
		sort.Strings(keys)
		keys = slices.Compact(keys) // rename onto itself names one key twice
		for _, k := range keys {
			l.kq.lock(k)
		}
	}
	// key queues first, then a slot: waiters for a hot key do not hold
	// commit-path slots
	ok := l.shared.acquire(sharedMaxWait)
	l.sharedWaitUs.Add(time.Since(t0).Microseconds())
	defer func() {
		for i := len(keys) - 1; i >= 0; i-- {
			l.kq.unlock(keys[i])
		}
		if ok {
			l.shared.release()
		}
	}()
	if !ok {
		l.shed.Add(1)
		return false
	}
	fn()
	return true
}

// sharedMaxWait: a shared op that cannot start within this long is shed
// with EBUSY (nothing done; the client may retry) instead of timing out.
var sharedMaxWait = time.Duration(envInt("SFS_SHARED_WAIT_MS", 3000)) * time.Millisecond

// keyq: one FIFO-ish mutex per hot key (refcounted map). Contenders on one
// metad for the same inode or dentry run one after another instead of
// conflicting and retrying in FoundationDB.
type keyq struct {
	mu sync.Mutex
	m  map[string]*kqEntry
}

type kqEntry struct {
	mu  sync.Mutex
	ref int
}

func (q *keyq) lock(k string) {
	q.mu.Lock()
	e := q.m[k]
	if e == nil {
		e = &kqEntry{}
		q.m[k] = e
	}
	e.ref++
	q.mu.Unlock()
	e.mu.Lock()
}

func (q *keyq) unlock(k string) {
	q.mu.Lock()
	e := q.m[k]
	e.ref--
	if e.ref == 0 {
		delete(q.m, k)
	}
	q.mu.Unlock()
	e.mu.Unlock()
}

// fastRenew serves ORenew outside the connection's in-flight window and
// ordering: a connection full of slow shared ops must not delay it.
// On a mux (hostd) connection cid/ep are the guest session's.
func (c *conn) fastRenew(r *wire2.ReqL, cid, ep string, upID uint64) {
	resp := c.v.DoL(cid, ep, c.at, r)
	resp.ID = upID
	if resp.Errno == 0 {
		if c.hello.Mux {
			c.startSession(cid, ep)
		} else {
			c.rwOnce.Do(func() { go c.recallWatcher(cid, ep, nil, false) })
		}
	}
	c.mu.Lock()
	c.resps = append(c.resps, resp)
	c.mu.Unlock()
	c.wake()
}
