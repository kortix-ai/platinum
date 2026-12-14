package client2

import (
	"encoding/binary"
	"fmt"
	"runtime"

	"golang.org/x/sys/unix"
)

// syncHandle fsyncs inode ino of the FUSE mount at mnt, opened by its file
// handle. The kernel decodes a FUSE handle (fuse_fh_to_dentry) by finding
// the node id in its inode cache: no request comes here and no directory
// is locked. The node id is the inode number (ExternalNodeID) and every
// node's generation is 1 (fs.go). ESTALE: the kernel has no such inode.
//
// The mount is named by the working directory of a thread of its own
// (handleThread): open_by_handle_at takes no O_PATH descriptor for it, and
// opening the root for reading would list it (OPENDIR).
func syncHandle(mnt string, ino uint64) error {
	var t *handleThread
	select {
	case t = <-handleThreads:
	default:
		t = newHandleThread()
	}
	res := make(chan error, 1)
	t.req <- func(unshared error) {
		if unshared != nil { // its working directory is the process's
			res <- fmt.Errorf("%w: unshare: %v", errNoHandle, unshared)
			return
		}
		res <- syncHandleOn(mnt, ino)
	}
	err := <-res
	select {
	case handleThreads <- t:
	default:
		close(t.req) // enough idle ones: the runtime ends its thread
	}
	return err
}

// handleThread is a goroutine locked to a thread with a working directory
// of its own (unshare CLONE_FS), "/" while idle so it never holds a mount
// busy. It is never unlocked: the runtime ends the thread with it.
type handleThread struct{ req chan func(unshared error) }

var handleThreads = make(chan *handleThread, 4) // idle

func newHandleThread() *handleThread {
	t := &handleThread{req: make(chan func(error))}
	go func() {
		runtime.LockOSThread()
		err := unix.Unshare(unix.CLONE_FS)
		for f := range t.req {
			f(err)
		}
	}()
	return t
}

func syncHandleOn(mnt string, ino uint64) error {
	defer unix.Chdir("/")
	m, err := unix.Open(mnt, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	var st unix.Statfs_t
	if err = unix.Fstatfs(m, &st); err == nil && st.Type != fuseSuperMagic {
		err = fmt.Errorf("%w: %s is not the mount", errNoHandle, mnt) // covered by another mount
	}
	if err == nil {
		err = unix.Fchdir(m)
	}
	unix.Close(m)
	if err != nil {
		return err
	}
	var raw [12]byte // FILEID_INO64_GEN: node id high, low, generation
	binary.NativeEndian.PutUint32(raw[0:], uint32(ino>>32))
	binary.NativeEndian.PutUint32(raw[4:], uint32(ino))
	binary.NativeEndian.PutUint32(raw[8:], 1)
	f, err := unix.OpenByHandleAt(unix.AT_FDCWD, unix.NewFileHandle(fileidIno64Gen, raw[:]), unix.O_RDONLY|unix.O_NONBLOCK|unix.O_CLOEXEC)
	switch err {
	case nil:
	case unix.ESTALE:
		return err
	case unix.EPERM, unix.EOPNOTSUPP, unix.ENOSYS, unix.EINVAL, unix.EBADF:
		return fmt.Errorf("%w: %v", errNoHandle, err) // no CAP_DAC_READ_SEARCH, say
	default:
		return err
	}
	defer unix.Close(f)
	return unix.Fsync(f)
}

const (
	fileidIno64Gen = 0x81
	fuseSuperMagic = 0x65735546
)
