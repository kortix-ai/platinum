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
// (loss.go); what others wrote here without a lock stays and is published.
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
	"math"
	"slices"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// writeLock: the write lock an open file holds.
type writeLock struct {
	h     *handle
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

// noteRange: k's owner has [start, start+n) (n 0: to the end) locked for
// writing now, or not.
func (c *Client) noteRange(k lockKey, write bool, start, n int64) {
	end := int64(math.MaxInt64)
	if n > 0 && start <= math.MaxInt64-n {
		end = start + n
	}
	t := &c.locks
	t.mu.Lock()
	defer t.mu.Unlock()
	e := t.held[k]
	if e == nil {
		return
	}
	e.write = cutSpan(e.write, start, end)
	if write {
		e.write = append(e.write, span{start, end})
	}
}

// writeLock: the write lock h holds on its file, nil if none.
func (c *Client) writeLock(h *handle) *writeLock {
	if h == nil {
		return nil
	}
	if h.locked.Load() {
		t := &c.locks
		t.mu.Lock()
		defer t.mu.Unlock()
		for k := range t.byH[h] {
			if e := t.held[k]; e != nil && !e.lost && len(e.write) > 0 {
				return &writeLock{h: h, gen: e.gen}
			}
		}
	}
	if h.served.Load() {
		t := c.dlk()
		t.mu.Lock()
		defer t.mu.Unlock()
		if f := t.files[h.fd.ino]; f != nil {
			for i := range f.ents {
				if f.ents[i].write && f.ents[i].hs[h] {
					return &writeLock{h: h, lease: f.l}
				}
			}
		}
	}
	return nil
}

// noteLocked: [off, end) was written under w (nil: under no lock). fd.mu held.
func (fd *fileData) noteLocked(w *writeLock, off, end int64) *lockedBytes {
	if w == nil {
		return nil
	}
	i := slices.IndexFunc(fd.locked, func(b *lockedBytes) bool { return b.writeLock == *w })
	if i < 0 {
		i = len(fd.locked)
		// version 1: created here and not published (its count starts at 0)
		fd.locked = append(fd.locked, &lockedBytes{writeLock: *w, ver: max(fd.ver, 1), spans: map[int][]span{}})
	}
	b := fd.locked[i]
	for i := off / cs; i*cs < end; i++ {
		s := span{max(off-i*cs, 0), min(end-i*cs, cs)}
		b.spans[int(i)] = append(cutSpan(b.spans[int(i)], s.a, s.b), s)
	}
	return b
}

// noteLockedSize: the file's size or whole content was set under w.
func (fd *fileData) noteLockedSize(w *writeLock) {
	if b := fd.noteLocked(w, 0, 0); b != nil {
		b.size = true
	}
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
	fd.locked = slices.DeleteFunc(fd.locked, func(b *lockedBytes) bool { return len(b.spans) == 0 })
	return took
}

// allLocked: every mark, those of the publishes out too. fd.mu held.
func (fd *fileData) allLocked() []*lockedBytes {
	all := slices.Clone(fd.locked)
	for _, fl := range fd.flights {
		all = append(all, fl.locked...)
	}
	return all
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
	t := &fd.c.locks
	t.mu.Lock()
	defer t.mu.Unlock()
	now := time.Now()
	for _, b := range fd.locked {
		if b.lease == l {
			continue
		}
		held := false
		for k := range t.byH[b.h] {
			e := t.held[k]
			held = held || e != nil && !e.lost && b.gen != 0 && e.gen == b.gen && now.Before(e.until)
		}
		if !held {
			return false
		}
	}
	return true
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

// lockDropped: bytes written under k, or through an open file that took it,
// were dropped.
func (c *Client) lockDropped(k lockKey) bool {
	c.locks.mu.Lock()
	defer c.locks.mu.Unlock()
	if e := c.locks.held[k]; e != nil {
		for h := range e.hs {
			if h.dropped.Load() {
				return true
			}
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

// dropLocked drops the bytes fd.refused is about and moves the file to
// metad's version of it; the others stay pending over that one. fd.mu held.
func (fd *fileData) dropLocked() syscall.Errno {
	fd.waitOut()
	x := fd.refused
	fd.refused = nil
	if x == nil || fd.appendOnly {
		return 0 // another publisher dropped them during the wait, or published the rest
	}
	if fd.unfilled == nil {
		fd.unfilled = map[int]bool{}
	}
	var n int64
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
			delete(fd.pre, i)
			delete(fd.known, i)
			if len(left) > 0 {
				fd.spans[i], fd.unfilled[i] = left, true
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
		}
		b.h.dropped.Store(true)
		b.h.lockLost.Store(true)
		return true
	})
	c := fd.c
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
	if !fd.isDirty() {
		fd.mixed, fd.mtime = false, 0
		if kn := c.knode(fd.ino); kn != nil {
			kn.pageVer.Store(0)
		}
	}
	return 0
}
