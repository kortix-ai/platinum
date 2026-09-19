package fs

import (
	"context"
	"errors"
	"strings"
	"sync"
	"syscall"
	"time"

	gofs "github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	"github.com/kortix-ai/platinum/hosts/ptlixfs/client"
)

// node is one inode. Its identity is the go-fuse Inode; its name is derived
// from the live tree (Inode.Path), so a rename does not leave stale paths
// behind on open handles.
type node struct {
	gofs.Inode
	v *Volume

	isDir bool

	mu       sync.Mutex
	buf      *fileBuf
	unlinked bool // removed from the namespace while still open
}

// fileBuf is the whole-file buffer that makes a partial write expressible.
// See buffer.go for why it has to exist.
type fileBuf struct {
	data   []byte
	dirty  bool
	refs   int
	etag   string // etag the content was loaded with; "" once dirty
	loaded bool
}

// Compile-time proof of the interface set we implement. Anything missing from
// this list is NOT implemented and go-fuse will return its default (usually
// ENOTSUP / ENOSYS), which is the behaviour we want for the operations Lix
// cannot support.
var (
	_ = (gofs.NodeLookuper)((*node)(nil))
	_ = (gofs.NodeGetattrer)((*node)(nil))
	_ = (gofs.NodeSetattrer)((*node)(nil))
	_ = (gofs.NodeMkdirer)((*node)(nil))
	_ = (gofs.NodeRmdirer)((*node)(nil))
	_ = (gofs.NodeCreater)((*node)(nil))
	_ = (gofs.NodeOpener)((*node)(nil))
	_ = (gofs.NodeReader)((*node)(nil))
	_ = (gofs.NodeWriter)((*node)(nil))
	_ = (gofs.NodeFlusher)((*node)(nil))
	_ = (gofs.NodeReleaser)((*node)(nil))
	_ = (gofs.NodeFsyncer)((*node)(nil))
	_ = (gofs.NodeUnlinker)((*node)(nil))
	_ = (gofs.NodeRenamer)((*node)(nil))
	_ = (gofs.NodeReaddirer)((*node)(nil))
	_ = (gofs.NodeSymlinker)((*node)(nil))
	_ = (gofs.NodeReadlinker)((*node)(nil))
	_ = (gofs.NodeLinker)((*node)(nil))
	_ = (gofs.NodeGetxattrer)((*node)(nil))
	_ = (gofs.NodeSetxattrer)((*node)(nil))
	_ = (gofs.NodeListxattrer)((*node)(nil))
	_ = (gofs.NodeRemovexattrer)((*node)(nil))
	_ = (gofs.NodeStatfser)((*node)(nil))
	_ = (gofs.NodeGetlker)((*node)(nil))
	_ = (gofs.NodeSetlker)((*node)(nil))
	_ = (gofs.NodeSetlkwer)((*node)(nil))
)

// ------------------------------------------------------------------- paths

// abs returns the node's absolute POSIX path inside the volume.
//
// An orphaned node (unlinked while open) has no path. Data operations still
// work on its buffer -- POSIX says writes to an unlinked open fd succeed and
// are discarded -- but nothing is ever written back for it.
func (n *node) abs() (string, syscall.Errno) {
	if n == n.v.root {
		return "/", 0
	}
	n.mu.Lock()
	gone := n.unlinked
	n.mu.Unlock()
	if gone {
		return "", syscall.ESTALE
	}
	rel := n.Path(n.Root())
	if rel == "" || strings.Contains(rel, ".go-fuse.") {
		return "", syscall.ESTALE
	}
	p, err := CleanPath("/" + rel)
	if err != nil {
		return "", syscall.ENOENT
	}
	return p, 0
}

func (n *node) childPath(name string) (string, syscall.Errno) {
	dir, errno := n.abs()
	if errno != 0 {
		return "", errno
	}
	p, err := Join(dir, name)
	if err != nil {
		if errors.Is(err, ErrBadPath) {
			return "", syscall.EINVAL
		}
		return "", syscall.EINVAL
	}
	if IsReserved(p) {
		// The sidecar is ours. A guest that could write it could forge its own
		// mode bits and ownership for every file in the volume.
		return "", syscall.EPERM
	}
	return p, 0
}

// ------------------------------------------------------------------- attrs

// adopt resolves the embedder actually attached to an inode. NewInode returns
// the EXISTING inode when the stable ino is already live (which is how the
// emulated hard-link group ends up sharing one node), so the embedder we
// passed in may have been discarded.
func adopt(inode *gofs.Inode, fallback *node) *node {
	if inode == nil {
		return fallback
	}
	if n, ok := inode.Operations().(*node); ok {
		return n
	}
	return fallback
}

// fillAttr composes the POSIX attributes for `path` from the daemon's stat and
// the sidecar. The daemon owns size and the commit time; the sidecar owns
// everything POSIX needs that a lix_file row cannot hold.
func (v *Volume) fillAttr(path string, st *client.Stat, size int64, out *fuse.Attr) {
	me, hasMeta := v.meta.Get(path)

	mode := me.Mode
	if mode == 0 {
		if st != nil && st.IsDir() {
			mode = syscall.S_IFDIR | v.opts.DefaultDirMode
		} else {
			mode = syscall.S_IFREG | v.opts.DefaultFileMode
		}
	}
	out.Mode = mode
	out.Ino = v.meta.Ino(path)
	out.Nlink = v.meta.Nlink(path)
	if mode&syscall.S_IFMT == syscall.S_IFDIR && out.Nlink < 2 {
		out.Nlink = 2
	}

	if mode&syscall.S_IFMT == syscall.S_IFLNK {
		out.Size = uint64(len(me.Symlink))
	} else if size >= 0 {
		out.Size = uint64(size)
	} else if st != nil {
		out.Size = uint64(st.SizeBytes)
	}
	out.Blksize = 4096
	out.Blocks = (out.Size + 511) / 512

	uid, gid := v.opts.DefaultUID, v.opts.DefaultGID
	if hasMeta {
		uid, gid = me.UID, me.GID
	}
	out.Owner = fuse.Owner{Uid: uid, Gid: gid}

	// Times: sidecar first (it is the only place a utimes() choice can live),
	// then the daemon's commit timestamp, then zero.
	var def time.Time
	if st != nil {
		def = st.ModTime()
	}
	setTime := func(ns int64, dst *uint64, dstNsec *uint32) {
		t := def
		if ns != 0 {
			t = time.Unix(0, ns)
		}
		if t.IsZero() {
			*dst, *dstNsec = 0, 0
			return
		}
		*dst = uint64(t.Unix())
		*dstNsec = uint32(t.Nanosecond())
	}
	setTime(me.MtimeNs, &out.Mtime, &out.Mtimensec)
	setTime(me.AtimeNs, &out.Atime, &out.Atimensec)
	setTime(me.CtimeNs, &out.Ctime, &out.Ctimensec)
}

// Getattr reports attributes. For an open file with unflushed writes the size
// comes from the buffer, not the daemon -- the daemon has not seen them yet.
func (n *node) Getattr(ctx context.Context, f gofs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	path, errno := n.abs()
	if errno != 0 {
		// Unlinked-but-open: serve what we still know from the buffer.
		n.mu.Lock()
		defer n.mu.Unlock()
		if n.buf != nil {
			out.Mode = syscall.S_IFREG | n.v.opts.DefaultFileMode
			out.Size = uint64(len(n.buf.data))
			out.Nlink = 0
			return 0
		}
		return errno
	}

	size := int64(-1)
	n.mu.Lock()
	if n.buf != nil && n.buf.loaded {
		size = int64(len(n.buf.data))
	}
	n.mu.Unlock()

	var st *client.Stat
	if size < 0 || path == "/" {
		cctx, cancel := n.v.ctx()
		s, err := n.v.cl.Stat(cctx, path)
		cancel()
		if err != nil {
			if errors.Is(err, client.ErrNotFound) {
				// A directory Lix cannot represent (it has no rows) is still a
				// directory if the sidecar says so.
				if me, ok := n.v.meta.Get(path); (ok && me.Mode&syscall.S_IFMT == syscall.S_IFDIR) || path == "/" {
					n.v.fillAttr(path, nil, 0, &out.Attr)
					if out.Mode&syscall.S_IFMT == 0 {
						out.Mode = syscall.S_IFDIR | n.v.opts.DefaultDirMode
					}
					return 0
				}
				return syscall.ENOENT
			}
			return n.v.errno("getattr", path, err)
		}
		st = s
	}
	n.v.fillAttr(path, st, size, &out.Attr)
	return 0
}

// Setattr handles chmod, chown, utimes and truncate.
//
// mode/owner/times land in the sidecar -- Lix has no column for them.
// Truncate is a whole-file rewrite, because that is the only write Lix has.
func (n *node) Setattr(ctx context.Context, f gofs.FileHandle, in *fuse.SetAttrIn, out *fuse.AttrOut) syscall.Errno {
	path, errno := n.abs()
	if errno != 0 {
		return errno
	}

	now := time.Now().UnixNano()
	if sz, ok := in.GetSize(); ok {
		if errno := n.truncate(path, int64(sz)); errno != 0 {
			return errno
		}
	}

	touched := false
	n.v.meta.Update(path, func(e *MetaEntry) {
		if e.Mode == 0 {
			if n.isDir {
				e.Mode = syscall.S_IFDIR | n.v.opts.DefaultDirMode
			} else {
				e.Mode = syscall.S_IFREG | n.v.opts.DefaultFileMode
			}
			e.UID, e.GID = n.v.opts.DefaultUID, n.v.opts.DefaultGID
		}
		if m, ok := in.GetMode(); ok {
			e.Mode = (e.Mode & syscall.S_IFMT) | (m & 0o7777)
			touched = true
		}
		if uid, ok := in.GetUID(); ok {
			e.UID = uid
			touched = true
		}
		if gid, ok := in.GetGID(); ok {
			e.GID = gid
			touched = true
		}
		if t, ok := in.GetATime(); ok {
			e.AtimeNs = t.UnixNano()
			touched = true
		}
		if t, ok := in.GetMTime(); ok {
			e.MtimeNs = t.UnixNano()
			touched = true
		}
		if _, ok := in.GetSize(); ok {
			e.MtimeNs = now
			touched = true
		}
		if touched {
			e.CtimeNs = now
		}
	})

	return n.Getattr(ctx, f, out)
}

// truncate resizes a file. It is a whole-file operation: to shrink a 64 MiB
// file to 60 MiB, ptlixfs must GET 64 MiB and PUT 60 MiB. Truncating to zero
// is the one cheap case (a PUT of no bytes).
func (n *node) truncate(path string, size int64) syscall.Errno {
	if max := n.v.opts.MaxFileBytes; max > 0 && size > max {
		return syscall.EFBIG
	}
	n.mu.Lock()
	if n.buf != nil && n.buf.loaded {
		n.buf.data = truncateBuf(n.buf.data, size)
		n.buf.dirty = true
		n.buf.etag = ""
		n.mu.Unlock()
		return 0
	}
	n.mu.Unlock()

	ctx, cancel := n.v.ctx()
	defer cancel()

	var data []byte
	if size > 0 {
		b, _, err := n.v.cl.Get(ctx, path)
		if err != nil && !errors.Is(err, client.ErrNotFound) {
			return n.v.errno("truncate/get", path, err)
		}
		data = truncateBuf(b, size)
	}
	if _, err := n.v.cl.Put(ctx, path, data); err != nil {
		return n.v.errno("truncate/put", path, err)
	}
	n.v.cache.invalidate(path)
	return 0
}

// ------------------------------------------------------------------ lookup

func (n *node) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*gofs.Inode, syscall.Errno) {
	if name == ".ptlixfs" {
		dir, _ := n.abs()
		if dir == "/" {
			return nil, syscall.ENOENT // the sidecar is invisible
		}
	}
	path, errno := n.childPath(name)
	if errno != 0 {
		if errno == syscall.EPERM {
			return nil, syscall.ENOENT
		}
		return nil, errno
	}

	cctx, cancel := n.v.ctx()
	st, err := n.v.cl.Stat(cctx, path)
	cancel()

	me, hasMeta := n.v.meta.Get(path)
	if err != nil {
		if !errors.Is(err, client.ErrNotFound) {
			return nil, n.v.errno("lookup", path, err)
		}
		// Not a row in Lix. It can still be a directory we created, because an
		// empty directory has no lix_file row to find.
		if !hasMeta || me.Mode&syscall.S_IFMT != syscall.S_IFDIR {
			return nil, syscall.ENOENT
		}
	}

	isDir := (st != nil && st.IsDir()) ||
		(hasMeta && me.Mode&syscall.S_IFMT == syscall.S_IFDIR)
	mode := me.Mode
	if mode == 0 {
		if isDir {
			mode = syscall.S_IFDIR
		} else {
			mode = syscall.S_IFREG
		}
	}

	child := &node{v: n.v, isDir: isDir}
	ino := n.v.meta.Ino(path)
	inode := n.NewInode(ctx, child, gofs.StableAttr{Mode: mode & syscall.S_IFMT, Ino: ino})
	n.v.fillAttr(path, st, -1, &out.Attr)
	return inode, 0
}

// ---------------------------------------------------------------- namespace

func (n *node) Mkdir(ctx context.Context, name string, mode uint32, out *fuse.EntryOut) (*gofs.Inode, syscall.Errno) {
	path, errno := n.childPath(name)
	if errno != 0 {
		return nil, errno
	}
	cctx, cancel := n.v.ctx()
	err := n.v.cl.Mkdir(cctx, path)
	cancel()
	if err != nil {
		return nil, n.v.errno("mkdir", path, err)
	}

	now := time.Now().UnixNano()
	uid, gid := callerOwner(ctx, n.v)
	n.v.meta.AllocIno(path)
	n.v.meta.Update(path, func(e *MetaEntry) {
		e.Mode = syscall.S_IFDIR | (mode & 0o7777)
		if e.Mode&0o7777 == 0 {
			e.Mode = syscall.S_IFDIR | n.v.opts.DefaultDirMode
		}
		e.UID, e.GID = uid, gid
		e.MtimeNs, e.CtimeNs, e.AtimeNs = now, now, now
	})

	child := &node{v: n.v, isDir: true}
	inode := n.NewInode(ctx, child, gofs.StableAttr{Mode: syscall.S_IFDIR, Ino: n.v.meta.Ino(path)})
	n.v.fillAttr(path, nil, 0, &out.Attr)
	return inode, 0
}

func (n *node) Rmdir(ctx context.Context, name string) syscall.Errno {
	path, errno := n.childPath(name)
	if errno != 0 {
		return errno
	}
	// POSIX rmdir refuses a non-empty directory; the daemon's non-recursive
	// delete should too, but check first so the error is right either way.
	cctx, cancel := n.v.ctx()
	entries, err := n.v.cl.ListAll(cctx, path, n.v.opts.ReaddirPageSize)
	cancel()
	if err != nil && !errors.Is(err, client.ErrNotFound) {
		return n.v.errno("rmdir/list", path, err)
	}
	if len(entries) > 0 {
		return syscall.ENOTEMPTY
	}
	if len(n.v.meta.Children(path)) > 0 {
		return syscall.ENOTEMPTY
	}

	cctx, cancel = n.v.ctx()
	err = n.v.cl.Delete(cctx, path, false)
	cancel()
	if err != nil && !errors.Is(err, client.ErrNotFound) {
		return n.v.errno("rmdir", path, err)
	}
	n.v.meta.Remove(path)
	n.markGone(name)
	return 0
}

func (n *node) Unlink(ctx context.Context, name string) syscall.Errno {
	path, errno := n.childPath(name)
	if errno != 0 {
		return errno
	}
	cctx, cancel := n.v.ctx()
	err := n.v.cl.Delete(cctx, path, false)
	cancel()
	if err != nil && !errors.Is(err, client.ErrNotFound) {
		return n.v.errno("unlink", path, err)
	}
	remaining := n.v.meta.Remove(path)
	n.v.cache.invalidate(path)
	// Only orphan the in-memory node if this was the LAST name for it. An
	// emulated hard-link group shares one node between several paths, and
	// unlinking one of them must not cut the others loose.
	if len(remaining) == 0 {
		n.markGone(name)
	} else {
		n.v.debugf("unlink %s: %d other name(s) still reference this inode", path, len(remaining))
	}
	if remaining != nil {
		n.flushMetaNow()
	}
	return 0
}

// markGone flags an in-memory child as unlinked so its open handles stop
// writing back (POSIX: the data of an unlinked open file is discarded).
func (n *node) markGone(name string) {
	if ch := n.GetChild(name); ch != nil {
		if cn, ok := ch.Operations().(*node); ok {
			cn.mu.Lock()
			cn.unlinked = true
			cn.mu.Unlock()
		}
	}
}

// Rename maps straight onto the daemon's move, which the protocol documents as
// atomic (one `UPDATE lix_file SET path`).
//
// What is NOT atomic: the sidecar move that carries the mode bits, and -- for
// a directory rename -- the daemon's move of every row beneath it, which
// ptlixfs cannot see inside. RENAME_EXCHANGE and RENAME_NOREPLACE are refused.
func (n *node) Rename(ctx context.Context, name string, newParent gofs.InodeEmbedder, newName string, flags uint32) syscall.Errno {
	const renameNoreplace, renameExchange, renameWhiteout = 1, 2, 4
	if flags&(renameExchange|renameWhiteout) != 0 {
		// RENAME_EXCHANGE needs two atomic path updates in one transaction.
		// The lixvold API exposes one move per call, so we cannot honour it.
		return syscall.EINVAL
	}

	oldPath, errno := n.childPath(name)
	if errno != 0 {
		return errno
	}
	np, ok := newParent.(*node)
	if !ok {
		return syscall.EXDEV
	}
	newPath, errno := np.childPath(newName)
	if errno != 0 {
		return errno
	}
	if oldPath == newPath {
		return 0
	}

	cctx, cancel := n.v.ctx()
	defer cancel()

	if flags&renameNoreplace != 0 {
		if _, err := n.v.cl.Stat(cctx, newPath); err == nil {
			return syscall.EEXIST
		} else if !errors.Is(err, client.ErrNotFound) {
			return n.v.errno("rename/stat", newPath, err)
		}
	}

	if err := n.v.cl.Move(cctx, oldPath, newPath); err != nil {
		if errors.Is(err, client.ErrUnsupported) && n.isDirectoryAt(cctx, oldPath) {
			// lixvold refuses to move a directory: Lix 0.17.1 cannot express a
			// multi-row path rewrite as one statement, so there is no atomic
			// directory rename to call. See renameDirTree for what we do
			// instead and exactly which guarantee is lost.
			if e := n.renameDirTree(cctx, oldPath, newPath); e != 0 {
				return e
			}
			n.v.meta.Rename(oldPath, newPath)
			n.v.cache.invalidate(oldPath)
			n.v.cache.invalidatePrefix(oldPath)
			return 0
		}
		if errors.Is(err, client.ErrExists) {
			// The daemon refuses to clobber. POSIX rename replaces; do it in
			// two steps and say so in the log, because the window between them
			// is visible to another host.
			n.v.debugf("rename %s -> %s: destination exists, deleting first (non-atomic window)", oldPath, newPath)
			if derr := n.v.cl.Delete(cctx, newPath, true); derr != nil && !errors.Is(derr, client.ErrNotFound) {
				return n.v.errno("rename/delete-dest", newPath, derr)
			}
			if merr := n.v.cl.Move(cctx, oldPath, newPath); merr != nil {
				return n.v.errno("rename", oldPath, merr)
			}
		} else {
			return n.v.errno("rename", oldPath, err)
		}
	}

	n.v.meta.Rename(oldPath, newPath)
	n.v.cache.invalidate(oldPath)
	n.v.cache.invalidate(newPath)
	n.v.cache.invalidatePrefix(oldPath)
	return 0
}

// ------------------------------------------------------------------ create

func (n *node) Create(ctx context.Context, name string, flags uint32, mode uint32, out *fuse.EntryOut) (*gofs.Inode, gofs.FileHandle, uint32, syscall.Errno) {
	if errno := rejectDirectIO(flags); errno != 0 {
		n.v.logf("create %s: O_DIRECT refused (ptlixfs buffers whole files; there is no unbuffered path)", name)
		return nil, nil, 0, errno
	}
	path, errno := n.childPath(name)
	if errno != 0 {
		return nil, nil, 0, errno
	}

	cctx, cancel := n.v.ctx()
	_, err := n.v.cl.Put(cctx, path, nil)
	cancel()
	if err != nil {
		return nil, nil, 0, n.v.errno("create", path, err)
	}

	now := time.Now().UnixNano()
	uid, gid := callerOwner(ctx, n.v)
	n.v.meta.AllocIno(path)
	n.v.meta.Update(path, func(e *MetaEntry) {
		e.Mode = syscall.S_IFREG | (mode & 0o7777)
		if mode&0o7777 == 0 {
			e.Mode = syscall.S_IFREG | n.v.opts.DefaultFileMode
		}
		e.UID, e.GID = uid, gid
		e.MtimeNs, e.CtimeNs, e.AtimeNs = now, now, now
	})
	n.v.cache.invalidate(path)

	child := &node{v: n.v}
	inode := n.NewInode(ctx, child, gofs.StableAttr{Mode: syscall.S_IFREG, Ino: n.v.meta.Ino(path)})
	live := adopt(inode, child)
	live.mu.Lock()
	if live.buf == nil {
		live.buf = &fileBuf{loaded: true}
	} else {
		// O_CREAT on a path that is already open (a race, or a re-create after
		// unlink): the file is now empty, so the buffer must be too.
		live.buf.data = live.buf.data[:0]
	}
	live.buf.dirty = false
	live.buf.etag = ""
	live.buf.refs++
	live.unlinked = false
	live.mu.Unlock()
	n.v.fillAttr(path, nil, 0, &out.Attr)
	return inode, &handle{n: live}, 0, 0
}

func (n *node) Symlink(ctx context.Context, target, name string, out *fuse.EntryOut) (*gofs.Inode, syscall.Errno) {
	path, errno := n.childPath(name)
	if errno != 0 {
		return nil, errno
	}
	// Lix has no symlink. We store the target twice: in the row content (so a
	// reader without the sidecar at least sees the target text rather than an
	// empty file) and in the sidecar (which is what makes it an S_IFLNK here).
	cctx, cancel := n.v.ctx()
	_, err := n.v.cl.Put(cctx, path, []byte(target))
	cancel()
	if err != nil {
		return nil, n.v.errno("symlink", path, err)
	}
	now := time.Now().UnixNano()
	uid, gid := callerOwner(ctx, n.v)
	n.v.meta.AllocIno(path)
	n.v.meta.Update(path, func(e *MetaEntry) {
		e.Mode = syscall.S_IFLNK | 0o777
		e.Symlink = target
		e.UID, e.GID = uid, gid
		e.MtimeNs, e.CtimeNs, e.AtimeNs = now, now, now
	})
	// A symlink's mode lives only in the sidecar, so the sidecar must be
	// durable before the link is usable after a crash. Flush it now.
	n.flushMetaNow()

	child := &node{v: n.v}
	inode := n.NewInode(ctx, child, gofs.StableAttr{Mode: syscall.S_IFLNK, Ino: n.v.meta.Ino(path)})
	n.v.fillAttr(path, nil, int64(len(target)), &out.Attr)
	return inode, 0
}

func (n *node) Readlink(ctx context.Context) ([]byte, syscall.Errno) {
	path, errno := n.abs()
	if errno != 0 {
		return nil, errno
	}
	if me, ok := n.v.meta.Get(path); ok && me.Mode&syscall.S_IFMT == syscall.S_IFLNK {
		return []byte(me.Symlink), 0
	}
	return nil, syscall.EINVAL
}

// Link emulates a hard link through the sidecar's link group.
//
// HONESTY WARNING, repeated in the README: Lix has no second name for a row.
// The two paths are two rows with two copies of the content. They share an
// inode number and an st_nlink, and a flush of one fans the bytes out to the
// others, but they are not one inode:
//
//   - a write is visible at the other names only after flush/close, not on the
//     next read as POSIX requires;
//   - two processes writing two different names of the same group concurrently
//     produce last-flusher-wins, not interleaved-writes-to-one-inode;
//   - a crash between the fan-out PUTs leaves the names disagreeing.
//
// If those are not acceptable for your workload, do not use hard links here.
func (n *node) Link(ctx context.Context, target gofs.InodeEmbedder, name string, out *fuse.EntryOut) (*gofs.Inode, syscall.Errno) {
	tn, ok := target.(*node)
	if !ok {
		return nil, syscall.EXDEV
	}
	tPath, errno := tn.abs()
	if errno != 0 {
		return nil, errno
	}
	if tn.isDir {
		return nil, syscall.EPERM
	}
	newPath, errno := n.childPath(name)
	if errno != 0 {
		return nil, errno
	}

	cctx, cancel := n.v.ctx()
	// Flush the target first so the copy is made from current bytes.
	if e := tn.flushLocked(cctx, tPath); e != 0 {
		cancel()
		return nil, e
	}
	err := n.v.cl.Copy(cctx, tPath, newPath)
	cancel()
	if err != nil {
		return nil, n.v.errno("link", newPath, err)
	}

	ino, _ := n.v.meta.AddLink(tPath, newPath)
	n.flushMetaNow()
	n.v.logf("link %s -> %s: emulated via sidecar group (separate lix_file rows; "+
		"content is fanned out on flush, not shared)", newPath, tPath)

	inode := n.NewInode(ctx, tn, gofs.StableAttr{Mode: syscall.S_IFREG, Ino: ino})
	n.v.fillAttr(newPath, nil, -1, &out.Attr)
	return inode, 0
}

// ----------------------------------------------------------------- readdir

type dirStream struct {
	entries []fuse.DirEntry
	i       int
}

func (d *dirStream) HasNext() bool { return d.i < len(d.entries) }
func (d *dirStream) Next() (fuse.DirEntry, syscall.Errno) {
	e := d.entries[d.i]
	d.i++
	return e, 0
}
func (d *dirStream) Close() {}

func (n *node) Readdir(ctx context.Context) (gofs.DirStream, syscall.Errno) {
	path, errno := n.abs()
	if errno != 0 {
		return nil, errno
	}
	cctx, cancel := n.v.ctx()
	rows, err := n.v.cl.ListAll(cctx, path, n.v.opts.ReaddirPageSize)
	cancel()
	if err != nil && !errors.Is(err, client.ErrNotFound) {
		return nil, n.v.errno("readdir", path, err)
	}

	seen := map[string]bool{}
	var out []fuse.DirEntry
	add := func(name string, mode uint32, ino uint64) {
		if name == "" || name == "." || name == ".." || seen[name] {
			return
		}
		if path == "/" && name == ".ptlixfs" {
			return // the sidecar is ours, not the guest's
		}
		seen[name] = true
		out = append(out, fuse.DirEntry{Name: name, Mode: mode, Ino: ino})
	}

	for _, r := range rows {
		child, jerr := Join(path, r.Name)
		if jerr != nil {
			continue
		}
		mode := uint32(syscall.S_IFREG)
		if r.Type == client.TypeDir {
			mode = syscall.S_IFDIR
		}
		if me, ok := n.v.meta.Get(child); ok && me.Mode != 0 {
			mode = me.Mode & syscall.S_IFMT
		}
		add(r.Name, mode, n.v.meta.Ino(child))
	}
	// Merge in children only the sidecar knows about: an empty directory has
	// no lix_file row for the daemon to list.
	for name, me := range n.v.meta.Children(path) {
		mode := me.Mode & syscall.S_IFMT
		if mode == 0 {
			mode = syscall.S_IFREG
		}
		child, jerr := Join(path, name)
		if jerr != nil {
			continue
		}
		add(name, mode, n.v.meta.Ino(child))
	}
	return &dirStream{entries: out}, 0
}

// ------------------------------------------------------------------- xattr

func (n *node) Getxattr(ctx context.Context, attr string, dest []byte) (uint32, syscall.Errno) {
	path, errno := n.abs()
	if errno != 0 {
		return 0, errno
	}
	v, ok := n.v.meta.GetXattr(path, attr)
	if !ok {
		return 0, xattrNoData
	}
	if len(dest) == 0 {
		return uint32(len(v)), 0
	}
	if len(dest) < len(v) {
		return uint32(len(v)), syscall.ERANGE
	}
	return uint32(copy(dest, v)), 0
}

func (n *node) Setxattr(ctx context.Context, attr string, data []byte, flags uint32) syscall.Errno {
	path, errno := n.abs()
	if errno != 0 {
		return errno
	}
	if errno := n.v.meta.SetXattr(path, attr, data, flags); errno != 0 {
		return errno
	}
	n.flushMetaNow()
	return 0
}

func (n *node) Removexattr(ctx context.Context, attr string) syscall.Errno {
	path, errno := n.abs()
	if errno != 0 {
		return errno
	}
	if errno := n.v.meta.RemoveXattr(path, attr); errno != 0 {
		return errno
	}
	n.flushMetaNow()
	return 0
}

func (n *node) Listxattr(ctx context.Context, dest []byte) (uint32, syscall.Errno) {
	path, errno := n.abs()
	if errno != 0 {
		return 0, errno
	}
	names := n.v.meta.ListXattr(path)
	var buf []byte
	for _, nm := range names {
		buf = append(buf, nm...)
		buf = append(buf, 0)
	}
	if len(dest) == 0 {
		return uint32(len(buf)), 0
	}
	if len(dest) < len(buf) {
		return uint32(len(buf)), syscall.ERANGE
	}
	return uint32(copy(dest, buf)), 0
}

// ------------------------------------------------------------------ statfs

// Statfs reports the volume quota.
//
// The daemon's GET /volumes/:id is documented to return usage, not quota. When
// it also returns sizeBytes/inodeQuota we use them; otherwise we fall back to
// the -quota-bytes/-quota-inodes flags; and if neither is available we report
// the usage as both used and total, so `df` shows a full filesystem rather
// than an invented free space. That is deliberately pessimistic: inventing
// headroom here is exactly the kind of lie that turns into an ENOSPC surprise
// in the middle of a build.
func (n *node) Statfs(ctx context.Context, out *fuse.StatfsOut) syscall.Errno {
	cctx, cancel := n.v.ctx()
	info, err := n.v.cl.Volume(cctx)
	cancel()
	if err != nil {
		return n.v.errno("statfs", "/", err)
	}

	const bsize = 4096
	total := info.QuotaBytes()
	// The configured quota is not the capacity. The engine stops accepting
	// commits at ~64 MiB of total content whatever the quota says, so `df`
	// reports the smaller of the two: a caller that checks free space before
	// writing deserves the number that will actually be honoured.
	if cap := n.v.opts.MaxVolumeBytes; cap > 0 && (total <= 0 || total > cap) {
		total = cap
	}
	if total <= 0 {
		total = n.v.opts.QuotaBytes
	}
	if total <= 0 {
		n.v.quotaOnce.Do(func() {
			n.v.logf("statfs: volume quota unknown (daemon reported none and " +
				"-quota-bytes is unset); reporting used==total so df shows no " +
				"invented free space")
		})
		total = info.UsageBytes
	}
	used := info.UsageBytes
	if used > total {
		used = total
	}
	free := total - used

	inodeTotal := info.InodeQuota
	if inodeTotal <= 0 {
		inodeTotal = n.v.opts.QuotaInodes
	}
	if inodeTotal <= 0 {
		inodeTotal = info.InodeCount
	}
	inodeUsed := info.InodeCount
	if inodeUsed > inodeTotal {
		inodeUsed = inodeTotal
	}

	out.Bsize = bsize
	out.Frsize = bsize
	out.Blocks = uint64(total) / bsize
	out.Bfree = uint64(free) / bsize
	out.Bavail = out.Bfree
	out.Files = uint64(inodeTotal)
	out.Ffree = uint64(inodeTotal - inodeUsed)
	out.NameLen = maxNameLen
	return 0
}

// ------------------------------------------------------------------- locks
//
// Lix gives us no lock. The repository lock lixvold holds is process-exclusive
// for the DAEMON, not a per-file lock a guest can take, and it says nothing
// about a second host. There is therefore no honest way to implement
// flock(2)/fcntl(F_SETLK) here, so we refuse them.
//
// With -node-local-locks the kernel handles locking without ever asking us;
// that IS a real lock between processes on this host and no lock at all
// against any other host. It is off by default for that reason.

func (n *node) Getlk(ctx context.Context, f gofs.FileHandle, owner uint64, lk *fuse.FileLock, flags uint32, out *fuse.FileLock) syscall.Errno {
	n.v.debugf("getlk refused: Lix provides no cross-host advisory lock")
	return syscall.ENOSYS
}

func (n *node) Setlk(ctx context.Context, f gofs.FileHandle, owner uint64, lk *fuse.FileLock, flags uint32) syscall.Errno {
	n.v.debugf("setlk refused: Lix provides no cross-host advisory lock")
	return syscall.ENOSYS
}

func (n *node) Setlkw(ctx context.Context, f gofs.FileHandle, owner uint64, lk *fuse.FileLock, flags uint32) syscall.Errno {
	n.v.debugf("setlkw refused: Lix provides no cross-host advisory lock")
	return syscall.ENOSYS
}

// ----------------------------------------------------------------- helpers

func callerOwner(ctx context.Context, v *Volume) (uint32, uint32) {
	if c, ok := fuse.FromContext(ctx); ok {
		return c.Uid, c.Gid
	}
	return v.opts.DefaultUID, v.opts.DefaultGID
}

// flushMetaNow writes the sidecar immediately, for changes that are ONLY in
// the sidecar (a symlink target, an xattr, a link group). For those there is
// no data write to make them durable, so debouncing them would mean losing
// them outright on a crash.
func (n *node) flushMetaNow() {
	ctx, cancel := n.v.ctx()
	defer cancel()
	if err := n.v.meta.Flush(ctx); err != nil {
		n.v.logf("sidecar flush failed: %v", err)
	}
}

func (n *node) isDirectoryAt(ctx context.Context, path string) bool {
	st, err := n.v.cl.Stat(ctx, path)
	if err == nil {
		return st.IsDir()
	}
	me, ok := n.v.meta.Get(path)
	return ok && me.Mode&syscall.S_IFMT == syscall.S_IFDIR
}

// renameDirTree moves a directory by moving every file under it, one at a time.
//
// THIS IS NOT AN ATOMIC RENAME AND CANNOT BE MADE ONE.
//
// POSIX rename(2) promises that the directory is at exactly one of the two
// names at every instant. lixvold cannot offer that for a directory: Lix 0.17.1
// rejects a multi-row DML predicate on lix_file, so the subtree cannot be
// repathed in a single statement, and the daemon honestly refuses rather than
// pretending. ptlixfs then walks the tree and issues one atomic single-file
// move per file.
//
// What that costs, precisely:
//   - another process (or another host) looking during the walk sees PART of
//     the tree at the old name and part at the new one;
//   - a crash or an error partway through leaves it permanently split, and
//     ptlixfs does not roll back -- it reports the failure and stops, because
//     an automatic rollback would be a second non-atomic walk with the same
//     exposure;
//   - it is O(files in the subtree) daemon round trips, not O(1).
//
// The alternative was to return EOPNOTSUPP for every `mv` of a directory. That
// is more honest about atomicity and useless in practice, so the capability is
// provided and the missing guarantee is stated here, in the log line below,
// and in the README. Use -strict-rename to get the refusal instead.
func (n *node) renameDirTree(ctx context.Context, oldPath, newPath string) syscall.Errno {
	if n.v.opts.StrictRename {
		n.v.logf("rename %s -> %s refused: a directory rename cannot be atomic on "+
			"Lix and -strict-rename is set", oldPath, newPath)
		return syscall.EOPNOTSUPP
	}
	if HasPrefixDir(oldPath, newPath) {
		return syscall.EINVAL // moving a directory into itself
	}

	files, dirs, errno := n.walkTree(ctx, oldPath)
	if errno != 0 {
		return errno
	}
	n.v.logf("rename %s -> %s: directory rename is NOT atomic on this backend "+
		"(%d files, %d subdirectories moved one at a time); a concurrent reader can "+
		"observe the tree split across both names", oldPath, newPath, len(files), len(dirs))

	// Destination first, deepest last, so every file has a parent to land in.
	if err := n.v.cl.Mkdir(ctx, newPath); err != nil && !errors.Is(err, client.ErrExists) {
		return n.v.errno("rename/mkdir", newPath, err)
	}
	for _, d := range dirs {
		target := newPath + d[len(oldPath):]
		if err := n.v.cl.Mkdir(ctx, target); err != nil && !errors.Is(err, client.ErrExists) {
			return n.v.errno("rename/mkdir", target, err)
		}
	}
	for i, f := range files {
		target := newPath + f[len(oldPath):]
		if err := n.v.cl.Move(ctx, f, target); err != nil {
			n.v.logf("rename %s -> %s FAILED after %d/%d files: the tree is now SPLIT "+
				"across both names and ptlixfs will not roll back: %v",
				oldPath, newPath, i, len(files), err)
			return n.v.errno("rename/move", f, err)
		}
		n.v.cache.invalidate(f)
	}
	// The source subtree now holds only directory rows.
	if err := n.v.cl.Delete(ctx, oldPath, true); err != nil && !errors.Is(err, client.ErrNotFound) {
		n.v.logf("rename %s -> %s: files moved but the old directory rows could not "+
			"be removed: %v", oldPath, newPath, err)
		return n.v.errno("rename/cleanup", oldPath, err)
	}
	return 0
}

// walkTree returns every file and every subdirectory under root, subdirectories
// shallowest first.
func (n *node) walkTree(ctx context.Context, root string) (files, dirs []string, errno syscall.Errno) {
	queue := []string{root}
	for len(queue) > 0 {
		dir := queue[0]
		queue = queue[1:]
		entries, err := n.v.cl.ListAll(ctx, dir, n.v.opts.ReaddirPageSize)
		if err != nil {
			if errors.Is(err, client.ErrNotFound) {
				continue
			}
			return nil, nil, n.v.errno("rename/list", dir, err)
		}
		for _, e := range entries {
			child, jerr := Join(dir, e.Name)
			if jerr != nil {
				continue
			}
			if e.Type == client.TypeDir {
				dirs = append(dirs, child)
				queue = append(queue, child)
			} else {
				files = append(files, child)
			}
		}
	}
	return files, dirs, 0
}
