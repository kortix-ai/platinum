package nodefs

import (
	"context"
	"sync"
	"syscall"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	"golang.org/x/sys/unix"
)

// dirStream is an open directory of a guest: a host directory fd read with
// getdents. go-fuse keeps the stream in its own handle table and closes it
// only on RELEASEDIR, which a guest that goes away never sends, so the
// session tracks every stream it opened too: tearDown closes them (a
// session that ends holds no fd under its root, or the replica could never
// be unmounted), and dormancy releases their fds like a file's, the next
// READDIR reopening the directory by path at the position it had reached.
type dirStream struct {
	n    *node
	hold *cacheHold

	mu        sync.Mutex
	fd        int // -1 while suspended or closed
	closed    bool
	buf       []byte
	todo      []byte
	todoErrno syscall.Errno
	// pos is the getdents offset just after the last entry handed out: a
	// reopened stream resumes there (directory offsets of ext4 are hash
	// cookies, stable across opens).
	pos uint64
}

// dirStream is the FileHandle go-fuse keeps for an OPENDIR (see
// node.OpendirHandle).
var (
	_ fs.FileReaddirenter = (*dirStream)(nil)
	_ fs.FileSeekdirer    = (*dirStream)(nil)
	_ fs.FileReleasedirer = (*dirStream)(nil)
	_ fs.FileFsyncdirer   = (*dirStream)(nil)
)

// dirBufSize is one getdents call's buffer: a few hundred entries.
const dirBufSize = 32 << 10

func newDirStream(n *node, fd int, hold *cacheHold) *dirStream {
	return &dirStream{n: n, fd: fd, hold: hold}
}

// reopen opens the directory again by its node's path after a suspend.
// d.mu is held.
func (d *dirStream) reopen() syscall.Errno {
	var fd int
	errno := d.n.withDir(func(dfd int) syscall.Errno {
		var err error
		fd, err = unix.Openat(dfd, ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
		return fs.ToErrno(err)
	})
	if errno != 0 {
		return errno
	}
	if d.pos != 0 {
		if _, err := unix.Seek(fd, int64(d.pos), unix.SEEK_SET); err != nil {
			unix.Close(fd)
			return fs.ToErrno(err)
		}
	}
	d.fd = fd
	return 0
}

// load fills todo if it is empty. d.mu is held.
func (d *dirStream) load() {
	if len(d.todo) > 0 || d.todoErrno != 0 {
		return
	}
	if d.closed {
		d.todoErrno = syscall.EBADF
		return
	}
	if d.fd < 0 {
		if errno := d.reopen(); errno != 0 {
			d.todoErrno = errno
			return
		}
	}
	if d.buf == nil {
		d.buf = make([]byte, dirBufSize)
	}
	for {
		k, err := unix.Getdents(d.fd, d.buf)
		if err == unix.EINTR {
			continue
		}
		if k < 0 {
			k = 0
		}
		d.todo = d.buf[:k]
		d.todoErrno = fs.ToErrno(err)
		return
	}
}

// Readdirent returns the next entry, nil at the end.
func (d *dirStream) Readdirent(ctx context.Context) (*fuse.DirEntry, syscall.Errno) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.load()
	if d.todoErrno != 0 {
		return nil, d.todoErrno
	}
	if len(d.todo) == 0 {
		return nil, 0
	}
	de := new(fuse.DirEntry)
	k := de.Parse(d.todo)
	d.todo = d.todo[k:]
	d.pos = de.Off
	return de, 0
}

func (d *dirStream) Fsyncdir(ctx context.Context, flags uint32) syscall.Errno {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return syscall.EBADF
	}
	if d.fd < 0 {
		if errno := d.reopen(); errno != 0 {
			return errno
		}
	}
	return fs.ToErrno(unix.Fsync(d.fd))
}

func (d *dirStream) Seekdir(ctx context.Context, off uint64) syscall.Errno {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return syscall.EBADF
	}
	if d.fd >= 0 {
		if _, err := unix.Seek(d.fd, int64(off), unix.SEEK_SET); err != nil {
			return fs.ToErrno(err)
		}
	}
	d.pos = off
	d.todo = nil
	d.todoErrno = 0
	return 0
}

// Releasedir is RELEASEDIR. The session's teardown closes what the guest
// never released.
func (d *dirStream) Releasedir(ctx context.Context, flags uint32) {
	d.n.s.removeDir(d)
	d.close()
}

func (d *dirStream) close() {
	d.hold.release()
	d.mu.Lock()
	defer d.mu.Unlock()
	d.closed = true
	d.todo, d.todoErrno = nil, 0
	if d.fd >= 0 {
		unix.Close(d.fd)
		d.fd = -1
	}
}

// suspend releases the host fd; the next READDIR reopens at pos. Entries
// read from the host but not handed out yet are read again then.
func (d *dirStream) suspend() {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.fd >= 0 {
		unix.Close(d.fd)
		d.fd = -1
	}
	d.todo, d.todoErrno = nil, 0
}
