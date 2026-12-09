package client2

// Writes the kernel still holds, brought here before a lock goes.
//
// A write through a shared mmap (SQLite's -shm, which it never msyncs)
// dirties a page in the kernel's cache and reaches this mount only when the
// kernel writes the page back, which may be long after the unlock: the
// publish ahead of the unlock (lockRelease) missed it, the next holder on
// another mount read the old bytes and wrote over the change (SQLite then
// reuses WAL frames the other mount committed, and those commits are gone).
//
// An invalidation (NOTIFY_INVAL_INODE) writes a dirty page back before it
// drops it, but a page the kernel's own writeback already took is not
// dirty any more while its WRITE is still on the way here (FUSE copies the
// page and ends its writeback at once), so the invalidation returns before
// that WRITE arrives. fsync(2) waits for those (fuse_sync_writes) after it
// writes the dirty pages back. So the mount fsyncs the file through itself:
// it opens the file by its path under the mountpoint, fsyncs it and closes
// it. That open and fsync are served as no-ops (selfOpen): the publish that
// follows is lockRelease's own.

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"
	"golang.org/x/sys/unix"
)

// kernelSync brings the kernel's dirty and in-flight pages of fd here.
// Only a file open for writing on this mount can have them: a writable
// shared map needs a writable open, and that handle is released only after
// the map is gone. Bounded: a caller the kernel holds a directory lock for
// (rmdir of a lease root) must not wait on a lookup that needs it.
func (c *Client) kernelSync(fd *fileData) {
	fd.mu.Lock()
	w := fd.writers > 0 && !fd.gone
	fd.mu.Unlock()
	if !w || c.cfg.Mountpoint == "" || c.server == nil {
		return
	}
	kn := c.knode(fd.ino)
	if kn == nil {
		return
	}
	p := kn.Path(nil)
	if p == "" {
		return
	}
	c.selfMu.Lock()
	c.selfSyncs[fd.ino]++
	c.selfMu.Unlock()
	done := make(chan error, 1)
	go func() {
		defer func() {
			c.selfMu.Lock()
			if c.selfSyncs[fd.ino]--; c.selfSyncs[fd.ino] <= 0 {
				delete(c.selfSyncs, fd.ino)
			}
			c.selfMu.Unlock()
		}()
		if h := kernelSyncHook.Load(); h != nil {
			if err := (*h)(fd.ino); err != nil {
				done <- err
				return
			}
		}
		done <- syncPath(filepath.Join(c.cfg.Mountpoint, p), fd.ino)
	}()
	select {
	case err := <-done:
		if err == nil {
			return
		}
		c.vlogf("kernel sync ino=%d %s: %v (invalidating instead)", fd.ino, p, err)
	case <-time.After(time.Duration(kernelSyncWait.Load())):
		c.logf("kernel sync ino=%d %s: no answer in %v (invalidating instead)", fd.ino, p, time.Duration(kernelSyncWait.Load()))
	}
	// the path is not the file any more, or the kernel did not answer:
	// write back what is dirty at least
	kn.NotifyContent(0, 0)
}

// kernelSyncWait (ns) bounds the wait in line; kernelSyncHook runs ahead
// of each sync (tests: a sync that fails or is slow).
var (
	kernelSyncWait atomic.Int64
	kernelSyncHook atomic.Pointer[func(ino uint64) error]
)

func init() { kernelSyncWait.Store(int64(2 * time.Second)) }

// syncPath fsyncs the file at p if it is inode ino.
func syncPath(p string, ino uint64) error {
	f, err := os.OpenFile(p, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	var st unix.Stat_t
	if err := unix.Fstat(int(f.Fd()), &st); err != nil {
		return err
	}
	if st.Ino != ino {
		return syscall.ESTALE // renamed over or moved meanwhile
	}
	return unix.Fsync(int(f.Fd()))
}

// selfOpen: this OPEN of ino comes from kernelSync, a thread of this
// process opening the file through the mount.
func (c *Client) selfOpen(ctx context.Context, ino uint64) bool {
	return c.selfCall(ino, callerTID(ctx))
}

// selfCall: thread t of this process works on ino for kernelSync.
func (c *Client) selfCall(ino uint64, t uint32) bool {
	c.selfMu.Lock()
	n := c.selfSyncs[ino]
	c.selfMu.Unlock()
	if n == 0 {
		return false
	}
	if t == 0 {
		return false
	}
	_, err := os.Stat("/proc/self/task/" + strconv.FormatUint(uint64(t), 10))
	return err == nil
}

// openSelf opens a handle for kernelSync: no revalidation (it reads
// nothing), and the kernel keeps its pages (FOPEN_KEEP_CACHE: an open
// without it drops them, and the mapping that wrote them with them).
func (n *node) openSelf(fd *fileData) (*handle, uint32, syscall.Errno) {
	fd, errno := n.c.liveFD(n.ino, fd, func(*fileData) syscall.Errno { return 0 })
	if errno != 0 {
		return nil, 0, errno
	}
	fd.addOpen()
	fd.mu.Unlock()
	return &handle{n: n, fd: fd, self: true}, fuse.FOPEN_KEEP_CACHE, 0
}
