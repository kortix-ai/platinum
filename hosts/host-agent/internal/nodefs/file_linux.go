package nodefs

import (
	"context"
	"encoding/binary"
	"os"
	"slices"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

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
// what kept an unlinked inode alive) or belongs to another file. If the guest
// had a lock on it, the next use waits until that is taken again, and answers
// EIO from then on if somebody changed the file meanwhile (regain_linux.go).
type file struct {
	n     *node
	id    fileID     // the file it is on: n's, but for an open of a replaced one
	flags uint32     // the guest's open flags
	hold  *cacheHold // the handle's place in n.cache; nil for O_APPEND

	cur atomic.Pointer[hostFile] // nil while suspended

	// io is held shared by every op using the host fd and exclusively by a
	// Reroot moving the file (rehome), which must not close the fd under a
	// write it has not flushed yet.
	io sync.RWMutex
	mu sync.Mutex // reopen and release
	// Set under mu and the session's lockMu, read under either.
	gone     bool // a reopen failed: ESTALE for good
	released bool
	// Under the session's lockMu: the set f waits in for its locks, and what it
	// answers for good if they are lost (regain_linux.go).
	away *awaySet
	lost syscall.Errno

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
	// locks are the ones the guest has on it. Under the session's lockMu.
	locks heldLocks
}

func newHostFile(fd int, root *rootRef) *hostFile {
	f := os.NewFile(uintptr(fd), "")
	return &hostFile{f: f, lf: fs.NewLoopbackFileFromOS(f), root: root}
}

func newFile(n *node, fd int, root *rootRef, flags uint32) *file {
	f := &file{n: n, id: n.id(), flags: flags}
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
	for {
		f.io.RLock()
		h, away, errno := f.host()
		if away == nil {
			return h, f.io.RUnlock, errno
		}
		f.io.RUnlock()
		if !away.wait() {
			return nil, func() {}, syscall.EIO
		}
	}
}

// host returns the live host fd, reopening it by path after dormancy (or
// on the new mount after a Reroot), or the set to wait for first.
func (f *file) host() (*hostFile, *awaySet, syscall.Errno) {
	if h := f.cur.Load(); h != nil {
		return h, nil, 0
	}
	if away, errno := f.isAway(); away != nil || errno != 0 {
		return nil, away, errno
	}
	// The root first: it may wait for a Reroot (rerootGate), which takes
	// f.mu to open the file itself (reopenMoved).
	r := f.n.s.rootGet()
	defer r.put()
	f.mu.Lock()
	defer f.mu.Unlock()
	if h := f.cur.Load(); h != nil {
		return h, nil, 0
	}
	if away, errno := f.isAway(); away != nil || errno != 0 {
		return nil, away, errno
	}
	if f.released {
		return nil, nil, syscall.EBADF
	}
	if f.gone {
		return nil, nil, syscall.ESTALE
	}
	h, errno := f.reopenAt(r)
	return h, nil, errno
}

// reopenAt opens f's file again by its path on the root r (f.mu held) and
// makes it f's host fd.
func (f *file) reopenAt(r *rootRef) (*hostFile, syscall.Errno) {
	h, errno := f.openAt(r)
	if errno == syscall.ESTALE {
		f.n.s.lockMu.Lock()
		f.gone = true
		f.n.s.lockMu.Unlock()
	}
	if errno != 0 {
		f.n.s.opts.Logger.Printf("nodefs: session %x: reopen %q: %v", f.n.s.id, f.n.rel(), errno)
		return nil, errno
	}
	f.cur.Store(h)
	return h, 0
}

// openAt opens f's file by its path on the root r once more.
func (f *file) openAt(r *rootRef) (h *hostFile, errno syscall.Errno) {
	errno = f.n.withFdAt(r, true, func(fd int, st *syscall.Stat_t) syscall.Errno {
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
	return h, errno
}

// lockGrant is the lock a reply says the guest has: it is one of host fd h of
// f, and gone once f has another (dormancy, a Reroot), unless it was taken again
// on that (regain).
type lockGrant struct {
	f       *file       // nil: nothing is granted yet
	h       *hostFile   // under the session's lockMu, as void
	unique  uint64      // of the request
	void    bool        // the reply says ENOLCK
	arrived atomic.Bool // the guest has the reply
}

// check makes msg, which says that g is granted, say ENOLCK if g is gone. The
// guest may get msg long after it was made, on its next connection.
func (g *lockGrant) check(msg []byte) {
	if g == nil {
		return
	}
	s := g.f.n.s
	s.lockMu.Lock()
	defer s.lockMu.Unlock()
	if g.f.cur.Load() != g.h {
		g.void = true
		errno := int32(syscall.ENOLCK)
		binary.LittleEndian.PutUint32(msg[4:], uint32(-errno))
	}
}

// lockAnswer is where the SETLK or SETLKW under ctx keeps what it grants.
func (f *file) lockAnswer(ctx context.Context) *lockGrant {
	if fc, ok := ctx.(*fuse.Context); ok {
		if g, ok := f.n.s.locking.Load(fc.Cancel); ok {
			return g.(*lockGrant)
		}
	}
	g := new(lockGrant)
	g.arrived.Store(true)
	return g
}

// noteGrant: the request under ctx took l on h. false: h is not f's host fd any
// more, and l went with it.
func (f *file) noteGrant(ctx context.Context, h *hostFile, l heldLock) bool {
	g := f.lockAnswer(ctx)
	s := f.n.s
	s.lockMu.Lock()
	defer s.lockMu.Unlock()
	if f.cur.Load() != h {
		return false
	}
	g.f, g.h, l.answer = f, h, g
	h.locks = h.locks.and(l)
	return true
}

// noteUnlock: l, on h, ended locks. false: h is not f's host fd any more, and
// they are to be taken again.
func (f *file) noteUnlock(h *hostFile, l heldLock) bool {
	s := f.n.s
	s.lockMu.Lock()
	defer s.lockMu.Unlock()
	if f.cur.Load() == h {
		h.locks = h.locks.and(l)
		return true
	}
	return f.away == nil
}

// parks: the request under ctx waits for the guest from here on, if for anything.
func (f *file) parks(ctx context.Context) { f.n.s.ch.park(f.lockAnswer(ctx).unique) }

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
	f.n.s.changedFile(f.id)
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
func (f *file) gate(ctx context.Context, h *hostFile, lk *fuse.FileLock, wait bool) syscall.Errno {
	if lk.Typ == syscall.F_UNLCK || f.n.s.opts.ReadOnly || !f.n.isShm() {
		return 0
	}
	return f.gateEnter(ctx, h, wait)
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
			errno = f.gate(ctx, h, lk, wait)
		}
		var asked under
		if errno == 0 && lk.Typ != syscall.F_UNLCK {
			asked = f.sole(h)
		}
		if errno == 0 && wait {
			errno = h.lf.Setlkw(ctx, owner, lk, flags)
		} else if errno == 0 {
			errno = h.lf.Setlk(ctx, owner, lk, flags)
		}
		if !wait {
			done()
		}
		if lk.Typ == syscall.F_UNLCK {
			if h == nil || f.noteUnlock(h, heldLockOf(lk, flags)) {
				return errno
			}
			continue
		}
		f.parks(ctx)
		// EBADF: the host fd closed before the lock was asked for on it.
		closed := errno == syscall.EBADF && h != nil && f.cur.Load() != h
		if errno != 0 && !closed {
			// The relay would hold this answer, and every one behind it, for
			// the notifications sent before it: hold it here instead.
			f.n.s.settled(f.n.s.note(), time.Now().Add(lateNotes))
			return errno
		}
		fresh := !closed && f.fresh(h, asked, time.Now().Add(dropLimit))
		if !fresh && f.cur.Load() == h {
			f.lose()
			return syscall.ESTALE
		}
		if fresh && f.noteGrant(ctx, h, heldLockOf(lk, flags)) {
			return 0
		}
		// The host fd closed meanwhile (dormancy, a Reroot), and the lock
		// goes with it: once more, on the new one, but not for a guest that
		// is away.
		if !f.n.s.back(time.Now().Add(f.n.s.hub.cfg.DormantTTL)) {
			return syscall.ENOLCK
		}
	}
}

// lateNotes is how long the answer to a refused lock waits for them.
const lateNotes = 500 * time.Millisecond

// fresh returns once the guest has no page of f older than the lock just
// granted on h, or false if it does not say so until by, or h is closed. asked
// is the lease as that lock was asked for (sole).
func (f *file) fresh(h *hostFile, asked under, by time.Time) bool {
	n := f.n
	if f.cur.Load() != h || !n.gateDrop(by) {
		return false
	}
	now := f.sole(h)
	if n.lock.stay(now) {
		return true
	}
	if !n.s.dropPages(by, n.EmbeddedInode()) {
		return false
	}
	n.lock.dropped(asked, now)
	return true
}

// lose gives f's locks back, for a guest that does not say it is ready for
// them. The handle answers ESTALE from then on, and EIO the others that a lock on
// it was for: another writer may have the lock next, so what the guest did under
// those it held must not go on. If the guest is there and only silent, its
// connection is cut.
func (f *file) lose() {
	s, name := f.n.s, f.covers()
	files, _ := s.openHandles()
	files = slices.DeleteFunc(files, func(o *file) bool { return o == f || o.covers() != name })
	f.mu.Lock()
	s.lockMu.Lock()
	f.gone = true
	var old []*hostFile
	take := func(f *file, h *hostFile) {
		if h != nil && f.cur.CompareAndSwap(h, nil) {
			old = append(old, h)
		}
	}
	h := f.cur.Load()
	take(f, h)
	for _, o := range files {
		if g := o.cur.Load(); h != nil && len(h.locks) > 0 && g != nil && o.covered(g.locks) {
			o.lost = syscall.EIO
			take(o, g)
		}
	}
	s.lockMu.Unlock()
	f.mu.Unlock()
	for _, h := range old {
		h.lf.Release(context.Background())
	}
	for _, o := range append(files, f) {
		o.gateLeave()
	}
	s.Disconnect()
}

// sole is the lease under which nobody but the guest changes f, and the guest
// only through its pages. It is the one on f's directory, if f has no name in
// another.
func (f *file) sole(h *hostFile) under {
	u := f.n.under(f.n.s.soleLease(parentOf(f.n.volPath())))
	if u.lease == 0 || f.id != f.n.id() || f.n.cache.bypassed() {
		return under{}
	}
	var st syscall.Stat_t
	if h.withHostFd(func(fd int) syscall.Errno { return fs.ToErrno(syscall.Fstat(fd, &st)) }) != 0 || st.Nlink != 1 {
		return under{}
	}
	return u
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
	f.n.s.changedFile(f.id)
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
	f.n.s.changedFile(f.id)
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
		f.n.s.lockMu.Lock()
		f.released = true
		h := f.cur.Swap(nil)
		f.n.s.lockMu.Unlock()
		f.mu.Unlock()
		if h != nil {
			f.closeErr = h.lf.Release(context.Background())
		}
		f.gateLeave() // after the fd: its locks go first
	})
	return f.closeErr
}
