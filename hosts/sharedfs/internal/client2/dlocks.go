package client2

// Locks served under a directory lease (delegated locks).
//
// Every lock, unlock and lock test otherwise goes to metad (locks.go), and
// a lock op there is a store transaction, plus the publish and lease flush
// an unlock makes and the revalidation a grant makes: an SQLite commit
// takes and drops five to seven locks, each a round trip or more.
//
// A metad that says LockDeleg (HelloOK) marks a file whose locks a lease
// holder starts serving, and recalls that lease before any other client's
// lock or lock test on the file (metad locks.go delegFence; an open by
// another client recalls it too, ctoread). So while this mount holds the
// lease of a file's directory, and no lock entry of anyone was live on the
// file when it started serving them, no other mount can hold, take or see
// a lock on the file: this mount serves them itself, between its own
// owners, with the semantics metad has (POSIX/OFD ranges and flock in
// their two spaces, owners never conflicting with themselves). Locks on
// files it does not serve cost metad nothing extra (no lease lookup).
//
//   - Start (first lock on the file under the lease): metad confirms the
//     lease is this mount's, live, and covers the file, and that no lock
//     entry is live on it (ReqL.LockDeleg, which marks the file), with
//     the inode's lease ops committed first (flushFor) and the files of
//     the lock's scope revalidated (lockBarrier), as a metad grant would.
//     A file with locks this mount holds at metad, or a metad lock op of
//     its own in flight, is not delegated (one place holds a file's
//     locks).
//   - Served: a grant revalidates nothing and an unlock publishes nothing:
//     under the lease nobody else changes the directory, and the next
//     holder on another mount must recall the lease first. While this mount
//     cannot say that the lease is still its own, an unlock publishes first,
//     as at metad, and its caller hears of it if that fails.
//   - End (the lease is released: recall, unmount): new lock ops on the
//     file wait; what was written under the file's locks is published
//     (lockRelease), the locks still held are taken at metad (they cannot
//     conflict there: nobody else could lock the file), then the lease is
//     flushed and released as before, and lock ops go to metad again. The
//     other mount's request, recalled-and-retried by metad, then sees them.
//   - The lease is lost (broken at metad: this mount was cut off past its
//     TTL and someone changed the directory, or locked a file in it): the
//     served locks are lost, as a lock whose lock lease lapsed (locks.go):
//     their lock ops and writes through the files that took them fail EIO
//     until those are closed.

import (
	"context"
	"math"
	"sync"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

type dlockTable struct {
	mu    sync.Mutex
	cond  *sync.Cond
	files map[uint64]*dlockFile
	// metad: lock ops of a file in flight at metad (a file is not
	// delegated while one is)
	metad map[uint64]int
	// cool: files whose delegation ended with a recall of its lease
	// (another mount wanted the directory or the file): not served again
	// until then, so a file two mounts lock goes to metad instead of
	// costing the holder its lease at every renewed delegation. coolN:
	// how many times in a row (the wait doubles, dlockCoolMin..Max). The
	// least is longer than a directory's own wait after a recall (30 s),
	// or the next lease would serve the file and be recalled again.
	cool  map[uint64]time.Time
	coolN map[uint64]int
}

const (
	dlockCoolMin = 2 * time.Minute
	dlockCoolMax = 10 * time.Minute
)

type dlockFile struct {
	l       *lease
	ents    []dlockEnt
	ending  bool // its locks are moving to metad (or lost): new ops wait
	touched bool // a lock was taken while delegated (scope to publish at the end)
}

type dlockEnt struct {
	space      string // "f" flock, "p" posix/ofd
	owner      uint64
	write      bool
	start, end int64 // [start, end); end MaxInt64 = to EOF
	hs         map[*handle]bool
}

func (c *Client) dlk() *dlockTable {
	t := &c.dlocks
	t.mu.Lock()
	if t.files == nil {
		t.files, t.metad = map[uint64]*dlockFile{}, map[uint64]int{}
		t.cool, t.coolN = map[uint64]time.Time{}, map[uint64]int{}
		t.cond = sync.NewCond(&t.mu)
	}
	t.mu.Unlock()
	return t
}

func dlockSpan(lk *fuse.FileLock, flags uint32) (start, end int64) {
	if flags&fuse.FUSE_LK_FLOCK != 0 {
		return 0, math.MaxInt64
	}
	start, n := lockRange(lk)
	end = int64(math.MaxInt64)
	if n > 0 && start <= math.MaxInt64-n {
		end = start + n
	}
	return start, end
}

func (e *dlockEnt) conflicts(o *dlockEnt) bool {
	return e.space == o.space && e.owner != o.owner && (e.write || o.write) && e.start < o.end && o.start < e.end
}

// carve removes [start, end) of owner's entries in space (splitting them).
func (f *dlockFile) carve(space string, owner uint64, start, end int64) {
	out := f.ents[:0:0]
	for _, e := range f.ents {
		if e.space != space || e.owner != owner || e.end <= start || end <= e.start {
			out = append(out, e)
			continue
		}
		if e.start < start {
			l := e
			l.end = start
			out = append(out, l)
		}
		if end < e.end {
			r := e
			r.start = end
			out = append(out, r)
		}
	}
	f.ents = out
}

// dlockStart: the file may start being delegated (t.mu held).
func (t *dlockTable) mayStart(ino uint64, c *Client) bool {
	if t.metad[ino] > 0 || time.Now().Before(t.cool[ino]) {
		return false
	}
	c.locks.mu.Lock()
	defer c.locks.mu.Unlock()
	for k := range c.locks.held {
		if k.ino == ino {
			return false
		}
	}
	for k := range c.locks.owed {
		if k.ino == ino {
			return false
		}
	}
	return true
}

// dsetlk serves setlk under the file's lease when it can. served false:
// the caller goes to metad, and calls done when its op there is over; errno is
// then how saving what was written under a lock that is let go went so far.
func (c *Client) dsetlk(ctx context.Context, h *handle, ino, owner uint64, lk *fuse.FileLock, flags uint32, wait bool) (served bool, errno syscall.Errno, done func()) {
	if c.cfg.NoLockDeleg || !c.k.lockDeleg.Load() {
		return false, 0, func() {}
	}
	t := c.dlk()
	_, space := lockKind(flags)
	start, end := dlockSpan(lk, flags)
	me := dlockEnt{space: space, owner: owner, write: lk.Typ == fWrlck, start: start, end: end}
	deadline := time.Now().Add(c.cfg.ReqTimeout)
	started, saved := false, false
	t.mu.Lock()
	for {
		f := t.files[ino]
		if f != nil && f.ending {
			t.cond.Wait() // its locks are moving to metad: then go there
			continue
		}
		if f == nil {
			if lk.Typ == fUnlck || started || !c.leaseUsable(ino) {
				break // to metad
			}
			if !t.mayStart(ino, c) {
				break
			}
			t.mu.Unlock()
			c.startDeleg(t, ino)
			started = true
			t.mu.Lock()
			continue
		}
		if lk.Typ == fUnlck {
			if !saved && f.touched && !f.l.usableNow() {
				saved = true
				t.mu.Unlock()
				res := make(chan syscall.Errno, 1)
				c.beforeYield(lockKey{ino, owner, space}, h, func(errno syscall.Errno) { res <- errno })
				errno = <-res
				t.mu.Lock()
				continue // its locks may be at metad by now
			}
			f.carve(space, owner, start, end)
			t.cond.Broadcast()
			t.mu.Unlock()
			c.stats.dlockOps.Add(1)
			return true, errno, nil
		}
		if !f.l.usableNow() {
			// renewal late: no grant on a lease that may be lapsing
			if time.Now().After(deadline) {
				t.mu.Unlock()
				return true, syscall.ETIMEDOUT, nil
			}
			t.mu.Unlock()
			time.Sleep(20 * time.Millisecond)
			t.mu.Lock()
			continue
		}
		var conflict bool
		for i := range f.ents {
			if f.ents[i].conflicts(&me) {
				conflict = true
				break
			}
		}
		if !conflict {
			var hs map[*handle]bool
			for _, e := range f.ents { // the handles that took the owner's locks before
				if e.space == space && e.owner == owner && e.hs != nil {
					hs = e.hs
				}
			}
			if hs == nil {
				hs = map[*handle]bool{}
			}
			if h != nil {
				hs[h] = true
				h.served.Store(true)
			}
			f.carve(space, owner, start, end)
			me.hs = hs
			f.ents = append(f.ents, me)
			f.touched = true
			t.mu.Unlock()
			c.stats.dlockOps.Add(1)
			return true, 0, nil
		}
		if !wait {
			t.mu.Unlock()
			c.stats.dlockOps.Add(1)
			return true, syscall.EAGAIN, nil
		}
		stop := context.AfterFunc(ctx, func() { t.mu.Lock(); t.cond.Broadcast(); t.mu.Unlock() })
		t.cond.Wait()
		stop()
		if ctx.Err() != nil {
			t.mu.Unlock()
			return true, syscall.EINTR, nil
		}
	}
	t.metad[ino]++
	t.mu.Unlock()
	return false, errno, func() {
		t.mu.Lock()
		if t.metad[ino]--; t.metad[ino] <= 0 {
			delete(t.metad, ino)
		}
		t.mu.Unlock()
	}
}

// leaseUsable: the lease covering ino's directory is held and usable.
func (c *Client) leaseUsable(ino uint64) bool {
	l := c.leaseFor(c.parentOf(ino))
	return l != nil && l.usableNow()
}

// startDeleg asks metad whether this mount may serve ino's locks under the
// lease of its directory and, if so, starts serving them.
func (c *Client) startDeleg(t *dlockTable, ino uint64) {
	l := c.leaseFor(c.parentOf(ino))
	if l == nil {
		return
	}
	if c.flushFor(ino) != 0 { // the inode exists in metad, its scope committed
		return
	}
	r, errno := c.callL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: ino}, LockKind: wire2.LockPosix, LockType: wire2.LockWrite,
		LockTest: true, LockDeleg: true, Lease: l.dir, Gen: l.gen})
	if errno != 0 {
		c.stats.dlockRefused.Add(1)
		c.vlogf("lock ino=%d: not served under lease dir=%d: errno %d %s", ino, l.dir, errno, detail(respOf(r)))
		return
	}
	if c.lockBarrier(ino) != 0 { // as a grant at metad does
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.files[ino] != nil || l.dlEnded || !t.mayStart(ino, c) || c.leaseFor(c.parentOf(ino)) != l || !l.usableNow() {
		return
	}
	t.files[ino] = &dlockFile{l: l}
	c.stats.dlockFiles.Add(1)
}

// dgetlk answers a lock test of a delegated file. served false: ask metad.
func (c *Client) dgetlk(ino, owner uint64, lk *fuse.FileLock, flags uint32, out *fuse.FileLock) bool {
	if c.cfg.NoLockDeleg || !c.k.lockDeleg.Load() {
		return false
	}
	t := c.dlk()
	_, space := lockKind(flags)
	start, end := dlockSpan(lk, flags)
	me := dlockEnt{space: space, owner: owner, write: lk.Typ == fWrlck, start: start, end: end}
	t.mu.Lock()
	defer t.mu.Unlock()
	f := t.files[ino]
	for f != nil && f.ending {
		t.cond.Wait()
		f = t.files[ino]
	}
	if f == nil {
		return false
	}
	*out = fuse.FileLock{Typ: fUnlck}
	for i := range f.ents {
		if e := &f.ents[i]; e.conflicts(&me) {
			out.Typ = fRdlck
			if e.write {
				out.Typ = fWrlck
			}
			out.Start, out.End = uint64(e.start), math.MaxInt64
			if e.end != math.MaxInt64 {
				out.End = uint64(e.end - 1)
			}
			break
		}
	}
	return true
}

// ddrop drops owner's locks of the spaces on a delegated file (a close).
// false: the file is not delegated (drop them at metad).
func (c *Client) ddrop(ino, owner uint64, spaces ...string) bool {
	if c.dlocks.files == nil {
		return false
	}
	t := c.dlk()
	t.mu.Lock()
	defer t.mu.Unlock()
	f := t.files[ino]
	for f != nil && f.ending {
		t.cond.Wait()
		f = t.files[ino]
	}
	if f == nil {
		return false
	}
	for _, sp := range spaces {
		f.carve(sp, owner, 0, math.MaxInt64)
	}
	t.cond.Broadcast()
	return true
}

// endDeleg ends the delegations riding on l. lost false (a release): what
// was written under them is published and the locks still held are taken
// at metad, before the lease goes. lost true: they are lost. recalled: the
// lease was recalled, so its files cool before they are served again.
func (c *Client) endDeleg(l *lease, lost, recalled bool) {
	t := c.dlk()
	t.mu.Lock()
	if l.dlEnded {
		t.mu.Unlock()
		return
	}
	l.dlEnded = true
	type fe struct {
		ino uint64
		f   *dlockFile
	}
	var fs []fe
	now := time.Now()
	for ino, f := range t.files {
		if f.l == l {
			f.ending = true
			fs = append(fs, fe{ino, f})
			if recalled {
				t.coolFile(ino, now)
			}
		}
	}
	t.mu.Unlock()
	var unsaved []uint64
	for _, x := range fs {
		if !lost && x.f.touched {
			// the lease goes after this: the kernel's pages written under
			// its locks must be here first. A late sync is waited for again
			// by the inode's handle only (syncNoPath): a lookup of its path
			// may wait for a directory lock the caller's caller holds (rmdir
			// of a lease root). The first sync is not waited for: it may be
			// walking that path.
			errno, pend := c.lockRelease(x.ino)
			if pend != nil {
				errno, _ = c.lockReleaseBy(x.ino, syncNoPath)
			}
			if errno != 0 {
				c.logf("lock ino=%d: publish before its locks leave lease dir=%d: %v", x.ino, l.dir, errno)
				unsaved = append(unsaved, x.ino)
			}
		}
		for _, e := range x.f.ents {
			k := lockKey{x.ino, e.owner, e.space}
			if lost || !c.lockAtMetad(x.ino, &e) {
				c.noteDelegLost(k, e.hs, lost)
			}
		}
	}
	for _, ino := range unsaved {
		c.unsavedUnder(l, ino)
	}
	t.mu.Lock()
	for _, x := range fs {
		delete(t.files, x.ino)
	}
	t.cond.Broadcast()
	t.mu.Unlock()
	if len(fs) > 0 {
		c.logf("lease dir=%d gen=%d: %d delegated lock files moved to metad (lost=%v)", l.dir, l.gen, len(fs), lost)
	}
}

// coolFile: ino's delegation ended with a recall (t.mu held).
func (t *dlockTable) coolFile(ino uint64, now time.Time) {
	if len(t.cool) > 4096 {
		for k, until := range t.cool {
			if now.After(until.Add(dlockCoolMax)) { // long expired: the streak is over
				delete(t.cool, k)
				delete(t.coolN, k)
			}
		}
	}
	if now.After(t.cool[ino].Add(dlockCoolMax)) {
		t.coolN[ino] = 0
	}
	n := min(t.coolN[ino], 5)
	t.coolN[ino] = n + 1
	t.cool[ino] = now.Add(min(dlockCoolMin<<n, dlockCoolMax))
}

// lockAtMetad takes a served lock at metad (the end of its delegation).
func (c *Client) lockAtMetad(ino uint64, e *dlockEnt) bool {
	typ, ftyp := wire2.LockRead, uint32(fRdlck)
	if e.write {
		typ, ftyp = wire2.LockWrite, fWrlck
	}
	var ln int64
	if e.end != math.MaxInt64 {
		ln = e.end - e.start
	}
	k := lockKey{ino, e.owner, e.space}
	if errno := c.pay(k); errno != 0 {
		c.logf("lock ino=%d owner=%d: taking a served lock at metad: an earlier request is not settled: %v", ino, e.owner, errno)
		return false
	}
	sent := time.Now()
	id := c.k.nextID.Add(1)
	r, errno := c.askLock(context.Background(), k, wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: ino, ID: id}, LockKind: spaceKind(e.space), LockType: typ,
		LockStart: e.start, LockLen: ln, LockOwner: e.owner}, sent.Add(c.cfg.ReqTimeout))
	if errno != 0 {
		c.logf("lock ino=%d owner=%d: taking a served lock at metad: errno %d %s", ino, e.owner, errno, detail(respOf(r)))
		return false
	}
	until := grantUntil(c, sent, r)
	if len(e.hs) == 0 {
		c.noteGrant(k, r.LockGen, until, nil, true)
	}
	for h := range e.hs {
		c.noteGrant(k, r.LockGen, until, h, true)
	}
	c.noteRange(k, ftyp, e.start, ln, id)
	return true
}

// noteDelegLost: a served lock is lost (its lease was lost, or it could
// not be taken at metad when its delegation ended).
func (c *Client) noteDelegLost(k lockKey, hs map[*handle]bool, leaseLost bool) {
	if len(hs) == 0 {
		c.noteGrant(k, 0, time.Time{}, nil, true)
	}
	for h := range hs {
		c.noteGrant(k, 0, time.Time{}, h, true)
	}
	why := "its lease could not be handed back with it"
	if leaseLost {
		why = "the directory lease it was served under was lost"
	}
	t := &c.locks
	t.mu.Lock()
	if e := t.held[k]; e != nil {
		c.markLostLocked(k, e, why)
	}
	t.mu.Unlock()
}

// grantUntil: the lower bound of a granted lock's expiry at metad, on this
// mount's clock (locks.go).
func grantUntil(c *Client, sent time.Time, r *wire2.RespL) time.Time {
	switch {
	case r.LockTTL > 0:
		c.lockTTL.Store(r.LockTTL)
		return sent.Add(time.Duration(r.LockWait + r.LockTTL))
	case r.Expires > 0:
		ttl := time.Duration(r.Expires - time.Now().UnixNano())
		if ttl > 0 {
			c.lockTTL.Store(int64(ttl))
		}
		return time.Now().Add(ttl)
	}
	return sent.Add(c.lockLease())
}
