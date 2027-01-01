package client2

// Host API: the client without the kernel.
//
// `sfs swarm` drives one Client per emulated host through these methods. Each
// one is the FUSE handler of the same name with the go-fuse parts removed
// (node/child wiring, kernel invalidations), so requests, leases, batches, the
// event stream, settle ordering and the chunk path are the FUSE client's own.

import (
	"io"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// wallOff is added to every wall stamp this process puts on a request
// (Req.WallNs, batched ops): sfs swarm sets it to the measured offset to the
// reference clock so visibility latencies compare across machines.
var wallOff atomic.Int64

// SetWallOffset sets the reference-clock correction (ns, reference - local).
func SetWallOffset(ns int64) { wallOff.Store(ns) }

// WallNow is the local wall clock corrected to the reference clock.
func WallNow() int64 { return time.Now().UnixNano() + wallOff.Load() }

// Open = New + Start: a connected client with no kernel mount.
func Open(cfg Config) (*Client, error) {
	if cfg.Mountpoint == "" {
		cfg.Mountpoint = "/swarm"
	}
	c, err := New(cfg)
	if err != nil {
		return nil, err
	}
	if err := c.Start(); err != nil {
		return nil, err
	}
	return c, nil
}

func (c *Client) ID() string      { return c.cfg.ID }
func (c *Client) EpochID() string { return c.epoch }

// Lookup / Getattr / Readdir: the cache-aware read paths.
func (c *Client) Lookup(parent uint64, name string) (*wire2.Inode, syscall.Errno) {
	return c.lookup(parent, name)
}
func (c *Client) Getattr(ino uint64, force bool) (*wire2.Inode, syscall.Errno) {
	return c.getattr(ino, force)
}
func (c *Client) Readdir(ino uint64) ([]wire2.Dirent, syscall.Errno) { return c.readdir(ino) }

// Mkdir mirrors node.Mkdir.
func (c *Client) Mkdir(parent uint64, name string, mode uint32) (*wire2.Inode, syscall.Errno) {
	in, _, errno := c.createEntry(wire2.OMkdir, parent, name, mode, 0, 0, false, "", 0)
	return in, errno
}

// MkdirP: lookup, else mkdir (EEXIST from a racing creator → lookup again).
func (c *Client) MkdirP(parent uint64, name string) (uint64, syscall.Errno) {
	if in, errno := c.lookup(parent, name); errno == 0 {
		return in.Ino, 0
	}
	in, errno := c.Mkdir(parent, name, 0o755)
	if errno == syscall.EEXIST {
		in, errno = c.lookup(parent, name)
	}
	if errno != 0 {
		return 0, errno
	}
	return in.Ino, 0
}

// File is an open handle (what the kernel's open file would be).
type File struct {
	c     *Client
	fd    *fileData
	Ino   uint64
	write bool
	done  bool
}

// Create mirrors node.Create (O_CREAT, optional O_EXCL / O_TRUNC), opened for write.
func (c *Client) Create(parent uint64, name string, mode uint32, excl, trunc bool) (*File, bool, syscall.Errno) {
	if errno := c.late.full(); errno != 0 {
		return nil, false, errno
	}
	in, existed, errno := c.createEntry(wire2.OCreate, parent, name, mode, 0, 0, excl, "", 0)
	if errno != 0 {
		return nil, false, errno
	}
	fd, _ := c.file(in.Ino)
	fd, errno = c.liveFD(in.Ino, fd, func(fd *fileData) syscall.Errno { fd.observe(in); return 0 })
	if errno != 0 {
		return nil, existed, errno
	}
	fd.ensureCurrent()
	fd.addOpen()
	errno = fd.addWriter()
	fd.mu.Unlock()
	if errno != 0 {
		return nil, existed, errno
	}
	if existed && trunc {
		fd.truncate(0)
	}
	return &File{c: c, fd: fd, Ino: in.Ino, write: true}, existed, 0
}

// OpenIno mirrors node.Open (close-to-open freshness per -cto).
func (c *Client) OpenIno(ino uint64, write bool) (*File, syscall.Errno) {
	fd, _ := c.file(ino)
	return c.openFD(fd, ino, write)
}

// testOpenRetry: tests only: runs between OpenName's two attempts.
var testOpenRetry atomic.Pointer[func()]

// testOpenGap: tests only: runs between OpenName's lookup and its open.
var testOpenGap atomic.Pointer[func()]

// OpenName mirrors open(2) of parent/name. When the name is answered by
// metad (or by a subtree this client leases and has loaded), that one read
// transaction both names the inode and gives its attributes as of its log
// position (At): the open uses them as its close-to-open check, so there is
// no second round trip in which the inode can be replaced (the file opened
// is the version the name had at that point; an open handle reads it even if
// it is replaced or unlinked right after). A name answered from the cached
// stream state is opened as before (getattr on a lagging stream), and once
// more against metad on ESTALE.
func (c *Client) OpenName(parent uint64, name string, write bool) (*File, syscall.Errno) {
	for try := 0; ; try++ {
		// the retry asks metad: the inode the first answer named is gone
		// (getattr dropped and pinned every cached name for it, proof.go)
		in, auth, errno := c.lookupSrc(parent, name, try > 0)
		if errno != 0 {
			return nil, errno
		}
		if h := testOpenGap.Load(); h != nil {
			(*h)()
		}
		var f *File
		if auth {
			fd, _ := c.file(in.Ino)
			f, errno = c.openFDWith(fd, in, write)
		} else {
			f, errno = c.OpenIno(in.Ino, write)
		}
		if errno == syscall.ESTALE && try == 0 {
			if h := testOpenRetry.Load(); h != nil {
				(*h)()
			}
			continue
		}
		return f, errno
	}
}

// openFDWith: openFD with the inode record an authoritative lookup returned
// (its attrs are the open's freshness check: no getattr).
func (c *Client) openFDWith(fd *fileData, in *wire2.Inode, write bool) (*File, syscall.Errno) {
	fd, errno := c.liveFD(in.Ino, fd, func(fd *fileData) syscall.Errno {
		fd.observe(in)
		return 0
	})
	if errno != 0 {
		return nil, errno
	}
	fd.ensureCurrent()
	fd.addOpen()
	if write {
		if errno := fd.addWriter(); errno != 0 {
			fd.mu.Unlock()
			return nil, errno
		}
	}
	fd.mu.Unlock()
	return &File{c: c, fd: fd, Ino: in.Ino, write: write}, 0
}

// openFD finishes an open with fd from c.file (liveFD: a fresh one if an
// event dropped fd's data cache meanwhile).
func (c *Client) openFD(fd *fileData, ino uint64, write bool) (*File, syscall.Errno) {
	fd, errno := c.liveFD(ino, fd, func(fd *fileData) syscall.Errno {
		// close-to-open, as the FUSE open (node.prepFile)
		c.stats.openGetattr.Add(1)
		in, errno := c.getattrAt(ino, true, true)
		if errno != 0 {
			return stale(errno)
		}
		fd.observe(in)
		return 0
	})
	if errno != 0 {
		return nil, errno
	}
	fd.ensureCurrent()
	fd.addOpen()
	if write {
		if errno := fd.addWriter(); errno != 0 {
			fd.mu.Unlock()
			return nil, errno
		}
	}
	fd.mu.Unlock()
	return &File{c: c, fd: fd, Ino: ino, write: write}, 0
}

// ReadAll reads the whole file in one locked read (no torn mix of versions).
func (f *File) ReadAll() ([]byte, uint64, syscall.Errno) {
	buf := make([]byte, 64<<10)
	var out []byte
	off := int64(0)
	for {
		n, err := f.fd.read(buf, off)
		if err != nil && err != io.EOF {
			return nil, 0, syscall.EIO
		}
		out = append(out, buf[:n]...)
		off += int64(n)
		if n < len(buf) {
			break
		}
	}
	f.fd.mu.Lock()
	ver := f.fd.ver
	f.fd.mu.Unlock()
	return out, ver, 0
}

// ReadAt mirrors handle.Read (one read of len(b) bytes at off).
func (f *File) ReadAt(b []byte, off int64) (int, syscall.Errno) {
	n, err := f.fd.read(b, off)
	if err != nil && err != io.EOF {
		return n, syscall.EIO
	}
	return n, 0
}

// WriteAt / Append mirror handle.Write (plain / O_APPEND).
func (f *File) WriteAt(b []byte, off int64) syscall.Errno {
	if _, err := f.fd.write(b, off); err != nil {
		return ioErrno(err)
	}
	return 0
}
func (f *File) Append(b []byte) syscall.Errno {
	if _, err := f.fd.appendWrite(b); err != nil {
		return ioErrno(err)
	}
	return 0
}

// Fsync mirrors handle.Fsync: publish + flush the covering lease (committed).
func (f *File) Fsync() syscall.Errno {
	if errno := f.fd.publish(); errno != 0 {
		return errno
	}
	return f.c.flushFor(f.fd.ino)
}

// Truncate mirrors ftruncate(2) (published at the next Fsync or Close).
func (f *File) Truncate(n int64) syscall.Errno {
	if err := f.fd.truncate(n); err != nil {
		return ioErrno(err)
	}
	return 0
}

// Close mirrors Flush + Release: publish (close-to-open), drop the open.
func (f *File) Close() syscall.Errno {
	if f.done {
		return 0
	}
	f.done = true
	var errno syscall.Errno
	if f.write {
		errno = f.fd.publish()
	}
	f.fd.mu.Lock()
	f.fd.dropOpen()
	if f.write {
		f.fd.writers--
		f.fd.leftUnsaved(errno)
	}
	f.fd.mu.Unlock()
	return errno
}

// Rename mirrors node.Rename (flags: RENAME_NOREPLACE=1, RENAME_EXCHANGE=2).
func (c *Client) Rename(p1 uint64, n1 string, p2 uint64, n2 string, flags uint32) syscall.Errno {
	return c.renameEntry(p1, n1, p2, n2, flags)
}

// Unlink mirrors node.Unlink.
func (c *Client) Unlink(parent uint64, name string) syscall.Errno {
	return c.unlinkEntry(parent, name, 0)
}

// Statfs: files and logical bytes of the volume.
func (c *Client) Statfs() (*wire2.Statfs, syscall.Errno) {
	r, errno := c.call(wire2.Req{Op: wire2.OStatfs})
	if errno != 0 {
		return nil, errno
	}
	return r.Statfs, 0
}

// Leases held now (count), for reports.
func (c *Client) LeaseCount() int {
	c.dl.lmu.Lock()
	defer c.dl.lmu.Unlock()
	return len(c.dl.leases)
}

// Size is the handle's current local size (published or not).
func (f *File) Size() int64 {
	f.fd.mu.Lock()
	defer f.fd.mu.Unlock()
	return f.fd.size
}

// HelloHead is the stream start (head at the current connection's Hello).
func (c *Client) HelloHead() string {
	c.k.wmu.Lock()
	defer c.k.wmu.Unlock()
	return c.k.hello.Head
}
