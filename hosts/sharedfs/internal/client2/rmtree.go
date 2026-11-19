package client2

// Tree delete as one logged op (exp "rmtree"; design-B "bulk fast paths").
//
// `rm -rf D` reaches us as unlink/rmdir of every entry, bottom up. Under a
// lease those ops queue for the next batch; metad then pays one row delete
// set per entry. Here, when rmdir(P, D) arrives and every op still queued
// that names D as a parent is itself a removal (unlink, rmdir, or an earlier
// tree move), those ops are dropped from the queue (journaled as a cancel)
// and the rmdir becomes ONE rename of D into this lease's hidden trash dir.
// The final namespace is the same as the op-by-op history; observers only
// miss intermediate states nobody could see (a reader inside our lease
// recalls it first, and a recall flushes the queue before anyone reads).
// Entries already flushed stay deleted; entries whose removal was dropped
// move with D. metad reclaims trash subtrees in the background
// (metad/trash.go). rmdir of a lease root that holds only trash retires the
// root into the volume's global trash in one shared txn.

import (
	"fmt"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

const (
	trashPrefix = wire2.TrashPrefix
	globalTrash = wire2.TrashPrefix + "global"
)

func isTrashName(name string) bool { return strings.HasPrefix(name, trashPrefix) }

// ensureTrash makes the lease's trash dir (a leased mkdir, so it is local and
// rides the next batch). Called without l.mu.
func (c *Client) ensureTrash(l *lease) uint64 {
	l.mu.Lock()
	t := l.trash
	l.mu.Unlock()
	if t != 0 {
		return t
	}
	name := fmt.Sprintf("%s%d-%d-%d", trashPrefix, l.dir, l.gen, trashSeq.Add(1))
	in, _, handled, errno := c.leasedNew(wire2.OMkdir, l.dir, name, 0o700, 0, 0, false, "")
	if !handled {
		return 0
	}
	if errno == syscall.EEXIST {
		c.mu.Lock()
		e, _, ok := c.dirent(l.dir, name)
		c.mu.Unlock()
		if !ok {
			return 0
		}
		in = &wire2.Inode{Ino: e.Ino}
	} else if errno != 0 {
		return 0
	}
	l.mu.Lock()
	if l.trash == 0 {
		l.trash, l.trashName, l.trashSince = in.Ino, name, time.Now()
	}
	t = l.trash
	l.mu.Unlock()
	return t
}

var trashSeq atomic.Uint64

type trashRef struct {
	ino  uint64
	name string
}

// trashRotate: a lease's trash dir older than this is retired while the
// lease is held, so a long-held lease (the solo root lease) frees deleted
// trees on metad's background cadence instead of only at release.
var trashRotate = 10 * time.Second

// maybeRotateTrash starts rotateTrash for l when its trash dir is due.
func (c *Client) maybeRotateTrash(l *lease) {
	l.mu.Lock()
	due := l.active && !l.lost && l.trash != 0 && !l.trashBusy && time.Since(l.trashSince) >= trashRotate
	if due {
		l.trashBusy = true
	}
	l.mu.Unlock()
	if due {
		go c.rotateTrash(l)
	}
}

// rotateTrash retires l's trash dir while l stays held: new tree deletes
// stop targeting it (the next one makes a fresh trash dir), the queue is
// flushed so every move into it is committed, then it is renamed into the
// global trash (one shared txn in our own leased dir) where metad reclaims
// it. A dir that could not be retired is retried at release.
func (c *Client) rotateTrash(l *lease) {
	l.mu.Lock()
	t, name := l.trash, l.trashName
	l.trash, l.trashName = 0, ""
	l.mu.Unlock()
	defer func() {
		l.mu.Lock()
		l.trashBusy = false
		l.mu.Unlock()
	}()
	if t == 0 {
		return
	}
	if errno := c.syncLease(l, c.deadline()); errno == 0 {
		if c.retireTrashDir(l.dir, name, t) == 0 {
			c.stats.trashRotations.Add(1)
			return
		}
	}
	l.mu.Lock()
	l.oldTrash = append(l.oldTrash, trashRef{t, name})
	l.mu.Unlock()
}

// noteQueued records what treeDelete needs about a newly queued op at
// absolute position abs. l.mu held.
func (l *lease) noteQueued(req *wire2.Req, abs int) {
	if !l.c.exp("rmtree") {
		return
	}
	if l.byParent == nil {
		l.byParent, l.removal = map[uint64][]int{}, map[int]bool{}
	}
	if req.Parent != 0 {
		l.byParent[req.Parent] = append(l.byParent[req.Parent], abs)
	}
	if req.Parent2 != 0 && req.Parent2 != req.Parent {
		l.byParent[req.Parent2] = append(l.byParent[req.Parent2], abs)
	}
	if req.Op == wire2.OUnlink || req.Op == wire2.ORmdir {
		l.removal[abs] = true
	}
}

// treeDelete turns rmdir(parent, name) of dir into a trash move when every
// queued op naming dir as a parent is a removal. l.mu and c.mu held.
func (l *lease) treeDelete(parent uint64, name string, dir uint64) (bool, syscall.Errno) {
	if l.trash == 0 || l.byParent == nil || parent == l.trash {
		return false, 0
	}
	var live []int
	for _, a := range l.byParent[dir] {
		i := a - l.base
		if i < 0 || i >= len(l.ops) || l.ops[i].Op == "" {
			continue // already sent, or already dropped
		}
		if !l.removal[a] {
			return false, 0 // something other than a removal: keep the history
		}
		live = append(live, i)
	}
	if len(live) == 0 {
		return false, 0 // nothing to save: a plain rmdir is one op too
	}
	seqs := make([]uint64, 0, len(live))
	for _, i := range live {
		seqs = append(seqs, l.seqs[i])
	}
	if l.j != nil {
		if err := l.j.write(jline{X: seqs}); err != nil {
			return true, syscall.EIO
		}
	}
	for _, i := range live {
		l.bytes -= len(l.ops[i].Data)
		l.ops[i] = wire2.Req{} // tombstone, skipped by flush
	}
	delete(l.byParent, dir)
	req := wire2.Req{Op: wire2.ORename, Parent: parent, Name: name, Parent2: l.trash, Name2: strconv.FormatUint(dir, 10)}
	if errno := l.enqueue(req, parent, l.trash, dir); errno != 0 {
		return true, errno
	}
	l.removal[l.base+len(l.ops)-1] = true
	l.c.stats.treeDeletes.Add(1)
	l.c.stats.treeDropped.Add(int64(len(live)))
	return true, 0
}

// retireLeaseRoot handles rmdir(parent, name) of a dir that is the root of
// one of our leases and holds trash (tree deletes moved subtrees into it)
// and nothing else visible: the lease is released (its queue flushes) and
// the dir moves, in one shared-mode txn, into the volume's hidden global
// trash, which metad reclaims. handled=false: not such a dir.
func (c *Client) retireLeaseRoot(parent uint64, name string, dir uint64, l *lease) (bool, syscall.Errno) {
	l.mu.Lock()
	t := l.trash
	l.mu.Unlock()
	if t == 0 {
		return false, 0
	}
	c.mu.Lock()
	visible := 0
	if d := c.dirs[dir]; d != nil {
		for n := range d.ents {
			if !isTrashName(n) {
				visible++
			}
		}
	}
	c.mu.Unlock()
	if visible > 0 {
		return true, syscall.ENOTEMPTY
	}
	if errno := c.release(l, "rmdir of the lease root", c.deadline()); errno != 0 {
		return true, errno
	}
	gt, errno := c.globalTrashDir()
	if errno != 0 {
		return true, errno
	}
	done, errno := c.shared(parent)
	if errno != 0 {
		return true, errno
	}
	defer done()
	r, errno := c.call(wire2.Req{Op: wire2.ORename, Parent: parent, Name: name, Parent2: gt, Name2: strconv.FormatUint(dir, 10), Flags: 1})
	if errno != 0 {
		return true, errno
	}
	if !c.settle(r.Stamp) {
		c.delDirent(parent, name)
	}
	c.mu.Lock()
	delete(c.dirs, dir)
	c.mu.Unlock()
	c.dirChanged(parent)
	c.stats.treeRetired.Add(1)
	return true, 0
}

// globalTrashDir finds or makes /.sfs-trash-global (shared mode, once).
func (c *Client) globalTrashDir() (uint64, syscall.Errno) {
	if in, errno := c.lookup(wire2.RootIno, globalTrash); errno == 0 {
		return in.Ino, 0
	}
	ino, errno := c.allocIno()
	if errno != 0 {
		return 0, errno
	}
	done, errno := c.shared(wire2.RootIno)
	if errno != 0 {
		return 0, errno
	}
	r, errno := c.call(wire2.Req{Op: wire2.OMkdir, Parent: wire2.RootIno, Name: globalTrash, Mode: 0o700, NewIno: ino})
	done()
	if errno == syscall.EEXIST {
		in, errno := c.lookup(wire2.RootIno, globalTrash)
		if errno != 0 {
			return 0, errno
		}
		return in.Ino, 0
	}
	if errno != 0 {
		return 0, errno
	}
	c.settle(r.Stamp)
	return r.Inode.Ino, 0
}

// retireTrash moves a released lease's trash dirs into the global trash
// (one shared txn each), where metad reclaims them.
func (c *Client) retireTrash(l *lease) {
	refs := l.oldTrash
	if l.trash != 0 {
		refs = append(refs, trashRef{l.trash, l.trashName})
	}
	for _, r := range refs {
		c.retireTrashDir(l.dir, r.name, r.ino)
	}
}

// retireTrashDir renames the trash dir name (inode t) in dir into the
// global trash.
func (c *Client) retireTrashDir(dir uint64, name string, t uint64) syscall.Errno {
	gt, errno := c.globalTrashDir()
	if errno != 0 {
		c.logf("lease dir=%d: trash not retired: %d", dir, errno)
		return errno
	}
	r, errno := c.call(wire2.Req{Op: wire2.ORename, Parent: dir, Name: name, Parent2: gt, Name2: strconv.FormatUint(t, 10), Flags: 1})
	if errno != 0 {
		c.logf("lease dir=%d: trash not retired: %d", dir, errno)
		return errno
	}
	if !c.settle(r.Stamp) {
		c.delDirent(dir, name)
	}
	return 0
}
