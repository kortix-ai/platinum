package client2

import (
	"context"
	"errors"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// node is one kernel-visible inode, keyed by OUR inode number (the server's
// Ino is the StableAttr.Ino, never reused, so go-fuse never merges two files).
type node struct {
	fs.Inode
	c       *Client
	ino     uint64
	pageVer atomic.Uint64 // version the kernel page cache holds (KEEP_CACHE)
	lockVer atomic.Uint64 // version at the last lock grant's barrier (locks.go)
	lc      atomic.Pointer[listCache]
	// lastName: the parent and name the kernel last looked this node up by
	// (or created it by, or renamed it to on this mount)
	// (reval.go: the kernel's retry walks that name again; the node may have
	// been detached from its kernel parent by then)
	lastName atomic.Pointer[nodeName]
}

type nodeName struct {
	parent uint64
	name   string
}

var (
	_ fs.NodeLookuper       = (*node)(nil)
	_ fs.NodeGetattrer      = (*node)(nil)
	_ fs.NodeSetattrer      = (*node)(nil)
	_ fs.NodeReaddirer      = (*node)(nil)
	_ fs.NodeOpendirHandler = (*node)(nil)
	_ fs.NodeOpener         = (*node)(nil)
	_ fs.NodeCreater        = (*node)(nil)
	_ fs.NodeMkdirer        = (*node)(nil)
	_ fs.NodeSymlinker      = (*node)(nil)
	_ fs.NodeReadlinker     = (*node)(nil)
	_ fs.NodeLinker         = (*node)(nil)
	_ fs.NodeUnlinker       = (*node)(nil)
	_ fs.NodeRmdirer        = (*node)(nil)
	_ fs.NodeRenamer        = (*node)(nil)
	_ fs.NodeStatfser       = (*node)(nil)
	_ fs.NodeFsyncer        = (*node)(nil)
	_ fs.NodeGetxattrer     = (*node)(nil)
	_ fs.NodeSetxattrer     = (*node)(nil)
)

func typeMode(t string) uint32 {
	switch t {
	case "d":
		return syscall.S_IFDIR
	case "l":
		return syscall.S_IFLNK
	case "p", "s":
		return typeOfMode(t)
	}
	return syscall.S_IFREG
}

func (c *Client) fillAttr(in *wire2.Inode, a *fuse.Attr) {
	if in.Type == "f" {
		if fd := c.fileIf(in.Ino); fd != nil {
			fd.localAttr(in)
		}
	}
	a.Ino = in.Ino
	a.Mode = typeMode(in.Type) | (in.Mode & 0o7777)
	a.Size = uint64(in.Size)
	if in.Type == "l" {
		a.Size = uint64(len(in.Target))
	}
	a.Blocks = c.blocks(in, a.Size)
	a.Blksize = 4096
	a.Nlink = in.Nlink // 0 for an open file whose last link is gone (goneAttr)
	if in.Type == "d" {
		if n := c.dirNlink(in.Ino); n != 0 {
			a.Nlink = n
		} else if a.Nlink < 2 {
			a.Nlink = 2
		}
	}
	a.Uid, a.Gid = in.Uid, in.Gid
	mt, ct := in.Mtime, in.Ctime
	if ct == 0 {
		ct = mt
	}
	if in.Type == "d" { // the latest entry change this mount saw (dirver.go)
		if w := c.dvers.lastWall(in.Ino); w > mt {
			mt = w
		}
		if mt > ct {
			ct = mt
		}
	}
	at := c.at.get(in.Ino)
	if at == 0 {
		at = mt
	}
	a.Mtime, a.Mtimensec = uint64(mt)/1e9, uint32(uint64(mt)%1e9)
	a.Atime, a.Atimensec = uint64(at)/1e9, uint32(uint64(at)%1e9)
	a.Ctime, a.Ctimensec = uint64(ct)/1e9, uint32(uint64(ct)%1e9)
}

func (c *Client) knode(ino uint64) *node {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := c.knodes[ino]
	if n != nil && n.Forgotten() && ino != wire2.RootIno {
		delete(c.knodes, ino)
		return nil
	}
	return n
}

// OnForget: the kernel dropped its last reference: forget the node here
// too, so c.knodes does not keep every node the kernel ever saw alive
// (knode() treated a forgotten node as gone already, but only on lookup).
func (n *node) OnForget() {
	c := n.c
	if n.ino == wire2.RootIno || !n.Forgotten() {
		return
	}
	c.mu.Lock()
	if c.knodes[n.ino] == n {
		delete(c.knodes, n.ino)
	}
	c.mu.Unlock()
	c.stats.forgets.Add(1)
}

func (n *node) child(ctx context.Context, name string, in *wire2.Inode, out *fuse.EntryOut) *fs.Inode {
	c := n.c
	c.fillAttr(in, &out.Attr)
	// Reuse the live node for this ino: a fresh Inode would be dropped by the
	// bridge in favour of the known one, leaving knodes pointing at a node the
	// kernel never references (and its invalidations silently lost).
	c.mu.Lock()
	defer c.mu.Unlock()
	if kn := c.knodes[in.Ino]; kn != nil && !kn.Forgotten() {
		return &kn.Inode
	}
	nn := &node{c: c, ino: in.Ino}
	ch := n.NewInode(ctx, nn, fs.StableAttr{Mode: typeMode(in.Type), Ino: in.Ino, Gen: 1})
	if kn, ok := ch.Operations().(*node); ok {
		c.knodes[in.Ino] = kn
	}
	return ch
}

func caller(ctx context.Context) (uint32, uint32) {
	if cl, ok := fuse.FromContext(ctx); ok {
		return cl.Uid, cl.Gid
	}
	return 0, 0
}

// leasedTimeout: entries inside our loaded leased subtree are authoritative
// (nobody else can change them; a recall flushes, and any later remote change
// pushes an invalidation), so the kernel may cache them much longer.
const leasedTimeout = 60 * time.Second

func (n *node) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	defer track("lookup").done()
	if isTrashName(name) {
		return nil, syscall.ENOENT // trash dirs are never visible
	}
	if errno := n.c.may(ctx, n, mayExec); errno != 0 {
		return nil, errno
	}
	var in *wire2.Inode
	var errno syscall.Errno
	if n.c.revalLookup(ctx, n.ino, name) {
		// the kernel's retry of an OPEN we answered ESTALE: metad answers,
		// and its record is the retried OPEN's check (reval.go)
		var auth bool
		in, auth, errno = n.c.lookupSrc(n.ino, name, true)
		if errno == 0 && auth {
			n.c.revalRecord(ctx, in)
		} else {
			n.c.revalRecord(ctx, nil)
		}
	} else {
		in, errno = n.c.lookup(n.ino, name)
		if errno == 0 {
			n.c.revalPassDir(ctx, in)
		} else {
			n.c.revalPassDir(ctx, nil)
		}
	}
	if errno != 0 {
		if errno == syscall.ENOENT {
			n.c.leasedNeg(n.ino, name, out)
			n.traversal(out)
		}
		return nil, errno
	}
	ch := n.child(ctx, name, in, out)
	if kn, ok := ch.Operations().(*node); ok {
		kn.lastName.Store(&nodeName{n.ino, name})
	}
	if r := n.c.rec; r != nil {
		r.name(in.Ino, n.ino, name)
	}
	n.c.leasedEntry(n.ino, out)
	n.traversal(out)
	return ch, 0
}

// stale maps "this inode no longer exists" to ESTALE for a kernel node: the
// kernel's dentry is older than our pushed invalidation (it is async) and the
// VFS retries the path walk with a fresh LOOKUP on ESTALE.
func stale(errno syscall.Errno) syscall.Errno {
	if errno == syscall.ENOENT {
		return syscall.ESTALE
	}
	return errno
}

func (n *node) Getattr(ctx context.Context, f fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	n.c.revalGetattr(ctx, n.ino)
	defer track("getattr").done()
	if in := n.c.goneAttr(n.ino); in != nil {
		n.c.fillAttr(in, &out.Attr)
		return 0
	}
	prev := n.c.cachedInode(n.ino) // a getattr that finds it gone drops it (distrustInode)
	in, errno := n.c.getattr(n.ino, false)
	if errno == syscall.ENOENT {
		// metad says it is gone before our stream did: an open file keeps
		// its last attrs (nlink 0) until close, like after the unlink event
		if in := n.c.goneAttr(n.ino); in != nil {
			n.c.fillAttr(in, &out.Attr)
			return 0
		}
		if in := n.replacedAttr(prev); in != nil {
			n.c.fillAttr(in, &out.Attr)
			return 0
		}
	}
	if errno != 0 {
		if h := revalTestOps; h != nil && errno == syscall.ENOENT {
			h("estale-getattr")
		}
		return stale(errno)
	}
	n.c.fillAttr(in, &out.Attr)
	if n.c.inoLoaded(n.ino) {
		out.SetTimeout(n.c.leasedTTL())
	}
	return 0
}

// kernelName: the parent and name the kernel reaches n by: n's place in
// the node tree (kept by this mount's lookups, creates and renames: a file
// created here under a temporary name and renamed over its target is found
// by the target's name), else the name it was last looked up by (n was
// detached from the tree by an invalidation meanwhile).
func (n *node) kernelName() (uint64, string) {
	if name, p := n.Parent(); p != nil {
		if pn, ok := p.Operations().(*node); ok {
			return pn.ino, name
		}
	}
	if nn := n.lastName.Load(); nn != nil {
		return nn.parent, nn.name
	}
	return 0, ""
}

// replacedAttr: metad says n's inode is gone; if the name the kernel last
// looked n up by now names another file (renamed over: an atomic save
// elsewhere, not yet in this mount's stream, or applied but not yet
// invalidated in the kernel), the attrs this mount last had for n (old),
// else those of the file the name holds now. The kernel's GETATTR of n is
// then most likely the permission check of an open(2) through that name:
// an ESTALE here would spend the syscall's one retry on the walk, and a
// second save before the retry's OPEN failed it. Answered, the walk goes
// on to the OPEN, which answers ESTALE itself and arms its retry
// (reval.go), whose LOOKUP asks metad and whose OPEN uses that answer: the
// new file opens. A stat(2) through the
// stale name sees the old file's attrs until the invalidation drops the
// name, as within the attr timeout. A name that is gone answers ESTALE as
// before (the retry's LOOKUP then finds it gone: ENOENT).
func (n *node) replacedAttr(old *wire2.Inode) *wire2.Inode {
	c := n.c
	parent, name := n.kernelName()
	if parent == 0 || name == "" {
		return nil
	}
	if old != nil && old.Type != "f" || old == nil && n.StableAttr().Mode&syscall.S_IFMT != syscall.S_IFREG {
		return nil
	}
	in, errno := c.lookupAt(parent, name, true)
	if errno != 0 || in.Ino == n.ino || in.Type != "f" {
		return nil
	}
	c.stats.replacedAttr.Add(1)
	if old == nil {
		// this mount's stream applied the rename already and dropped the
		// old record (the kernel's dentry invalidation is still queued):
		// the attrs of the file the name holds, under n's inode number
		cp := *in
		cp.Ino = n.ino
		return &cp
	}
	return old
}

func (n *node) Setattr(ctx context.Context, f fs.FileHandle, sa *fuse.SetAttrIn, out *fuse.AttrOut) syscall.Errno {
	n.c.revalOther(ctx, "setattr", n.ino)
	defer track("setattr").done()
	c := n.c
	if errno := n.setattrPerm(ctx, sa); errno != 0 {
		return errno
	}
	if at, ok := sa.GetATime(); ok {
		c.at.set(n.ino, at.UnixNano()) // atime is per mount (posix.go)
	}
	if c.goneAttr(n.ino) != nil {
		return n.setattrGone(ctx, f, sa, out)
	}
	if sz, ok := sa.GetSize(); ok {
		fd, err := c.file(n.ino)
		if err != nil {
			return syscall.EIO
		}
		if errno := n.prepFile(fd, false); errno != 0 {
			if c.goneAttr(n.ino) != nil { // metad: gone (and the file is open here)
				return n.setattrGone(ctx, f, sa, out)
			}
			return errno
		}
		h, _ := f.(*handle)
		fd.mu.Lock()
		errno := syscall.Errno(0)
		if fd.writers == 0 && !fd.late { // one more that may not be saved
			errno = n.c.late.full()
		}
		if errno == 0 {
			errno = fd.writeAgain()
		}
		fd.mu.Unlock()
		if errno != 0 {
			return errno
		}
		if err := fd.truncateBy(h, int64(sz)); err != nil {
			return ioErrno(err)
		}
		fd.mu.Lock()
		w := fd.writers
		fd.mu.Unlock()
		if w == 0 {
			if errno := fd.publish(); errno != 0 {
				fd.mu.Lock()
				fd.leftUnsaved(errno)
				fd.mu.Unlock()
				return errno
			}
		}
	}
	req := wire2.Req{Op: wire2.OSetattr, Ino: n.ino}
	if m, ok := sa.GetMode(); ok {
		req.Set |= wire2.SetMode
		req.Mode = m & 0o7777
	}
	if u, ok := sa.GetUID(); ok {
		req.Set |= wire2.SetUid
		req.Uid = u
	}
	if g, ok := sa.GetGID(); ok {
		req.Set |= wire2.SetGid
		req.Gid = g
	}
	if mt, ok := sa.GetMTime(); ok {
		if _, szSet := sa.GetSize(); !szSet {
			req.Set |= wire2.SetMtime
			req.Mtime = mt.UnixNano()
		}
	}
	if req.Set == wire2.SetMtime {
		if fd := c.fileIf(n.ino); fd != nil && fd.foldMtime(req.Mtime) {
			c.stats.mtimeFolded.Add(1)
			req.Set = 0
		}
	}
	if req.Set != 0 {
		if _, errno := c.setattrEntry(req); errno != 0 {
			if errno == syscall.ENOENT && c.goneAttr(n.ino) != nil {
				return n.setattrGone(ctx, f, sa, out)
			}
			return errno
		}
		if req.Set&wire2.SetMode != 0 && n.IsDir() && c.exp("nodefperm") && req.Mode&0o001 == 0 {
			// cached walks through this dir skipped the search check: drop
			// them (asynchronously: a notify cannot run inside this op)
			c.notif.allEntries(n.ino)
		}
	}
	return n.Getattr(ctx, f, out)
}

// setattrGone: setattr on a file that is open here but gone at metad (open
// but unlinked or replaced): only the local data and attrs exist any more.
func (n *node) setattrGone(ctx context.Context, f fs.FileHandle, sa *fuse.SetAttrIn, out *fuse.AttrOut) syscall.Errno {
	c := n.c
	if sz, ok := sa.GetSize(); ok {
		if fd := c.fileIf(n.ino); fd != nil {
			if err := fd.truncate(int64(sz)); err != nil {
				return ioErrno(err)
			}
		}
	}
	fd := c.fileIf(n.ino)
	if fd == nil {
		return syscall.ESTALE
	}
	fd.mu.Lock()
	if m, ok := sa.GetMode(); ok && fd.last != nil {
		fd.last.Mode = m & 0o7777
	}
	fd.mu.Unlock()
	return n.Getattr(ctx, f, out)
}

func (n *node) Readdir(ctx context.Context) (fs.DirStream, syscall.Errno) {
	n.c.revalOther(ctx, "readdir", n.ino)
	defer track("readdir").done()
	ents, errno := n.c.readdir(n.ino)
	if errno != 0 {
		return nil, errno
	}
	out := make([]fuse.DirEntry, 0, len(ents))
	for _, e := range ents {
		if isTrashName(e.Name) {
			continue // trash is hidden
		}
		out = append(out, fuse.DirEntry{Name: e.Name, Ino: e.Ino, Mode: typeMode(e.Type)})
	}
	return fs.NewListDirStream(out), 0
}

// OpendirHandle: listings of dirs that are authoritative under our lease are
// cached by the kernel (FOPEN_CACHE_DIR); our own ops invalidate it in the
// kernel, remote ones via NotifyContent on the dir (applyEvent).
func (n *node) OpendirHandle(ctx context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	n.c.revalOther(ctx, "opendirhandle", n.ino)
	defer track("opendir").done()
	if errno := n.c.may(ctx, n, mayRead); errno != 0 {
		return nil, 0, errno
	}
	ents, errno := n.listing()
	if errno != 0 {
		return nil, 0, errno
	}
	var ff uint32
	if n.c.isLoaded(n.ino) {
		ff = fuse.FOPEN_CACHE_DIR | fuse.FOPEN_KEEP_CACHE
		n.c.stats.cacheDirOpens.Add(1)
	}
	return &dirHandle{n: n, ents: ents}, ff, 0
}

// prepFile makes sure the data cache knows the current version.
//
// An open is close-to-open: a close another mount returned before this
// open began must be visible to it. This mount's caches follow metad's
// event stream, which may lag a remote commit by tens of milliseconds on a
// loaded host, so the cache alone cannot tell; nor can metad's committed
// state, while the writer holds a lease (its close returns before its
// batch commits). So an open of a file not under this mount's own lease
// asks metad (one round trip), with Req.CTO: metad recalls another
// client's lease over the file first. A file under this mount's lease is
// authoritative here (nobody else can have changed it) and asks nothing.
//
// If metad's version is not the one this mount had cached, the kernel's
// attributes (its size: reads stop there) may be of the older version, so
// they are dropped before the open returns; the pages go with the open
// (no FOPEN_KEEP_CACHE for a new version).
func (n *node) prepFile(fd *fileData, open bool) syscall.Errno {
	c := n.c
	var before uint64
	if open {
		if in := c.cachedInode(n.ino); in != nil {
			before = in.Ver
		}
		if !c.inoLoaded(n.ino) {
			c.stats.openGetattr.Add(1)
		}
	}
	in, errno := c.getattrAt(n.ino, open, open)
	if errno != 0 {
		return stale(errno)
	}
	// The same when the version is the one cached but its invalidation is
	// still queued (the stream applied another mount's change before this
	// open; the notifier has not told the kernel yet): the kernel's
	// attributes are from before it, and its fstat and reads would stop at
	// the old size.
	if pv := n.pageVer.Load(); open && ((before != 0 && in.Ver != before) || (pv != 0 && pv != in.Ver) || c.notif.queued(n.ino)) {
		n.NotifyContent(-1, 0) // attrs only, synchronous: the kernel asks again at the read
	}
	fd.observe(in)
	return 0
}

// revalCheck: the close-to-open check of the OPEN retried after an ESTALE
// (reval.go). rec, the retry's LOOKUP record, binds the name to ino; the
// check itself is still a close-to-open getattr of ino, because that LOOKUP
// is a plain read that another mount's lease does not fence: a close that
// mount acknowledged under its lease, its batch not yet committed, is
// missing from rec (a reader saw the file empty). If ino is gone by now
// (replaced again), rec is what the handle opens (open-unlinked).
func (c *Client) revalCheck(ino uint64, rec *wire2.Inode) (*wire2.Inode, syscall.Errno) {
	in, errno := c.getattrAt(ino, true, true)
	switch {
	case errno == 0:
		return in, 0
	case errno == syscall.ENOENT || errno == syscall.ESTALE:
		return rec, 0
	}
	return nil, errno
}

// testFuseOpenDelay: tests only: ns slept at the start of every FUSE OPEN
// (widens the window between the kernel's LOOKUP and its OPEN).
var testFuseOpenDelay atomic.Int64

func (n *node) Open(ctx context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	defer track("open").done()
	if d := testFuseOpenDelay.Load(); d > 0 {
		time.Sleep(time.Duration(d))
	}
	c := n.c
	if c.selfOpen(ctx, n.ino) && flags&syscall.O_ACCMODE == syscall.O_RDONLY {
		fd, err := c.file(n.ino)
		if err != nil {
			return nil, 0, syscall.EIO
		}
		return n.openSelf(fd) // kernelSync's (kernelsync.go)
	}
	if errno := c.may(ctx, n, openMask(flags)); errno != 0 {
		return nil, 0, errno
	}
	fd, err := c.file(n.ino)
	if err != nil {
		return nil, 0, syscall.EIO
	}
	rec := c.revalOpen(ctx, n.ino) // the retry after an ESTALE: its LOOKUP's record (reval.go)
	fd, errno := c.liveFD(n.ino, fd, func(fd *fileData) syscall.Errno {
		if rec != nil {
			in, errno := c.revalCheck(n.ino, rec)
			if errno != 0 {
				return errno
			}
			fd.observe(in)
			return 0
		}
		return n.prepFile(fd, true)
	})
	if errno == syscall.ESTALE { // the kernel walks again: LOOKUP, OPEN (reval.go)
		if parent, name := n.kernelName(); parent != 0 {
			c.revalArm(ctx, parent, name)
		}
	}
	if errno != 0 {
		return nil, 0, errno
	}
	// fd.mu held (liveFD): count the open before dropFile can see opens == 0
	acc := flags & syscall.O_ACCMODE
	h := &handle{n: n, fd: fd, write: acc == syscall.O_WRONLY || acc == syscall.O_RDWR, append: flags&syscall.O_APPEND != 0}
	fd.ensureCurrent()
	fd.addOpen()
	// the first writer of a small file drops the pages the kernel cached
	// before it: a page written through a map must have a base (pagebase.go)
	rebase := h.write && fd.writers == 0 && fd.size <= pageBaseMax
	if h.write {
		if errno := fd.addWriter(); errno != 0 {
			fd.mu.Unlock()
			return nil, 0, errno
		}
	}
	ver, dirty := fd.ver, fd.isDirty()
	fd.mu.Unlock()
	if acc != syscall.O_WRONLY && flags&oNoatime == 0 {
		if in := c.cachedInode(n.ino); in != nil {
			c.at.touch(n.ino, in.Mtime, in.Ctime)
		}
	}
	ff := c.openFlags(c.parentOf(n.ino), h.write) | appendOpenFlags(h)
	if !dirty && !rebase && n.pageVer.Load() == ver && ver != 0 {
		ff |= fuse.FOPEN_KEEP_CACHE
		c.stats.keepCache.Add(1)
	}
	n.pageVer.Store(ver)
	return h, ff, 0
}

func (n *node) newIno() (uint64, syscall.Errno) { return n.c.allocIno() }

func (n *node) Create(ctx context.Context, name string, flags uint32, mode uint32, out *fuse.EntryOut) (*fs.Inode, fs.FileHandle, uint32, syscall.Errno) {
	n.c.revalOther(ctx, "create", n.ino)
	defer track("create").done()
	if errno := n.mayCreate(ctx, name, flags); errno != 0 {
		return nil, nil, 0, errno
	}
	c := n.c
	if errno := c.late.full(); errno != 0 && flags&syscall.O_ACCMODE != syscall.O_RDONLY {
		return nil, nil, 0, errno // before there is an empty file
	}
	uid, gid := caller(ctx)
	excl := flags&syscall.O_EXCL != 0
	in, existed, errno := c.createEntry(wire2.OCreate, n.ino, name, mode, uid, gid, excl, "", 0)
	if errno != 0 {
		return nil, nil, 0, errno
	}
	fd, err := c.file(in.Ino)
	if err != nil {
		return nil, nil, 0, syscall.EIO
	}
	fd, errno = c.liveFD(in.Ino, fd, func(fd *fileData) syscall.Errno { fd.observe(in); return 0 })
	if errno != 0 {
		return nil, nil, 0, errno
	}
	if !existed && fd.f == nil {
		fd.created = true // small new files keep their cache in memory (memfile.go)
	}
	acc := flags & syscall.O_ACCMODE
	write := acc == syscall.O_WRONLY || acc == syscall.O_RDWR
	fd.ensureCurrent()
	fd.addOpen()
	if write {
		if errno := fd.addWriter(); errno != 0 {
			fd.mu.Unlock()
			return nil, nil, 0, errno
		}
	}
	ver := fd.ver
	fd.mu.Unlock()
	ch := n.child(ctx, name, in, out)
	kn := ch.Operations().(*node)
	kn.lastName.Store(&nodeName{n.ino, name})
	h := &handle{n: kn, fd: fd, write: write, append: flags&syscall.O_APPEND != 0}
	kn.pageVer.Store(ver)
	if existed && flags&syscall.O_TRUNC != 0 {
		fd.truncate(0)
	}
	c.leasedEntry(n.ino, out)
	n.traversal(out)
	return ch, h, c.openFlags(n.ino, write) | appendOpenFlags(h), 0
}

// appendOpenFlags: an O_APPEND handle that writes is opened direct I/O. A
// buffered write is split by the kernel at the end of a page it does not
// hold (the first page of a write that starts inside one), so one append
// reached the client as two: another process's close on this mount could
// publish the first part alone and another mount's append land between the
// parts. Direct I/O hands the whole write(2) over as one request (up to
// max_write), so an append is placed whole, as on a local file system.
func appendOpenFlags(h *handle) uint32 {
	if h.append && h.write {
		return fuse.FOPEN_DIRECT_IO
	}
	return 0
}

func (n *node) Mkdir(ctx context.Context, name string, mode uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	n.c.revalOther(ctx, "mkdir", n.ino)
	defer track("mkdir").done()
	if errno := n.c.may(ctx, n, mayWrite|mayExec); errno != 0 {
		return nil, errno
	}
	uid, gid := caller(ctx)
	in, _, errno := n.c.createEntry(wire2.OMkdir, n.ino, name, mode, uid, gid, false, "", 0)
	if errno != 0 {
		return nil, errno
	}
	ch := n.child(ctx, name, in, out)
	n.c.leasedEntry(n.ino, out)
	n.traversal(out)
	return ch, 0
}

func (n *node) Symlink(ctx context.Context, target, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	n.c.revalOther(ctx, "symlink", n.ino)
	defer track("symlink").done()
	if errno := n.c.may(ctx, n, mayWrite|mayExec); errno != 0 {
		return nil, errno
	}
	uid, gid := caller(ctx)
	in, _, errno := n.c.createEntry(wire2.OSymlink, n.ino, name, 0, uid, gid, false, target, 0)
	if errno != 0 {
		return nil, errno
	}
	ch := n.child(ctx, name, in, out)
	n.c.leasedEntry(n.ino, out)
	n.traversal(out)
	return ch, 0
}

func (n *node) Readlink(ctx context.Context) ([]byte, syscall.Errno) {
	n.c.revalOther(ctx, "readlink", n.ino)
	defer track("readlink").done()
	in, errno := n.c.getattr(n.ino, false)
	if errno != 0 {
		return nil, stale(errno)
	}
	return []byte(in.Target), 0
}

func (n *node) Link(ctx context.Context, target fs.InodeEmbedder, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	n.c.revalOther(ctx, "link", n.ino)
	defer track("link").done()
	c := n.c
	if errno := c.may(ctx, n, mayWrite|mayExec); errno != 0 {
		return nil, errno
	}
	tn, ok := target.(*node)
	if !ok {
		return nil, syscall.EXDEV
	}
	in, errno := c.linkEntry(tn.ino, n.ino, name)
	if errno != 0 {
		return nil, errno
	}
	ch := n.child(ctx, name, in, out)
	c.leasedEntry(n.ino, out)
	n.traversal(out)
	return ch, 0
}

func (n *node) Unlink(ctx context.Context, name string) syscall.Errno {
	n.c.revalOther(ctx, "unlink", n.ino)
	defer track("unlink").done()
	if errno := n.c.mayRemove(ctx, n, name); errno != 0 {
		return errno
	}
	var hint uint64
	if ch := n.GetChild(name); ch != nil {
		if cn, ok := ch.Operations().(*node); ok {
			hint = cn.ino
		}
	}
	return n.c.unlinkEntry(n.ino, name, hint)
}

func (n *node) Rmdir(ctx context.Context, name string) syscall.Errno {
	n.c.revalOther(ctx, "rmdir", n.ino)
	defer track("rmdir").done()
	if errno := n.c.mayRemove(ctx, n, name); errno != 0 {
		return errno
	}
	if ch := n.c.childDir(n.ino, name); ch != 0 {
		n.c.dl.lmu.Lock()
		cl := n.c.dl.leases[ch]
		n.c.dl.lmu.Unlock()
		if cl != nil && n.c.exp("rmtree") {
			if handled, errno := n.c.retireLeaseRoot(n.ino, name, ch, cl); handled {
				return errno
			}
		}
	}
	return n.c.rmdirEntry(n.ino, name)
}

func (n *node) Rename(ctx context.Context, name string, newParent fs.InodeEmbedder, newName string, flags uint32) syscall.Errno {
	n.c.revalOther(ctx, "rename", n.ino)
	defer track("rename").done()
	if np, ok := newParent.(*node); ok {
		if errno := n.c.mayRename(ctx, n, name, np, newName, np.ino == n.ino); errno != 0 {
			return errno
		}
	}
	c := n.c
	np, ok := newParent.(*node)
	if !ok {
		return syscall.EXDEV
	}
	ch := n.GetChild(name)
	errno := c.renameEntry(n.ino, name, np.ino, newName, flags)
	if errno == 0 && flags&2 == 0 && ch != nil { // not RENAME_EXCHANGE
		if kn, ok := ch.Operations().(*node); ok {
			kn.lastName.Store(&nodeName{np.ino, newName}) // the kernel reaches it by the new name now
		}
	}
	return errno
}

// applyRename updates the dentry caches (own rename response or remote event).
//
// The cache may already be newer than the rename: a reply can overtake the
// events it includes (metad's tailer reads the log after the commit, hostd
// relays replies and the stream separately, the applier may hold received
// frames), and the read is cached when no event arrived while it was in
// flight. So the rename is applied only from what it names, never derived
// from the cached state: movedIno is the inode the rename moved (a cached
// source dentry naming another inode is newer: not moved), and a replaced
// inode that survives is dropped rather than decremented unless otherFresh
// says other is the server's record after this rename (the caller's own
// reply). Cost: a stat of a hard-linked file after a rename over one of its
// names asks metad once.
func (c *Client) applyRename(p1 uint64, n1 string, p2 uint64, n2 string, flags uint32, movedIno uint64, moved, other *wire2.Inode, otherFresh bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	d1, d2 := c.dirs[p1], c.dirs[p2]
	var e1, e2 wire2.Dirent
	var ok1, ok2 bool
	if d1 != nil {
		e1, ok1 = d1.ents[n1]
		if ok1 && movedIno != 0 && e1.Ino != movedIno {
			ok1 = false
		}
	}
	if d2 != nil {
		e2, ok2 = d2.ents[n2]
	}
	if moved != nil {
		e1, ok1 = wire2.Dirent{Name: n1, Ino: moved.Ino, Type: moved.Type}, true
		cp := *moved
		c.putInodeL(moved.Ino, &cp)
	}
	if flags&2 != 0 { // RENAME_EXCHANGE
		if other != nil {
			e2, ok2 = wire2.Dirent{Ino: other.Ino, Type: other.Type}, true
		}
		if d1 != nil {
			if ok2 {
				e2.Name = n1
				d1.set(n1, e2)
			} else {
				d1.incomplete()
				d1.del(n1)
			}
		}
		if d2 != nil {
			if ok1 {
				e1.Name = n2
				d2.set(n2, e1)
			} else {
				d2.incomplete()
				d2.del(n2)
			}
		}
		return
	}
	if d1 != nil && (movedIno == 0 || d1.ents[n1].Ino == movedIno) {
		d1.del(n1) // (a name already reused for another inode is newer)
	}
	if other != nil {
		switch {
		case otherFresh && other.Nlink > 0:
			cp := *other
			c.putInodeL(other.Ino, &cp)
		case !otherFresh && other.Nlink > 1:
			// it keeps other names; how many the cached record already
			// counts is unknown (see above)
			delete(c.inodes, other.Ino)
		default:
			delete(c.inodes, other.Ino)
			go c.dropFile(other.Ino) // replaced: free its data cache once nobody has it open
		}
	} else if ok2 {
		if in := c.inodes[e2.Ino]; in != nil && in.Nlink <= 1 {
			go c.dropFile(e2.Ino)
		}
		delete(c.inodes, e2.Ino)
	}
	if d2 != nil {
		if ok1 {
			e1.Name = n2
			d2.set(n2, e1)
			if h := testDirentHook.Load(); h != nil {
				(*h)(c, p2, n2, e1.Ino, "rename")
			}
		} else {
			d2.incomplete()
			d2.del(n2)
		}
	}
}

func (n *node) Statfs(ctx context.Context, out *fuse.StatfsOut) syscall.Errno {
	n.c.revalOther(ctx, "statfs", n.ino)
	defer track("statfs").done()
	const total = 1 << 40 / 4096
	out.Bsize, out.Frsize = 4096, 4096
	out.Blocks = total
	out.NameLen = 255
	r, errno := n.c.call(wire2.Req{Op: wire2.OStatfs})
	used := uint64(0)
	files := uint64(0)
	if errno == 0 && r.Statfs != nil {
		used = uint64(r.Statfs.Bytes) / 4096
		files = uint64(r.Statfs.Files)
	}
	if used > total/2 {
		out.Blocks = used * 2
	}
	if errno == 0 && r.Statfs != nil && r.Statfs.Max > 0 {
		// the volume's quota is its size
		out.Blocks = max(uint64(r.Statfs.Max)/4096, used)
	}
	out.Bfree = out.Blocks - used
	out.Bavail = out.Bfree
	out.Files = files + 1<<30
	out.Ffree = 1 << 30
	return 0
}

func (n *node) Fsync(ctx context.Context, f fs.FileHandle, flags uint32) syscall.Errno {
	n.c.revalOther(ctx, "fsync", n.ino)
	defer track("fsync").done()
	if fd := n.c.fileIf(n.ino); fd != nil {
		if errno := fd.publish(); errno != 0 {
			return errno
		}
	}
	return n.c.flushFor(n.ino)
}

// ---- file handles ----

type handle struct {
	n      *node
	fd     *fileData
	write  bool
	append bool
	self   bool // kernelSync's handle (kernelsync.go)
	done   atomic.Bool
	// locked: a lock was taken through this handle; lockLost: one of them
	// was lost, and writes through it fail EIO until it is closed (locks.go)
	locked   atomic.Bool
	lockLost atomic.Bool
	// served: a lock was taken through it under a directory lease (dlocks.go)
	served atomic.Bool
	// dropped: bytes written through it are gone, their lock had expired
	// (lockbytes.go): its close says so
	dropped atomic.Bool
}

// writeLost: writes through h fail EIO (a lock taken through it was lost).
func (h *handle) writeLost() bool {
	return h.lockLost.Load() || (h.locked.Load() && h.n.c.handleLockLost(h))
}

var (
	_ fs.FileReader   = (*handle)(nil)
	_ fs.FileWriter   = (*handle)(nil)
	_ fs.FileFlusher  = (*handle)(nil)
	_ fs.FileReleaser = (*handle)(nil)
	_ fs.FileFsyncer  = (*handle)(nil)
)

func (h *handle) Read(ctx context.Context, dest []byte, off int64) (fuse.ReadResult, syscall.Errno) {
	h.fd.c.revalOther(ctx, "read", h.fd.ino)
	defer track("read").done()
	if h.fd.isLost() {
		return nil, syscall.EIO
	}
	n, err := h.fd.read(dest, off)
	if err != nil {
		h.n.c.logf("read ino=%d off=%d: %v", h.fd.ino, off, err)
		return nil, syscall.EIO
	}
	h.fd.notePageRead(off, dest, n)
	return fuse.ReadResultData(dest[:n]), 0
}

func (h *handle) Write(ctx context.Context, data []byte, off int64) (uint32, syscall.Errno) {
	h.fd.c.revalOther(ctx, "write", h.fd.ino)
	defer track("write").done()
	if h.fd.isLost() || h.writeLost() {
		return 0, syscall.EIO
	}
	var n int
	var err error
	if h.append {
		n, err = h.fd.appendWrite(data)
	} else {
		n, err = h.fd.writeBy(h, data, off)
	}
	if err != nil {
		if errors.Is(err, syscall.ENOSPC) {
			return uint32(n), syscall.ENOSPC
		}
		if errors.Is(err, syscall.EFBIG) {
			return uint32(n), syscall.EFBIG // past maxFileSize
		}
		h.n.c.logf("write ino=%d off=%d: %v", h.fd.ino, off, err)
		return uint32(n), syscall.EIO
	}
	return uint32(n), 0
}

// Flush (every close): publish so close-to-open holds on every other mount.
func (h *handle) Flush(ctx context.Context) syscall.Errno {
	h.fd.c.revalOther(ctx, "flush", h.fd.ino)
	defer track("flush").done()
	if h.fd.isLost() {
		return syscall.EIO
	}
	var errno syscall.Errno
	switch {
	case !h.write:
	case h.n.c.cfg.AsyncClose:
		go h.fd.publish()
	default:
		errno = h.fd.publishFor(aClose)
	}
	if errno == 0 && h.writeLost() {
		return syscall.EIO // a program may ask no other time
	}
	return errno
}

func (h *handle) Fsync(ctx context.Context, flags uint32) syscall.Errno {
	h.fd.c.revalOther(ctx, "fsync", h.fd.ino)
	defer track("fsync_fh").done()
	if h.self {
		return 0 // the kernel has its writes here: lockRelease publishes them
	}
	if h.fd.isLost() || h.writeLost() {
		return syscall.EIO
	}
	if errno := h.fd.publish(); errno != 0 {
		return errno
	}
	if h.writeLost() {
		return syscall.EIO
	}
	return h.n.c.flushFor(h.fd.ino) // durable = committed in metad
}

func (h *handle) Release(ctx context.Context) syscall.Errno {
	h.fd.c.revalOther(ctx, "release", h.fd.ino)
	defer track("release").done()
	if h.done.Swap(true) {
		return 0
	}
	if h.locked.Load() || h.dropped.Load() {
		h.n.c.forgetHandleLocks(h)
	}
	fd := h.fd
	var errno syscall.Errno
	if h.write {
		fd.mu.Lock()
		if fd.writers == 1 {
			errno = fd.toldUnsaved() // late from now on
		}
		fd.mu.Unlock()
		if errno != 0 {
		} else if errno = fd.publish(); errno != 0 {
			h.n.c.logf("release ino=%d: publish failed: %d (data kept dirty)", fd.ino, errno)
		}
	}
	fd.mu.Lock()
	fd.dropOpen()
	if h.write {
		fd.writers--
		fd.leftUnsaved(errno)
	}
	if fd.writers == 0 {
		fd.pages = nil // no shared writable map is left (pagebase.go)
	}
	if fd.opens == 0 && (fd.lost || fd.gone) {
		fd.dropCache()
	}
	last := fd.opens == 0 && fd.gone
	fd.mu.Unlock()
	if last {
		h.n.c.dropFile(fd.ino)
	} else {
		fd.closeIdle()
	}
	return 0
}

var _ = time.Now

func newParentIno(p fs.InodeEmbedder) uint64 {
	if np, ok := p.(*node); ok {
		return np.ino
	}
	return 0
}
