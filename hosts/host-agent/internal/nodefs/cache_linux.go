package nodefs

import (
	"sync"
	"sync/atomic"
	"syscall"

	"github.com/hanwen/go-fuse/v2/fs"
	"golang.org/x/sys/unix"
)

// What a guest caches of a file (its pages) or a directory (its listing,
// FOPEN_CACHE_DIR) is validated by the host on every open, the round trip
// the guest makes anyway: close-to-open, as when nothing was cached, but
// without reading the bytes or the entries again when they did not change.
//
// The host compares the object's stamp (size, mtime, ctime) at this open
// with the stamp recorded when the guest's cache was last dropped and
// refilled. Equal stamps mean nothing changed in between, so the reply
// keeps the guest's cache (FOPEN_KEEP_CACHE). Otherwise the reply drops it,
// and the current stamp is recorded for the refill that follows.
//
// A stamp is trusted only if two things hold when it is recorded:
//
//   - it is settled: the host's coarse clock (the one ext4 timestamps
//     come from) has moved past its ctime. Every later change then gets a
//     later ctime. Two changes inside one clock tick can leave ctime and
//     mtime unchanged, and an unsettled stamp would hide the second.
//   - no other handle of this guest on the object is open under a different
//     stamp. Such a handle may still be filling the guest's cache with older
//     bytes after this open dropped it (a READ answered before a change
//     and delivered after this reply). The stamp stays untrusted until
//     an open finds no such handle.
//
// A guest's own writes are in its pages (its kernel writes through them),
// but they change the stamp, so a file it just wrote would be read again
// from the host. While the guest holds the lease on the file's directory
// nobody else changes the file without ending that lease first
// (lease_linux.go): so if the lease an open finds is the one held when the
// guest's pages were last known to be the file's, every change since is
// the guest's own, and the pages stay. sole is that lease's id. It is read
// before the file is looked at, so the lease covers the look too.
//
// Changes made while a handle is open are what they were before this
// cache existed: the host's FUSE_NOTIFY_INVAL_INODE to the other guests
// (asynchronous), and the next open validates again.
type cacheState struct {
	mu    sync.Mutex
	stamp stamp
	valid bool
	open  map[stamp]int // handles of this guest open, by their open stamp
	// used: a handle of this guest was opened on the object, so its pages
	// may be in the guest's cache. storing is closed once the store an open
	// is sending ahead of its reply is on the wire (store_linux.go).
	used    bool
	storing chan struct{}
	sole    uint64 // the lease the guest's pages have been current under; 0 = none
	around  bool   // a handle wrote past the guest's pages (O_APPEND): never sole
}

type stamp struct {
	size         int64
	mtime, ctime syscall.Timespec
}

func stampOf(st *syscall.Stat_t) stamp {
	return stamp{size: st.Size, mtime: st.Mtim, ctime: st.Ctim}
}

// settled says no change to the object can still be stamped with its
// current ctime: the coarse clock has moved past it.
func settled(st *syscall.Stat_t) bool {
	var now unix.Timespec
	if unix.ClockGettime(unix.CLOCK_REALTIME_COARSE, &now) != nil {
		return false
	}
	return now.Sec > st.Ctim.Sec || (now.Sec == st.Ctim.Sec && now.Nsec > st.Ctim.Nsec)
}

// cacheHold is one open handle's place in its node's cacheState.
type cacheHold struct {
	c    *cacheState
	at   stamp
	once sync.Once
}

// opened registers a handle opened with the object in state st. keep says
// the guest's cache may be kept (only asked for if mayKeep); cacheable
// says the guest may fill its cache from this handle and have it trusted
// by a later open. The handle releases its hold when it closes.
func (c *cacheState) opened(st *syscall.Stat_t, mayKeep bool) (h *cacheHold, keep, cacheable bool) {
	h, keep, cacheable, _ = c.openedStore(st, mayKeep, false, 0)
	return h, keep, cacheable
}

// openedStore is opened for an open that may store the file's bytes in
// the guest's cache ahead of its reply (store_linux.go). store says it
// should: the guest never had a handle on the object (so it caches none
// of its pages) and none is open. The caller then closes the returned
// hold's storing channel (storeDone) once the store is sent or given up.
// Any open of the object meanwhile waits for that before it replies, so
// the guest has no handle to read or write through, and no page locked,
// until the store is in its kernel.
//
// sole is the lease the guest holds on the object's directory (soleLease),
// read before the open.
func (c *cacheState) openedStore(st *syscall.Stat_t, mayKeep, mayStore bool, sole uint64) (h *cacheHold, keep, cacheable, store bool) {
	now := stampOf(st)
	ok := settled(st)
	c.mu.Lock()
	for c.storing != nil {
		ch := c.storing
		c.mu.Unlock()
		<-ch
		c.mu.Lock()
	}
	defer c.mu.Unlock()
	store = mayStore && !c.used && len(c.open) == 0
	c.used = true
	if store {
		c.storing = make(chan struct{})
	}
	if c.around || st.Nlink != 1 {
		sole = 0 // another name is under another directory's lease
	}
	same := mayKeep && c.valid && c.stamp == now
	own := mayKeep && sole != 0 && c.sole == sole
	keep = same || own
	if sole != c.sole && (sole == 0 || len(c.open) == 0) {
		c.sole = sole // the pages are the file's now: kept as such, or dropped
	} else if sole != c.sole {
		c.sole = 0 // an older handle may still bring bytes from before
	}
	if !same {
		c.stamp = now
		c.valid = ok
		for at, n := range c.open {
			if n > 0 && at != now {
				c.valid = false
			}
		}
	}
	if c.open == nil {
		c.open = make(map[stamp]int)
	}
	c.open[now]++
	return &cacheHold{c: c, at: now}, keep, c.valid, store
}

// usedBy notes a handle that bypasses the guest's page cache (O_APPEND,
// which openedStore does not count) once a store being sent is out: none
// is sent from then on.
func (c *cacheState) usedBy() {
	c.mu.Lock()
	for c.storing != nil {
		ch := c.storing
		c.mu.Unlock()
		<-ch
		c.mu.Lock()
	}
	c.used = true
	c.around, c.sole = true, 0
	c.mu.Unlock()
}

// spoiled: a write of the guest failed here, so its pages may hold bytes
// the object does not.
func (c *cacheState) spoiled() {
	c.mu.Lock()
	c.valid, c.sole = false, 0
	c.mu.Unlock()
}

// storeDone ends the store an openedStore asked for. stale says the bytes
// sent may not be the object's at the stamp recorded: the stamp is no
// longer trusted, so the next open drops what the guest caches.
func (h *cacheHold) storeDone(stale bool) {
	h.c.mu.Lock()
	if stale {
		h.c.valid, h.c.sole = false, 0
	}
	if h.c.storing != nil {
		close(h.c.storing)
		h.c.storing = nil
	}
	h.c.mu.Unlock()
}

func (h *cacheHold) release() {
	if h == nil {
		return
	}
	h.once.Do(func() {
		h.c.mu.Lock()
		defer h.c.mu.Unlock()
		if h.c.open[h.at]--; h.c.open[h.at] <= 0 {
			delete(h.c.open, h.at)
		}
	})
}

// A granted lock is a cache barrier too, as on NFS. A program that keeps a
// file open and coordinates through locks (SQLite: read a page, change it,
// write it back, under one lock) never reopens it, so the open-time check
// above never runs, and the FUSE_NOTIFY_INVAL_INODE of another writer's
// change may come late or, for a change made on another host, not at all.
// So the host drops the guest's pages before it answers a grant, unless they
// are known to be the file's, and holds the answer until the guest's kernel
// has done so (confirm_linux.go). They are known to be if
//
//   - nobody but the guest can have changed the file since: it holds the same
//     lease on the directory as at the last grant (soleLease). Its own changes
//     are in its pages;
//   - or nobody at all has: the file's stamp is still the one they are of.
//
// Neither says so at the grant that first finds it. The volume client on this
// host learns of another host's change in steps: for a moment it may answer
// the new times and still the old bytes. But a lock is only granted once it has
// every change made before the lock was asked for (client2 lockBarrier). So
// pages dropped at a grant are of a stamp, or the file's under a lease, if that
// was found before this lock was asked for (lockAsk) and still is.
//
// A local file system's lock is no such barrier, and a write there sets the
// file's times before its bytes are in: its stamps count for nothing here.
//
// Nor would a stamp taken when the guest unlocks do, though it would keep the
// pages over the guest's own changes without a lease: another writer that
// holds a lock on another part of the file may have changed it meanwhile, and
// then that change is in the stamp and not in the guest's pages.
type lockCache struct {
	mu    sync.Mutex
	stamp stamp         // the file's at the last grant that looked
	nth   atomic.Uint64 // counts the stamps found
	kept  bool          // the guest's pages are of stamp
	sole  uint64        // they are the file's under this lease; 0 = none
}

// lockAsk is what is known of a file as a lock on it is asked for.
type lockAsk struct {
	sole uint64 // the lease held on its directory
	nth  uint64 // the last stamp found (lockCache.nth)
}

func (l *lockCache) asking(sole uint64) lockAsk { return lockAsk{sole, l.nth.Load()} }

// granted calls drop if the guest's pages may be stale now that it holds the
// lock asked for at a. sole is the lease held now, read before the file is
// looked at. A second grant waits here meanwhile: it finds the new stamp only
// once the pages from before it are gone. It returns what drop did: false if
// the guest did not say that they are.
func (l *lockCache) granted(a lockAsk, sole uint64, f lockedFile, drop func() bool) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if sole != a.sole {
		sole = 0
	}
	if sole != 0 && sole == l.sole {
		if st, errno := f.stat(); errno == 0 && st.Nlink == 1 {
			return true
		}
	}
	st, errno := f.statNow()
	if errno != 0 || st.Nlink != 1 {
		sole = 0 // another name is under another directory's lease
	}
	now := stampOf(&st)
	same := errno == 0 && l.stamp == now && f.isVolume()
	if !same || !l.kept {
		if !drop() {
			l.kept, l.sole = false, 0
			return false
		}
		l.kept = same && a.nth == l.nth.Load()
	}
	if !same {
		l.stamp = now
		l.nth.Add(1)
	}
	l.sole = sole
	return true
}

// lockedFile is the host's file, as lockCache looks at it.
type lockedFile interface {
	stat() (syscall.Stat_t, syscall.Errno)
	statNow() (syscall.Stat_t, syscall.Errno)
	isVolume() bool // it is on a volume client's mount
}

func (h *hostFile) isVolume() bool { return h.onVolume() }

func (h *hostFile) stat() (st syscall.Stat_t, errno syscall.Errno) {
	errno = h.withHostFd(func(fd int) syscall.Errno { return fs.ToErrno(syscall.Fstat(fd, &st)) })
	return st, errno
}

// statNow is fstat, but never from the host kernel's cache: on a shared volume
// that kernel may still hold the attributes from before another host's change.
func (h *hostFile) statNow() (st syscall.Stat_t, errno syscall.Errno) {
	errno = h.withHostFd(func(fd int) syscall.Errno {
		var x unix.Statx_t
		err := unix.Statx(fd, "", unix.AT_EMPTY_PATH|unix.AT_STATX_FORCE_SYNC, unix.STATX_BASIC_STATS, &x)
		st = syscall.Stat_t{
			Size: int64(x.Size), Nlink: uint64(x.Nlink),
			Mtim: syscall.Timespec{Sec: x.Mtime.Sec, Nsec: int64(x.Mtime.Nsec)},
			Ctim: syscall.Timespec{Sec: x.Ctime.Sec, Nsec: int64(x.Ctime.Nsec)},
		}
		return fs.ToErrno(err)
	})
	return st, errno
}
