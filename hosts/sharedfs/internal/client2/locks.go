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
// EIO, and so do writes, fallocate, copy_file_range into and fsync through
// every open file that took a lock of it, until that file is closed. The
// close that drops it (FLUSH for a POSIX owner, RELEASE for flock and OFD)
// forgets it, so the file reopened locks afresh. Reads, other files and
// other owners are not affected. Bytes written under the lock before it
// was lost are published as usual.

import (
	"context"
	"math"
	"sync"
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
	// stray: lost locks forgotten at their close while their unlock
	// failed, with their lease generation; metad may still have an entry
	// of one (judged lost by its bound while a renew was in flight), so
	// one a renew reports live is unlocked
	stray map[lockKey]int64
	// asks: requests for a lock that are under way. leaving: one whose
	// program waits no more (askLock), closed once metad has answered it
	// and a grant is given back; no other of its key is sent until then
	asks    map[lockKey]int
	leaving map[lockKey]chan struct{}
	// strayMu orders the unlock of a lost or stray lock before a new lock
	// of the same key is sent (it never holds mu while waiting on metad)
	strayMu sync.Mutex
}

type lockKey struct {
	ino   uint64
	owner uint64
	space string // "f" flock, "p" posix/ofd
}

type heldLock struct {
	seq   uint64    // lockTable.seq when last granted
	gen   int64     // the lock lease generation it rides on (0: not named)
	until time.Time // metad's expiry of it is no earlier than this
	lost  bool
	hs    map[*handle]bool // the handles it was taken through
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
// on lock lease generation gen, held at metad until no earlier than until.
func (c *Client) noteGrant(k lockKey, gen int64, until time.Time, h *handle) {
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
	e.gen = gen
	if until.After(e.until) {
		e.until = until
	}
	delete(t.stray, k)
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

func (c *Client) forgetLock(k lockKey) {
	c.locks.mu.Lock()
	c.locks.forgetLockLocked(k)
	c.locks.mu.Unlock()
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
	t.mu.Unlock()
}

// markLostLocked: k is lost (t.mu held).
func (c *Client) markLostLocked(k lockKey, e *heldLock, why string) {
	if e.lost {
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
// Lost and stray locks metad may still hold (judged lost by their bound
// while a renew was in flight) are unlocked.
func (c *Client) locksRenewed(seq0 uint64, t0 time.Time, r *wire2.RespL) {
	if r.LockTTL > 0 {
		c.lockTTL.Store(r.LockTTL)
	}
	until := t0.Add(c.lockLease())
	recv := time.Now()
	live := r.LockRep && !r.LockNone && r.LockGen != 0 // entries of LockGen still exist
	t := &c.locks
	var strays []lockKey
	t.mu.Lock()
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
				strays = append(strays, k)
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
	if r.LockRep {
		for k, gen := range t.stray {
			switch {
			case live && (gen == r.LockGen || gen == 0): // 0: its grant was never heard of
				strays = append(strays, k)
			case gen != r.LockGen:
				delete(t.stray, k) // its lease lapsed: nothing left to unlock
			}
		}
	}
	t.mu.Unlock()
	if len(strays) > 0 {
		go c.unlockStrays(strays)
	}
}

func lockSpace(kind string) string {
	if kind == wire2.LockFlock {
		return "f"
	}
	return "p"
}

// unlockStrays releases entries metad still has of locks this mount
// counts lost (or forgot lost): they are its own (client, epoch, owner),
// so nobody else's lock goes with them.
func (c *Client) unlockStrays(ks []lockKey) {
	t := &c.locks
	t.strayMu.Lock()
	defer t.strayMu.Unlock()
	for _, k := range ks {
		t.mu.Lock()
		e := t.held[k]
		_, s := t.stray[k]
		want := s || (e != nil && e.lost)
		t.mu.Unlock()
		if !want {
			continue // a new lock of the key took over its entry
		}
		if errno := c.unlockRetry(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlock, Ino: k.ino}, LockKind: spaceKind(k.space), LockOwner: k.owner}); errno == 0 || errno == syscall.ENOENT {
			t.mu.Lock()
			delete(t.stray, k)
			t.mu.Unlock()
		}
	}
}

// dropLost forgets a lost lock at the close that drops it, unlocking any
// entry metad may still have of it.
func (c *Client) dropLost(k lockKey) {
	t := &c.locks
	t.strayMu.Lock()
	defer t.strayMu.Unlock()
	errno := c.unlockRetry(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlock, Ino: k.ino}, LockKind: spaceKind(k.space), LockOwner: k.owner})
	t.mu.Lock()
	var gen int64
	if e := t.held[k]; e != nil {
		gen = e.gen
	}
	t.forgetLockLocked(k)
	if errno != 0 && errno != syscall.ENOENT {
		if t.stray == nil {
			t.stray = map[lockKey]int64{}
		}
		t.stray[k] = gen
	}
	t.mu.Unlock()
}

// claimStray: a new lock of k is about to be sent; an unlock of a stray
// entry of k must not reach metad after it.
func (c *Client) claimStray(k lockKey) {
	t := &c.locks
	t.mu.Lock()
	_, s := t.stray[k]
	t.mu.Unlock()
	if !s {
		return
	}
	t.strayMu.Lock() // waits out an unlockStrays in flight
	t.mu.Lock()
	delete(t.stray, k) // the new lock takes over metad's entry (same owner)
	t.mu.Unlock()
	t.strayMu.Unlock()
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
	if _, lost := c.lockState(k); lost {
		return syscall.EIO // a lost lock: until it is closed (see the top)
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
		return errno
	}
	start, ln := lockRange(lk)
	if lk.Typ == fUnlck {
		// what was written under the lock is committed before the lock is
		// gone, so the next holder (on any mount) reads it (lockRelease,
		// lockBarrier). The lock goes even if that publish fails: a lock
		// left in metad would outlive its owner (the mount's lease is
		// renewed while it holds any lock), and every other holder would
		// wait for it forever. The caller still gets the publish's error.
		unlock := func(pubErr syscall.Errno) syscall.Errno {
			if pubErr != 0 {
				c.logf("unlock ino=%d: publish before the unlock: %v (unlocking anyway)", ino, pubErr)
			}
			errno := c.unlockRetry(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlock, Ino: ino}, LockKind: kind, LockStart: start, LockLen: ln, LockOwner: owner})
			if errno == 0 && start == 0 && ln == 0 {
				c.forgetLock(k)
			}
			if errno == 0 {
				return pubErr
			}
			c.logf("unlock ino=%d owner=%d [%d,+%d): failed after %d tries: %v; the lock is still held", ino, owner, start, ln, unlockTries, errno)
			return errno
		}
		pubErr, pend := c.lockRelease(ino)
		if pend == nil {
			return unlock(pubErr)
		}
		// the kernel still holds pages written under the lock: metad
		// keeps it until they are here and published (releaseLater)
		d := done
		done = nil
		c.releaseLater(ino, pend, func(pubErr syscall.Errno) {
			unlock(pubErr)
			d()
		})
		return 0
	}
	if lk.Typ == fRdlck && c.holdsLock(ino, owner, space) {
		// a write lock turned read lets readers on other mounts in: they
		// must read what was written under it, the kernel's pages too
		errno, pend := c.lockRelease(ino)
		if pend != nil {
			res := make(chan syscall.Errno, 1)
			go func() {
				<-pend
				e, _ := c.lockReleaseBy(ino, syncBackground)
				res <- e
			}()
			select {
			case errno = <-res:
			case <-ctx.Done():
				return syscall.EINTR // still held for writing
			}
		}
		if errno != 0 {
			return errno
		}
	}
	typ := wire2.LockRead
	if lk.Typ == fWrlck {
		typ = wire2.LockWrite
	}
	// metad holds a blocking request up to LockWaitMs; repeat until granted
	// or the caller is interrupted
	waitMs := int64(min(10*time.Second, c.cfg.ReqTimeout/2) / time.Millisecond)
	asked, errno := c.lockTurn(ctx, k)
	if errno != 0 {
		return errno
	}
	defer asked()
	c.claimStray(k)
	for {
		q := wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: ino}, LockKind: kind, LockType: typ,
			LockStart: start, LockLen: ln, LockOwner: owner, LockWait: wait, LockWaitMs: waitMs}
		sent := time.Now()
		r, errno, left := c.askLock(ctx, k, q, sent.Add(time.Duration(waitMs)*time.Millisecond+c.cfg.ReqTimeout), done)
		if left {
			done = nil
			return syscall.EINTR
		}
		if errno == 0 {
			var until time.Time
			switch {
			case r.LockTTL > 0: // granted no earlier than sent + LockWait
				c.lockTTL.Store(r.LockTTL)
				until = sent.Add(time.Duration(r.LockWait + r.LockTTL))
			case r.Expires > 0: // a metad that predates LockTTL: its clock
				ttl := time.Duration(r.Expires - time.Now().UnixNano())
				if ttl > 0 {
					c.lockTTL.Store(int64(ttl))
				}
				until = time.Now().Add(ttl)
			default:
				until = sent.Add(c.lockLease())
			}
			c.noteGrant(k, r.LockGen, until, h)
			c.lockBarrier(ino)
			return 0
		}
		if errno != syscall.EAGAIN || !wait {
			if errno == syscall.EAGAIN && r != nil {
				return syscall.EAGAIN
			}
			return errno
		}
		select {
		case <-ctx.Done():
			return syscall.EINTR
		default:
		}
	}
}

// lockTurn counts a request for a lock of k as under way, until asked is
// called. It first waits for one whose program left: a grant of that is given
// back, which must not take a newer lock along.
func (c *Client) lockTurn(ctx context.Context, k lockKey) (asked func(), errno syscall.Errno) {
	t := &c.locks
	t.mu.Lock()
	defer t.mu.Unlock()
	for t.leaving[k] != nil {
		over := t.leaving[k]
		t.mu.Unlock()
		select {
		case <-over:
		case <-ctx.Done():
			errno = syscall.EINTR
		}
		t.mu.Lock()
		if errno != 0 {
			return nil, errno
		}
	}
	if t.asks == nil {
		t.asks, t.leaving = map[lockKey]int{}, map[lockKey]chan struct{}{}
	}
	t.asks[k]++
	return func() {
		t.mu.Lock()
		if t.asks[k]--; t.asks[k] == 0 {
			delete(t.asks, k)
		}
		t.mu.Unlock()
	}, 0
}

// askLock sends metad the request q for a lock of k. metad may hold it for
// LockWaitMs and cannot be told that the program waits no more. If ctx is done
// first, left is true and the rest happens without the program: a grant that
// still comes is given back, also one this mount never hears of (no answer by
// the deadline), then done is called. Not if the owner has, or asks for,
// another lock of the file, which giving this one back could take along.
func (c *Client) askLock(ctx context.Context, k lockKey, q wire2.ReqL, deadline time.Time, done func()) (r *wire2.RespL, errno syscall.Errno, left bool) {
	if !q.LockWait {
		r, errno = c.callLD(q, deadline)
		return r, errno, false
	}
	type answer struct {
		r     *wire2.RespL
		errno syscall.Errno
	}
	answered := make(chan answer, 1)
	go func() {
		r, errno := c.callLD(q, deadline)
		answered <- answer{r, errno}
	}()
	select {
	case a := <-answered:
		return a.r, a.errno, false
	case <-ctx.Done():
	}
	t := &c.locks
	over := make(chan struct{})
	t.mu.Lock()
	if left = t.asks[k] == 1 && t.held[k] == nil; left {
		t.leaving[k] = over
	}
	t.mu.Unlock()
	if !left {
		a := <-answered
		return a.r, a.errno, false
	}
	go func() {
		if a := <-answered; a.errno == 0 || a.r == nil {
			var gen int64
			if a.r != nil {
				gen = a.r.LockGen
			}
			q.Op, q.LockWait, q.LockWaitMs = wire2.OUnlock, false, 0
			if errno := c.unlockRetry(q); errno != 0 && errno != syscall.ENOENT {
				t.mu.Lock()
				if t.stray == nil {
					t.stray = map[lockKey]int64{}
				}
				t.stray[k] = gen // the next renew tries again
				t.mu.Unlock()
			}
		}
		t.mu.Lock()
		delete(t.leaving, k)
		t.mu.Unlock()
		close(over)
		done()
	}()
	return nil, syscall.EINTR, true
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
// again after pending, waiting as long as the kernel takes. The caller
// returns at once; its lock stays held at metad meanwhile, so no other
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
// queued) before the lock is returned.
func (c *Client) lockBarrier(ino uint64) {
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
		if errno != 0 {
			continue
		}
		fd.mu.Lock()
		if !fd.have || fd.isDirty() {
			fd.mu.Unlock()
			continue // not read here yet, or ours is the newer version
		}
		if in.Ver > fd.ver {
			if err := fd.ensureCurrent(); err != nil {
				c.logf("lock ino=%d: adopt ver %d of ino %d: %v", ino, in.Ver, fd.ino, err)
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
	var drop []string
	for _, sp := range spaces {
		held, lost := c.lockState(lockKey{ino, owner, sp})
		if lost {
			// not this mount's to hand over (another may hold it now):
			// no publish ahead of an unlock; the close forgets it
			c.dropLost(lockKey{ino, owner, sp})
			continue
		}
		if held {
			drop = append(drop, sp)
		}
	}
	if len(drop) == 0 {
		return
	}
	unlock := func(pubErr syscall.Errno) {
		if pubErr != 0 {
			c.logf("release ino=%d owner=%d: publish before the unlock: %v (unlocking anyway)", ino, owner, pubErr)
		}
		for _, sp := range drop {
			kind := wire2.LockPosix
			if sp == "f" {
				kind = wire2.LockFlock
			}
			if errno := c.unlockRetry(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlock, Ino: ino}, LockKind: kind, LockOwner: owner}); errno != 0 {
				// still held in metad: keep it noted, so a later close or the
				// mount's end tries again
				c.logf("release ino=%d owner=%d: unlock failed: %v; the lock is still held", ino, owner, errno)
				continue
			}
			c.forgetLock(lockKey{ino, owner, sp})
		}
	}
	// a close drops its locks before its own publish runs (FLUSH and
	// RELEASE come first): commit what was written under them, the
	// kernel's pages too (releaseLater when they are late)
	errno, pend := c.lockRelease(ino)
	if pend != nil {
		c.releaseLater(ino, pend, unlock)
		return
	}
	unlock(errno)
}

// unlockRetry sends an unlock until metad answers it: a failed unlock
// leaves a lock no one will release while this mount holds any other.
// Each try has its own request deadline; it gives up after unlockTries.
func (c *Client) unlockRetry(q wire2.ReqL) syscall.Errno {
	var errno syscall.Errno
	for try := 0; try < unlockTries; try++ {
		if _, errno = c.callL(q); errno == 0 || errno == syscall.ENOENT || errno == syscall.EINVAL {
			return errno
		}
		time.Sleep(time.Duration(try+1) * 100 * time.Millisecond)
	}
	return errno
}

const unlockTries = 5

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
