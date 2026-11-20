package client2

// Advisory locks through metad (metad/locks.go), coherent across hosts:
// flock(2) (FUSE_LK_FLOCK), POSIX fcntl and OFD locks (the kernel sends both
// as owner-tagged range locks; they share one lock space, as on Linux).
// Owner on metad = (client id, epoch, kernel lock owner). Every lock carries
// a lease: the renewer extends it while this mount holds any, so the locks
// of a dead client vanish at expiry (lease TTL).
//
// Release on close: the kernel forwards only explicit lock/unlock requests;
// a close must drop the closing process's POSIX locks on the file (FLUSH
// carries its lock owner) and the last close of a file description its OFD
// and flock locks (RELEASE). go-fuse's node API drops those owners, so
// lockRaw wraps the raw filesystem (nodeids are our inode numbers:
// ExternalNodeID) to see them.

import (
	"context"
	"math"
	"sync"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

type lockTable struct {
	mu   sync.Mutex
	held map[lockKey]bool
	// owners used through each open file (nodeid, fh): released on RELEASE
	byFh map[[2]uint64]map[uint64]bool
}

type lockKey struct {
	ino   uint64
	owner uint64
	space string // "f" flock, "p" posix/ofd
}

func (c *Client) locksHeld() int {
	c.locks.mu.Lock()
	defer c.locks.mu.Unlock()
	return len(c.locks.held)
}

func (c *Client) noteLock(ino, owner uint64, space string, held bool) {
	c.locks.mu.Lock()
	if c.locks.held == nil {
		c.locks.held = map[lockKey]bool{}
	}
	k := lockKey{ino, owner, space}
	if held {
		c.locks.held[k] = true
	} else {
		delete(c.locks.held, k)
	}
	c.locks.mu.Unlock()
}

const (
	fRdlck = 0 // F_RDLCK (Linux)
	fWrlck = 1
	fUnlck = 2
)

func lockKind(flags uint32) (string, string) {
	if flags&fuse.FUSE_LK_FLOCK != 0 {
		return wire2.LockFlock, "f"
	}
	return wire2.LockPosix, "p"
}

func lockRange(lk *fuse.FileLock) (int64, int64) {
	start := int64(lk.Start)
	if lk.End >= math.MaxInt64 || lk.End == math.MaxUint64 {
		return start, 0 // to EOF
	}
	return start, int64(lk.End) - start + 1
}

// setlk takes (wait: blocking) or releases a lock. ctx cancel = interrupted.
func (c *Client) setlk(ctx context.Context, ino, owner uint64, lk *fuse.FileLock, flags uint32, wait bool) syscall.Errno {
	if errno := c.flushFor(ino); errno != 0 { // an inode created under our lease must exist in metad first
		return errno
	}
	kind, space := lockKind(flags)
	start, ln := lockRange(lk)
	if lk.Typ == fUnlck {
		// what was written under the lock is committed before the lock is
		// gone, so the next holder (on any mount) reads it (lockRelease,
		// lockBarrier). The lock goes even if that publish fails: a lock
		// left in metad would outlive its owner (the mount's lease is
		// renewed while it holds any lock), and every other holder would
		// wait for it forever. The caller still gets the publish's error.
		pubErr := c.lockRelease(ino)
		if pubErr != 0 {
			c.logf("unlock ino=%d: publish before the unlock: %v (unlocking anyway)", ino, pubErr)
		}
		errno := c.unlockRetry(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlock, Ino: ino}, LockKind: kind, LockStart: start, LockLen: ln, LockOwner: owner})
		if errno == 0 && start == 0 && ln == 0 {
			c.noteLock(ino, owner, space, false)
		}
		if errno == 0 {
			return pubErr
		}
		c.logf("unlock ino=%d owner=%d [%d,+%d): failed after %d tries: %v; the lock is still held", ino, owner, start, ln, unlockTries, errno)
		return errno
	}
	if lk.Typ == fRdlck && c.holdsLock(ino, owner, space) {
		// a write lock turned read lets readers on other mounts in: they
		// must read what was written under it
		if errno := c.lockRelease(ino); errno != 0 {
			return errno
		}
	}
	typ := wire2.LockRead
	if lk.Typ == fWrlck {
		typ = wire2.LockWrite
	}
	// metad holds a blocking request up to LockWaitMs; repeat until granted
	// or the caller is interrupted
	waitMs := int64(min(10*time.Second, c.cfg.ReqTimeout/2) / time.Millisecond)
	for {
		q := wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: ino}, LockKind: kind, LockType: typ,
			LockStart: start, LockLen: ln, LockOwner: owner, LockWait: wait, LockWaitMs: waitMs}
		r, errno := c.callLD(q, time.Now().Add(time.Duration(waitMs)*time.Millisecond+c.cfg.ReqTimeout))
		if errno == 0 {
			if r.Expires > 0 {
				if ttl := time.Duration(r.Expires - time.Now().UnixNano()); ttl > 0 {
					c.lockTTL.Store(int64(ttl))
				}
			}
			c.noteLock(ino, owner, space, true)
			c.lockBarrier(ino)
			return 0
		}
		if errno != syscall.EAGAIN || !wait {
			if errno == syscall.EAGAIN && r != nil {
				return syscall.EAGAIN
			}
			return errno
		}
		select {
		case <-ctx.Done():
			return syscall.EINTR
		default:
		}
	}
}

// The scope of a lock is the locked file and the other files of its
// directory open on this mount. What a lock guards is not always the file
// it is taken on: SQLite in WAL mode locks its -shm file and writes the
// -wal file and the database next to it, and a lock file guards what its
// directory holds. So a release publishes every file of the scope and a
// grant revalidates every one of them (NFS does both for the locked file
// alone).
func (c *Client) lockScope(ino uint64) []*fileData {
	dir := c.parentOf(ino)
	c.mu.Lock()
	var out, open []*fileData
	if fd := c.files[ino]; fd != nil {
		out = append(out, fd)
	}
	for fd := range c.openFiles {
		if fd.ino != ino {
			open = append(open, fd)
		}
	}
	c.mu.Unlock()
	if dir == 0 || len(open) == 0 {
		return out
	}
	c.dl.lmu.Lock()
	for _, fd := range open {
		if c.dl.parent[fd.ino] == dir {
			out = append(out, fd)
		}
	}
	c.dl.lmu.Unlock()
	return out
}

// lockRelease commits what this mount wrote under a lock before the lock
// goes (an unlock, a write lock turned read, the close that drops it): the
// files of the lock's scope are published, and the lease batch holding a
// publish made under a directory lease is committed. A publish under a
// lease is otherwise sent up to a batch interval later, after metad has
// handed the lock to another mount, which then reads the bytes as they
// were before and writes its change over them.
func (c *Client) lockRelease(ino uint64) syscall.Errno {
	var first syscall.Errno
	for _, fd := range c.lockScope(ino) {
		fd.mu.Lock()
		dirty := fd.isDirty() || fd.unk != nil
		fd.mu.Unlock()
		if !dirty {
			continue
		}
		if errno := fd.publish(); errno != 0 && first == 0 {
			first = errno
		}
	}
	if errno := c.flushFor(ino); errno != 0 && first == 0 {
		first = errno
	}
	return first
}

// lockBarrier makes a granted lock a cache barrier, as NFS revalidates a
// file when a lock is taken. The last holder committed what it wrote
// before it unlocked (lockRelease), but metad's event of that publish may
// still be on its way here, and until it is applied this mount serves the
// version it cached: a read-modify-write under the lock (an SQLite commit)
// then writes back over the other mount's change and drops it. So ask
// metad for every file of the lock's scope now, adopt a newer version, and
// drop the kernel's pages of a file unless they are of the version held
// (a read may have adopted it while the event's invalidation is still
// queued) before the lock is returned.
func (c *Client) lockBarrier(ino uint64) {
	for _, fd := range c.lockScope(ino) {
		in, errno := c.getattr(fd.ino, true) // observes it into fd
		if errno != 0 {
			continue
		}
		fd.mu.Lock()
		if !fd.have || fd.isDirty() {
			fd.mu.Unlock()
			continue // not read here yet, or ours is the newer version
		}
		if in.Ver > fd.ver {
			if err := fd.ensureCurrent(); err != nil {
				c.logf("lock ino=%d: adopt ver %d of ino %d: %v", ino, in.Ver, fd.ino, err)
			}
		}
		ver := fd.ver
		fd.mu.Unlock()
		// The kernel's attributes of the file may be older than its pages:
		// an open adopts a version and drops the pages, but keeps the
		// attributes it cached (up to the attr timeout), and a share
		// serving this mount to guests decides from them whether a
		// guest's pages are still good at this grant (nodefs lockCache).
		// So the kernel's caches are dropped at the first grant after the
		// version changed.
		if kn := c.knode(fd.ino); kn != nil && (kn.pageVer.Load() != ver || kn.lockVer.Load() != ver) {
			kn.NotifyContent(0, 0) // synchronous: no stale page outlives the grant
			kn.pageVer.Store(ver)
			kn.lockVer.Store(ver)
		}
	}
}

// holdsLock: owner holds a lock of this space on ino (some range).
func (c *Client) holdsLock(ino, owner uint64, space string) bool {
	c.locks.mu.Lock()
	defer c.locks.mu.Unlock()
	return c.locks.held[lockKey{ino, owner, space}]
}

func (c *Client) getlk(ino, owner uint64, lk *fuse.FileLock, flags uint32, out *fuse.FileLock) syscall.Errno {
	if errno := c.flushFor(ino); errno != 0 {
		return errno
	}
	kind, _ := lockKind(flags)
	start, ln := lockRange(lk)
	typ := wire2.LockRead
	if lk.Typ == fWrlck {
		typ = wire2.LockWrite
	}
	r, errno := c.callL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: ino}, LockKind: kind, LockType: typ,
		LockStart: start, LockLen: ln, LockOwner: owner, LockTest: true})
	if errno != 0 && errno != syscall.EAGAIN {
		return errno
	}
	*out = fuse.FileLock{Typ: fUnlck}
	if r != nil && r.Lock != nil {
		l := r.Lock
		out.Typ = fRdlck
		if l.Type == wire2.LockWrite {
			out.Typ = fWrlck
		}
		out.Start = uint64(l.Start)
		out.End = math.MaxInt64
		if l.Len > 0 {
			out.End = uint64(l.Start + l.Len - 1)
		}
		out.Pid = 0 // the holder may be on another host
	}
	return 0
}

// dropLocks releases owner's locks on ino (one lock space, or both).
func (c *Client) dropLocks(ino, owner uint64, spaces ...string) {
	released := false
	for _, sp := range spaces {
		if !c.holdsLock(ino, owner, sp) {
			continue
		}
		if !released {
			// a close drops its locks before its own publish runs (FLUSH
			// and RELEASE come first): commit what was written under them
			released = true
			if errno := c.lockRelease(ino); errno != 0 {
				c.logf("release ino=%d owner=%d: publish before the unlock: %v (unlocking anyway)", ino, owner, errno)
			}
		}
		kind := wire2.LockPosix
		if sp == "f" {
			kind = wire2.LockFlock
		}
		if errno := c.unlockRetry(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlock, Ino: ino}, LockKind: kind, LockOwner: owner}); errno != 0 {
			// still held in metad: keep it noted, so a later close or the
			// mount's end tries again
			c.logf("release ino=%d owner=%d: unlock failed: %v; the lock is still held", ino, owner, errno)
			continue
		}
		c.noteLock(ino, owner, sp, false)
	}
}

// unlockRetry sends an unlock until metad answers it: a failed unlock
// leaves a lock no one will release while this mount holds any other.
// Each try has its own request deadline; it gives up after unlockTries.
func (c *Client) unlockRetry(q wire2.ReqL) syscall.Errno {
	var errno syscall.Errno
	for try := 0; try < unlockTries; try++ {
		if _, errno = c.callL(q); errno == 0 || errno == syscall.ENOENT || errno == syscall.EINVAL {
			return errno
		}
		time.Sleep(time.Duration(try+1) * 100 * time.Millisecond)
	}
	return errno
}

const unlockTries = 5

func (h *handle) Getlk(ctx context.Context, owner uint64, lk *fuse.FileLock, flags uint32, out *fuse.FileLock) syscall.Errno {
	h.fd.c.revalOther(ctx, "getlk", h.fd.ino)
	defer track("getlk").done()
	return h.n.c.getlk(h.n.ino, owner, lk, flags, out)
}

func (h *handle) Setlk(ctx context.Context, owner uint64, lk *fuse.FileLock, flags uint32) syscall.Errno {
	h.fd.c.revalOther(ctx, "setlk", h.fd.ino)
	defer track("setlk").done()
	return h.n.c.setlk(ctx, h.n.ino, owner, lk, flags, false)
}

func (h *handle) Setlkw(ctx context.Context, owner uint64, lk *fuse.FileLock, flags uint32) syscall.Errno {
	h.fd.c.revalOther(ctx, "setlkw", h.fd.ino)
	defer track("setlkw").done()
	return h.n.c.setlk(ctx, h.n.ino, owner, lk, flags, true)
}

// lockRaw sees the lock owners that go-fuse's node API drops.
type lockRaw struct {
	fuse.RawFileSystem
	c *Client
}

func (r *lockRaw) note(in *fuse.LkIn) {
	t := &r.c.locks
	t.mu.Lock()
	if t.byFh == nil {
		t.byFh = map[[2]uint64]map[uint64]bool{}
	}
	k := [2]uint64{in.NodeId, in.Fh}
	if t.byFh[k] == nil {
		t.byFh[k] = map[uint64]bool{}
	}
	t.byFh[k][in.Owner] = true
	t.mu.Unlock()
}

func (r *lockRaw) SetLk(cancel <-chan struct{}, in *fuse.LkIn) fuse.Status {
	r.note(in)
	return r.RawFileSystem.SetLk(cancel, in)
}

func (r *lockRaw) SetLkw(cancel <-chan struct{}, in *fuse.LkIn) fuse.Status {
	r.note(in)
	return r.RawFileSystem.SetLkw(cancel, in)
}

// Flush (every close): the closing process's POSIX locks on the file go.
func (r *lockRaw) Flush(cancel <-chan struct{}, in *fuse.FlushIn) fuse.Status {
	if in.LockOwner != 0 {
		r.c.dropLocks(in.NodeId, in.LockOwner, "p")
	}
	return r.RawFileSystem.Flush(cancel, in)
}

// Release (last close of a file description): its flock and OFD locks go.
func (r *lockRaw) Release(cancel <-chan struct{}, in *fuse.ReleaseIn) {
	t := &r.c.locks
	t.mu.Lock()
	k := [2]uint64{in.NodeId, in.Fh}
	owners := t.byFh[k]
	delete(t.byFh, k)
	t.mu.Unlock()
	if in.ReleaseFlags&fuse.FUSE_RELEASE_FLOCK_UNLOCK != 0 {
		r.c.dropLocks(in.NodeId, in.LockOwner, "f")
	}
	for o := range owners {
		r.c.dropLocks(in.NodeId, o, "f", "p")
	}
	r.RawFileSystem.Release(cancel, in)
}
