package client2

import (
	"context"
	"sync"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Local (leased) versions of the namespace ops. Each runs inside withLease
// (l.mu held, every involved dir authoritative), mutates only the cache and
// queues the same Req for the next batch. Locally created inodes start at
// Ver 0 so a predicted version is never ahead of metad's (a higher remote
// version always wins; at worst one needless refetch).

func nowNs() int64 { return time.Now().UnixNano() }

func (c *Client) dirent(parent uint64, name string) (wire2.Dirent, *wire2.Inode, bool) {
	d := c.dirs[parent]
	if d == nil {
		return wire2.Dirent{}, nil, false
	}
	e, ok := d.ents[name]
	if !ok {
		return wire2.Dirent{}, nil, false
	}
	return e, c.inodes[e.Ino], true
}

func (c *Client) addLocal(parent uint64, name string, in *wire2.Inode) {
	cp := *in
	c.putInodeL(in.Ino, &cp)
	d := c.dirs[parent]
	if d == nil {
		d = &dirc{ents: map[string]wire2.Dirent{}, complete: true}
		c.putDirL(parent, d)
	}
	d.set(name, wire2.Dirent{Name: name, Ino: in.Ino, Type: in.Type})
	if p := c.inodes[parent]; p != nil {
		p.Mtime, p.Ctime = in.Ctime, in.Ctime
	}
}

// leasedNew covers create/mkdir/symlink. existed: create of an existing name.
func (c *Client) leasedNew(kind string, parent uint64, name string, mode, uid, gid uint32, excl bool, target string) (in *wire2.Inode, existed, handled bool, errno syscall.Errno) {
	if c.leaseFor(parent) == nil {
		return nil, false, false, 0
	}
	ino, errno := c.allocIno()
	if errno != 0 {
		return nil, false, true, errno // (ETIMEDOUT: no inode numbers while metad is away)
	}
	handled, errno = c.withLease([]uint64{parent}, func(l *lease) syscall.Errno {
		c.mu.Lock()
		_, cur, ok := c.dirent(parent, name)
		if ok {
			c.mu.Unlock()
			if kind != wire2.OCreate || excl || cur == nil {
				return syscall.EEXIST
			}
			if cur.Type == "d" {
				return syscall.EISDIR
			}
			cp := *cur
			in, existed = &cp, true
			return 0
		}
		// c.mu is not held across the journal write: every reader of the
		// cache would wait for the syscall. l.mu still is, and every
		// namespace change in a loaded leased dir takes it, so the name
		// stays free until addLocal.
		c.mu.Unlock()
		t := nowNs()
		n := &wire2.Inode{Ino: ino, Mode: mode & 0o7777, Uid: uid, Gid: gid, Nlink: 1, Mtime: t, Ctime: t}
		req := wire2.Req{Op: kind, Parent: parent, Name: name, Mode: mode & 0o7777, NewIno: ino, Uid: uid, Gid: gid}
		if req.Mode == 0 && (kind == wire2.OCreate || kind == wire2.OMkdir) {
			req.Set |= wire2.SetMode
		}
		switch kind {
		case wire2.OCreate:
			n.Type = "f"
			req.Excl = excl
		case wire2.OMkdir:
			n.Type, n.Nlink = "d", 2
		case wire2.OSymlink:
			n.Type, n.Target, n.Mode, n.Size = "l", target, 0o777, int64(len(target))
			req.Target = target
		}
		if errno := l.enqueue(req, ino, parent); errno != 0 { // journaled before it is acknowledged
			return errno
		}
		c.mu.Lock()
		c.addLocal(parent, name, n)
		if kind == wire2.OMkdir {
			c.putDirL(ino, &dirc{ents: map[string]wire2.Dirent{}, complete: true})
			l.loaded[ino] = true
		}
		c.mu.Unlock()
		c.setParent(ino, parent)
		c.dirChanged(parent)
		cp := *n
		in = &cp
		return 0
	})
	return in, existed, handled, errno
}

func (c *Client) leasedUnlink(parent uint64, name string) (bool, syscall.Errno) {
	var gone uint64
	handled, errno := c.withLease([]uint64{parent}, func(l *lease) syscall.Errno {
		c.mu.Lock()
		defer c.mu.Unlock()
		e, in, ok := c.dirent(parent, name)
		if !ok {
			return syscall.ENOENT
		}
		if e.Type == "d" {
			return syscall.EISDIR
		}
		last := in == nil || in.Nlink <= 1
		cancelled := false
		if last {
			var errno syscall.Errno
			if cancelled, errno = l.cancelPending(e.Ino); errno != 0 {
				return errno
			}
		}
		if !cancelled { // (a cancelled create never reached metad: nothing to send)
			if errno := l.enqueue(wire2.Req{Op: wire2.OUnlink, Parent: parent, Name: name}, parent, e.Ino); errno != 0 {
				return errno
			}
		}
		c.dirs[parent].del(name)
		if !last {
			in.Nlink--
			in.Ctime = nowNs()
		} else {
			delete(c.inodes, e.Ino)
			gone = e.Ino
			if l.dead == nil {
				l.dead = map[uint64]bool{}
			}
			l.dead[e.Ino] = true
		}
		return 0
	})
	if handled && errno == 0 {
		c.dirChanged(parent)
	}
	if handled && errno == 0 && gone != 0 {
		c.dropFile(gone)
	}
	return handled, errno
}

func (c *Client) childDir(parent uint64, name string) uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e, _, ok := c.dirent(parent, name); ok && e.Type == "d" {
		return e.Ino
	}
	return 0
}

func (c *Client) leasedRmdir(parent uint64, name string) (bool, syscall.Errno) {
	lt := c.leaseFor(parent)
	if lt == nil {
		return false, 0
	}
	if c.exp("rmtree") {
		c.ensureTrash(lt)
	}
	dirs := []uint64{parent}
	if ch := c.childDir(parent, name); ch != 0 {
		dirs = append(dirs, ch)
	}
	return c.withLease(dirs, func(l *lease) syscall.Errno {
		c.mu.Lock()
		defer c.mu.Unlock()
		e, _, ok := c.dirent(parent, name)
		if !ok {
			return syscall.ENOENT
		}
		if e.Type != "d" {
			return syscall.ENOTDIR
		}
		if !l.loaded[e.Ino] {
			return syscall.EIO // raced; caller retries in shared mode next time
		}
		if d := c.dirs[e.Ino]; d != nil && len(d.ents) > 0 {
			return syscall.ENOTEMPTY
		}
		if handled, errno := l.treeDelete(parent, name, e.Ino); handled {
			if errno != 0 {
				return errno
			}
		} else if errno := l.enqueue(wire2.Req{Op: wire2.ORmdir, Parent: parent, Name: name}, parent, e.Ino); errno != 0 {
			return errno
		}
		c.dirs[parent].del(name)
		delete(c.dirs, e.Ino)
		delete(c.inodes, e.Ino)
		delete(l.loaded, e.Ino)
		c.dirChangedLocked(parent)
		return 0
	})
}

// isUnder: dir is ino or below it (parent walk).
func (c *Client) isUnder(dir, ino uint64) bool {
	c.dl.lmu.Lock()
	defer c.dl.lmu.Unlock()
	for cur, steps := dir, 0; cur != 0 && steps < 512; steps++ {
		if cur == ino {
			return true
		}
		if cur == wire2.RootIno {
			return false
		}
		cur = c.dl.parent[cur]
	}
	return false
}

func (c *Client) leasedRename(p1 uint64, n1 string, p2 uint64, n2 string, flags uint32) (bool, syscall.Errno) {
	if flags&^1 != 0 || c.leaseFor(p1) == nil {
		return false, 0 // RENAME_EXCHANGE etc.: shared mode
	}
	dirs := []uint64{p1, p2}
	if d := c.childDir(p2, n2); d != 0 {
		dirs = append(dirs, d) // need its emptiness
	}
	var replaced uint64
	handled, errno := c.withLease(dirs, func(l *lease) syscall.Errno {
		c.mu.Lock()
		defer c.mu.Unlock()
		e1, src, ok := c.dirent(p1, n1)
		if !ok {
			return syscall.ENOENT
		}
		e2, dst, exists := c.dirent(p2, n2)
		if exists && e2.Ino == e1.Ino {
			return 0
		}
		if e1.Type == "d" && c.isUnder(p2, e1.Ino) {
			return syscall.EINVAL
		}
		if exists {
			if flags&1 != 0 {
				return syscall.EEXIST
			}
			switch {
			case e2.Type == "d" && e1.Type != "d":
				return syscall.EISDIR
			case e2.Type != "d" && e1.Type == "d":
				return syscall.ENOTDIR
			case e2.Type == "d":
				if !l.loaded[e2.Ino] {
					return syscall.EIO
				}
				if d := c.dirs[e2.Ino]; d != nil && len(d.ents) > 0 {
					return syscall.ENOTEMPTY
				}
			}
		}
		if errno := l.enqueue(wire2.Req{Op: wire2.ORename, Parent: p1, Name: n1, Parent2: p2, Name2: n2, Flags: flags}, p1, p2, e1.Ino); errno != 0 {
			return errno
		}
		if exists {
			switch {
			case e2.Type == "d":
				delete(c.dirs, e2.Ino)
				delete(l.loaded, e2.Ino)
				delete(c.inodes, e2.Ino)
			default:
				if dst != nil && dst.Nlink > 1 {
					dst.Nlink--
				} else {
					delete(c.inodes, e2.Ino)
					replaced = e2.Ino
				}
			}
		}
		c.dirs[p1].del(n1)
		e1.Name = n2
		c.dirs[p2].set(n2, e1)
		t := nowNs()
		if src != nil {
			src.Ctime = t
		}
		l.noteRename(e1.Ino, exists)
		if exists {
			l.unsafe[e2.Ino] = true
		}
		c.dirChangedLocked(p1)
		c.dirChangedLocked(p2)
		return 0
	})
	if handled && errno == 0 {
		if e := c.childAny(p2, n2); e != 0 {
			c.setParent(e, p2)
		}
		if replaced != 0 {
			c.dropFile(replaced)
		}
	}
	return handled, errno
}

func (c *Client) childAny(parent uint64, name string) uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e, _, ok := c.dirent(parent, name); ok {
		return e.Ino
	}
	return 0
}

func (c *Client) parentOf(ino uint64) uint64 {
	c.dl.lmu.RLock()
	defer c.dl.lmu.RUnlock()
	return c.dl.parent[ino]
}

func (c *Client) leasedLink(ino, parent uint64, name string) (*wire2.Inode, bool, syscall.Errno) {
	src := c.parentOf(ino)
	if src == 0 || c.leaseFor(parent) == nil {
		return nil, false, 0
	}
	var out *wire2.Inode
	handled, errno := c.withLease([]uint64{parent, src}, func(l *lease) syscall.Errno {
		c.mu.Lock()
		defer c.mu.Unlock()
		in := c.inodes[ino]
		if in == nil {
			return syscall.ENOENT
		}
		if in.Type == "d" {
			return syscall.EPERM
		}
		if _, _, ok := c.dirent(parent, name); ok {
			return syscall.EEXIST
		}
		if errno := l.enqueue(wire2.Req{Op: wire2.OLink, Ino: ino, Parent: parent, Name: name}, parent, ino); errno != 0 {
			return errno
		}
		in.Nlink++
		in.Ctime = nowNs()
		c.dirs[parent].set(name, wire2.Dirent{Name: name, Ino: ino, Type: in.Type})
		c.dirChangedLocked(parent)
		cp := *in
		out = &cp
		return 0
	})
	return out, handled, errno
}

func (c *Client) leasedSetattr(req wire2.Req) (*wire2.Inode, bool, syscall.Errno) {
	p := c.parentOf(req.Ino)
	dirs := []uint64{p}
	if p == 0 {
		dirs = []uint64{req.Ino} // a dir's own attrs: its own lease
	}
	var out *wire2.Inode
	handled, errno := c.withLease(dirs, func(l *lease) syscall.Errno {
		c.mu.Lock()
		defer c.mu.Unlock()
		in := c.inodes[req.Ino]
		if in == nil || l.dead[req.Ino] {
			return syscall.ENOENT
		}
		if errno := l.enqueue(req, req.Ino); errno != 0 {
			return errno
		}
		if req.Set&wire2.SetMode != 0 {
			in.Mode = req.Mode
		}
		if req.Set&wire2.SetUid != 0 {
			in.Uid = req.Uid
		}
		if req.Set&wire2.SetGid != 0 {
			in.Gid = req.Gid
		}
		if req.Set&wire2.SetMtime != 0 {
			in.Mtime = req.Mtime
		}
		in.Ctime = nowNs()
		cp := *in
		out = &cp
		return 0
	})
	return out, handled, errno
}

// uploadAsync PUTs the chunks metad lacks from an in-memory snapshot; the
// returned channel yields the result once.
func (c *Client) uploadAsync(snap map[string][]byte, deltas map[string]chunkDelta) chan error {
	ch := make(chan error, 1)
	go func() {
		if c.testNoUpload.Load() {
			<-c.stop
			ch <- errStopped
			return
		}
		// retried until it succeeds: the batch carrying the publish waits
		// for it, and the bytes exist nowhere else
		for try := 0; ; try++ {
			err := c.uploadSnap(snap, deltas)
			deltas = nil // a retry sends whole chunks
			if err == nil {
				ch <- nil
				return
			}
			c.logf("background chunk upload (%d chunks): %v; retrying", len(snap), err)
			select {
			case <-c.stop:
				ch <- err
				return
			case <-time.After(time.Duration(1<<min(try, 4)) * 100 * time.Millisecond):
			}
		}
	}()
	return ch
}

func (c *Client) uploadSnap(snap map[string][]byte, deltas map[string]chunkDelta) error {
	{
		ctx, cancel := context.WithTimeout(context.Background(), putMax(c))
		defer cancel()
		list := make([]string, 0, len(snap))
		for s := range snap {
			list = append(list, s)
		}
		// One chunk (an fsync of a small write): PUT it without asking
		// first. A chunk just written is almost never stored already, and
		// a PUT of one that is costs its bytes, not correctness (metad
		// claims the stored copy as /chunks/missing would); the question
		// is a round trip on every fsync.
		miss, err := list, error(nil)
		if len(list) > 1 {
			tm := track("c:up_missing")
			miss, err = c.st.missing(ctx, list)
			tm.done()
		}
		pctx, stop := c.progressCtx()
		defer stop()
		if err == nil {
			sem := make(chan struct{}, putWidth)
			var wg sync.WaitGroup
			var emu sync.Mutex
			for _, s := range miss {
				sem <- struct{}{}
				wg.Add(1)
				go func(s string) {
					defer func() { <-sem; wg.Done() }()
					cctx, cancel := context.WithTimeout(pctx, putMax(c))
					tp := track("c:up_put")
					var e error
					if !c.putDeltaOr(cctx, s, deltas, snap[s]) {
						e = c.st.putChunk(cctx, s, snap[s])
					}
					tp.done()
					cancel()
					if e != nil {
						emu.Lock()
						err = e
						emu.Unlock()
					}
				}(s)
			}
			wg.Wait()
		}
		return err
	}
}

// putDeltaOr PUTs chunk sha (raw) as its delta when deltas has one;
// false: not stored that way, the caller PUTs the whole chunk.
func (c *Client) putDeltaOr(ctx context.Context, sha string, deltas map[string]chunkDelta, raw []byte) bool {
	d, ok := deltas[sha]
	if !ok || c.noDelta.Load() {
		return false
	}
	sent, old := c.st.putDelta(ctx, sha, d, raw)
	if sent {
		c.stats.deltaPuts.Add(1)
	} else if old {
		c.noDelta.Store(true) // the metad predates deltas: whole chunks from now on
	}
	return sent
}

// leasedPublish queues a data publish and returns the predicted inode. With
// upload != nil the chunks are still uploading and the batch carrying the
// publish waits for the upload first, or (needs: every chunk the upload
// PUTs, to a metad that waits for them) names them in its Needs and goes
// at once. A file with several names is never published under a lease
// (multiLinked), nor one ok says no to (journalOK): not handled. base is the
// version req was built on (0: any): ESTALE with the current inode, and
// nothing queued, if another mount published after it, before this one had
// the lease.
func (c *Client) leasedPublish(req wire2.Req, base uint64, upload chan error, needs []string, ok func(*lease) bool) (*wire2.Inode, bool, syscall.Errno) {
	p := c.parentOf(req.Ino)
	if p == 0 {
		return nil, false, 0
	}
	var out *wire2.Inode
	not := false
	handled, errno := c.withLease([]uint64{p}, func(l *lease) syscall.Errno {
		c.mu.Lock()
		cur := c.inodes[req.Ino]
		if cur == nil {
			c.mu.Unlock()
			return syscall.ENOENT
		}
		if multiLinkedL(cur) || !ok(l) {
			c.mu.Unlock()
			not = true
			return 0
		}
		was := *cur
		c.mu.Unlock()
		if base != 0 && was.Ver > base {
			out = &was
			return syscall.ESTALE
		}
		// journaled without c.mu (leasedNew): l.mu orders it against every
		// other leased change of this inode, fd.mu against its publishes
		req.BaseVer = 0 // sole writer under the lease
		if was.Ver >= 2 {
			// A create that carries its content (coalesce) makes version 2,
			// whether one publish was folded into it or two. A third is an op
			// of its own: folded too, it would count here and not at metad,
			// and the next version another mount publishes would pass for ours.
			delete(l.created, req.Ino)
		}
		if errno := l.enqueue(req, req.Ino); errno != 0 {
			return errno
		}
		if upload != nil {
			l.waitUp[len(l.ops)-1+l.base] = upload
			if needs != nil {
				l.waitNeeds[len(l.ops)-1+l.base] = needs
			}
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		in := c.inodes[req.Ino]
		if in == nil { // dropped from the cache meanwhile (budget)
			in = &was
			c.putInodeL(req.Ino, in)
		}
		in.Ver++
		in.Size, in.Mtime = req.Size, req.Mtime
		// the write's time (localAttr showed it while the file was dirty),
		// as metad keeps it (writeTime): the publish changes no attribute
		if req.Mtime > in.Ctime {
			in.Ctime = req.Mtime
		} else if req.Mtime == 0 {
			in.Ctime = nowNs()
		}
		in.NChunks = len(req.Chunks)
		if req.BaseRoot != "" {
			in.NChunks = nchunks(req.Size, cs)
		}
		in.LR = "" // the list root is metad's; the next getattr or event carries it
		in.Inline = nil
		if len(req.Chunks) == 0 {
			in.Inline = req.Data // shared with the queued op: never written in place
		}
		cp := *in
		out = &cp
		return 0
	})
	if not {
		return nil, false, 0
	}
	return out, handled, errno
}

// multiLinked: a file with more than one name. metad keeps one parent per
// inode and fences an op on it through that parent, which may be outside
// the lease the name used here is under (git hard-links objects across
// repos): such ops go in shared mode, after the leases they follow have
// committed (shared), never into a lease batch metad would refuse.
func (c *Client) multiLinked(ino uint64) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return multiLinkedL(c.inodes[ino])
}

func multiLinkedL(in *wire2.Inode) bool { return in != nil && in.Type != "d" && in.Nlink > 1 }

// shared prepares a shared-mode mutation: wait until the leases it depends
// on have committed their queues (ETIMEDOUT after the request deadline) and
// hold off lease activation until it has settled. Call done after.
func (c *Client) shared(dirs ...uint64) (done func(), errno syscall.Errno) {
	if errno := c.flushCovering(c.deadline(), dirs...); errno != 0 {
		return func() {}, errno
	}
	if h := testBeforeShared; h != nil {
		h(c, dirs)
	}
	c.opmu.RLock()
	return c.opmu.RUnlock, 0
}

// testBeforeShared: tests only: runs between a mutation's choice of shared
// mode and its hold on lease activation.
var testBeforeShared func(c *Client, dirs []uint64)

// flushFor: make durable everything the lease covering this inode (or the
// leased dir itself) has queued: fsync of a file or a dir.
func (c *Client) flushFor(ino uint64) syscall.Errno {
	l := c.leaseFor(ino) // a leased dir itself (fsync on the dir)
	if l == nil {
		if p := c.parentOf(ino); p != 0 {
			l = c.leaseFor(p)
		}
	}
	if l != nil {
		return c.syncLease(l, c.deadline())
	}
	return 0
}
