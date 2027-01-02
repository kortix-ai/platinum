package client2

// Bytes written under a lock that is gone before they are published.
//
// An unlock publishes what was written under its lock first (lockRelease). A
// mount that is cut off cannot, and its locks expire at metad: another mount
// may take them and change the file. Laid over that change, the bytes undo
// it. So a file knows which of its unpublished bytes were written through an
// open file that held a write lock on it, and over which version. While there
// are any, each publish of the file says so (Req.HeldVer, HeldGen), whether
// it carries them or not: thus metad knows that a version this mount
// published came after no change of another. metad refuses the publish if the
// lock is gone and another client has a lock on the file or has changed it.
// Then these bytes are dropped, and reported like the ops of a lost lease
// (loss.go); what others wrote here without a lock stays and is published, over
// them too: a byte is its last writer's. What such a program had written, and the
// lock's holder wrote over before it was published, is gone with the holder's.
// A size set under a lock and one set without a lock are never pending together
// (mixes), as no part of the file would tell them apart.
//
// A publish into a directory lease asks nobody, so it goes there only while
// this mount has the lock for sure (journalOK), else to metad.
//
// The program is told: lock, unlock, write, fsync and close through the open
// files the dropped bytes came from fail EIO until these are closed, as after
// a lost lock (locks.go). If nobody else has changed the file, nothing is
// dropped.
//
// Appends (OAppend) carry no such mark: metad places them behind what is
// there, so they undo nothing.

import (
	"fmt"
	"maps"
	"slices"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// writeLock: the write lock an open file holds.
type writeLock struct {
	h     *handle
	k     lockKey
	gen   int64  // the lock lease generation it rides on; 0: the lock is gone, or served
	lease *lease // the directory lease it is served under (dlocks.go), else nil
}

// lockedBytes: unpublished bytes of a file written under a write lock.
type lockedBytes struct {
	writeLock
	ver   uint64 // the version they were written over
	spans map[int][]span
	size  bool // they set the file's size, or its whole content (a clone)
}

// cutSpan is ss without [a, b).
func cutSpan(ss []span, a, b int64) []span {
	var out []span
	for _, s := range ss {
		if s.a < min(s.b, a) {
			out = append(out, span{s.a, min(s.b, a)})
		}
		if max(s.a, b) < s.b {
			out = append(out, span{max(s.a, b), s.b})
		}
	}
	return out
}

// noteRange: by request id, k's owner has [start, start+n) (n 0: to the end)
// locked for reading or writing now, or not (typ, as fcntl's). As at metad, it
// leaves what a later request took. An owner that has nothing locked any more is
// forgotten.
func (c *Client) noteRange(k lockKey, typ uint32, start, n int64, id uint64) {
	c.locks.mu.Lock()
	defer c.locks.mu.Unlock()
	c.locks.noteRangeLocked(k, typ, start, n, id)
}

func (t *lockTable) noteRangeLocked(k lockKey, typ uint32, start, n int64, id uint64) {
	end := rangeEnd(start, n)
	e := t.held[k]
	if e == nil {
		return
	}
	var now []lockedRange
	for _, r := range e.ranges {
		if r.id > id {
			now = append(now, r)
			continue
		}
		for _, s := range cutSpan([]span{r.span}, start, end) {
			now = append(now, lockedRange{s, r.write, r.id})
		}
	}
	if typ != fUnlck {
		now = append(now, lockedRange{span{start, end}, typ == fWrlck, id})
	}
	if e.ranges = now; len(now) == 0 && !e.lost {
		t.forgetLockLocked(k)
	}
}

// hasLocked: what k's owner has locked of [start, start+n) (n 0: to the end).
func (c *Client) hasLocked(k lockKey, start, n int64) []lockedRange {
	c.locks.mu.Lock()
	defer c.locks.mu.Unlock()
	if e := c.locks.held[k]; e != nil {
		return e.within(start, n)
	}
	return nil
}

// holdsBeside: k's owner holds more than [start, start+n) (n 0: to the end).
func (c *Client) holdsBeside(k lockKey, start, n int64) bool {
	c.locks.mu.Lock()
	defer c.locks.mu.Unlock()
	e := c.locks.held[k]
	return e != nil && slices.ContainsFunc(e.ranges, func(r lockedRange) bool { return r.a < start || rangeEnd(start, n) < r.b })
}

// noteBack: k's owner has had again instead of what request id took.
func (c *Client) noteBack(k lockKey, id uint64, had []lockedRange) {
	t := &c.locks
	t.mu.Lock()
	defer t.mu.Unlock()
	e := t.held[k]
	if e == nil {
		return
	}
	e.ranges = append(slices.DeleteFunc(e.ranges, func(r lockedRange) bool { return r.id == id }), had...)
	if len(e.ranges) == 0 && !e.lost {
		t.forgetLockLocked(k)
	}
}

// writeLock: the write lock that who, an open file, holds on it, nil if none.
func (c *Client) writeLock(who any) *writeLock {
	h, _ := who.(*handle)
	if h == nil {
		return nil
	}
	if h.locked.Load() {
		t := &c.locks
		t.mu.Lock()
		defer t.mu.Unlock()
		for k := range t.byH[h] {
			if e := t.held[k]; e != nil && e.told && !e.lost && e.writes() {
				return &writeLock{h: h, k: k, gen: e.gen}
			}
		}
	}
	if h.served.Load() {
		t := c.dlk()
		t.mu.Lock()
		defer t.mu.Unlock()
		if f := t.files[h.fd.ino]; f != nil {
			for i := range f.ents {
				if e := &f.ents[i]; e.write && e.hs[h] {
					return &writeLock{h: h, k: lockKey{h.fd.ino, e.owner, e.space}, lease: f.l}
				}
			}
		}
	}
	return nil
}

// noteLocked: [off, end) was written, under w (nil: under no lock): from now on
// these bytes are w's and nobody else's. fd.mu held.
func (fd *fileData) noteLocked(w *writeLock, off, end int64) {
	for i := off / cs; i*cs < end && len(fd.locked) > 0; i++ {
		fd.unlockSpans(int(i), []span{{max(off-i*cs, 0), min(end-i*cs, cs)}}, fd.locked)
	}
	if w == nil {
		fd.locked = withBytes(fd.locked)
		return
	}
	b := fd.markOf(w)
	for i := off / cs; i*cs < end; i++ {
		b.spans[int(i)] = append(b.spans[int(i)], span{max(off-i*cs, 0), min(end-i*cs, cs)})
	}
	fd.locked = withBytes(fd.locked)
}

// unlockSpans takes ss of chunk i out of bs.
func (fd *fileData) unlockSpans(i int, ss []span, bs []*lockedBytes) {
	for _, b := range bs {
		left, ok := b.spans[i]
		if !ok {
			continue
		}
		for _, s := range ss {
			left = cutSpan(left, s.a, s.b)
		}
		if b.spans[i] = left; len(left) == 0 {
			delete(b.spans, i)
		}
	}
}

// withBytes is bs without the marks that mark nothing.
func withBytes(bs []*lockedBytes) []*lockedBytes {
	return slices.DeleteFunc(bs, func(b *lockedBytes) bool { return len(b.spans) == 0 && !b.size })
}

// markOf is the mark of what is written under w now.
func (fd *fileData) markOf(w *writeLock) *lockedBytes {
	i := slices.IndexFunc(fd.locked, func(b *lockedBytes) bool { return b.writeLock == *w })
	if i < 0 {
		i = len(fd.locked)
		// version 1: created here and not published (its count starts at 0)
		fd.locked = append(fd.locked, &lockedBytes{writeLock: *w, ver: max(fd.ver, 1), spans: map[int][]span{}})
	}
	return fd.locked[i]
}

// noteLockedSize: the file was cut or extended to n, or cloned, under w (nil:
// under no lock).
func (fd *fileData) noteLockedSize(w *writeLock, n int64) {
	for _, b := range fd.locked {
		for i := range b.spans {
			fd.unlockSpans(i, []span{{max(n-int64(i)*cs, 0), cs}}, []*lockedBytes{b})
		}
	}
	if w != nil {
		fd.markOf(w).size = true
	}
	fd.locked = withBytes(fd.locked)
}

// mixes: a change under w (nil: under no lock), which sets the file's size or
// does not, has to wait until what is pending is published. fd.mu held.
func (fd *fileData) mixes(w *writeLock, sets bool) bool {
	bs := fd.allLocked()
	if w == nil {
		return sets && len(bs) > 0
	}
	sized := fd.sizeDirty || fd.doubt != nil && fd.doubt.sizeDirty
	return (sized || sets && fd.grown > 0) && !slices.ContainsFunc(bs, func(b *lockedBytes) bool { return b.size })
}

// takeLocked takes the marks of the chunks in pub (a publish carries them now).
// fd.mu held.
func (fd *fileData) takeLocked(pub map[int][]span) (took []*lockedBytes) {
	for _, b := range fd.locked {
		t := &lockedBytes{writeLock: b.writeLock, ver: b.ver, spans: map[int][]span{}, size: b.size}
		b.size = false
		for i, ss := range b.spans {
			if _, ok := pub[i]; ok {
				t.spans[i] = ss
				delete(b.spans, i)
			}
		}
		if len(t.spans) > 0 || t.size {
			took = append(took, t)
		}
	}
	fd.locked = withBytes(fd.locked)
	return took
}

// allLocked: every mark, those of the publishes out or in doubt too. fd.mu held.
func (fd *fileData) allLocked() []*lockedBytes {
	all := slices.Clone(fd.locked)
	for _, fl := range fd.flights {
		all = append(all, fl.locked...)
	}
	if fd.doubt != nil {
		all = append(all, fd.doubt.locked...)
	}
	return all
}

// nameLock has a publish of the file name the lock its bytes were written under.
// fd.mu held.
func (fd *fileData) nameLock(r *wire2.Req) {
	r.HeldVer, r.HeldGen = fd.heldBy()
	r.HeldTill = 0
	if t := fd.heldTill(fd.allLocked(), nil); !t.IsZero() {
		r.HeldTill = t.Add(-heldMargin).UnixNano()
	}
}

// heldBy: the lock a publish of the file names (Req.HeldVer, HeldGen). Bytes
// whose lock is gone, or only this mount knows of, are named first: metad
// applies the publish if nobody else has changed the file since the version
// they were written over. fd.mu held.
func (fd *fileData) heldBy() (ver uint64, gen int64) {
	bs := fd.allLocked()
	for _, b := range bs {
		gen = max(gen, b.gen)
	}
	for _, b := range bs {
		if b.gen < gen || b.h.lockLost.Load() {
			b.gen = 0
		}
	}
	if slices.ContainsFunc(bs, func(b *lockedBytes) bool { return b.gen == 0 }) {
		gen = 0
	}
	for _, b := range bs {
		if b.gen == gen && (ver == 0 || b.ver < ver) {
			ver = b.ver
		}
	}
	return ver, gen
}

// journalOK: a publish of the file may go into l, unseen by metad: this mount
// has every lock its bytes were written under, so no other can have changed
// the file, nor can one before l is handed back. fd.mu held.
func (fd *fileData) journalOK(l *lease) bool {
	return time.Now().Before(fd.heldTill(fd.locked, l))
}

// heldTill: until when this mount has every lock bs were written under for sure,
// those served under l aside. Zero: it may have lost one. fd.mu held, and with l
// that lease's too.
func (fd *fileData) heldTill(bs []*lockedBytes, l *lease) time.Time {
	t := &fd.c.locks
	all := time.Now().Add(time.Hour) // none
	for _, b := range bs {
		var till time.Time
		switch {
		case b.lease != nil && b.lease == l:
			continue
		case b.h.lockLost.Load():
		case b.lease != nil:
			if l == nil {
				till = b.lease.heldTill()
			}
		case b.gen != 0:
			t.mu.Lock()
			// by its own key too: the open file may be closed, and the lock not yet
			// let go of (releaseLater)
			for _, k := range append(slices.Collect(maps.Keys(t.byH[b.h])), b.k) {
				if e := t.held[k]; e != nil && !e.lost && e.gen == b.gen && e.until.After(till) {
					till = e.until
				}
			}
			t.mu.Unlock()
		}
		if till.Before(all) {
			all = till
		}
	}
	return all
}

// lockGone: k goes to metad for release with bytes written under it still
// unpublished.
func (c *Client) lockGone(k lockKey) {
	fd := c.fileIf(k.ino)
	if fd == nil {
		return
	}
	hs := map[*handle]bool{}
	c.locks.mu.Lock()
	if e := c.locks.held[k]; e != nil {
		for h := range e.hs {
			hs[h] = true
		}
	}
	c.locks.mu.Unlock()
	fd.mu.Lock()
	defer fd.mu.Unlock()
	for _, b := range fd.allLocked() {
		if hs[b.h] {
			b.gen = 0
		}
	}
}

// noteDropped: bytes written under w are gone.
func (c *Client) noteDropped(w writeLock) {
	w.h.dropped.Store(true)
	w.h.lockLost.Store(true)
	t := &c.locks
	t.mu.Lock()
	defer t.mu.Unlock()
	if w.h.done.Load() { // closed: its owner asks no more (forgetHandleLocks)
		return
	}
	if t.dropped == nil {
		t.dropped = map[lockKey]*handle{}
	}
	t.dropped[w.k] = w.h
}

// unsavedUnder: l goes, and what was written to ino under locks it served could
// not be saved before. A lock that is held still is at metad now, and its bytes
// with it. A program that has let go was told that it is done, and the next
// holder may not see it: it hears of it as if the bytes were gone.
func (c *Client) unsavedUnder(l *lease, ino uint64) {
	fd := c.fileIf(ino)
	if fd == nil {
		return
	}
	fd.mu.Lock()
	defer fd.mu.Unlock()
	for _, b := range fd.allLocked() {
		if b.lease != l {
			continue
		}
		c.locks.mu.Lock()
		e := c.locks.held[b.k]
		if held := e != nil && !e.lost && e.writes(); held {
			b.lease, b.gen = nil, e.gen
			c.locks.mu.Unlock()
			continue
		}
		c.locks.mu.Unlock()
		c.noteDropped(b.writeLock)
	}
}

// lockDropped: bytes written under k, or through an open file that took it,
// are gone. h is the one that asks.
func (c *Client) lockDropped(k lockKey, h *handle) bool {
	c.locks.mu.Lock()
	defer c.locks.mu.Unlock()
	if c.locks.dropped[k] != nil {
		return true
	}
	e := c.locks.held[k]
	if e == nil {
		return h != nil && h.dropped.Load()
	}
	for h := range e.hs {
		if h.dropped.Load() {
			return true
		}
	}
	return false
}

// refusal: metad refused a publish of bytes whose lock is gone: the inode it
// is at, and the lock lease generation the publish named.
type refusal struct {
	in  *wire2.Inode
	gen int64
	why string
}

// noLock is how a publish that ended with errno goes on: one that was refused for
// want of a lock has its bytes dropped. fd.mu held.
func (fd *fileData) noLock(errno syscall.Errno) syscall.Errno {
	if errno == syscall.ENOLCK && fd.refused != nil {
		return fd.dropLocked()
	}
	return errno
}

// dropLocked drops the bytes fd.refused is about and moves the file to
// metad's version of it; the others stay pending over that one. What is in doubt
// is settled first: the cache is its only copy too. fd.mu held.
func (fd *fileData) dropLocked() syscall.Errno {
	if errno := fd.waitOut(); errno != 0 {
		return errno
	}
	if errno := fd.resolveUnknown(); errno != 0 {
		return errno
	}
	c, x := fd.c, fd.refused
	fd.refused = nil
	if x == nil || fd.appendOnly {
		return 0 // another publisher dropped them during the wait, or published the rest
	}
	var n int64
	resized := false
	fd.locked = slices.DeleteFunc(fd.locked, func(b *lockedBytes) bool {
		if b.gen != x.gen {
			return false
		}
		for i, ss := range b.spans {
			left := fd.spans[i]
			for _, s := range ss {
				left = cutSpan(left, s.a, s.b)
				n += s.b - s.a
			}
			// the cache holds the dropped bytes: it is no copy of the chunk
			fd.unfill(i)
			delete(fd.known, i)
			if len(left) > 0 {
				fd.spans[i] = left
				continue
			}
			delete(fd.spans, i)
			delete(fd.dirty, i)
			delete(fd.unfilled, i)
			delete(fd.wlast, i)
			if i < len(fd.present) {
				fd.present[i] = false
			}
		}
		if b.size {
			fd.sizeDirty, fd.fullNext, fd.grown = false, false, 0
			resized = true
		}
		c.noteDropped(b.writeLock)
		return true
	})
	if resized { // the cache was cut too: only what is still to be published is as it says
		for i := range fd.present {
			if fd.dirty[i] && fd.spanFull(i) {
				continue
			}
			fd.present[i] = false
			delete(fd.known, i)
			if fd.unfill(i); !fd.dirty[i] || len(fd.spans[i]) == 0 {
				delete(fd.unfilled, i)
				delete(fd.dirty, i)
				delete(fd.holes, i)
				delete(fd.wlast, i)
			}
		}
	}
	if x.gen != 0 {
		c.locks.mu.Lock()
		for k, e := range c.locks.held {
			if e.gen == x.gen {
				c.markLostLocked(k, e, "metad refused a publish under its lock lease")
			}
		}
		c.locks.mu.Unlock()
	}
	c.reportLoss(0, 0, []lostEntry{{0, wire2.Req{Op: wire2.OPublish, Ino: fd.ino, Size: n, WallNs: fd.mtime}}},
		fmt.Sprintf("%d bytes written under a lock that expired: %s", n, x.why))
	if err := fd.rebase(x.in); err != nil {
		c.logf("publish ino=%d: rebase: %v", fd.ino, err)
		return syscall.EIO
	}
	if !fd.placed() {
		if fd.mixed = false; len(fd.tail) == 0 {
			fd.mtime = 0
		}
		if kn := c.knode(fd.ino); kn != nil {
			kn.pageVer.Store(0)
		}
	}
	return 0
}
