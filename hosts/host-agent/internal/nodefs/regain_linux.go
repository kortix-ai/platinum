package nodefs

import (
	"context"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	"golang.org/x/sys/unix"
)

// A program that has a lock goes on as if nobody else changed the file. The
// host lets go of a guest's locks twice without the program's knowledge: when
// the guest was away for Config.Linger (a paused sandbox must not hold up all
// the others), and when a Reroot closes its files on the old mount. Whoever has
// the lock next changes the file, and the program would write over that.
//
// So the host takes the locks back before any op of the guest on such a file
// goes on (regain), and then looks at the files: if each is what it was when
// its lock was let go, it is as if the program had held the lock all the time.
// Otherwise, or if somebody has the lock now, every handle that the lock was for
// answers EIO from then on. The program has to open the file again.
//
// A lock is for its file, through every handle that can write it, and for the
// other files of an SQLite database (covers). What a lock on one file is to
// protect in another one is not known here: such a file is written as before if
// the next holder of the lock left the locked file as it was.

// regainLimit is how long a lock that somebody else has is asked for again, and
// a file that does not open is.
const regainLimit = time.Second

// heldLock is a lock a guest has on a host fd: a flock, or an fcntl lock on
// start to end.
type heldLock struct {
	flock      bool
	typ        uint32
	start, end uint64
	// answer says that the lock is granted, and has not reached the guest yet.
	answer *lockGrant
}

func heldLockOf(lk *fuse.FileLock, flags uint32) heldLock {
	if flags&fuse.FUSE_LK_FLOCK != 0 {
		return heldLock{flock: true, typ: lk.Typ, end: maxLockEnd}
	}
	return heldLock{typ: lk.Typ, start: lk.Start, end: lk.End}
}

const maxLockEnd = 1<<63 - 1

func (l heldLock) set(h *hostFile) syscall.Errno {
	lk, flags := fuse.FileLock{Typ: l.typ, Start: l.start, End: l.end}, uint32(0)
	if l.flock {
		flags = fuse.FUSE_LK_FLOCK
	}
	return h.lf.Setlk(context.Background(), 0, &lk, flags)
}

// heldLocks are the locks on one host fd in the order they were taken. A later
// one goes over an earlier one, but that is dropped only once the guest has the
// answer: without it the program still has the earlier one.
type heldLocks []heldLock

// and is ls and then l, which may also be the end of locks.
func (ls heldLocks) and(l heldLock) heldLocks { return append(ls[:len(ls):len(ls)], l).now() }

// now is ls after what became of the answers.
func (ls heldLocks) now() heldLocks {
	var out heldLocks
	for _, l := range ls {
		if l.answer != nil && l.answer.void {
			continue
		}
		if l.answer == nil || l.answer.arrived.Load() {
			l.answer = nil
			out = out.without(l)
			if l.typ == syscall.F_UNLCK {
				continue
			}
			if n := len(out) - 1; n >= 0 && out[n].joins(l) {
				out[n].end = l.end
				continue
			}
		}
		out = append(out, l)
	}
	return out
}

// joins: o and l are one lock on two ranges, l's right after o's.
func (o heldLock) joins(l heldLock) bool {
	return o.answer == nil && !o.flock && !l.flock && o.typ == l.typ && l.start > 0 && o.end == l.start-1
}

// without is ls less the range of l.
func (ls heldLocks) without(l heldLock) heldLocks {
	out := make(heldLocks, 0, len(ls)+1)
	for _, o := range ls {
		if o.flock != l.flock || o.end < l.start || o.start > l.end {
			out = append(out, o)
			continue
		}
		if o.start < l.start {
			before := o
			before.end = l.start - 1
			out = append(out, before)
		}
		if o.end > l.end {
			after := o
			after.start = l.end + 1
			out = append(out, after)
		}
	}
	return out
}

// letGo gives back what h has of ls. Closing h does it too, but only once no
// request waits for another lock on it.
func (ls heldLocks) letGo(h *hostFile) {
	for _, flock := range []bool{false, true} {
		for _, l := range ls {
			if l.flock == flock {
				heldLock{flock: flock, typ: syscall.F_UNLCK, end: maxLockEnd}.set(h)
				break
			}
		}
	}
}

// awaySet are files whose host fds were closed under the guest and that go on,
// or fail, together: those that one lock is for, or all that no lock is for.
type awaySet struct {
	s      *Session
	files  []*awayFile
	locked bool          // a lock is for them
	free   chan struct{} // closed once the old host fds are
	done   chan struct{} // closed once it is decided: ops look again
	over   bool          // done is closed; under s.lockMu
	bad    syscall.Errno // why it is not known what they were like; before free is closed
	mu     sync.Mutex    // one regain at a time
}

type awayFile struct {
	f     *file
	h     *hostFile // the one it had
	locks heldLocks // on h
	was   stamp     // the file as they were let go
	turn  bool      // the guest had the turn on this -shm file, and no older pages (shmGate)
}

// covers names what a lock on f is for: files with one name belong together.
func (f *file) covers() string {
	p := f.n.rel()
	for _, s := range []string{"-shm", "-wal", "-journal"} {
		if db, ok := strings.CutSuffix(p, s); ok {
			return db
		}
	}
	return p
}

// covered: a lock on a file of f's name is for f too, as it is open here.
// f.n.s.lockMu is held.
func (f *file) covered(locks heldLocks) bool { return len(locks) > 0 || writable(f.flags) }

// takeAway takes their host fds off files. Those that a lock is for come back as
// sets, for regain; plain are the others, until plain.end. Ops on any of them
// wait until then.
func (s *Session) takeAway(files []*file) (plain *awaySet, sets []*awaySet) {
	names := make([]string, len(files))
	for i, f := range files {
		names[i] = f.covers()
	}
	newSet := func() *awaySet {
		return &awaySet{s: s, free: make(chan struct{}), done: make(chan struct{})}
	}
	plain = newSet()
	byName := map[string]*awaySet{}
	taken := make([]*awayFile, len(files))
	s.lockMu.Lock()
	defer s.lockMu.Unlock()
	for i, f := range files {
		h := f.cur.Swap(nil)
		if h == nil {
			continue // it has none, or is in a set
		}
		taken[i] = &awayFile{f: f, h: h, locks: h.locks.now()}
		if len(taken[i].locks) > 0 && byName[names[i]] == nil {
			set := newSet()
			set.locked = true
			byName[names[i]], s.away[set] = set, struct{}{}
			sets = append(sets, set)
		}
	}
	for i, a := range taken {
		if a == nil {
			continue
		}
		set := byName[names[i]]
		if set == nil || !a.f.covered(a.locks) {
			set = plain
		}
		set.files = append(set.files, a)
		a.f.away = set
	}
	return plain, sets
}

// isAway: f has no host fd, and until the set is decided an op opens none; or it
// never will, with errno.
func (f *file) isAway() (set *awaySet, errno syscall.Errno) {
	s := f.n.s
	s.lockMu.Lock()
	defer s.lockMu.Unlock()
	return f.away, f.lost
}

// end lets the ops on the files of set go on, each on the host fd its file has by
// now or else on one that the op opens, or lets them fail with errno for good.
func (set *awaySet) end(errno syscall.Errno) {
	set.s.lockMu.Lock()
	defer set.s.lockMu.Unlock()
	set.endLocked(errno)
}

func (set *awaySet) endLocked(errno syscall.Errno) {
	for _, a := range set.files {
		a.f.away, a.f.lost = nil, errno
	}
	delete(set.s.away, set)
	set.over = true
	close(set.done)
}

// wait returns once set is decided. false: the session ended.
func (set *awaySet) wait() bool {
	select {
	case <-set.done:
		return true
	case <-set.s.teardown:
		return false
	}
}

// letGo closes the old host fds of set, and keeps what the files were like when
// their locks went.
func (set *awaySet) letGo() {
	defer close(set.free)
	for _, a := range set.files {
		// The ops on the old fd are over then, and there are no new ones.
		a.f.io.Lock()
		a.f.io.Unlock() //nolint:staticcheck
	}
	if set.locked {
		for _, a := range set.files {
			if errno := a.look(); errno != 0 {
				set.bad = errno
			}
		}
		for _, a := range set.files {
			a.locks.letGo(a.h)
		}
	}
	for _, a := range set.files {
		a.h.lf.Release(context.Background())
		a.turn = a.f.gateLeave()
	}
	if hook, ok := testLetGoHook.Load(set.s); ok && set.locked {
		hook.(func())()
	}
}

// testLetGoHook: *Session -> func(), run once its locks are let go.
var testLetGoHook sync.Map

// look keeps what a's file is like, once any later change has a later time.
func (a *awayFile) look() (errno syscall.Errno) {
	if writable(a.f.flags) {
		errno = a.h.lf.Fsync(context.Background(), 0)
	}
	if errno == 0 {
		a.was, errno = a.h.stamp()
	}
	for range 20 {
		if errno != 0 || settled(&syscall.Stat_t{Ctim: a.was.ctime}) {
			break
		}
		time.Sleep(time.Millisecond)
	}
	return errno
}

// stamp asks the server of the host file system what h's file is like.
func (h *hostFile) stamp() (st stamp, errno syscall.Errno) {
	errno = h.withHostFd(func(fd int) syscall.Errno {
		var x unix.Statx_t
		if err := unix.Statx(fd, "", unix.AT_EMPTY_PATH|unix.AT_STATX_FORCE_SYNC, unix.STATX_BASIC_STATS, &x); err != nil {
			return fs.ToErrno(err)
		}
		st = stamp{size: int64(x.Size),
			mtime: syscall.Timespec{Sec: x.Mtime.Sec, Nsec: int64(x.Mtime.Nsec)},
			ctime: syscall.Timespec{Sec: x.Ctime.Sec, Nsec: int64(x.Ctime.Nsec)}}
		return 0
	})
	return st, errno
}

// guestIsBack takes back the locks that went while the guest was away.
func (s *Session) guestIsBack() {
	s.lockMu.Lock()
	defer s.lockMu.Unlock()
	s.asleep = false
	for set := range s.away {
		go func() {
			<-set.free
			r := s.rootGet()
			defer r.put()
			set.regain(r)
		}()
	}
}

// regain opens the files of set on r and takes their locks, and then lets their
// ops go on, or fail for good. It leaves a guest that is away again as it is.
func (set *awaySet) regain(r *rootRef) {
	<-set.free
	set.mu.Lock()
	defer set.mu.Unlock()
	set.s.lockMu.Lock()
	idle := set.over || set.s.asleep
	set.s.lockMu.Unlock()
	if idle {
		return
	}
	for by := time.Now().Add(regainLimit); ; time.Sleep(20 * time.Millisecond) {
		on := set.take(r)
		over := set.decide(on, time.Now().After(by))
		for i, a := range set.files {
			if h := on.hs[i]; h != nil && a.f.cur.Load() != h {
				h.lf.Release(context.Background())
			}
			a.f.gateLeave()
		}
		if over {
			return
		}
	}
}

// taken is what a try to take the locks of a set back came to.
type taken struct {
	hs    []*hostFile // by file; nil: none
	locks []heldLocks
	errno syscall.Errno // ESTALE: a file is not what it was
}

// take opens the files of set on r with their locks, unless no answer that said
// so got to the guest: then no lock is for them after all.
func (set *awaySet) take(r *rootRef) taken {
	on := taken{hs: make([]*hostFile, len(set.files)), locks: make([]heldLocks, len(set.files)), errno: set.bad}
	n := 0
	set.s.lockMu.Lock()
	for i, a := range set.files {
		on.locks[i] = a.locks.now()
		n += len(on.locks[i])
	}
	set.s.lockMu.Unlock()
	if n == 0 {
		on.errno = 0
		return on
	}
	turns := make([]uint64, len(set.files))
	for i, a := range set.files {
		if on.errno == 0 {
			on.hs[i], on.errno = a.f.openAt(r)
		}
		if on.errno == 0 {
			on.errno = a.same(on.hs[i])
		}
	}
	for i, a := range set.files {
		if on.errno == 0 && len(on.locks[i]) > 0 && a.f.n.isShm() && !set.s.opts.ReadOnly {
			turns[i], on.errno = a.f.gateRegain(on.hs[i])
		}
		for _, l := range on.locks[i] {
			if on.errno == 0 {
				on.errno = l.set(on.hs[i])
			}
		}
	}
	for i, a := range set.files {
		if on.errno == 0 {
			on.errno = a.same(on.hs[i])
		}
	}
	for i, a := range set.files {
		if on.errno == 0 && a.turn {
			a.f.n.gate.isClean(turns[i])
		}
	}
	return on
}

// same: a's file is on h what it was.
func (a *awayFile) same(h *hostFile) syscall.Errno {
	is, errno := h.stamp()
	if errno == 0 && is != a.was {
		errno = syscall.ESTALE
	}
	return errno
}

// decide: the ops on set go on with what was taken, or fail if that is over
// (late, or a file has changed). false: it has to be tried again.
func (set *awaySet) decide(on taken, late bool) bool {
	s := set.s
	s.lockMu.Lock()
	defer s.lockMu.Unlock()
	if s.asleep {
		return true // the next guestIsBack
	}
	if on.errno != 0 {
		if on.errno != syscall.ESTALE && set.bad == 0 && !late {
			return false
		}
		set.endLocked(syscall.EIO)
		s.opts.Logger.Printf("nodefs: session %x: the locks on %q were let go and are not to be had again (%v): its handles answer EIO", s.id, set.files[0].f.covers(), on.errno)
		return true
	}
	for _, ls := range on.locks {
		for _, l := range ls {
			if l.answer != nil && l.answer.void {
				return false // taken for a program that does not know of it
			}
		}
	}
	for i, a := range set.files {
		h := on.hs[i]
		if h == nil || a.f.released || a.f.gone {
			continue
		}
		h.locks = on.locks[i]
		for _, l := range h.locks {
			if l.answer != nil {
				l.answer.h = h
			}
		}
		a.f.cur.Store(h)
	}
	set.endLocked(0)
	return true
}
