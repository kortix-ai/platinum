package client2

// Saves without an answer.
//
// A save goes out, and no answer comes in time: the service may have done it or
// not. The program is told of the error, and its bytes stay unsaved. They used to
// go out again as a new save. When the first one had been done, and another mount
// had written the same bytes since and was told that they are saved, that put the
// old ones back over them.
//
// So a save without an answer stays what it was, with its request id, its place
// before this mount's later saves, and exactly its bytes. Before any of them is
// saved anew, and in the background (openpub.go), the service is asked for the
// same save again. It has a record of what it did (metad TrimOps):
//
//   - it was done: its bytes are in the file, and what others wrote over them
//     since stays. Only what this mount wrote after it is still to be saved;
//   - it was not: it is done now, or refused, and then its bytes are to be saved
//     as if it had never gone out. Appended ones only once it can not be done any
//     more (lateCommit): the same bytes in their place do no harm, but twice
//     behind the others they do;
//   - no answer again: it stays in doubt, and the caller is told so.
//
// Once its close has failed, the service is only asked, and does not do it now or
// later (onlyIfDone): another mount may have saved the file since. The bytes stay
// unsaved here then (lateclose.go).
//
// Programs go on writing meanwhile, a truncate waits. Under a lease the journal
// does the same for the whole queue (lease.go), and an append has a request of
// its own (resolveUnknown).

import (
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/clist"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// sentSave is a save by whole pieces, or of a small file as a whole. (One of
// single ranges is an mflight, merge.go.)
type sentSave struct {
	req    wire2.Req
	shas   []string // the pieces of its version, and the names of their list
	leaves []clist.Hash
	t0     time.Time

	// in doubt: what it carries, as fileData had it. Since then fileData has
	// what was written after it, but for dirty, which has both.
	doubt     bool
	spans     map[int][]span
	holes     map[int]bool
	wlast     map[int]wmark
	sizeDirty bool
	cut       int64
	grown     int64
	fullNext  bool
	locked    []*lockedBytes // lockbytes.go
}

// unsure: a request was sent (again: not for the first time), and this answer
// does not say whether it was done. The first copy's does, whatever it says. A
// later one's does not when the service had no time or no room for it: it has not
// looked what became of the others.
func unsure(r *wire2.Resp, errno syscall.Errno, again bool) bool {
	switch {
	case errno == 0 || forgot(r):
		return false
	case r == nil:
		return true
	}
	return (again || r.Resent) && (errno == syscall.EIO || errno == syscall.ETIMEDOUT || errno == syscall.EBUSY)
}

// inDoubt keeps s, whose answer did not come. fd.mu held.
func (fd *fileData) inDoubt(s *sentSave) {
	fd.c.logf("publish ino=%d: no answer; request %d is asked for again", fd.ino, s.req.ID)
	s.spans, s.holes, s.wlast = fd.spans, fd.holes, fd.wlast
	s.sizeDirty, s.cut, s.grown, s.fullNext = fd.sizeDirty, fd.cut, fd.grown, fd.fullNext
	fd.spans, fd.holes, fd.wlast, fd.pre = nil, nil, nil, nil
	fd.sizeDirty, fd.grown, fd.fullNext = false, 0, false
	s.locked, fd.locked = fd.locked, nil
	s.doubt = true
	fd.doubt = s
}

// resolveSave asks for the save in doubt again. fd.mu held.
func (fd *fileData) resolveSave() syscall.Errno {
	c, s := fd.c, fd.doubt
	if fd.gone || fd.lost {
		fd.noDoubt()
		return 0
	}
	done, e := c.shared(c.parentOf(fd.ino), fd.ino)
	if e != 0 {
		return e
	}
	fd.nameLock(&s.req) // as it is now: the lock may be gone since the last try
	req := s.req
	if fd.onlyAsks() {
		req = onlyIfDone(req)
	}
	r, errno := c.call(req)
	done()
	switch {
	case forgot(r):
		return fd.forgotten(&s.req, "a save", r)
	case errno == 0: // done, then or now
		fd.doubt = nil
		fd.saved(s, r)
	case unsure(r, errno, true):
		return errno
	case errno == syscall.ENOENT:
		return fd.dropGone(r)
	case errno == syscall.ENOLCK:
		fd.notSaved(s)
		fd.refused = &refusal{r.Inode, s.req.HeldGen, r.Detail}
		return fd.dropLocked()
	default:
		fd.notSaved(s)
	}
	return 0
}

// notSaved: s was never done. What it carries is unsaved again, together with
// what was written since. fd.mu held.
func (fd *fileData) notSaved(s *sentSave) {
	fd.doubt = nil
	for i := range s.holes {
		if _, written := fd.wlast[i]; !written {
			if fd.holes == nil {
				fd.holes = map[int]bool{}
			}
			fd.holes[i] = true
		}
	}
	for i, ss := range s.spans {
		fd.unlockSpans(i, fd.spans[i], s.locked) // what was written since is not under its lock
		for _, x := range ss {
			fd.addSpan(i, x.a, x.b)
		}
	}
	fd.locked = append(fd.locked, withBytes(s.locked)...)
	if fd.wlast == nil {
		fd.wlast = map[int]wmark{}
	}
	for i, m := range s.wlast {
		fd.wlast[i] = wmark{first: m.first, t: max(m.t, fd.wlast[i].t)}
	}
	fd.sizeDirty, fd.cut, fd.grown, fd.fullNext = s.sizeDirty, s.cut, s.grown, s.fullNext
}

// noDoubt: the file is gone, or its bytes lost. Nobody asks any more what became
// of its saves. fd.mu held.
func (fd *fileData) noDoubt() {
	fd.doubt = nil
	out := fd.flights[:0]
	for _, fl := range fd.flights {
		if fl.out {
			out = append(out, fl)
		}
	}
	fd.flights = out
}

// saved: the service did s, and answered r. When s was in doubt, what was
// written since is still to be saved, and others may have saved something since.
// fd.mu held.
func (fd *fileData) saved(s *sentSave, r *wire2.Resp) {
	c, in, n := fd.c, r.Inode, nchunks(s.req.Size, cs)
	fd.ver, fd.have = in.Ver, true
	lcp := *in
	fd.last = &lcp
	if s.req.Data != nil {
		fd.nbase, fd.baseInline, fd.shas = 0, true, nil
	} else {
		fd.nbase, fd.baseInline, fd.shas = n, false, s.shas
	}
	fd.leaves = s.leaves
	if s.leaves != nil && in.LR != "" && in.LR != clist.RootOfLeaves(s.leaves).String() {
		c.logf("publish ino=%d: list root %.12s, computed %.12s", fd.ino, in.LR, clist.RootOfLeaves(s.leaves))
		fd.leaves = nil
	}
	if s.req.BaseRoot != "" {
		c.stats.patches.Add(1)
	}
	fd.shasKnown = true
	fd.oldShas, fd.oldLeaves, fd.known = nil, nil, nil
	// present: what the cache file holds. Chunks reused from the base
	// version that were never fetched stay absent (marking every chunk
	// present made those read back as the cache file's zeros).
	np := make([]bool, n)
	for i := range np {
		np[i] = (s.req.Data != nil || fd.dirty[i] || (i < len(fd.present) && fd.present[i])) && !fd.unfilled[i]
	}
	fd.present = np
	fd.appendOnly, fd.appendBuf = false, nil
	if s.doubt {
		dirty := map[int]bool{}
		for i := range fd.wlast {
			dirty[i] = true
		}
		fd.dirty = dirty
		fd.mixed = true
		c.notif.content(fd.ino) // the kernel's pages may be older than what others saved since
	} else {
		fd.nothingPlaced()
	}
	fd.growPresent()
	if !fd.isDirty() {
		fd.mtime = 0
	}
	if !c.settle(r.Stamp) {
		c.applyLate(r.Stamp, func() { c.putInode(in) })
	}
	c.stats.publishes.Add(1)
	c.stats.publishLat.add(time.Since(s.t0))
	if kn := c.knode(fd.ino); kn != nil {
		if fd.mixed {
			kn.pageVer.Store(0)
		} else {
			kn.pageVer.Store(in.Ver)
		}
	}
	fd.mixed = false
}

// asks: something of the file has no answer yet and is to be asked for again;
// out: a save of it is on its way. fd.mu held.
func (fd *fileData) asks() (ask, out bool) {
	ask, out = fd.unk != nil || fd.doubt != nil, fd.appending
	for _, fl := range fd.flights {
		ask, out = ask || !fl.out, out || fl.out
	}
	return ask, out
}

// lateCommit: metad does a request this long after its deadline at the latest (a
// transaction's 5 s, and what its clock and ours differ).
const lateCommit = 10 * time.Second

// final is that time for a request that goes out at at.
func (c *Client) final(at time.Time) time.Time { return at.Add(c.cfg.ReqTimeout + lateCommit) }

// onlyIfDone asks what became of req, and does nothing else. A request
// that metad has done is answered as it was then, whatever comes with its id now.
// Else metad notes that it was not (Void), and refuses a copy that is still on its
// way, however late it comes: ESTALE. A metad that does not know Void refuses this one
// (no list has that name), but may do req later, until it has ended what it began
// before the deadline (lateCommit): an append would be there twice then.
func onlyIfDone(req wire2.Req) wire2.Req {
	return wire2.Req{Op: wire2.OPublish, Ino: req.Ino, ID: req.ID, First: req.First, Void: true,
		Size: 1, BaseRoot: "-", Patch: []wire2.PatchEnt{{}}}
}

// askAgain settles what has no answer yet, and saves nothing else.
func (fd *fileData) askAgain() syscall.Errno {
	fd.mu.Lock()
	defer fd.mu.Unlock()
	if errno := fd.waitOut(); errno != 0 {
		return errno
	}
	errno := fd.resolveUnknown()
	if errno == 0 && fd.late {
		fd.ensureCurrent() // an open file reads the kernel's pages, and does not come here
	}
	return errno
}
