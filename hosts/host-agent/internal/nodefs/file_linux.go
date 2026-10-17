package nodefs

import (
	"context"
	"os"
	"sync"
	"sync/atomic"
	"syscall"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
)

// file is an open host fd. Reads, writes, fsync and locks are go-fuse's
// LoopbackFile on that fd: pwrite on an O_APPEND fd appends on the host,
// fcntl locks are OFD locks (owned by the host fd, so they conflict across
// guests and across opens, and go away when the fd closes) and flock is
// flock on the host fd.
type file struct {
	*fs.LoopbackFile
	n *node

	// pending is set while an invalidation for this file's writes is
	// queued, so a stream of WRITEs costs one notification per drain of the
	// peers' queues, not one per write.
	pending atomic.Bool

	closeOnce sync.Once
	closeErr  syscall.Errno
}

func newFile(n *node, fd int) *file {
	return &file{LoopbackFile: fs.NewLoopbackFileFromOS(os.NewFile(uintptr(fd), "")), n: n}
}

func (f *file) Write(ctx context.Context, data []byte, off int64) (uint32, syscall.Errno) {
	if f.n.s.opts.ReadOnly {
		return 0, syscall.EROFS
	}
	w, errno := f.LoopbackFile.Write(ctx, data, off)
	if errno == 0 && w > 0 && f.pending.CompareAndSwap(false, true) {
		f.n.s.changedInode(f.n.volPath(), &f.pending)
	}
	return w, errno
}

func (f *file) Setattr(ctx context.Context, in *fuse.SetAttrIn, out *fuse.AttrOut) syscall.Errno {
	if f.n.s.opts.ReadOnly {
		return syscall.EROFS
	}
	errno := f.LoopbackFile.Setattr(ctx, in, out)
	if errno == 0 {
		f.n.s.changedInode(f.n.volPath(), nil)
	}
	return errno
}

func (f *file) Allocate(ctx context.Context, off uint64, size uint64, mode uint32) syscall.Errno {
	if f.n.s.opts.ReadOnly {
		return syscall.EROFS
	}
	errno := f.LoopbackFile.Allocate(ctx, off, size, mode)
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

// PassthroughFd is refused: passthrough needs /dev/fuse (the capability is
// also never negotiated).
func (f *file) PassthroughFd() (int, bool) { return -1, false }

func (f *file) Release(ctx context.Context) syscall.Errno {
	f.n.s.removeFile(f)
	return f.close()
}

// close closes the host fd once, whether the guest released it or the
// session tore down underneath it.
func (f *file) close() syscall.Errno {
	f.closeOnce.Do(func() { f.closeErr = f.LoopbackFile.Release(context.Background()) })
	return f.closeErr
}
