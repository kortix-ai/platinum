package nodefs

import (
	"sync"
	"syscall"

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
// Changes made while a handle is open are what they were before this
// cache existed: the host's FUSE_NOTIFY_INVAL_INODE to the other guests
// (asynchronous), and the next open validates again.
type cacheState struct {
	mu    sync.Mutex
	stamp stamp
	valid bool
	open  map[stamp]int // handles of this guest open, by their open stamp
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
	now := stampOf(st)
	ok := settled(st)
	c.mu.Lock()
	defer c.mu.Unlock()
	keep = mayKeep && c.valid && c.stamp == now
	if !keep {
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
	return &cacheHold{c: c, at: now}, keep, c.valid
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
// So the host compares the object's stamp when the lock is granted with the
// stamp when this guest last unlocked it (its own writes under the lock are
// on the host by then: no writeback cache), and drops the guest's pages
// before the grant is answered when they differ. The relay delivers that
// invalidation before the reply (nodefsrelay lockReply).
type lockCache struct {
	mu    sync.Mutex
	stamp stamp
	valid bool
}

// unlocking records the object's stamp as this guest lets go of a lock.
func (l *lockCache) unlocking(fd int) {
	var st syscall.Stat_t
	if syscall.Fstat(fd, &st) != nil {
		return
	}
	l.mu.Lock()
	l.stamp, l.valid = stampOf(&st), settled(&st)
	l.mu.Unlock()
}

// granted says whether the guest's pages may be stale now that it holds a
// lock: the object changed since this guest last unlocked it.
func (l *lockCache) granted(fd int) bool {
	var st syscall.Stat_t
	if syscall.Fstat(fd, &st) != nil {
		return true
	}
	now := stampOf(&st)
	l.mu.Lock()
	defer l.mu.Unlock()
	stale := !l.valid || l.stamp != now
	l.stamp, l.valid = now, settled(&st)
	return stale
}
