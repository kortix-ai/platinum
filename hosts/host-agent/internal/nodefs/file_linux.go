package nodefs

import (
	"context"
	"os"
	"sync"
	"sync/atomic"
	"syscall"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	"golang.org/x/sys/unix"
)

// file is an open file of a guest. While its session is live it is one
// host fd: reads and writes are pread/pwrite on it (pwrite on an O_APPEND fd
// appends on the host), fcntl locks are OFD locks (owned by the host fd, so
// they conflict across guests and across opens, and go away when the fd
// closes) and flock is flock on the host fd, through go-fuse's LoopbackFile.
//
// When the session goes dormant (its guest stayed away past Config.Linger),
// the host fd is closed, which releases the guest's locks. The handle the
// guest kernel holds stays valid: its next use reopens the file by the
// node's current path, with the open flags it had (less O_TRUNC), and only
// if that path still names the same inode (number and birth time). If the
// file was deleted, or replaced by another file under its name, meanwhile,
// the handle answers ESTALE from then on: its data is gone (the host fd was
// what kept an unlinked inode alive) or belongs to another file. Locks are
// not taken again: a guest that held one must assume it lost it, as after
// an NFS server reboot without lock recovery.
type file struct {
	n     *node
	flags uint32     // the guest's open flags
	hold  *cacheHold // the handle's place in n.cache; nil for O_APPEND

	cur atomic.Pointer[hostFile] // nil while suspended

	// io is held shared by every op using the host fd and exclusively by a
	// Reroot moving the file (rehome), which must not close the fd under a
	// write it has not flushed yet.
	io       sync.RWMutex
	mu       sync.Mutex // reopen, suspend and release
	gone     bool       // a reopen failed: ESTALE for good
	released bool

	// pending is set while an invalidation for this file's writes is
	// queued, so a stream of WRITEs costs one notification per drain of the
	// peers' queues, not one per write.
	pending atomic.Bool

	closeOnce sync.Once
	closeErr  syscall.Errno

	// counted: the handle was opened for writing, and is counted in its
	// hub's writers of wkey until it closes (observe_linux.go).
	counted bool
	wkey    inoKey
}

// hostFile is one host fd. lf wraps f; both close together.
type hostFile struct {
	f  *os.File
	lf *fs.LoopbackFile
	// root is the session root the fd was opened through (never a newer
	// one: at worst an older, and a Reroot then moves it once more than it
	// had to); kept: a Reroot left it on its old mount (its file was not
	// found by path on the new one). Under file.mu.
	root *rootRef
	kept bool
	// onVolume: the fd is on a volume client's mount, not on a local file
	// system. Asked of the client the first time.
	onVolume func() bool
}

func newHostFile(fd int, root *rootRef) *hostFile {
	f := os.NewFile(uintptr(fd), "")
	h := &hostFile{f: f, lf: fs.NewLoopbackFileFromOS(f), root: root}
	h.onVolume = sync.OnceValue(func() bool {
		var st unix.Statfs_t
		return h.withHostFd(func(fd int) syscall.Errno { return fs.ToErrno(unix.Fstatfs(fd, &st)) }) == 0 && st.Type == unix.FUSE_SUPER_MAGIC
	})
	return h
}

func newFile(n *node, fd int, root *rootRef, flags uint32) *file {
	f := &file{n: n, flags: flags}
	if writable(flags) && n.s.hub != nil {
		f.wkey, f.counted = n.s.hub.obs.openedForWrite(fd)
	}
	f.cur.Store(newHostFile(fd, root))
	return f
}

var (
	_ fs.FileReader    = (*file)(nil)
	_ fs.FileWriter    = (*file)(nil)
	_ fs.FileReleaser  = (*file)(nil)
	_ fs.FileFlusher   = (*file)(nil)
	_ fs.FileFsyncer   = (*file)(nil)
	_ fs.FileGetlker   = (*file)(nil)
	_ fs.FileSetlker   = (*file)(nil)
	_ fs.FileSetlkwer  = (*file)(nil)
	_ fs.FileGetattrer = (*file)(nil)
	_ fs.FileSetattrer = (*file)(nil)
	_ fs.FileAllocater = (*file)(nil)
	_ fs.FileLseeker   = (*file)(nil)
	_ fs.FileIoctler   = (*file)(nil)
	_ fs.FileStatxer   = (*file)(nil)
)

// use returns the live host fd (host) and holds it until done: a Reroot
// does not move the file meanwhile.
func (f *file) use() (*hostFile, func(), syscall.Errno) {
	f.io.RLock()
	h, errno := f.host()
	return h, f.io.RUnlock, errno
}

// host returns the live host fd, reopening it by path after dormancy (or
// on the new mount after a Reroot).
func (f *file) host() (*hostFile, syscall.Errno) {
	if h := f.cur.Load(); h != nil {
		return h, 0
	}
	// The root first: it may wait for a Reroot (rerootGate), which takes
	// f.mu to open the file itself (reopenMoved).
	r := f.n.s.rootGet()
	defer r.put()
	f.mu.Lock()
	defer f.mu.Unlock()
	if h := f.cur.Load(); h != nil {
		return h, 0
	}
	if f.released {
		return nil, syscall.EBADF
	}
	if f.gone {
		return nil, syscall.ESTALE
	}
	return f.reopenAt(r)
}

// reopenAt opens f's file again by its path on the root r (f.mu held) and
// makes it f's host fd.
func (f *file) reopenAt(r *rootRef) (*hostFile, syscall.Errno) {
	var h *hostFile
	errno := f.n.withFdAt(r, true, func(fd int, st *syscall.Stat_t) syscall.Errno {
		if st.Mode&syscall.S_IFMT != syscall.S_IFREG {
			return syscall.ESTALE
		}
		hfd, err := unix.Open(procFd(fd), hostOpenFlags(f.flags)&^syscall.O_TRUNC, 0)
		if err != nil {
			return fs.ToErrno(err)
		}
		h = newHostFile(hfd, r)
		return 0
	})
	if errno == syscall.ESTALE {
		f.gone = true
	}
	if errno != 0 {
		f.n.s.opts.Logger.Printf("nodefs: session %x: reopen %q: %v", f.n.s.id, f.n.rel(), errno)
		return nil, errno
	}
	f.cur.Store(h)
	return h, 0
}

// suspend closes the host fd (releasing its locks); the next use reopens.
// An op running on the old fd keeps it open until it returns (os.File
// defers the close), so no op ever lands on a reused fd number.
func (f *file) suspend() {
	f.mu.Lock()
	h := f.cur.Swap(nil)
	f.mu.Unlock()
	if h != nil {
		h.lf.Release(context.Background())
	}
	f.gateLeave() // the guest's locks on the file are gone with the fd
}

// withHostFd runs fn on the raw host fd, holding it open meanwhile.
func (h *hostFile) withHostFd(fn func(fd int) syscall.Errno) syscall.Errno {
	sc, err := h.f.SyscallConn()
	if err != nil {
		return syscall.EBADF
	}
	errno := syscall.EBADF
	if err := sc.Control(func(fd uintptr) { errno = fn(int(fd)) }); err != nil {
		return syscall.EBADF
	}
	return errno
}

// shortReadRetries bounds how often a READ asks the host again when its
// pread ended before the host's size.
const shortReadRetries = 3

// Read preads into buf now, rather than handing go-fuse an fd number to
// read from later (LoopbackFile's ReadResultFd), which a concurrent
// suspend could close and the number be reused.
//
// A short read is answered only at what the host says is the end of the
// file: the guest kernel fills the rest of the pages it asked for with
// zeros and keeps them, and if it already knows a larger size (a GETATTR
// answered a moment before, while another host's writes were landing in
// the host file system) those zeros would be read as the file's bytes. So
// a short pread is checked against the host's size and read again
// (shortReadRetries) while the size says there is more.
func (f *file) Read(ctx context.Context, buf []byte, off int64) (fuse.ReadResult, syscall.Errno) {
	h, done, errno := f.use()
	defer done()
	if errno != 0 {
		return nil, errno
	}
	n := 0
	errno = h.withHostFd(func(fd int) syscall.Errno {
		for again := 0; n < len(buf); {
			k, err := unix.Pread(fd, buf[n:], off+int64(n))
			if err == unix.EINTR {
				continue
			}
			if err != nil {
				return fs.ToErrno(err)
			}
			n += k
			if n == len(buf) {
				break
			}
			var st unix.Stat_t
			if again >= shortReadRetries || unix.Fstat(fd, &st) != nil || st.Size <= off+int64(n) {
				break
			}
			again++
		}
		return 0
	})
	if errno != 0 {
		return nil, errno
	}
	return fuse.ReadResultData(buf[:n]), 0
}

func (f *file) Write(ctx context.Context, data []byte, off int64) (uint32, syscall.Errno) {
	if f.n.s.opts.ReadOnly {
		return 0, syscall.EROFS
	}
	defer f.n.s.touchKid(f.n)()
	h, done, errno := f.use()
	defer done()
	if errno != 0 {
		return 0, errno
	}
	w, errno := h.lf.Write(ctx, data, off)
	if errno != 0 || int(w) < len(data) {
		f.n.cache.spoiled()
	}
	if errno == 0 && w > 0 && f.pending.CompareAndSwap(false, true) {
		f.n.s.changedInode(f.n.volPath(), &f.pending)
	}
	return w, errno
}

func (f *file) Flush(ctx context.Context) syscall.Errno {
	h, done, errno := f.use()
	defer done()
	if errno != 0 {
		return errno
	}
	return h.lf.Flush(ctx)
}

func (f *file) Fsync(ctx context.Context, flags uint32) syscall.Errno {
	h, done, errno := f.use()
	defer done()
	if errno != 0 {
		return errno
	}
	return h.lf.Fsync(ctx, flags)
}

func (f *file) Getlk(ctx context.Context, owner uint64, lk *fuse.FileLock, flags uint32, out *fuse.FileLock) syscall.Errno {
	h, done, errno := f.use()
	defer done()
	if errno != 0 {
		return errno
	}
	return h.lf.Getlk(ctx, owner, lk, flags, out)
}

func (f *file) Setlk(ctx context.Context, owner uint64, lk *fuse.FileLock, flags uint32) syscall.Errno {
	return f.setlk(ctx, owner, lk, flags, false)
}

func (f *file) Setlkw(ctx context.Context, owner uint64, lk *fuse.FileLock, flags uint32) syscall.Errno {
	return f.setlk(ctx, owner, lk, flags, true)
}

// gate takes the -shm gate for this guest before a lock on an SQLite
// shared-memory file (shmgate_linux.go).
func (f *file) gate(ctx context.Context, lk *fuse.FileLock, wait bool) syscall.Errno {
	if lk.Typ == syscall.F_UNLCK || f.n.s.opts.ReadOnly || !f.n.isShm() {
		return 0
	}
	return f.gateEnter(ctx, wait)
}

// setlk takes or releases a lock on the host fd, and returns once the guest
// may have the answer. A grant is a cache barrier (lockCache): the guest's
// pages of a file another writer may have changed since they were read are
// gone by then.
func (f *file) setlk(ctx context.Context, owner uint64, lk *fuse.FileLock, flags uint32, wait bool) syscall.Errno {
	for {
		h, done, errno := f.use()
		if wait {
			// A blocking lock does not hold off a Reroot (it may wait for
			// ever): the fd stays open under it (os.File).
			done()
		}
		if errno == 0 {
			errno = f.gate(ctx, lk, wait)
		}
		a := f.n.lock.asking(f.lease())
		if errno == 0 && wait {
			errno = interruptible(ctx, func() syscall.Errno { return h.lf.Setlkw(ctx, owner, lk, flags) })
		} else if errno == 0 {
			errno = h.lf.Setlk(ctx, owner, lk, flags)
		}
		if !wait {
			done() // nor does the guest dropping its pages
		}
		if lk.Typ == syscall.F_UNLCK {
			return errno
		}
		if errno != 0 {
			// The relay would hold this answer, and every one behind it,
			// for the notifications sent before it: hold it here instead.
			f.n.s.notesIn(f.n.EmbeddedInode())
			return errno
		}
		if !f.fresh(h, a) {
			f.lose()
			return syscall.ESTALE
		}
		if f.cur.Load() == h {
			return 0
		}
		// The host fd closed meanwhile (dormancy, a Reroot), and the lock
		// went with it: once more, on the new one.
	}
}

// fresh returns once the guest has no page of f older than the lock just
// granted on h, which was asked for at a, or false if it does not say so.
func (f *file) fresh(h *hostFile, a lockAsk) bool {
	n := f.n
	if !n.gateDrop() {
		return false
	}
	return n.lock.granted(a, f.lease(), h,
		func() bool { return n.s.dropPages(n.EmbeddedInode()) })
}

// lease is the one the guest holds on f's directory (soleLease).
func (f *file) lease() uint64 { return f.n.s.soleLease(parentOf(f.n.volPath())) }

// lose gives f's locks back, for a guest that does not say it is ready for
// them. The handle answers ESTALE from then on: another writer may have the
// lock next, so what the guest did under those it held must not go on.
func (f *file) lose() {
	f.mu.Lock()
	f.gone = true
	f.mu.Unlock()
	f.suspend()
}

func (f *file) Getattr(ctx context.Context, out *fuse.AttrOut) syscall.Errno {
	h, done, errno := f.use()
	defer done()
	if errno != 0 {
		return errno
	}
	errno = h.lf.Getattr(ctx, out)
	if errno == 0 {
		out.SetTimeout(f.n.s.attrTimeout(out.Mode))
	}
	return errno
}

func (f *file) Statx(ctx context.Context, flags uint32, mask uint32, out *fuse.StatxOut) syscall.Errno {
	h, done, errno := f.use()
	defer done()
	if errno != 0 {
		return errno
	}
	return h.lf.Statx(ctx, flags, mask, out)
}

func (f *file) Lseek(ctx context.Context, off uint64, whence uint32) (uint64, syscall.Errno) {
	h, done, errno := f.use()
	defer done()
	if errno != 0 {
		return 0, errno
	}
	return h.lf.Lseek(ctx, off, whence)
}

func (f *file) Setattr(ctx context.Context, in *fuse.SetAttrIn, out *fuse.AttrOut) syscall.Errno {
	if f.n.s.opts.ReadOnly {
		return syscall.EROFS
	}
	h, done, errno := f.use()
	defer done()
	if errno != 0 {
		return errno
	}
	errno = h.lf.Setattr(ctx, in, out)
	if errno == 0 {
		out.SetTimeout(f.n.s.attrTimeout(out.Mode))
		f.n.s.changedInode(f.n.volPath(), nil)
	}
	return errno
}

func (f *file) Allocate(ctx context.Context, off uint64, size uint64, mode uint32) syscall.Errno {
	if f.n.s.opts.ReadOnly {
		return syscall.EROFS
	}
	defer f.n.s.touchKid(f.n)()
	h, done, errno := f.use()
	defer done()
	if errno != 0 {
		return errno
	}
	errno = h.lf.Allocate(ctx, off, size, mode)
	if errno == 0 {
		f.n.s.changedInode(f.n.volPath(), nil)
	}
	return errno
}

// Ioctl is refused: the guest would be issuing ioctls on a host fd as root
// (chattr +i, FICLONE onto other files, ...).
func (f *file) Ioctl(ctx context.Context, cmd uint32, arg uint64, input []byte, output []byte) (int32, syscall.Errno) {
	return 0, syscall.ENOTTY
}

func (f *file) Release(ctx context.Context) syscall.Errno {
	f.n.s.removeFile(f)
	return f.close()
}

// close closes the host fd once, whether the guest released it or the
// session tore down underneath it.
func (f *file) close() syscall.Errno {
	f.closeOnce.Do(func() {
		defer f.noteClosed()
		f.hold.release()
		f.mu.Lock()
		f.released = true
		h := f.cur.Swap(nil)
		f.mu.Unlock()
		if h != nil {
			f.closeErr = h.lf.Release(context.Background())
		}
		f.gateLeave() // after the fd: its locks go first
	})
	return f.closeErr
}
