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
// it opens the file by its path under the mountpoint (or by its handle,
// syncIno), fsyncs it and closes it. That open and fsync are served as
// no-ops (selfOpen): the publish that follows is lockRelease's own.

import (
	"context"
	"errors"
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
// the map is gone (and the kernel writes the pages back and waits for them
// before it sends that RELEASE).
//
// nil: they are here (or there are none, or the sync was given up after
// kernelSyncCap). Otherwise (syncInLine only) the kernel did not answer
// within kernelSyncWait, and the channel closes when it has: the release
// must not go to metad before then (releaseLater), or the next holder on
// another mount reads the file without them. An invalidation in their
// place is not enough: it does not wait for a WRITE already on its way.
// The wait in line is bounded because the caller may hold up what the sync
// needs (a kernel lock, a lease); the release goes on in the background.
func (c *Client) kernelSync(fd *fileData, mode syncMode) <-chan struct{} {
	if !mayHoldPages(fd) || c.cfg.Mountpoint == "" || c.server == nil {
		return nil
	}
	kn := c.knode(fd.ino)
	if kn == nil {
		return nil
	}
	c.selfMu.Lock()
	c.selfSyncs[fd.ino]++
	c.selfMu.Unlock()
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer func() {
			c.selfMu.Lock()
			if c.selfSyncs[fd.ino]--; c.selfSyncs[fd.ino] <= 0 {
				delete(c.selfSyncs, fd.ino)
			}
			c.selfMu.Unlock()
		}()
		for try := 0; ; try++ {
			final, err := c.syncIno(fd.ino, kn, mode != syncNoPath)
			if err == nil || !mayHoldPages(fd) {
				return // or closed: the close brought them
			}
			if final || try == kernelSyncTries-1 {
				// the release must not wait for ever (its lock would never
				// go): write back what is dirty at least; a WRITE already on
				// its way may come after it
				c.logf("kernel sync ino=%d: %v after %d tries (invalidating instead)", fd.ino, err, try+1)
				kn.NotifyContent(0, 0)
				return
			}
			if try%10 == 0 {
				c.logf("kernel sync ino=%d: %v (try %d; trying again)", fd.ino, err, try+1)
			}
			time.Sleep(min(10*time.Millisecond<<min(try, 7), time.Second))
		}
	}()
	wait := time.Duration(kernelSyncCap.Load())
	if mode == syncInLine {
		wait = time.Duration(kernelSyncWait.Load())
	}
	select {
	case <-done:
		return nil
	case <-time.After(wait):
	}
	if mode == syncInLine {
		c.logf("kernel sync ino=%d: no answer in %v (its release waits for it)", fd.ino, wait)
		return done
	}
	// a sync stuck this long is not a passing state: the lock (held at
	// metad meanwhile) must go some time
	c.logf("kernel sync ino=%d: no answer in %v (invalidating instead)", fd.ino, wait)
	kn.NotifyContent(0, 0)
	return nil
}

type syncMode int

const (
	syncInLine     syncMode = iota // bounded by kernelSyncWait
	syncBackground                 // bounded by kernelSyncCap
	// by kernelSyncCap, and never by the path: its caller may hold the
	// directory lock a lookup needs (rmdir of a lease root)
	syncNoPath
)

// mayHoldPages: the kernel may hold pages of fd written here.
func mayHoldPages(fd *fileData) bool {
	fd.mu.Lock()
	defer fd.mu.Unlock()
	return fd.writers > 0 && !fd.gone
}

// syncIno fsyncs inode ino through the mount: by its path if byPath
// (cheapest: the kernel has the dentries), else, or when the path is not
// the file now (renamed, unlinked), by its handle. The handle needs no path
// walk, so no lookup that waits for a directory lock its caller's caller
// holds (rmdir of a lease root). final: trying again will not help.
func (c *Client) syncIno(ino uint64, kn *node, byPath bool) (final bool, err error) {
	if h := kernelSyncHook.Load(); h != nil {
		if err := (*h)(ino); err != nil {
			return false, err
		}
	}
	if byPath {
		if p := kn.Path(nil); p != "" {
			if err = syncPath(filepath.Join(c.cfg.Mountpoint, p), ino); err == nil {
				return false, nil
			}
		}
	}
	switch herr := syncHandle(c.cfg.Mountpoint, ino); {
	case herr == nil || herr == syscall.ESTALE:
		return false, nil // ESTALE: the kernel does not have the inode, nor its pages
	case !errors.Is(herr, errNoHandle):
		return false, herr
	case err != nil:
		return false, err // by the path, then: try it again
	case !byPath:
		return true, herr
	default:
		return false, syscall.ENOENT // no path now
	}
}

// errNoHandle: the inode cannot be opened by its handle here.
var errNoHandle = errors.New("no file handles")

// kernelSyncWait and kernelSyncCap (ns) bound the wait in line and in the
// background; kernelSyncHook runs ahead of each sync (tests: a sync that
// fails or is slow).
var (
	kernelSyncWait atomic.Int64
	kernelSyncCap  atomic.Int64
	kernelSyncHook atomic.Pointer[func(ino uint64) error]
)

func init() {
	kernelSyncWait.Store(int64(2 * time.Second))
	kernelSyncCap.Store(int64(time.Minute))
}

// kernelSyncTries: a sync that fails this often (about half a minute) is
// given up.
const kernelSyncTries = 40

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
