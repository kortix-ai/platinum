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
// A guest's own writes are in its pages (its kernel writes through them),
// but they change the stamp, so a file it just wrote would be read again
// from the host. While the guest holds the lease on the file's directory
// nobody else changes the file without ending that lease first
// (lease_linux.go): so if the lease an open finds is the one held when the
// guest's pages were last known to be the file's, every change since is
// the guest's own, and the pages stay. sole is that lease's id. It is read
// before the file is looked at, so the lease covers the look too. (A guest that
// changes the file and does not end the lease takes sole away: keepers_linux.go.)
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
	around  bool   // the guest's pages may lack its own changes: never sole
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
	h, keep, cacheable, _ = c.openedStore(st, mayKeep, false, under{})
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
// asked is the lease the guest holds on the object's directory (soleLease),
// read before the open.
func (c *cacheState) openedStore(st *syscall.Stat_t, mayKeep, mayStore bool, asked under) (h *cacheHold, keep, cacheable, store bool) {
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
	sole := asked.lease
	if !asked.holds() || c.around || st.Nlink != 1 {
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

// bypassed: the guest's pages may not be what it made of the object (usedBy,
// spoiled).
func (c *cacheState) bypassed() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.around
}

// spoiled: a write of the guest failed here, so its pages may hold bytes
// the object does not.
func (c *cacheState) spoiled() {
	c.mu.Lock()
	c.valid, c.around, c.sole = false, true, 0
	c.mu.Unlock()
}

func (c *cacheState) unkeep() {
	c.mu.Lock()
	c.sole = 0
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
// So the host drops the guest's pages before it answers a grant. The relay
// delivers that invalidation before the reply (nodefsrelay lockReply).
//
// They stay only if nobody but the guest can have changed the file since they
// were dropped the last time: if it has held one and the same lease on the
// directory (soleLease) from before that lock was asked for until now, and no
// guest changed the file past that lease (keepers_linux.go). Its own changes
// are in its pages.
//
// Nothing the file says about itself may keep them, not its size and times
// either. The volume client on this host shows its own unsaved bytes under its
// own clock, and lays them over another host's change without a trace of that
// in the times. And of another host's change it may for a moment show the times
// and not yet the bytes, until a lock is granted that was asked for after it.
type lockCache struct {
	mu   sync.Mutex
	sole uint64 // the lease the guest's pages are the file's under; 0 = none
}

// stay: the guest's pages may stay now that it holds a lock. now is the lease
// under which nobody else changes the file (file.sole).
func (l *lockCache) stay(now under) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return now.lease != 0 && now.lease == l.sole
}

// dropped: the pages from before that lock are gone. asked is the lease as the
// lock was asked for. One that came later does not count: the bytes the host
// had read before may be older than it. A lease's id never comes again, so
// whatever another grant notes meanwhile costs one drop too many at worst.
func (l *lockCache) dropped(asked, now under) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.sole = 0; now.lease == asked.lease && asked.holds() {
		l.sole = now.lease
	}
}

func (l *lockCache) unkeep() {
	l.mu.Lock()
	l.sole = 0
	l.mu.Unlock()
}
