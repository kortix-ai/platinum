package client2

// Advisory locks through metad (metad/locks.go), coherent across hosts:
// flock(2) (FUSE_LK_FLOCK), POSIX fcntl and OFD locks (the kernel sends both
// as owner-tagged range locks; they share one lock space, as on Linux).
// Owner on metad = (client id, epoch, kernel lock owner). Every lock carries
// a lease: the renewer extends it while this mount holds any, so the locks
// of a dead client vanish at expiry (lease TTL).
//
// Release on close: the kernel forwards only explicit lock/unlock requests;
// a close must drop the closing process's POSIX locks on the file (FLUSH
// carries its lock owner) and the last close of a file description its OFD
// and flock locks (RELEASE). go-fuse's node API drops those owners, so
// lockRaw wraps the raw filesystem (nodeids are our inode numbers:
// ExternalNodeID) to see them.
//
// Lost locks. A mount cut off from metad for longer than a lock lease
// cannot renew its locks; metad expires them and may grant them to another
// mount. This mount must not go on believing it holds them, so every lock
// it holds carries a lower bound of its expiry at metad, on this mount's
// own clock (heldLock.until: the send time of the request that granted or
// last renewed it, plus what metad reports it waited, plus the lock lease;
// no clock is compared with metad's). A lock is LOST when
//   - an operation needs it after that bound passed with no renewal
//     confirming it since (it may have expired at metad), or
//   - a renew answered by metad reports that the lock lease it rode on is
//     gone (RespL.LockRep, LockGen): every entry of a client epoch rides on
//     one lock lease (metad locks.go), whose generation changes only after
//     it lapsed, so a lock granted under another generation than the one
//     a renew extended is gone at metad.
// A metad that does not report its renewals (it predates LockReport) is
// taken to have renewed every lock of an answered renew, as before; only
// the first rule then finds a loss.
//
// As with a lost NFS lock, a lost lock stays lost until it is closed: a
// lock, unlock or upgrade of it (same file, owner and lock space) fails
// EIO, and so do every new lock and writes, fallocate, copy_file_range into and
// fsync through every open file that took a lock of it, until that file is
// closed; the close says EIO too, as a program may ask no other time. The
// close that drops it (FLUSH for a POSIX owner, RELEASE for flock and OFD)
// forgets it, so the file reopened locks afresh. Reads, other files and
// other owners are not affected. Bytes written under the lock before it
// was lost are published unless another mount may have locked and changed
// the file meanwhile (lockbytes.go).
//
// Locks nobody knows of. A lock request whose answer does not come may have
// been granted, or may be later, by a copy still on its way. An unlock whose
// answer does not come may not have run. As long as this mount renews its
// lock lease such an entry would stay at metad with no one here to release
// it, and every other owner would wait for it. So every lock request ends for
// sure (askLock): one without a clear answer is declared over (OLockEnd), and
// metad says whether it was granted. What cannot be settled at once is owed
// (lockTable.owed): it is sent again, under the same id, until metad answers,
// and before any new lock of the same owner on the file. An unlock is owed
// likewise, and the program is not kept: it has let go. The owner may hold
// other locks there: it keeps them, as they were before the request. While
// maxOwed requests are owed, nobody takes a new lock, nor lets go of a part of
// what it holds (ENOLCK), so the queue of a long outage has an end.
//
// Letting go. An unlock, a write lock turned read and a close go one way
// (beforeYield): what was written under the lock is saved first, and who asks is
// told if it could not be, or if some of it is gone. That is for the next holder,
// who sees all of it; as on a local disk, only fsync says that it outlives this
// mount. Under a directory lease the lease stands for that (dlocks.go).

import (
	"context"
	"maps"
	"math"
	"slices"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

type lockTable struct {
	mu   sync.Mutex
	seq  uint64 // bumped at every grant noted (heldLock.seq)
	held map[lockKey]*heldLock
	// owners used through each open file (nodeid, fh): released on RELEASE
	byFh map[[2]uint64]map[uint64]bool
	// the locks taken through each open handle (writes through it fail
	// once one is lost)
	byH map[*handle]map[lockKey]bool
	// owed: requests (OUnlock, OLockEnd) that must reach metad yet, so that
	// it holds no lock of the key nobody here knows of
	owed   map[lockKey]*owedReqs
	paying bool // payOwed runs
	// dropped: bytes written under these locks, through that open file, are gone
	// (lockbytes.go). Told to the owner until it closes the file, or that open
	// file is closed.
	dropped map[lockKey]*handle
}

type lockKey struct {
	ino   uint64
	owner uint64
	space string // "f" flock, "p" posix/ofd
}

type owedReqs struct {
	qs   []wire2.ReqL // lockTable.mu
	send sync.Mutex   // held while one of them is under way: an id is sent by one caller at a time
}

type heldLock struct {
	seq   uint64    // lockTable.seq when last granted
	gen   int64     // the lock lease generation it rides on (0: not named)
	until time.Time // metad's expiry of it is no earlier than this
	lost  bool
	told  bool             // its program knows of it; else its first request is not answered yet
	hs    map[*handle]bool // the handles it was taken through
	// what it has locked of the file, as metad's row says it
	ranges []lockedRange
}

type lockedRange struct {
	span
	write bool
	id    uint64 // the request that took it
}

func (e *heldLock) writes() bool {
	return slices.ContainsFunc(e.ranges, func(r lockedRange) bool { return r.write })
}

// within: what e has locked of [start, start+n) (n 0: to the end).
func (e *heldLock) within(start, n int64) (out []lockedRange) {
	end := rangeEnd(start, n)
	for _, r := range e.ranges {
		if r.a, r.b = max(r.a, start), min(r.b, end); r.a < r.b {
			out = append(out, r)
		}
	}
	return out
}

func lockSpans(rs []lockedRange) (out []wire2.LockSpan) {
	for _, r := range rs {
		l := wire2.LockSpan{Type: wire2.LockRead, Start: r.a, Len: r.b - r.a}
		if r.write {
			l.Type = wire2.LockWrite
		}
		if r.b == math.MaxInt64 {
			l.Len = 0
		}
		out = append(out, l)
	}
	return out
}

func rangeEnd(start, n int64) int64 {
	if n > 0 && start <= math.MaxInt64-n {
		return start + n
	}
	return math.MaxInt64
}

func spaceKind(space string) string {
	if space == "f" {
		return wire2.LockFlock
	}
	return wire2.LockPosix
}

// locksHeld: locks to keep renewing (lost ones are not).
func (c *Client) locksHeld() int {
	t := &c.locks
	t.mu.Lock()
	defer t.mu.Unlock()
	n := 0
	for _, e := range t.held {
		if !e.lost {
			n++
		}
	}
	return n
}

// lockLease: metad's lock lease as last reported, else a guess.
func (c *Client) lockLease() time.Duration {
	if d := time.Duration(c.lockTTL.Load()); d > 0 {
		return d
	}
	return leaseTTL
}

// noteGrant: k was granted through h (nil: not through a handle), riding
// on lock lease generation gen, held at metad until no earlier than until. told:
// its program knows that it has it.
func (c *Client) noteGrant(k lockKey, gen int64, until time.Time, h *handle, told bool) {
	t := &c.locks
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.held == nil {
		t.held = map[lockKey]*heldLock{}
	}
	t.seq++
	e := t.held[k]
	if e == nil {
		e = &heldLock{}
		t.held[k] = e
	}
	e.seq = t.seq
	if gen != e.gen {
		e.until = time.Time{} // another lease: the old bound is not its
	}
	e.gen, e.told = gen, e.told || told
	if until.After(e.until) {
		e.until = until
	}
	if h == nil {
		return
	}
	if e.hs == nil {
		e.hs = map[*handle]bool{}
	}
	e.hs[h] = true
	if t.byH == nil {
		t.byH = map[*handle]map[lockKey]bool{}
	}
	if t.byH[h] == nil {
		t.byH[h] = map[lockKey]bool{}
	}
	t.byH[h][k] = true
	h.locked.Store(true)
	if e.lost {
		h.lockLost.Store(true)
	}
}

// forgetLockLocked drops k from the table (t.mu held).
func (t *lockTable) forgetLockLocked(k lockKey) {
	e := t.held[k]
	if e == nil {
		return
	}
	for h := range e.hs {
		if m := t.byH[h]; m != nil {
			delete(m, k)
			if len(m) == 0 {
				delete(t.byH, h)
			}
		}
	}
	delete(t.held, k)
}

// forgetLock drops k after its unlock, sent when the table's seq was seq: not
// a lock another thread of the owner was granted meanwhile.
func (c *Client) forgetLock(k lockKey, seq uint64) {
	t := &c.locks
	t.mu.Lock()
	defer t.mu.Unlock()
	if e := t.held[k]; e != nil && e.seq <= seq {
		t.forgetLockLocked(k)
	}
}

// forgetHandleLocks: h is closed.
func (c *Client) forgetHandleLocks(h *handle) {
	t := &c.locks
	t.mu.Lock()
	for k := range t.byH[h] {
		if e := t.held[k]; e != nil {
			delete(e.hs, h)
		}
	}
	delete(t.byH, h)
	for k, by := range t.dropped {
		if by == h {
			delete(t.dropped, k)
		}
	}
	t.mu.Unlock()
}

// markLostLocked: k is lost (t.mu held). One that no program knows of is
// forgotten: its request asks again (tell).
func (c *Client) markLostLocked(k lockKey, e *heldLock, why string) {
	if e.lost {
		return
	}
	if !e.told {
		c.locks.forgetLockLocked(k)
		return
	}
	e.lost = true
	for h := range e.hs {
		h.lockLost.Store(true)
	}
	c.stats.locksLost.Add(1)
	c.logf("lock LOST ino=%d owner=%d space=%s: %s; its lock ops and writes through the files that took it fail EIO until they are closed (lost so far %d)",
		k.ino, k.owner, k.space, why, c.stats.locksLost.Load())
}

// expireLocked: k is lost once its bound passed unconfirmed (t.mu held).
func (c *Client) expireLocked(k lockKey, e *heldLock, now time.Time) {
	if !e.lost && now.After(e.until) {
		c.markLostLocked(k, e, "no renewal confirmed it for a lock lease (metad may have expired it)")
	}
}

// lockState: whether k is noted, and whether it is lost.
func (c *Client) lockState(k lockKey) (held, lost bool) {
	t := &c.locks
	t.mu.Lock()
	defer t.mu.Unlock()
	e := t.held[k]
	if e == nil {
		return false, false
	}
	c.expireLocked(k, e, time.Now())
	return true, e.lost
}

// tell: k's program is about to hear that it has the lock, and this mount still
// has it. EAGAIN: it has it no more; EIO: nor what the program knows of.
func (c *Client) tell(k lockKey) syscall.Errno {
	t := &c.locks
	t.mu.Lock()
	defer t.mu.Unlock()
	if e := t.held[k]; e != nil {
		c.expireLocked(k, e, time.Now())
	}
	e := t.held[k]
	switch {
	case e == nil:
		return syscall.EAGAIN
	case e.lost:
		return syscall.EIO
	}
	e.told = true
	return 0
}

// handleLockLost: a lock taken through h is lost.
func (c *Client) handleLockLost(h *handle) bool {
	t := &c.locks
	t.mu.Lock()
	now := time.Now()
	for k := range t.byH[h] {
		if e := t.held[k]; e != nil {
			c.expireLocked(k, e, now)
		}
	}
	t.mu.Unlock()
	return h.lockLost.Load()
}

// lockSeq: the grants noted so far (a renew judges only locks granted
// before it was sent).
func (c *Client) lockSeq() uint64 {
	c.locks.mu.Lock()
	defer c.locks.mu.Unlock()
	return c.locks.seq
}

// locksRenewed applies an answered renew, sent at t0 when the table's seq
// was seq0, to the locks granted before it. metad reports the generation
// of the lock lease it extended (RespL.LockGen): every entry of this epoch
// rides on that one lease and expires no later than it, so a lock granted
// under it is held until t0 + the lease. A lock of another generation
// (or none: LockNone, no entry left) is gone at metad: either its lease
// lapsed (lost) or this mount released it itself (its own unlocks, the
// last of which deletes the lease), which only can be when the lock's
// bound has not passed (it cannot have expired yet): then it is forgotten.
// Lost locks metad may still hold (judged lost by their bound while a renew
// was in flight) are unlocked.
func (c *Client) locksRenewed(seq0 uint64, t0 time.Time, r *wire2.RespL) {
	if r.LockTTL > 0 {
		c.lockTTL.Store(r.LockTTL)
	}
	until := t0.Add(c.lockLease())
	recv := time.Now()
	live := r.LockRep && !r.LockNone && r.LockGen != 0 // entries of LockGen still exist
	t := &c.locks
	t.mu.Lock()
	defer t.mu.Unlock()
	extend := func(e *heldLock) {
		if until.After(e.until) {
			e.until = until
		}
	}
	for k, e := range t.held {
		if e.seq > seq0 {
			continue // granted after the renew was sent
		}
		switch {
		case !r.LockRep: // a metad that does not report: taken as renewed
			if !e.lost {
				extend(e)
			}
		case e.lost:
			if live && (e.gen == r.LockGen || e.gen == 0) {
				c.oweLocked(k, unlockAll(k))
			}
		case e.gen != 0 && e.gen == r.LockGen && !r.LockNone:
			extend(e)
		case e.gen != 0 && e.gen == r.LockGen: // live lease, no entry left
			t.forgetLockLocked(k) // released by our own range unlocks
		// granted by a metad that did not name a generation (an upgrade
		// in progress): a live lease has adopted it
		case e.gen == 0 && live:
			extend(e)
		case recv.Before(e.until):
			t.forgetLockLocked(k) // cannot have expired: released by us
		default:
			c.markLostLocked(k, e, "its lock lease lapsed at metad (this mount could not renew it in time)")
		}
	}
}

func lockSpace(kind string) string {
	if kind == wire2.LockFlock {
		return "f"
	}
	return "p"
}

// unlockAll is the unlock of every range k's owner holds.
func unlockAll(k lockKey) wire2.ReqL {
	return wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlock, Ino: k.ino}, LockKind: spaceKind(k.space), LockOwner: k.owner}
}

// owe has q sent until metad answers it. Its id is its place in the owner's
// order (metad locks.go): however late it runs, it leaves what the owner
// locked after it.
func (c *Client) owe(k lockKey, q wire2.ReqL) {
	c.locks.mu.Lock()
	defer c.locks.mu.Unlock()
	c.oweLocked(k, q)
}

func (c *Client) oweLocked(k lockKey, q wire2.ReqL) {
	if q.ID == 0 {
		q.ID = c.k.nextID.Add(1)
	}
	t := &c.locks
	o := t.owed[k]
	if o == nil {
		if t.owed == nil {
			t.owed = map[lockKey]*owedReqs{}
		}
		o = &owedReqs{}
		t.owed[k] = o
	}
	if q.Op != wire2.OUnlock || !t.joinOwed(k, o, q) {
		o.qs = append(o.qs, q)
	}
	if !t.paying {
		t.paying = true
		go c.payOwed()
	}
}

// joinOwed has an unlock that waits do what q asks for too (t.mu held).
func (t *lockTable) joinOwed(k lockKey, o *owedReqs, q wire2.ReqL) bool {
	if len(o.qs) < 2 { // the first may be under way
		return false
	}
	start, end := q.LockStart, rangeEnd(q.LockStart, q.LockLen)
	n := len(o.qs)
	o.qs = append(o.qs[:1], slices.DeleteFunc(o.qs[1:], func(p wire2.ReqL) bool {
		return p.Op == wire2.OUnlock && start <= p.LockStart && rangeEnd(p.LockStart, p.LockLen) <= end
	})...)
	if len(o.qs) < n {
		return false // q goes out instead of those
	}
	var has []lockedRange
	if e := t.held[k]; e != nil {
		has = e.within(q.LockStart, q.LockLen)
	}
	for i := len(o.qs) - 1; i > 0 && o.qs[i].Op == wire2.OUnlock; i-- {
		p := &o.qs[i]
		a, b := p.LockStart, rangeEnd(p.LockStart, p.LockLen)
		// p leaves what was locked after it, so q's part must be older
		if b < start || end < a || slices.ContainsFunc(has, func(r lockedRange) bool { return r.id > p.ID }) {
			continue
		}
		p.LockStart, p.LockLen = min(a, start), max(b, end)-min(a, start)
		if max(b, end) == math.MaxInt64 {
			p.LockLen = 0
		}
		return true
	}
	return false
}

// pay sends what is owed for k once; 0 when metad answered all of it.
func (c *Client) pay(k lockKey) syscall.Errno {
	t := &c.locks
	for {
		t.mu.Lock()
		o := t.owed[k]
		t.mu.Unlock()
		if o == nil {
			return 0
		}
		if errno := c.payNext(k, o); errno != 0 {
			return errno
		}
	}
}

func (c *Client) payNext(k lockKey, o *owedReqs) syscall.Errno {
	o.send.Lock()
	defer o.send.Unlock()
	t := &c.locks
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(o.qs) == 0 {
		return 0 // another caller sent the last
	}
	q := o.qs[0]
	if q.Op == wire2.OLockEnd {
		q.LockDrop = true
		if e := t.held[k]; e != nil && !e.lost {
			q.LockKeep = lockSpans(e.within(q.LockStart, q.LockLen))
		}
	}
	t.mu.Unlock()
	r, errno := c.callL(q)
	t.mu.Lock()
	if !answered(errno) {
		return errno
	}
	if errno == syscall.EINVAL && q.Op == wire2.OLockEnd {
		// metad cannot say what that request took (it may predate OLockEnd): all
		// its owner has there goes, for else nobody would ever release it
		if e := t.held[k]; e != nil && len(q.LockKeep) > 0 {
			c.markLostLocked(k, e, "a request for more, which failed, could not be taken back alone")
		}
		u := unlockAll(k)
		u.ID, u.LockStart, u.LockLen = q.ID, q.LockStart, q.LockLen
		o.qs[0] = u
		return 0
	}
	if e := t.held[k]; e != nil && errno == 0 && r.LockShort {
		c.markLostLocked(k, e, "a request for a read lock, which had no answer, replaced a write lock, and another owner reads there since")
	}
	if o.qs = o.qs[1:]; len(o.qs) == 0 {
		delete(t.owed, k)
	}
	return 0
}

// maxOwed bounds lockTable.owed. (A variable for tests.)
var maxOwed = 4096

// owesMuch: no new request now that may have to wait.
func (c *Client) owesMuch() bool {
	c.locks.mu.Lock()
	defer c.locks.mu.Unlock()
	n := 0
	for _, o := range c.locks.owed {
		n += len(o.qs)
	}
	return n >= maxOwed
}

// payOwed runs while anything is owed. Every owner has its turn in each pass,
// some at a time, so none waits for another that cannot be settled.
func (c *Client) payOwed() {
	t := &c.locks
	const least = 100 * time.Millisecond
	for wait := least; ; {
		t.mu.Lock()
		ks := slices.Collect(maps.Keys(t.owed))
		t.paying = len(ks) > 0
		t.mu.Unlock()
		if len(ks) == 0 {
			return
		}
		wait = min(2*wait, 5*time.Second)
		var wg sync.WaitGroup
		var left atomic.Bool
		sem := make(chan struct{}, 16)
		for _, k := range ks {
			sem <- struct{}{}
			wg.Go(func() {
				defer func() { <-sem }()
				if c.pay(k) != 0 {
					left.Store(true)
				}
			})
		}
		wg.Wait()
		if !left.Load() {
			wait = least
		}
		select {
		case <-c.stop:
			return
		case <-time.After(wait):
		}
	}
}

// answered: errno is metad's last word on an unlock or an OLockEnd.
func answered(errno syscall.Errno) bool {
	switch errno {
	case 0, syscall.ENOENT, syscall.EINVAL, syscall.EACCES, syscall.EROFS:
		return true
	}
	return false
}

// sendUnlock sends the unlock q of k, notes it, and returns metad's answer.
// Without one it is owed, and as good as done: the owner has let go, and others
// wait until it is.
func (c *Client) sendUnlock(k lockKey, q wire2.ReqL) syscall.Errno {
	q.ID = c.k.nextID.Add(1)
	_, errno := c.callL(q)
	t := &c.locks
	t.mu.Lock()
	defer t.mu.Unlock()
	if !answered(errno) {
		c.logf("unlock ino=%d owner=%d [%d,+%d): %v; sent again until metad answers", k.ino, k.owner, q.LockStart, q.LockLen, errno)
		c.oweLocked(k, q)
		errno = 0
	}
	t.noteRangeLocked(k, fUnlck, q.LockStart, q.LockLen, q.ID) // as it was owed: joinOwed
	return errno
}

// letGo releases k at metad and forgets it, at the close that drops it.
func (c *Client) letGo(k lockKey) {
	seq := c.lockSeq()
	c.sendUnlock(k, unlockAll(k))
	c.forgetLock(k, seq)
	c.locks.mu.Lock()
	delete(c.locks.dropped, k)
	c.locks.mu.Unlock()
}

// beforeYield saves what was written under k before k goes, or becomes a read
// lock, and then has next say how that went: EIO too if some of it is gone. h
// asks (nil: a close). When the kernel still has pages written under the lock,
// metad keeps it until they are here (releaseLater), and next runs then.
func (c *Client) beforeYield(k lockKey, h *handle, next func(syscall.Errno)) {
	saved := func(errno syscall.Errno) {
		if errno == 0 && c.lockDropped(k, h) {
			errno = syscall.EIO
		}
		next(errno)
	}
	errno, pend := c.lockRelease(k.ino)
	if pend != nil {
		c.releaseLater(k.ino, pend, saved)
		return
	}
	saved(errno)
}

// endOf declares q, a lock request of k with that deadline, over.
func endOf(q wire2.ReqL, k lockKey, deadline time.Time) wire2.ReqL {
	return wire2.ReqL{Req: wire2.Req{Op: wire2.OLockEnd, Ino: k.ino}, LockKind: q.LockKind, LockOwner: k.owner,
		LockOf: q.ID, LockDl: deadline.UnixNano(), LockStart: q.LockStart, LockLen: q.LockLen}
}

// askLock sends the lock request q of k and says for sure how it ended:
// granted (with metad's answer), or not, and then no copy of it is granted
// later. One that is not waited for any more (ctx), has no answer, or was
// sent twice is declared over, and metad says whether it was granted. When
// that has no answer either, it is owed.
func (c *Client) askLock(ctx context.Context, k lockKey, q wire2.ReqL, deadline time.Time) (*wire2.RespL, syscall.Errno) {
	type answer struct {
		r     *wire2.RespL
		errno syscall.Errno
	}
	got := make(chan answer, 1)
	send := func() {
		r, errno := c.callLD(q, deadline)
		got <- answer{r, errno}
	}
	if ctx.Done() == nil {
		send()
	} else {
		go send()
	}
	var a answer
	select {
	case a = <-got:
		if a.r != nil && !a.r.Resent {
			return a.r, a.errno
		}
	case <-ctx.Done():
		a.errno = syscall.EINTR
	}
	end := endOf(q, k, deadline)
	r, errno := c.callLD(end, time.Now().Add(c.cfg.ReqTimeout/4))
	switch {
	case errno == 0 && r.Lock != nil:
		return r, 0
	case errno == 0 && a.errno == 0:
		return nil, syscall.EAGAIN // granted, and expired since
	case errno == 0:
		return a.r, a.errno
	case errno == syscall.EINVAL: // it cannot say: the lock's own answer has to do
		if a.errno == syscall.EINTR {
			a = <-got
		}
		// It may have been granted although its time is up, or a copy of it was
		// refused. With nothing else locked there the owner loses nothing by it.
		if a.r == nil || a.r.Resent && a.errno != 0 && len(c.hasLocked(k, q.LockStart, q.LockLen)) == 0 {
			c.owe(k, end)
		}
		return a.r, a.errno
	}
	c.owe(k, end)
	if a.errno == 0 || a.errno == syscall.EAGAIN {
		a.errno = syscall.ETIMEDOUT
	}
	return nil, a.errno
}

const (
	fRdlck = 0 // F_RDLCK (Linux)
	fWrlck = 1
	fUnlck = 2
)

func lockKind(flags uint32) (string, string) {
	if flags&fuse.FUSE_LK_FLOCK != 0 {
		return wire2.LockFlock, "f"
	}
	return wire2.LockPosix, "p"
}

func lockRange(lk *fuse.FileLock) (int64, int64) {
	start := int64(lk.Start)
	if lk.End >= math.MaxInt64 || lk.End == math.MaxUint64 {
		return start, 0 // to EOF
	}
	return start, int64(lk.End) - start + 1
}

// setlk takes (wait: blocking) or releases a lock. ctx cancel = interrupted.
func (c *Client) setlk(ctx context.Context, ino, owner uint64, lk *fuse.FileLock, flags uint32, wait bool) syscall.Errno {
	return c.setlkH(ctx, nil, ino, owner, lk, flags, wait)
}

// setlkH is setlk through open file h (nil: none).
func (c *Client) setlkH(ctx context.Context, h *handle, ino, owner uint64, lk *fuse.FileLock, flags uint32, wait bool) syscall.Errno {
	kind, space := lockKind(flags)
	k := lockKey{ino, owner, space}
	if lk.Typ != fUnlck {
		if errno := c.pay(k); errno != 0 {
			return errno
		}
	}
	// a lost lock: until the file it was taken through is closed (see the top).
	// What another owner still holds through that file it may release.
	if held, lost := c.lockState(k); lost || h != nil && h.writeLost() && (lk.Typ != fUnlck || !held) {
		return syscall.EIO
	}
	// an unlock of ino still waiting for the kernel's pages goes first
	if errno := c.relWait(ctx, ino); errno != 0 {
		return errno
	}
	served, derr, done := c.dsetlk(ctx, h, ino, owner, lk, flags, wait)
	if served {
		return derr // under the file's directory lease (dlocks.go)
	}
	defer func() {
		if done != nil {
			done()
		}
	}()
	if errno := c.flushFor(ino); errno != 0 { // an inode created under our lease must exist in metad first
		if lk.Typ != fUnlck {
			return errno
		}
		derr = errno
	}
	start, ln := lockRange(lk)
	if lk.Typ == fUnlck {
		// what was written under the lock is committed before the lock is
		// gone, so the next holder (on any mount) reads it (lockRelease,
		// lockBarrier). The lock goes even if that publish fails: a lock
		// left in metad would outlive its owner (the mount's lease is
		// renewed while it holds any lock), and every other holder would
		// wait for it forever. The caller still gets the publish's error.
		if c.owesMuch() && c.holdsBeside(k, start, ln) {
			return syscall.ENOLCK // it still has all of it
		}
		q := unlockAll(k)
		q.LockStart, q.LockLen = start, ln
		// the caller holds nothing that late pages wait for, and it is told
		// how that went: they may not get here before the lock expires
		d, res := done, make(chan syscall.Errno, 1)
		done = nil
		c.beforeYield(k, h, func(errno syscall.Errno) {
			if errno == 0 {
				errno = derr
			}
			if errno != 0 {
				c.logf("unlock ino=%d: what was written under it: %v (unlocking anyway)", ino, errno)
				c.lockGone(k)
			}
			if e := c.sendUnlock(k, q); errno == 0 {
				errno = e
			}
			res <- errno
			d()
		})
		select {
		case errno := <-res:
			return errno
		case <-time.After(c.cfg.ReqTimeout):
			return syscall.ETIMEDOUT // it goes on
		}
	}
	if lk.Typ == fRdlck && c.holdsLock(ino, owner, space) {
		// a write lock turned read lets readers on other mounts in: they
		// must read what was written under it, the kernel's pages too
		res := make(chan syscall.Errno, 1)
		c.beforeYield(k, h, func(errno syscall.Errno) { res <- errno })
		select {
		case errno := <-res:
			if errno != 0 {
				return errno
			}
		case <-ctx.Done():
			return syscall.EINTR // still held for writing
		}
	}
	if c.owesMuch() {
		return syscall.ENOLCK
	}
	typ := wire2.LockRead
	if lk.Typ == fWrlck {
		typ = wire2.LockWrite
	}
	// metad holds a blocking request up to LockWaitMs; repeat until granted
	// or the caller is interrupted
	waitMs := int64(min(10*time.Second, c.cfg.ReqTimeout/2) / time.Millisecond)
	for {
		q := wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: ino}, LockKind: kind, LockType: typ,
			LockStart: start, LockLen: ln, LockOwner: owner, LockWait: wait, LockWaitMs: waitMs}
		q.ID = c.k.nextID.Add(1)
		sent := time.Now()
		deadline := sent.Add(time.Duration(waitMs)*time.Millisecond + c.cfg.ReqTimeout)
		give := context.Background() // only a wait is given up: the answer to the others is on its way
		if wait {
			give = ctx
		}
		r, errno := c.askLock(give, k, q, deadline)
		if errno == 0 {
			had := c.hasLocked(k, start, ln)
			c.noteGrant(k, r.LockGen, grantUntil(c, sent, r), h, false)
			c.noteRange(k, lk.Typ, start, ln, q.ID)
			if errno = c.lockBarrier(ino); errno == 0 {
				errno = c.tell(k) // all of that took its time
			}
			if errno == 0 {
				return 0
			}
			// the caller does not hear that it has it: the request is over
			c.noteBack(k, q.ID, had)
			c.owe(k, endOf(q, k, deadline))
			if e := c.pay(k); e != 0 && errno == syscall.EAGAIN {
				return e
			}
		}
		if errno != syscall.EAGAIN || !wait {
			return errno
		}
		select {
		case <-ctx.Done():
			return syscall.EINTR
		default:
		}
	}
}

// The scope of a lock is the locked file and the other files of its
// directory open on this mount. What a lock guards is not always the file
// it is taken on: SQLite in WAL mode locks its -shm file and writes the
// -wal file and the database next to it, and a lock file guards what its
// directory holds. So a release publishes every file of the scope and a
// grant revalidates every one of them (NFS does both for the locked file
// alone).
func (c *Client) lockScope(ino uint64) []*fileData {
	dir := c.parentOf(ino)
	c.mu.Lock()
	var out, open []*fileData
	if fd := c.files[ino]; fd != nil {
		out = append(out, fd)
	}
	for fd := range c.openFiles {
		if fd.ino != ino {
			open = append(open, fd)
		}
	}
	c.mu.Unlock()
	if dir == 0 || len(open) == 0 {
		return out
	}
	c.dl.lmu.Lock()
	for _, fd := range open {
		if c.dl.parent[fd.ino] == dir {
			out = append(out, fd)
		}
	}
	c.dl.lmu.Unlock()
	return out
}

// lockRelease commits what this mount wrote under a lock before the lock
// goes (an unlock, a write lock turned read, the close that drops it): the
// files of the lock's scope are published, and the lease batch holding a
// publish made under a directory lease is committed. A publish under a
// lease is otherwise sent up to a batch interval later, after metad has
// handed the lock to another mount, which then reads the bytes as they
// were before and writes its change over them.
//
// pending non-nil: the kernel did not hand over the pages written through
// a shared map in time (kernelsync.go), nothing was published, and the
// lock must not go before pending closes and lockRelease runs again.
func (c *Client) lockRelease(ino uint64) (first syscall.Errno, pending <-chan struct{}) {
	return c.lockReleaseBy(ino, syncInLine)
}

// lockReleaseBy is lockRelease with its kernel syncs in mode: past
// syncInLine it waits for the kernel's pages as long as they take (up to
// kernelSyncCap) and has nothing pending.
func (c *Client) lockReleaseBy(ino uint64, mode syncMode) (first syscall.Errno, pending <-chan struct{}) {
	scope := c.lockScope(ino)
	if len(scope) > 1 && scope[0].ino == ino {
		// the locked file goes last: a shared lock on it can be granted on
		// another mount while this one publishes, and what it indexes (an
		// SQLite -shm the -wal's frames) must be there before it is
		scope = append(scope[1:], scope[0])
	}
	var pend []<-chan struct{}
	for _, fd := range scope {
		if p := c.kernelSync(fd, mode); p != nil { // a write through a shared mmap
			pend = append(pend, p)
		}
	}
	if len(pend) > 0 {
		all := make(chan struct{})
		go func() {
			for _, p := range pend {
				<-p
			}
			close(all)
		}()
		return 0, all
	}
	for _, fd := range scope {
		fd.mu.Lock()
		dirty := fd.isDirty() || fd.unk != nil
		fd.mu.Unlock()
		if !dirty {
			continue
		}
		if errno := fd.publish(); errno != 0 && first == 0 {
			first = errno
		}
	}
	if errno := c.flushFor(ino); errno != 0 && first == 0 {
		first = errno
	}
	return first, nil
}

// relLater counts the releases of an inode waiting for the kernel's pages;
// done closes when the last has gone to metad.
type relLater struct {
	n    int
	done chan struct{}
}

// releaseLater runs release (the metad side of a release) once the
// kernel's pages of ino's lock scope are here and published: lockRelease
// again after pending, waiting as long as the kernel takes. It returns at
// once; the lock stays held at metad meanwhile, so no other
// mount takes it before the pages are there, and every later lock call on
// ino on this mount waits for it (relWait), so the late unlock cannot drop
// a lock taken after it.
func (c *Client) releaseLater(ino uint64, pending <-chan struct{}, release func(pubErr syscall.Errno)) {
	c.selfMu.Lock()
	r := c.relLater[ino]
	if r == nil {
		r = &relLater{done: make(chan struct{})}
		c.relLater[ino] = r
	}
	r.n++
	c.selfMu.Unlock()
	go func() {
		<-pending
		errno, _ := c.lockReleaseBy(ino, syncBackground)
		release(errno)
		c.selfMu.Lock()
		if r.n--; r.n == 0 {
			delete(c.relLater, ino)
			close(r.done)
		}
		c.selfMu.Unlock()
	}()
}

// relWait waits for the releases of ino that wait for the kernel's pages.
func (c *Client) relWait(ctx context.Context, ino uint64) syscall.Errno {
	for {
		c.selfMu.Lock()
		r := c.relLater[ino]
		c.selfMu.Unlock()
		if r == nil {
			return 0
		}
		select {
		case <-r.done:
		case <-ctx.Done():
			return syscall.EINTR
		}
	}
}

// lockBarrier makes a granted lock a cache barrier, as NFS revalidates a
// file when a lock is taken. The last holder committed what it wrote
// before it unlocked (lockRelease), but metad's event of that publish may
// still be on its way here, and until it is applied this mount serves the
// version it cached: a read-modify-write under the lock (an SQLite commit)
// then writes back over the other mount's change and drops it. So ask
// metad for every file of the lock's scope now, adopt a newer version, and
// drop the kernel's pages of a file unless they are of the version held
// (a read may have adopted it while the event's invalidation is still
// queued) before the lock is returned. An error: this mount cannot read what
// the last holder wrote, and the lock must not be granted.
func (c *Client) lockBarrier(ino uint64) syscall.Errno {
	scope := c.lockScope(ino)
	// every file's state is asked of metad after the grant, all at once:
	// each answer is at least what the last holder committed before it
	// unlocked, whichever is asked first
	ins := make([]*wire2.Inode, len(scope))
	errs := make([]syscall.Errno, len(scope))
	if len(scope) == 1 {
		ins[0], errs[0] = c.getattr(scope[0].ino, true)
	} else {
		var wg sync.WaitGroup
		for k, fd := range scope {
			wg.Add(1)
			go func() {
				defer wg.Done()
				ins[k], errs[k] = c.getattr(fd.ino, true) // observes it into fd
			}()
		}
		wg.Wait()
	}
	for k, fd := range scope {
		in, errno := ins[k], errs[k]
		if errno == syscall.ENOENT || errno == syscall.ESTALE {
			continue // removed: nobody changes it any more
		}
		if errno != 0 {
			return errno
		}
		fd.mu.Lock()
		if fd.have && fd.isDirty() && in.Ver > fd.ver {
			// Another program here has written the file, under a lock on
			// another part of it, and not unlocked yet. What it wrote is
			// newer than in, but the rest of what we hold is older: publish,
			// which lays our bytes over the newest version.
			fd.mu.Unlock()
			if errno := fd.publish(); errno != 0 {
				c.logf("lock ino=%d: publish ino %d over ver %d: %v", ino, fd.ino, in.Ver, errno)
				return errno
			}
			fd.mu.Lock()
		}
		if !fd.have {
			fd.mu.Unlock()
			continue // not read here yet
		}
		if in.Ver > fd.ver && !fd.isDirty() {
			if err := fd.ensureCurrent(); err != nil {
				c.logf("lock ino=%d: adopt ver %d of ino %d: %v", ino, in.Ver, fd.ino, err)
				fd.mu.Unlock()
				return ioErrno(err)
			}
		}
		ver := fd.ver
		fd.mu.Unlock()
		// The kernel's attributes of the file may be older than its pages:
		// an open adopts a version and drops the pages, but keeps the
		// attributes it cached (up to the attr timeout), and a share
		// serving this mount to guests decides from them whether a
		// guest's pages are still good at this grant (nodefs lockCache).
		// So the kernel's caches are dropped at the first grant after the
		// version changed.
		if kn := c.knode(fd.ino); kn != nil && (kn.pageVer.Load() != ver || kn.lockVer.Load() != ver) {
			kn.NotifyContent(0, 0) // synchronous: no stale page outlives the grant
			kn.pageVer.Store(ver)
			kn.lockVer.Store(ver)
		}
	}
	return 0
}

// holdsLock: owner holds a lock of this space on ino (some range), not
// lost.
func (c *Client) holdsLock(ino, owner uint64, space string) bool {
	held, lost := c.lockState(lockKey{ino, owner, space})
	return held && !lost
}

func (c *Client) getlk(ino, owner uint64, lk *fuse.FileLock, flags uint32, out *fuse.FileLock) syscall.Errno {
	if c.dgetlk(ino, owner, lk, flags, out) {
		return 0 // under the file's directory lease (dlocks.go)
	}
	if errno := c.flushFor(ino); errno != 0 {
		return errno
	}
	kind, _ := lockKind(flags)
	start, ln := lockRange(lk)
	typ := wire2.LockRead
	if lk.Typ == fWrlck {
		typ = wire2.LockWrite
	}
	r, errno := c.callL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: ino}, LockKind: kind, LockType: typ,
		LockStart: start, LockLen: ln, LockOwner: owner, LockTest: true})
	if errno != 0 && errno != syscall.EAGAIN {
		return errno
	}
	*out = fuse.FileLock{Typ: fUnlck}
	if r != nil && r.Lock != nil {
		l := r.Lock
		out.Typ = fRdlck
		if l.Type == wire2.LockWrite {
			out.Typ = fWrlck
		}
		out.Start = uint64(l.Start)
		out.End = math.MaxInt64
		if l.Len > 0 {
			out.End = uint64(l.Start + l.Len - 1)
		}
		out.Pid = 0 // the holder may be on another host
	}
	return 0
}

// dropLocks releases owner's locks on ino (one lock space, or both).
func (c *Client) dropLocks(ino, owner uint64, spaces ...string) {
	if c.ddrop(ino, owner, spaces...) {
		return // served under the file's directory lease (dlocks.go)
	}
	for _, sp := range spaces {
		k := lockKey{ino, owner, sp}
		switch held, lost := c.lockState(k); {
		case lost:
			// not this mount's to hand over (another may hold it now):
			// no publish ahead of an unlock; the close forgets it
			c.letGo(k)
		case held:
			// a close drops its locks before its own publish runs (FLUSH
			// and RELEASE come first)
			c.beforeYield(k, nil, func(errno syscall.Errno) {
				if errno != 0 {
					c.logf("release ino=%d owner=%d: what was written under its lock: %v (unlocking anyway)", ino, owner, errno)
					c.lockGone(k)
				}
				c.letGo(k)
			})
		}
	}
}

func (h *handle) Getlk(ctx context.Context, owner uint64, lk *fuse.FileLock, flags uint32, out *fuse.FileLock) syscall.Errno {
	h.fd.c.revalOther(ctx, "getlk", h.fd.ino)
	defer track("getlk").done()
	return h.n.c.getlk(h.n.ino, owner, lk, flags, out)
}

func (h *handle) Setlk(ctx context.Context, owner uint64, lk *fuse.FileLock, flags uint32) syscall.Errno {
	h.fd.c.revalOther(ctx, "setlk", h.fd.ino)
	defer track("setlk").done()
	return h.n.c.setlkH(ctx, h, h.n.ino, owner, lk, flags, false)
}

func (h *handle) Setlkw(ctx context.Context, owner uint64, lk *fuse.FileLock, flags uint32) syscall.Errno {
	h.fd.c.revalOther(ctx, "setlkw", h.fd.ino)
	defer track("setlkw").done()
	return h.n.c.setlkH(ctx, h, h.n.ino, owner, lk, flags, true)
}

// lockRaw sees the lock owners that go-fuse's node API drops.
type lockRaw struct {
	fuse.RawFileSystem
	c *Client
}

func (r *lockRaw) note(in *fuse.LkIn) {
	t := &r.c.locks
	t.mu.Lock()
	if t.byFh == nil {
		t.byFh = map[[2]uint64]map[uint64]bool{}
	}
	k := [2]uint64{in.NodeId, in.Fh}
	if t.byFh[k] == nil {
		t.byFh[k] = map[uint64]bool{}
	}
	t.byFh[k][in.Owner] = true
	t.mu.Unlock()
}

func (r *lockRaw) SetLk(cancel <-chan struct{}, in *fuse.LkIn) fuse.Status {
	r.note(in)
	return r.RawFileSystem.SetLk(cancel, in)
}

func (r *lockRaw) SetLkw(cancel <-chan struct{}, in *fuse.LkIn) fuse.Status {
	r.note(in)
	return r.RawFileSystem.SetLkw(cancel, in)
}

// Flush (every close): the closing process's POSIX locks on the file go.
func (r *lockRaw) Flush(cancel <-chan struct{}, in *fuse.FlushIn) fuse.Status {
	// kernelSync's close drops no locks: the mount holds none, and one
	// dropped here would publish, sync and close again (kernelsync.go)
	if in.LockOwner != 0 && !r.c.selfCall(in.NodeId, in.Caller.Pid) {
		r.c.dropLocks(in.NodeId, in.LockOwner, "p")
	}
	return r.RawFileSystem.Flush(cancel, in)
}

// Release (last close of a file description): its flock and OFD locks go.
func (r *lockRaw) Release(cancel <-chan struct{}, in *fuse.ReleaseIn) {
	t := &r.c.locks
	t.mu.Lock()
	k := [2]uint64{in.NodeId, in.Fh}
	owners := t.byFh[k]
	delete(t.byFh, k)
	t.mu.Unlock()
	if in.ReleaseFlags&fuse.FUSE_RELEASE_FLOCK_UNLOCK != 0 {
		r.c.dropLocks(in.NodeId, in.LockOwner, "f")
	}
	for o := range owners {
		r.c.dropLocks(in.NodeId, o, "f", "p")
	}
	r.RawFileSystem.Release(cancel, in)
}
