package nodefs

import (
	"context"
	"path"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"golang.org/x/sys/unix"
)

// SQLite in WAL mode keeps the index of its -wal file in shared memory: it
// mmaps the -shm file next to the database, reads and writes the index in
// that mapping with no system call at all, and coordinates with fcntl locks
// on the -shm file. A mapping is shared only within one page cache: one
// guest kernel. Two guests (on one host or two) each map their own copy,
// while the locks between them are real, so each runs the WAL protocol on an
// index the other never sees: both append frames at the same offsets and
// both checkpoint, and committed rows are lost and the database corrupted.
// No file system can make two kernels' mappings coherent; the fix is to let
// one guest at a time use the -shm file (the gate).
//
// The gate is a write lock at gateByte of the -shm file, taken on a host fd
// of the gate's own before the first lock a guest asks for on the file,
// and released when the last of the guest's handles that took one closes
// (SQLite holds a read lock on the -shm file from a connection's first read
// to its close). While one guest holds it, another guest's lock requests on
// the file answer EAGAIN (a blocking one waits): SQLite reports SQLITE_BUSY
// and its busy handler retries. So connections in one guest share the
// database as before; connections in different guests take turns, each turn
// starting with the first-connection recovery that rebuilds the index from
// the -wal file. That turn is safe because the gate is a lock too: its
// release on the volume publishes what the last guest wrote to the -wal
// file and the database (sharedfs: the scope of a lock is its directory),
// its grant revalidates them on the host, and the guest's own cached pages
// of the three files are dropped here before the grant is answered.
//
// The gate is SQLite's convention (the "-shm" name), not a property of the
// file system: any other program that shares memory through a mapped file
// across guests is incoherent in the same way, and is not helped.
const gateByte = 1 << 62

type shmGate struct {
	mu    sync.Mutex
	held  bool
	fd    int                 // the host fd holding the gate lock, while held
	users map[*file]*hostFile // this guest's handles that took a lock on the file, and on which host fd
	// turn counts the times this guest took the gate; clean is the last of
	// them that found its older pages dropped (gateDrop).
	turn, clean uint64
}

// isShm: the node is an SQLite shared-memory file.
func (n *node) isShm() bool {
	return !n.IsRoot() && strings.HasSuffix(path.Base(n.rel()), "-shm")
}

// gateEnter makes f one of the gate's users for a lock on its host fd h,
// taking the gate for this guest first if it does not hold it. wait: retry
// until the gate is free (or ctx ends) instead of answering EAGAIN.
func (f *file) gateEnter(ctx context.Context, h *hostFile, wait bool) syscall.Errno {
	for {
		errno := f.gateTry(h)
		if errno != syscall.EAGAIN || !wait {
			return errno
		}
		select {
		case <-ctx.Done():
			return syscall.EINTR
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func (f *file) gateTry(h *hostFile) syscall.Errno {
	g := &f.n.gate
	g.mu.Lock()
	defer g.mu.Unlock()
	if f.cur.Load() != h {
		return syscall.EBADF // closed meanwhile, and the lock would go with it
	}
	return f.gateTake(h)
}

// gateRegain takes the gate for h, which is not f's host fd yet. turn is the one
// that began with it, if one did.
func (f *file) gateRegain(h *hostFile) (turn uint64, errno syscall.Errno) {
	g := &f.n.gate
	g.mu.Lock()
	defer g.mu.Unlock()
	was := g.held
	if errno = f.gateTake(h); errno == 0 && !was {
		turn = g.turn
	}
	return turn, errno
}

// isClean: nobody else changed what this guest has of the files since its turn
// before this one.
func (g *shmGate) isClean(turn uint64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.clean = max(g.clean, turn)
}

// gateTake makes f a user of the gate, which it takes if the guest does not have
// it, on the file that h is open on: a lock request holds h open, and a Reroot
// waits for it, so it must not ask for the root, which waits for the Reroot.
// g.mu is held.
func (f *file) gateTake(h *hostFile) syscall.Errno {
	g := &f.n.gate
	if !g.held {
		if f.id != f.n.id() {
			return syscall.ESTALE // another file than the one the guest's others are on
		}
		fd := -1
		errno := h.withHostFd(func(hfd int) (errno syscall.Errno) {
			var err error
			if fd, err = unix.Open(procFd(hfd), unix.O_RDWR|unix.O_CLOEXEC, 0); err != nil {
				errno = fs.ToErrno(err)
			}
			return errno
		})
		if errno != 0 {
			return errno
		}
		lk := unix.Flock_t{Type: unix.F_WRLCK, Start: gateByte, Len: 1}
		if err := unix.FcntlFlock(uintptr(fd), unix.F_OFD_SETLK, &lk); err != nil {
			unix.Close(fd)
			if err == unix.EAGAIN || err == unix.EACCES {
				return syscall.EAGAIN // another guest's turn
			}
			return fs.ToErrno(err)
		}
		g.fd, g.held = fd, true
		g.turn++
	}
	if g.users == nil {
		g.users = map[*file]*hostFile{}
	}
	g.users[f] = h
	return 0
}

// gateLeave: f no longer counts (it closed, or its host fd and so its locks
// went with a dormant session); the last user's leave releases the gate. It
// still counts if it took a lock on the host fd it has now: the guest was back
// before the old one was closed. clean: it did count, and the guest had no older
// pages of the files.
func (f *file) gateLeave() (clean bool) {
	g := &f.n.gate
	g.mu.Lock()
	defer g.mu.Unlock()
	if h, ok := g.users[f]; !ok || h == f.cur.Load() {
		return false
	}
	clean = g.held && g.clean == g.turn
	delete(g.users, f)
	if len(g.users) > 0 || !g.held {
		return clean
	}
	lk := unix.Flock_t{Type: unix.F_UNLCK, Start: gateByte, Len: 1}
	unix.FcntlFlock(uintptr(g.fd), unix.F_OFD_SETLK, &lk) // the close below releases it anyway
	unix.Close(g.fd)
	g.fd, g.held = -1, false
	return clean
}

// gateDrop drops this guest's cached pages of the -shm file and of the
// database and -wal file next to it if none did since it took the gate:
// another guest may have changed all three since it last held it. g.mu is not
// held meanwhile (gateLeave: a guest that went away must let go of the gate).
func (n *node) gateDrop(by time.Time) bool {
	g := &n.gate
	g.mu.Lock()
	turn, clean := g.turn, g.clean
	g.mu.Unlock()
	if turn == clean {
		return true
	}
	ns := []*fs.Inode{n.EmbeddedInode()}
	if _, parent := n.Parent(); parent != nil {
		db := strings.TrimSuffix(path.Base(n.rel()), "-shm")
		for _, name := range []string{db, db + "-wal"} {
			if ch := parent.GetChild(name); ch != nil {
				ns = append(ns, ch)
			}
		}
	}
	if !n.s.dropPages(by, ns...) {
		return false
	}
	g.mu.Lock()
	g.clean = max(g.clean, turn)
	g.mu.Unlock()
	return true
}
