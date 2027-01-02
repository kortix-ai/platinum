package nodefs

import (
	"context"
	"fmt"
	"log"
	"os"
	"path"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	"golang.org/x/sys/unix"
)

// resolveFlags confine every host path walk to the session root. The guest
// kernel resolves symlinks itself (a symlink in the share points into the
// guest's namespace, never the host's), so a legitimate request never needs
// the host to follow one, and refusing them all closes the swap-a-directory-
// for-a-symlink race as well as the plain escape. NO_XDEV keeps a mount
// that appears under the root on the host out of reach.
const resolveFlags = unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS |
	unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_XDEV

// node is one file, directory or symlink a guest has looked up. It holds no
// host fd: its host object is found again by its path in the session's
// tree on every op and checked to still be the same inode. That keeps a
// node's cost at zero fds (a guest can hold hundreds of thousands) and lets
// a rename by another guest show up as ESTALE, which the guest VFS answers
// by looking the path up again.
type node struct {
	fs.Inode
	s *Session

	// cache validates what this session's guest caches of the object
	// across opens (cache_linux.go).
	cache cacheState
	// lock does the same at every lock the guest is granted (cache_linux.go).
	lock lockCache
	// gate: this guest's turn at an SQLite -shm file (shmgate_linux.go)
	gate shmGate
	// openedAt: the session's event number when an open that dropped the
	// guest's cached pages and attributes of this file began (attr_linux.go).
	openedAt atomic.Uint64
	// grantAt: not before then (unix ns) is a lease on this directory,
	// which has names already, tried again (lease_linux.go grantDir).
	grantAt atomic.Int64
	// keeping: the node is among the keepers of its file; others counts what
	// their guests did to it (keepers_linux.go).
	keeping atomic.Bool
	others  atomic.Uint64
}

var (
	_ fs.NodeLookuper       = (*node)(nil)
	_ fs.NodeGetattrer      = (*node)(nil)
	_ fs.NodeSetattrer      = (*node)(nil)
	_ fs.NodeOpener         = (*node)(nil)
	_ fs.NodeCreater        = (*node)(nil)
	_ fs.NodeMkdirer        = (*node)(nil)
	_ fs.NodeMknoder        = (*node)(nil)
	_ fs.NodeSymlinker      = (*node)(nil)
	_ fs.NodeLinker         = (*node)(nil)
	_ fs.NodeUnlinker       = (*node)(nil)
	_ fs.NodeRmdirer        = (*node)(nil)
	_ fs.NodeRenamer        = (*node)(nil)
	_ fs.NodeReadlinker     = (*node)(nil)
	_ fs.NodeOpendirHandler = (*node)(nil)
	_ fs.NodeStatfser       = (*node)(nil)
	_ fs.NodeGetxattrer     = (*node)(nil)
	_ fs.NodeSetxattrer     = (*node)(nil)
	_ fs.NodeListxattrer    = (*node)(nil)
	_ fs.NodeRemovexattrer  = (*node)(nil)
	_ fs.NodeOnForgetter    = (*node)(nil)
)

// rel is n's path below the session root ("" for the root).
func (n *node) rel() string {
	if n.IsRoot() {
		return ""
	}
	// Path(root) of a node that has lost its place in the tree (unlinked
	// through this session) puts a random ".go-fuse.N/deleted" segment in;
	// it resolves to nothing, and the inode check below catches the rest.
	return n.Path(n.s.root.EmbeddedInode())
}

// volPath is n's path below Options.Root, the coordinate sessions of one
// group share.
func (n *node) volPath() string { return path.Join(n.s.subdir, n.rel()) }

// withFd runs fn on an O_PATH fd of n's host object.
func (n *node) withFd(fn func(fd int, st *syscall.Stat_t) syscall.Errno) syscall.Errno {
	return n.withFdNote(true, fn)
}

// withFdNote is withFd; note false leaves logging a mismatch to the caller
// (Getattr, which may still answer from a handle or the name's new file).
func (n *node) withFdNote(note bool, fn func(fd int, st *syscall.Stat_t) syscall.Errno) syscall.Errno {
	r := n.s.rootGet()
	defer r.put()
	return n.withFdAt(r, note, fn)
}

// withFdAt is withFdNote resolving from the root r (held by the caller):
// an op on two nodes resolves both on the same mount, whatever a Reroot
// does meanwhile.
func (n *node) withFdAt(r *rootRef, note bool, fn func(fd int, st *syscall.Stat_t) syscall.Errno) syscall.Errno {
	var st syscall.Stat_t
	if n.IsRoot() {
		if err := syscall.Fstat(r.fd, &st); err != nil {
			return fs.ToErrno(err)
		}
		return fn(r.fd, &st)
	}
	fd, err := unix.Openat2(r.fd, n.rel(), &unix.OpenHow{
		Flags:   unix.O_PATH | unix.O_NOFOLLOW | unix.O_CLOEXEC,
		Resolve: resolveFlags,
	})
	if err != nil {
		return n.s.staleWalk(n, err)
	}
	defer unix.Close(fd)
	if err := syscall.Fstat(fd, &st); err != nil {
		return fs.ToErrno(err)
	}
	if id := n.StableAttr(); st.Ino != id.Ino || generation(fd) != id.Gen {
		// The path now names another inode (rename over it, delete and
		// recreate, or a recycled inode number). The guest's node is
		// stale, not missing.
		if note {
			n.s.noteStale(nil, n, "re-walk mismatch", 0)
		}
		return syscall.ESTALE
	}
	return fn(fd, &st)
}

// generation tells apart two inodes that had the same number at different
// times. The host file system hands a freed inode number to the next file
// at once, and go-fuse merges nodes by (Ino, Gen): without a generation, a
// new file would be merged into a node the guest still holds for an old,
// deleted path, and an op on that node could land on the new file. The
// inode's birth time is fixed for its life and differs across reuse except
// within one coarse clock tick; ext4's i_generation (FS_IOC_GETVERSION)
// would close that too but needs a non-O_PATH open per lookup (P1).
func generation(fd int) uint64 {
	var stx unix.Statx_t
	if err := unix.Statx(fd, "", unix.AT_EMPTY_PATH|unix.AT_SYMLINK_NOFOLLOW, unix.STATX_BTIME, &stx); err != nil || stx.Mask&unix.STATX_BTIME == 0 {
		return 0
	}
	return uint64(stx.Btime.Sec)*1_000_000_000 + uint64(stx.Btime.Nsec)
}

// withDir is withFd for a node that must be a directory.
func (n *node) withDir(fn func(dfd int) syscall.Errno) syscall.Errno {
	r := n.s.rootGet()
	defer r.put()
	return n.withDirAt(r, fn)
}

// withDirAt is withDir resolving from the root r (withFdAt).
func (n *node) withDirAt(r *rootRef, fn func(dfd int) syscall.Errno) syscall.Errno {
	return n.withFdAt(r, true, func(fd int, st *syscall.Stat_t) syscall.Errno {
		if st.Mode&syscall.S_IFMT != syscall.S_IFDIR {
			return syscall.ENOTDIR
		}
		return fn(fd)
	})
}

// stale maps a failed re-walk of a known node's path to ESTALE: the guest
// holds the node, so "no such path" means the node went stale, and ESTALE
// is the one error the guest VFS retries with a fresh lookup.
func stale(err error) syscall.Errno {
	switch err {
	case unix.ENOENT, unix.ENOTDIR, unix.ELOOP, unix.EXDEV:
		return syscall.ESTALE
	}
	return fs.ToErrno(err)
}

// validName accepts what a guest kernel can send as one directory entry
// name. A hostile guest writes raw FUSE messages, so "..", "a/b" and
// names with NUL are refused before any *at syscall sees them.
func validName(name string) bool {
	return name != "" && name != "." && name != ".." && len(name) <= 255 &&
		!strings.ContainsAny(name, "/\x00")
}

func procFd(fd int) string { return fmt.Sprintf("/proc/self/fd/%d", fd) }

// lookupAt resolves one entry of dfd and returns its inode, filling out.
func (n *node) lookupAt(ctx context.Context, dfd int, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	fd, err := unix.Openat2(dfd, name, &unix.OpenHow{
		Flags:   unix.O_PATH | unix.O_NOFOLLOW | unix.O_CLOEXEC,
		Resolve: resolveFlags,
	})
	if err == unix.EXDEV {
		// A mount point under the root: not part of the share.
		return nil, syscall.EACCES
	}
	if err != nil {
		if err == unix.ESTALE {
			n.s.noteStale(ctx, n, "passthrough from the host file system (lookup of "+name+")", 0)
		}
		return nil, fs.ToErrno(err)
	}
	defer unix.Close(fd)
	var st syscall.Stat_t
	if err := syscall.Fstat(fd, &st); err != nil {
		return nil, fs.ToErrno(err)
	}
	return n.child(ctx, fd, &st, out), 0
}

// child makes the inode for a looked-up or created entry; fd is any fd on it.
func (n *node) child(ctx context.Context, fd int, st *syscall.Stat_t, out *fuse.EntryOut) *fs.Inode {
	n.s.fillEntry(st, out)
	id := fs.StableAttr{Mode: st.Mode & syscall.S_IFMT, Ino: st.Ino, Gen: generation(fd)}
	return n.NewInode(ctx, &node{s: n.s}, id)
}

func (s *Session) fillEntry(st *syscall.Stat_t, out *fuse.EntryOut) {
	out.Attr.FromStat(st)
	out.SetEntryTimeout(s.opts.EntryTimeout)
	out.SetAttrTimeout(s.attrTimeout(st.Mode))
}

func (s *Session) fillAttr(st *syscall.Stat_t, out *fuse.AttrOut) {
	out.FromStat(st)
	out.SetTimeout(s.attrTimeout(st.Mode))
}

func (n *node) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	if !validName(name) {
		return nil, syscall.EINVAL
	}
	var ch *fs.Inode
	errno := n.withDir(func(dfd int) syscall.Errno {
		var e syscall.Errno
		ch, e = n.lookupAt(ctx, dfd, name, out)
		return e
	})
	if errno == syscall.ENOENT {
		n.s.noteMiss(ctx, n)
	}
	return ch, errno
}

func (n *node) Getattr(ctx context.Context, f fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	fh, _ := f.(*file)
	if fh != nil && !n.s.getattrByPath(ctx) {
		return fh.Getattr(ctx, out) // the kernel named the handle
	}
	errno := n.withFdNote(false, func(fd int, st *syscall.Stat_t) syscall.Errno {
		n.s.fillAttr(st, out)
		return 0
	})
	if errno == syscall.ESTALE && fh != nil {
		// The node's path no longer names its inode, but the guest has the
		// file open. The kernel sends no handle for stat(2) or fstat(2),
		// so the two look the same here.
		//   - This guest unlinked it itself: no name is left and only
		//     fstat(2) can be asking. Answer from the open fd.
		//   - The path names another file now (renamed over: a peer's
		//     atomic save, or the node replica putting another host's
		//     version in place). An fstat must keep working on the inode
		//     the guest has open, as on a local file system; a stat through
		//     the stale name gets the old file's attributes until the
		//     invalidation drops the name (an open by name still answers
		//     ESTALE, so the guest opens the new file).
		//   - The path names nothing (another guest removed it): a stat
		//     through the stale name must fail, so ESTALE makes the guest
		//     look the name up again and find it gone.
		if _, parent := n.Parent(); parent == nil || n.replaced() {
			return fh.Getattr(ctx, out)
		}
	}
	if errno == syscall.ESTALE && fh == nil {
		// No handle: a stat(2) or the permission check of an open through
		// the name, which another file was renamed over. Answer the file
		// the name holds now (withNamed), as the open that follows will
		// open it: an ESTALE here is retried by the guest once, and a
		// second save inside that retry failed the open (atomic saves).
		return n.withNamed(ctx, func(fd int, st *syscall.Stat_t, replaced bool) syscall.Errno {
			n.s.fillAttr(st, out)
			return 0
		})
	}
	return errno
}

// replaced reports whether n's path names an object (n's withFd having
// found it is not n's inode): the file was replaced, not removed.
func (n *node) replaced() bool {
	if n.IsRoot() {
		return false
	}
	r := n.s.rootGet()
	defer r.put()
	fd, err := unix.Openat2(r.fd, n.rel(), &unix.OpenHow{
		Flags:   unix.O_PATH | unix.O_NOFOLLOW | unix.O_CLOEXEC,
		Resolve: resolveFlags,
	})
	if err != nil {
		return false
	}
	unix.Close(fd)
	return true
}

func (n *node) Setattr(ctx context.Context, f fs.FileHandle, in *fuse.SetAttrIn, out *fuse.AttrOut) syscall.Errno {
	if n.s.opts.ReadOnly {
		return syscall.EROFS
	}
	p := n.volPath()
	defer n.s.touch(true, parentOf(p), p)()
	if fh, ok := f.(*file); ok && fh != nil {
		return fh.Setattr(ctx, in, out)
	}
	errno := n.withFd(func(fd int, st *syscall.Stat_t) syscall.Errno {
		typ := st.Mode & syscall.S_IFMT
		// An O_PATH fd cannot be fchmod'ed or ftruncated; its /proc magic
		// link reopens exactly that inode (no path walk, so no race). A
		// symlink has no mode or size of its own to set.
		if m, ok := in.GetMode(); ok && typ != syscall.S_IFLNK {
			if err := unix.Fchmodat(unix.AT_FDCWD, procFd(fd), m&07777, 0); err != nil {
				return fs.ToErrno(err)
			}
		}
		uid, uok := in.GetUID()
		gid, gok := in.GetGID()
		if uok || gok {
			su, sg := -1, -1
			if uok {
				su = int(uid)
			}
			if gok {
				sg = int(gid)
			}
			if err := unix.Fchownat(fd, "", su, sg, unix.AT_EMPTY_PATH); err != nil {
				return fs.ToErrno(err)
			}
		}
		if sz, ok := in.GetSize(); ok {
			if typ != syscall.S_IFREG {
				return syscall.EINVAL
			}
			if err := unix.Truncate(procFd(fd), int64(sz)); err != nil {
				return fs.ToErrno(err)
			}
		}
		mtime, mok := in.GetMTime()
		atime, aok := in.GetATime()
		if (mok || aok) && typ != syscall.S_IFLNK {
			ts := []unix.Timespec{{Nsec: unix.UTIME_OMIT}, {Nsec: unix.UTIME_OMIT}}
			if aok {
				ts[0] = unix.NsecToTimespec(atime.UnixNano())
			}
			if mok {
				ts[1] = unix.NsecToTimespec(mtime.UnixNano())
			}
			if err := unix.UtimesNanoAt(unix.AT_FDCWD, procFd(fd), ts, 0); err != nil {
				return fs.ToErrno(err)
			}
		}
		var now syscall.Stat_t
		if err := syscall.Fstat(fd, &now); err != nil {
			return fs.ToErrno(err)
		}
		n.s.fillAttr(&now, out)
		return 0
	})
	n.s.changedFile(n.id())
	if errno == 0 {
		n.s.changedInode(n.volPath(), nil)
	}
	return errno
}

func (n *node) Open(ctx context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	if n.s.opts.ReadOnly && (flags&syscall.O_ACCMODE != syscall.O_RDONLY || flags&syscall.O_TRUNC != 0) {
		return nil, 0, syscall.EROFS
	}
	if writable(flags) {
		defer n.s.touchKid(n)()
	}
	// The root stays referenced until the handle is in the session's table,
	// so a Reroot that waits for the old root's ops finds it there.
	r := n.s.rootGet()
	defer r.put()
	seen := n.s.evSeq.Load() // before the file is looked at (coveredByOpen)
	sole := n.under(n.s.soleLease(parentOf(n.volPath())))
	var fh *file
	keep := false
	var cur attrKey // the file's attributes at the open, and whether settled
	var curSettled bool
	var store bool // send the file's bytes ahead of the reply (store_linux.go)
	var at syscall.Stat_t
	var errno syscall.Errno
	for try := 0; ; try++ {
		var again bool
		errno = n.withNamedAt(r, ctx, func(fd int, st *syscall.Stat_t, replaced bool) syscall.Errno {
			// Only regular files are opened for I/O on the host. The guest
			// kernel serves FIFOs and device nodes itself and never sends
			// OPEN for them; a hostile guest that does must not get the host
			// to open a device node (or block on a FIFO) on its behalf.
			switch st.Mode & syscall.S_IFMT {
			case syscall.S_IFREG:
			case syscall.S_IFDIR:
				return syscall.EISDIR
			default:
				return syscall.EACCES
			}
			hfd, err := hostOpen(procFd(fd), hostOpenFlags(flags), 0)
			if err == unix.ESTALE || err == unix.ENOENT {
				// Replaced again between the resolve and the open: the host
				// mount cannot open an inode whose last name just went (a
				// peer on another host saving back to back). Open the name
				// itself in one step instead, so what opens is the file the
				// name holds now, as a local open by name would.
				var nst syscall.Stat_t
				hfd, err = n.openByNameAt(r, flags, &nst)
				if err == unix.ESTALE || err == unix.ENOENT {
					again = true // gone or replaced inside the open too: resolve again
					return syscall.ESTALE
				}
				if err == nil {
					st, replaced = &nst, true
				}
			}
			if err != nil {
				return fs.ToErrno(err)
			}
			// The volume client asks for the newest version when a file is opened.
			// Until then this host may show the times of an older one.
			if flags&syscall.O_TRUNC == 0 {
				var now syscall.Stat_t
				if err := syscall.Fstat(hfd, &now); err != nil {
					unix.Close(hfd)
					return fs.ToErrno(err)
				}
				st = &now
			}
			fh = newFile(n, hfd, r, flags)
			if replaced {
				fh.id, sole = fileID{st.Ino, generation(hfd)}, under{}
			}
			cur, curSettled = keyOfStat(st), !replaced && settled(st)
			if flags&syscall.O_APPEND == 0 {
				// The stamp is the file's before an O_TRUNC: the truncation
				// changes it, and the next open drops what this one cached.
				// A replaced file's pages are never the guest's cached ones.
				fh.hold, keep, _, store = n.cache.openedStore(st, !replaced && flags&syscall.O_TRUNC == 0,
					n.mayStore(flags, st, replaced), sole)
				at = *st
			} else {
				n.cache.usedBy()
			}
			return 0
		})
		if !again || try >= openRetries {
			if again {
				n.s.noteStale(ctx, n, "host open of the resolved file failed every try", 0)
			}
			break
		}
	}
	if errno != 0 {
		return nil, 0, errno
	}
	n.s.staleDone(ctx, n.rel())
	if errno := n.s.addFile(fh); errno != 0 {
		if store {
			fh.hold.storeDone(false)
		}
		fh.close()
		return nil, 0, errno
	}
	if flags&syscall.O_TRUNC != 0 {
		n.s.changedFile(fh.id)
		n.s.changedInode(n.volPath(), nil)
	}
	// Only a read-only open may leave the guest's attributes: any other
	// may change them (O_TRUNC) or be followed by changes of its own.
	id := n.s.openNodeID(ctx)
	current := flags&(syscall.O_ACCMODE|syscall.O_TRUNC|syscall.O_APPEND) == syscall.O_RDONLY &&
		n.s.guestHas(id, cur, curSettled)
	n.s.openedInval(n, seen, keep, id, current)
	if store {
		// Only when the guest's attributes are current: its size is the
		// file's, so the bytes stored are all it can read (a stale larger
		// size would expose pages past them, and a size refresh would
		// drop the stored pages anyway).
		if current && n.storeAhead(fh, id, &at) {
			keep = true
		} else {
			fh.hold.storeDone(false)
		}
	}
	return fh, openReplyFlags(flags, keep), 0
}

// openByNameAt opens n's path from the root r in one step (for when the
// inode it resolved to could no longer be opened), filling st. Only a regular file
// is kept: it opens O_NONBLOCK so a FIFO put under the name meanwhile
// cannot block, checks the type, and then clears O_NONBLOCK if the guest
// did not ask for it. Device nodes cannot be made in a share (Mknod).
func (n *node) openByNameAt(r *rootRef, flags uint32, st *syscall.Stat_t) (int, error) {
	fd, err := unix.Openat2(r.fd, n.rel(), &unix.OpenHow{
		Flags:   uint64(hostOpenFlags(flags) | unix.O_NOFOLLOW | unix.O_NONBLOCK | unix.O_NOCTTY),
		Resolve: resolveFlags,
	})
	if err != nil {
		return -1, err
	}
	if err := syscall.Fstat(fd, st); err != nil || st.Mode&syscall.S_IFMT != syscall.S_IFREG {
		unix.Close(fd)
		if err != nil {
			return -1, err
		}
		return -1, unix.EACCES
	}
	if flags&syscall.O_NONBLOCK == 0 {
		if fl, err := unix.FcntlInt(uintptr(fd), unix.F_GETFL, 0); err == nil {
			unix.FcntlInt(uintptr(fd), unix.F_SETFL, fl&^unix.O_NONBLOCK)
		}
	}
	return fd, nil
}

// hostOpen opens the resolved file on the host (a test replaces it).
var hostOpen = unix.Open

// openRetries bounds how often an open resolves its name again when the file
// it found was replaced before it could be opened.
const openRetries = 16

// withNamed is withFd for an open (and the GETATTR of its permission check)
// that may be the guest VFS's retry of an ESTALE. When n's path names
// another regular file than n's (a peer's or the host's rename over it, an
// atomic save), the first request answers ESTALE as before: the guest looks
// the name up again and gets a node with the new file's attributes. The
// guest retries once; a second save inside that retry (editors, git and
// package managers saving a file other guests keep opening) used to fail
// the open with ESTALE. So a request of the same guest thread for the same
// path within staleRetryBound (secondStale) gets the file the name holds
// now (replaced true) instead, as a local file system opens what the name
// holds when the open resolves it. The handle then serves that file under
// n: reads, writes and fstat go to its host fd (Getattr answers from the
// open handle once n's path no longer names n).
func (n *node) withNamed(ctx context.Context, fn func(fd int, st *syscall.Stat_t, replaced bool) syscall.Errno) syscall.Errno {
	r := n.s.rootGet()
	defer r.put()
	return n.withNamedAt(r, ctx, fn)
}

// withNamedAt is withNamed resolving from the root r (held by the caller).
func (n *node) withNamedAt(r *rootRef, ctx context.Context, fn func(fd int, st *syscall.Stat_t, replaced bool) syscall.Errno) syscall.Errno {
	if n.IsRoot() {
		return n.withFdAt(r, true, func(fd int, st *syscall.Stat_t) syscall.Errno { return fn(fd, st, false) })
	}
	fd, err := unix.Openat2(r.fd, n.rel(), &unix.OpenHow{
		Flags:   unix.O_PATH | unix.O_NOFOLLOW | unix.O_CLOEXEC,
		Resolve: resolveFlags,
	})
	if err != nil {
		return n.s.staleWalk(n, err)
	}
	defer unix.Close(fd)
	var st syscall.Stat_t
	if err := syscall.Fstat(fd, &st); err != nil {
		return fs.ToErrno(err)
	}
	id := n.StableAttr()
	replaced := st.Ino != id.Ino || generation(fd) != id.Gen
	if replaced && (id.Mode != syscall.S_IFREG || st.Mode&syscall.S_IFMT != syscall.S_IFREG) {
		n.s.noteStale(ctx, n, "re-walk mismatch (not a file)", 0)
		return syscall.ESTALE
	}
	if replaced {
		if retry, why, age := n.s.secondStale(ctx, n.rel()); !retry {
			n.s.noteStale(ctx, n, why, age)
			return syscall.ESTALE // the guest looks the name up again
		}
	}
	return fn(fd, &st, replaced)
}

// staleDone ends the calling thread's retry window: its open went through
// (Open calls it once the host file is open, so an open that resolves the
// name again inside one request keeps the window).
func (s *Session) staleDone(ctx context.Context, path string) {
	if c, ok := fuse.FromContext(ctx); ok && c.Pid != 0 {
		s.staleArms.Delete(c.Pid)
	}
	s.stalePaths.Delete(path)
}

// staleRetryBound is how long after an ESTALE for a replaced file a request
// of the same guest thread for the same path counts as the guest VFS's
// retry of it (the retry follows at once: a LOOKUP per path component, then
// the GETATTR or OPEN).
const staleRetryBound = time.Second

type staleArm struct {
	path string
	at   time.Time
}

// secondStale reports whether the calling guest thread got an ESTALE for
// path within staleRetryBound: this request is the guest's one retry, and
// another ESTALE would fail its syscall. Otherwise it records this ESTALE
// for the thread and the caller answers it. A request without a thread id
// (0: not from a guest process) is never a retry.
func (s *Session) secondStale(ctx context.Context, path string) (retry bool, why string, age time.Duration) {
	c, ok := fuse.FromContext(ctx)
	if !ok || c.Pid == 0 {
		return false, "re-walk mismatch (no guest thread id)", 0
	}
	now := time.Now()
	why = "re-walk mismatch (first, armed)"
	if v, ok := s.staleArms.Load(c.Pid); ok {
		a := v.(staleArm)
		age = now.Sub(a.at)
		switch {
		case a.path == path && age < staleRetryBound:
			// every mismatch of the retry is served: its GETATTR, its
			// OPEN, and the OPEN's own re-resolves; the window ends when
			// the open succeeds (staleDone)
			return true, "", age
		case a.path == path:
			why = "arm older than the retry window (a slow retry, or a new open)"
		default:
			why = "re-walk mismatch (thread armed for another path)"
		}
	}
	// The path is armed as well, for any thread of this guest: an open
	// whose syscall already spent its one retry on an ESTALE this session
	// could not tie to its thread must not get a second one.
	if v, ok := s.stalePaths.Load(path); ok && now.Sub(v.(time.Time)) < staleRetryBound {
		return true, "", now.Sub(v.(time.Time))
	}
	s.staleArms.Store(c.Pid, staleArm{path: path, at: now})
	s.stalePaths.Store(path, now)
	return false, why, age
}

// staleWalk maps a failed re-walk of n's path (stale) and logs an ESTALE
// it answers: the path is gone, or the host file system answered ESTALE
// itself (passed through).
func (s *Session) staleWalk(n *node, err error) syscall.Errno {
	e := stale(err)
	if e == syscall.ESTALE {
		why := "path gone (" + unix.ErrnoName(err.(syscall.Errno)) + ")"
		if err == unix.ESTALE {
			why = "passthrough from the host file system"
		}
		s.noteStale(nil, n, why, 0)
	}
	return e
}

// noteStale logs an ESTALE answered to the guest: the op (the node method
// that answers it), why, the path and, for a thread that was armed, the age
// of its arm, to the agent's log (Options.Logger is unset in the agent).
// At most staleLogPerSec lines a second per session; the count
// of the rest is in the next line.
func (s *Session) noteStale(ctx context.Context, n *node, why string, age time.Duration) {
	var pid uint32
	if ctx != nil {
		if c, ok := fuse.FromContext(ctx); ok {
			pid = c.Pid
		}
	}
	sec := time.Now().Unix()
	if s.staleLogSec.Swap(sec) != sec {
		s.staleLogN.Store(0)
	}
	if s.staleLogN.Add(1) > staleLogPerSec {
		s.staleLogDropped.Add(1)
		return
	}
	log.Printf("[host-agent] nodefs %s: ESTALE to the guest: %s op=%s path=%q pid=%d arm_age=%v (suppressed before: %d)",
		s.attachID, why, staleOp(), n.rel(), pid, age.Round(time.Microsecond), s.staleLogDropped.Swap(0))
}

const staleLogPerSec = 20

// staleOp is the node op on the stack (Open, Getattr, ...).
func staleOp() string {
	pc := make([]uintptr, 16)
	frames := runtime.CallersFrames(pc[:runtime.Callers(3, pc)])
	op := "?"
	for {
		f, more := frames.Next()
		if i := strings.LastIndex(f.Function, "(*node)."); i >= 0 {
			if m := f.Function[i+len("(*node)."):]; m != "" && m[0] >= 'A' && m[0] <= 'Z' {
				op = m
			}
		}
		if !more {
			return op
		}
	}
}

// hostOpenFlags is what a guest's open flags become on the host fd. O_APPEND
// stays: the host picks the append offset, so concurrent appenders from
// different guests cannot overwrite each other.
func hostOpenFlags(flags uint32) int {
	f := int(flags) &^ (syscall.O_CREAT | syscall.O_EXCL | syscall.O_NOCTTY |
		syscall.O_NOFOLLOW | syscall.O_DIRECTORY | unix.O_PATH | fuse.FMODE_EXEC)
	return f | syscall.O_CLOEXEC
}

// openReplyFlags is the open reply for a file. KEEP_CACHE only when the
// host validated the guest's cached pages (cache_linux.go); without it the
// guest drops them. An O_APPEND handle bypasses the guest page cache
// entirely: its WRITE lands wherever the host's append put it, and a cached
// copy at the guest's guessed offset would be wrong. A read-only handle
// skips FLUSH on close: no dirty pages can come from it, writes are
// synchronous (no writeback cache), and locks are the host fd's OFD locks,
// released at RELEASE, so FLUSH would be a round trip that does nothing.
func openReplyFlags(flags uint32, keep bool) uint32 {
	if flags&syscall.O_APPEND != 0 {
		return fuse.FOPEN_DIRECT_IO
	}
	var out uint32
	if keep {
		out |= fuse.FOPEN_KEEP_CACHE
	}
	if flags&syscall.O_ACCMODE == syscall.O_RDONLY {
		out |= fuse.FOPEN_NOFLUSH
	}
	return out
}

func (n *node) Create(ctx context.Context, name string, flags uint32, mode uint32, out *fuse.EntryOut) (*fs.Inode, fs.FileHandle, uint32, syscall.Errno) {
	if n.s.opts.ReadOnly {
		return nil, nil, 0, syscall.EROFS
	}
	if !validName(name) {
		return nil, nil, 0, syscall.EINVAL
	}
	if n.s.handlesFull() {
		return nil, nil, 0, syscall.EMFILE // before the file is made, as a local open would
	}
	defer n.s.touch(true, n.volPath())()
	sole := n.s.soleLease(n.volPath())
	var ch *fs.Inode
	var fh *file
	r := n.s.rootGet() // until the handle is in the table (Open)
	defer r.put()
	errno := n.withFdAt(r, true, func(dfd int, dst *syscall.Stat_t) syscall.Errno {
		if dst.Mode&syscall.S_IFMT != syscall.S_IFDIR {
			return syscall.ENOTDIR
		}
		// O_NONBLOCK: if a hostile guest raced a FIFO into this name, the
		// open must not park a server thread; the type check rejects it.
		hfd, err := unix.Openat(dfd, name, hostOpenFlags(flags)|int(flags&syscall.O_EXCL)|syscall.O_CREAT|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, mode&07777)
		if err != nil {
			return fs.ToErrno(err)
		}
		var st syscall.Stat_t
		if err := syscall.Fstat(hfd, &st); err != nil {
			unix.Close(hfd)
			return fs.ToErrno(err)
		}
		if st.Mode&syscall.S_IFMT != syscall.S_IFREG || st.Dev != dst.Dev {
			unix.Close(hfd)
			return syscall.EACCES
		}
		if flags&syscall.O_NONBLOCK == 0 {
			if fl, err := unix.FcntlInt(uintptr(hfd), unix.F_GETFL, 0); err == nil {
				unix.FcntlInt(uintptr(hfd), unix.F_SETFL, fl&^syscall.O_NONBLOCK)
			}
		}
		if err := n.s.chownToCaller(ctx, hfd, ""); err != nil {
			unix.Close(hfd)
			return fs.ToErrno(err)
		}
		syscall.Fstat(hfd, &st)
		ch = n.child(ctx, hfd, &st, out)
		// The handle belongs to the new file's node, not the directory's:
		// its invalidations and its reopen after dormancy use that path.
		cn := ch.Operations().(*node)
		fh = newFile(cn, hfd, r, flags)
		if flags&syscall.O_APPEND == 0 {
			fh.hold, _, _, _ = cn.cache.openedStore(&st, false, false, cn.under(sole))
		} else {
			cn.cache.usedBy()
		}
		return 0
	})
	if errno != 0 {
		return nil, nil, 0, errno
	}
	if errno := n.s.addFile(fh); errno != 0 {
		fh.close()
		return nil, nil, 0, errno
	}
	n.s.changedEntry(n.volPath(), name)
	return ch, fh, openReplyFlags(flags, false), 0
}

// makeEntry runs mk (which creates name in dfd), gives the new entry to the
// caller and returns its inode.
func (n *node) makeEntry(ctx context.Context, name string, out *fuse.EntryOut, mk func(dfd int) error) (*fs.Inode, syscall.Errno) {
	if n.s.opts.ReadOnly {
		return nil, syscall.EROFS
	}
	if !validName(name) {
		return nil, syscall.EINVAL
	}
	defer n.s.touch(true, n.volPath())()
	var ch *fs.Inode
	errno := n.withDir(func(dfd int) syscall.Errno {
		if err := mk(dfd); err != nil {
			return fs.ToErrno(err)
		}
		if err := n.s.chownToCaller(ctx, dfd, name); err != nil {
			unix.Unlinkat(dfd, name, 0)
			unix.Unlinkat(dfd, name, unix.AT_REMOVEDIR)
			return fs.ToErrno(err)
		}
		var e syscall.Errno
		ch, e = n.lookupAt(ctx, dfd, name, out)
		return e
	})
	if errno == 0 {
		n.s.changedEntry(n.volPath(), name)
	}
	return ch, errno
}

func (n *node) Mkdir(ctx context.Context, name string, mode uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	ch, errno := n.makeEntry(ctx, name, out, func(dfd int) error {
		return unix.Mkdirat(dfd, name, mode&07777)
	})
	if errno == 0 {
		n.s.noteMkdir(ctx, path.Join(n.volPath(), name), ch)
	}
	return ch, errno
}

func (n *node) Mknod(ctx context.Context, name string, mode, dev uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	switch mode & syscall.S_IFMT {
	case syscall.S_IFREG, syscall.S_IFIFO, syscall.S_IFSOCK:
	default:
		// A device node in the share would be a host device node: the
		// host-agent (root) could be made to open it.
		return nil, syscall.EPERM
	}
	return n.makeEntry(ctx, name, out, func(dfd int) error {
		return unix.Mknodat(dfd, name, mode, 0)
	})
}

func (n *node) Symlink(ctx context.Context, target, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	return n.makeEntry(ctx, name, out, func(dfd int) error {
		// The target is the guest's business: the host never follows a
		// symlink in the share (resolveFlags).
		return unix.Symlinkat(target, dfd, name)
	})
}

func (n *node) Link(ctx context.Context, target fs.InodeEmbedder, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	t, ok := target.(*node)
	if !ok || t.s != n.s {
		return nil, syscall.EXDEV
	}
	if n.s.opts.ReadOnly {
		return nil, syscall.EROFS
	}
	if !validName(name) {
		return nil, syscall.EINVAL
	}
	defer n.s.touch(true, n.volPath(), parentOf(t.volPath()))()
	var ch *fs.Inode
	r := n.s.rootGet()
	defer r.put()
	errno := t.withFdAt(r, true, func(tfd int, st *syscall.Stat_t) syscall.Errno {
		if st.Mode&syscall.S_IFMT == syscall.S_IFDIR {
			return syscall.EPERM
		}
		return n.withDirAt(r, func(dfd int) syscall.Errno {
			// AT_EMPTY_PATH links the O_PATH fd's inode itself, which is
			// one the guest reached inside its own root.
			if err := unix.Linkat(tfd, "", dfd, name, unix.AT_EMPTY_PATH); err != nil {
				return fs.ToErrno(err)
			}
			var e syscall.Errno
			ch, e = n.lookupAt(ctx, dfd, name, out)
			return e
		})
	})
	if errno == 0 {
		t.unkeep()
		n.s.changedEntry(n.volPath(), name)
		n.s.changedInode(t.volPath(), nil) // nlink
	}
	return ch, errno
}

func (n *node) remove(name string, flags int) syscall.Errno {
	if n.s.opts.ReadOnly {
		return syscall.EROFS
	}
	if !validName(name) {
		return syscall.EINVAL
	}
	dir := n.volPath()
	if flags&unix.AT_REMOVEDIR != 0 {
		defer n.s.touchTree(path.Join(dir, name))()
	}
	defer n.s.touch(true, dir)()
	errno := n.withDir(func(dfd int) syscall.Errno {
		return fs.ToErrno(unix.Unlinkat(dfd, name, flags))
	})
	if errno == 0 {
		n.s.changedEntry(n.volPath(), name)
	}
	return errno
}

func (n *node) Unlink(ctx context.Context, name string) syscall.Errno {
	errno := n.remove(name, 0)
	if errno == 0 {
		n.s.noteMiss(ctx, n)
	}
	return errno
}

func (n *node) Rmdir(ctx context.Context, name string) syscall.Errno {
	errno := n.remove(name, unix.AT_REMOVEDIR)
	if errno == 0 {
		n.s.noteMiss(ctx, n)
	}
	return errno
}

func (n *node) Rename(ctx context.Context, name string, newParent fs.InodeEmbedder, newName string, flags uint32) syscall.Errno {
	np, ok := newParent.(*node)
	if !ok || np.s != n.s {
		return syscall.EXDEV
	}
	if n.s.opts.ReadOnly {
		return syscall.EROFS
	}
	if !validName(name) || !validName(newName) || flags&unix.RENAME_WHITEOUT != 0 {
		return syscall.EINVAL
	}
	od, nd := n.volPath(), np.volPath()
	defer n.s.touchTree(path.Join(od, name))()
	defer n.s.touchTree(path.Join(nd, newName))()
	defer n.s.touch(true, od, nd)()
	r := n.s.rootGet()
	defer r.put()
	errno := n.withDirAt(r, func(odfd int) syscall.Errno {
		return np.withDirAt(r, func(ndfd int) syscall.Errno {
			return fs.ToErrno(unix.Renameat2(odfd, name, ndfd, newName, uint(flags)))
		})
	})
	if errno == 0 {
		if od != nd {
			for _, ch := range []*fs.Inode{n.GetChild(name), np.GetChild(newName)} {
				if ch != nil {
					ch.Operations().(*node).unkeep()
				}
			}
		}
		n.s.changedEntry(n.volPath(), name)
		n.s.changedEntry(np.volPath(), newName)
	}
	return errno
}

func (n *node) Readlink(ctx context.Context) ([]byte, syscall.Errno) {
	var target []byte
	errno := n.withFd(func(fd int, st *syscall.Stat_t) syscall.Errno {
		if st.Mode&syscall.S_IFMT != syscall.S_IFLNK {
			return syscall.EINVAL
		}
		buf := make([]byte, 4096)
		k, err := unix.Readlinkat(fd, "", buf)
		if err != nil {
			return fs.ToErrno(err)
		}
		target = buf[:k]
		return 0
	})
	return target, errno
}

// OpendirHandle opens the directory on the host and decides whether the
// guest may keep the listing it cached (cache_linux.go): unchanged, the
// guest lists it from its cache with no READDIR at all; changed, the
// guest's cache is dropped and refilled from this handle.
func (n *node) OpendirHandle(ctx context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	var d *dirStream
	var fuseFlags uint32
	r := n.s.rootGet() // until the stream is in the table (Open)
	defer r.put()
	errno := n.withFdAt(r, true, func(fd int, st *syscall.Stat_t) syscall.Errno {
		if st.Mode&syscall.S_IFMT != syscall.S_IFDIR {
			return syscall.ENOTDIR
		}
		dfd, err := unix.Openat(fd, ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
		if err != nil {
			return fs.ToErrno(err)
		}
		hold, keep, cacheable := n.cache.opened(st, true)
		d = newDirStream(n, dfd, hold)
		switch {
		case keep:
			fuseFlags = fuse.FOPEN_CACHE_DIR | fuse.FOPEN_KEEP_CACHE
		case cacheable:
			fuseFlags = fuse.FOPEN_CACHE_DIR
		}
		return 0
	})
	if errno != 0 {
		return nil, 0, errno
	}
	if errno := n.s.addDir(d); errno != 0 {
		d.close()
		return nil, 0, errno // torn down while the open was in flight, or EMFILE
	}
	n.s.setOpendirFlags(ctx, fuseFlags)
	return d, fuseFlags, 0
}

func (n *node) Statfs(ctx context.Context, out *fuse.StatfsOut) syscall.Errno {
	var st syscall.Statfs_t
	if err := n.s.withRoot(func(fd int, _ uint64) error { return syscall.Fstatfs(fd, &st) }); err != nil {
		return fs.ToErrno(err)
	}
	out.FromStatfsT(&st)
	return 0
}

// Extended attributes: only the user.* namespace is served, on regular
// files and directories (where Linux allows user.* at all). Every other
// namespace answers EOPNOTSUPP: a guest must not set trusted.* or
// security.* on host files through a root server, nor read the host's
// labels. The guest relay answers a GETXATTR outside user.* itself with
// the same EOPNOTSUPP, so the security.capability query the kernel makes
// before every write costs no round trip. The host call goes through the
// O_PATH fd's /proc magic link, which names exactly that inode; symlinks
// are refused before that, since following a symlink's magic link would
// follow the symlink.

func userXattr(name string) bool {
	return strings.HasPrefix(name, "user.") && len(name) > len("user.") && len(name) <= 255
}

// withXattrFd runs fn on the /proc path of n's inode if it may carry
// user.* xattrs.
func (n *node) withXattrFd(fn func(p string) syscall.Errno) syscall.Errno {
	return n.withFd(func(fd int, st *syscall.Stat_t) syscall.Errno {
		switch st.Mode & syscall.S_IFMT {
		case syscall.S_IFREG, syscall.S_IFDIR:
		default:
			return syscall.EPERM // what Linux answers for user.* on these
		}
		return fn(procFd(fd))
	})
}

func (n *node) Getxattr(ctx context.Context, attr string, dest []byte) (uint32, syscall.Errno) {
	if !userXattr(attr) {
		return 0, syscall.EOPNOTSUPP
	}
	var sz int
	errno := n.withXattrFd(func(p string) syscall.Errno {
		var err error
		sz, err = unix.Getxattr(p, attr, dest)
		return fs.ToErrno(err)
	})
	return uint32(sz), errno
}

func (n *node) Setxattr(ctx context.Context, attr string, data []byte, flags uint32) syscall.Errno {
	if !userXattr(attr) {
		return syscall.EOPNOTSUPP
	}
	if n.s.opts.ReadOnly {
		return syscall.EROFS
	}
	vp := n.volPath()
	defer n.s.touch(true, parentOf(vp), vp)()
	errno := n.withXattrFd(func(p string) syscall.Errno {
		return fs.ToErrno(unix.Setxattr(p, attr, data, int(flags)))
	})
	if errno == 0 {
		n.s.changedInode(n.volPath(), nil)
	}
	return errno
}

func (n *node) Removexattr(ctx context.Context, attr string) syscall.Errno {
	if !userXattr(attr) {
		return syscall.EOPNOTSUPP
	}
	if n.s.opts.ReadOnly {
		return syscall.EROFS
	}
	vp := n.volPath()
	defer n.s.touch(true, parentOf(vp), vp)()
	errno := n.withXattrFd(func(p string) syscall.Errno {
		return fs.ToErrno(unix.Removexattr(p, attr))
	})
	if errno == 0 {
		n.s.changedInode(n.volPath(), nil)
	}
	return errno
}

// Listxattr lists the user.* names only. dest empty asks for the size.
func (n *node) Listxattr(ctx context.Context, dest []byte) (uint32, syscall.Errno) {
	var names []byte
	errno := n.withFd(func(fd int, st *syscall.Stat_t) syscall.Errno {
		switch st.Mode & syscall.S_IFMT {
		case syscall.S_IFREG, syscall.S_IFDIR:
		default:
			return 0 // nothing listable
		}
		p := procFd(fd)
		for {
			sz, err := unix.Listxattr(p, nil)
			if err != nil {
				return fs.ToErrno(err)
			}
			buf := make([]byte, sz)
			k, err := unix.Listxattr(p, buf)
			if err == unix.ERANGE {
				continue // grew in between
			}
			if err != nil {
				return fs.ToErrno(err)
			}
			for _, name := range strings.Split(string(buf[:k]), "\x00") {
				if userXattr(name) {
					names = append(append(names, name...), 0)
				}
			}
			return 0
		}
	})
	if errno != 0 {
		return 0, errno
	}
	if len(dest) == 0 {
		return uint32(len(names)), 0
	}
	if len(names) > len(dest) {
		return uint32(len(names)), syscall.ERANGE
	}
	return uint32(copy(dest, names)), 0
}

// chownToCaller gives a new entry to the guest user who made it, as the
// guest's own ext4 would. The server runs as root on the host, so without
// this every file a guest creates would be root's.
func (s *Session) chownToCaller(ctx context.Context, dfd int, name string) error {
	if os.Geteuid() != 0 {
		return nil
	}
	caller, ok := fuse.FromContext(ctx)
	if !ok || (caller.Uid == 0 && caller.Gid == 0) {
		return nil
	}
	if name == "" {
		return unix.Fchown(dfd, int(caller.Uid), int(caller.Gid))
	}
	return unix.Fchownat(dfd, name, int(caller.Uid), int(caller.Gid), unix.AT_SYMLINK_NOFOLLOW)
}
