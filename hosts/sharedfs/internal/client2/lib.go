package client2

// Lib*: the mount's ops without a kernel (history checker, tests). They run
// the same code paths as the FUSE handlers: createEntry & co (ops.go), the
// data cache and publish (data.go), fsync = flushFor.

import (
	"bytes"
	"io"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func (c *Client) LibMkdir(parent uint64, name string) (uint64, syscall.Errno) {
	in, _, errno := c.createEntry(wire2.OMkdir, parent, name, 0o755, 0, 0, false, "", 0)
	if errno != 0 {
		return 0, errno
	}
	return in.Ino, 0
}

// LibCreateFile: open(O_CREAT|O_EXCL|O_WRONLY), write data, close. In
// shared mode data of at most InlineMax bytes goes with the create (one
// metad transaction: createEntryWith).
func (c *Client) LibCreateFile(parent uint64, name string, data []byte) (uint64, syscall.Errno) {
	in, _, wrote, errno := c.createEntryWith(wire2.OCreate, parent, name, 0o644, 0, 0, true, "", 0, &newContent{data: data})
	if errno != 0 {
		return 0, errno
	}
	if wrote {
		return in.Ino, 0
	}
	return in.Ino, c.LibWriteFile(in.Ino, data, false)
}

// LibCreateFrom: open(O_CREAT|O_EXCL|O_WRONLY, mode), copy r in, set the
// mtime (unix ns; 0 = leave it), close. A body of at most InlineMax bytes
// goes with the create and its mtime (one metad transaction in shared
// mode); a longer one is written as LibWriteFrom writes it. Returns the
// inode and the bytes written. A failure after the create leaves the file
// (as LibCreate then LibWriteFrom would): the caller removes it.
func (c *Client) LibCreateFrom(parent uint64, name string, mode uint32, mtimeNs int64, r io.Reader) (uint64, int64, syscall.Errno) {
	head := make([]byte, wire2.InlineMax+1)
	n, err := io.ReadFull(r, head)
	switch err {
	case nil:
	case io.EOF, io.ErrUnexpectedEOF:
		r = nil // all of it is in head
	default:
		return 0, 0, syscall.EIO
	}
	head = head[:n]
	var nc *newContent
	if r == nil {
		nc = &newContent{data: head, mtime: mtimeNs}
	}
	in, _, wrote, errno := c.createEntryWith(wire2.OCreate, parent, name, mode, 0, 0, true, "", 0, nc)
	if errno != 0 {
		return 0, 0, errno
	}
	if wrote {
		return in.Ino, int64(n), 0
	}
	body := io.Reader(bytes.NewReader(head))
	if r != nil {
		body = io.MultiReader(body, r)
	}
	written, errno := c.LibWriteFrom(in.Ino, body)
	if errno != 0 {
		return in.Ino, written, errno
	}
	if mtimeNs > 0 {
		if _, errno := c.LibSetMtime(in.Ino, mtimeNs); errno != 0 {
			return in.Ino, written, errno
		}
	}
	return in.Ino, written, 0
}

// LibCreateWhole makes parent/name (O_EXCL) with data as its whole content
// in one metad transaction: no reader ever sees it empty or partial.
// ok false with errno 0: nothing was made, the content cannot go that way
// (too long, the volume's budget); create and write it instead.
func (c *Client) LibCreateWhole(parent uint64, name string, mode uint32, mtimeNs int64, data []byte) (in *wire2.Inode, ok bool, errno syscall.Errno) {
	if len(data) > wire2.InlineMax || !c.cfg.NoLeases {
		return nil, false, 0
	}
	in, _, wrote, errno := c.createEntryWith(wire2.OCreate, parent, name, mode, 0, 0, true, "", 0, &newContent{data: data, mtime: mtimeNs, whole: true})
	if errno == errNotWhole {
		return nil, false, 0
	}
	if errno != 0 {
		return nil, false, errno
	}
	if !wrote { // a metad that takes no content on a create: fill it
		if _, errno := c.LibWriteFrom(in.Ino, bytes.NewReader(data)); errno != 0 {
			return nil, false, errno
		}
		in, errno = c.LibGetattr(in.Ino)
	}
	return in, errno == 0, errno
}

// LibWriteFile: open(O_WRONLY[|O_TRUNC]), write data at 0, close (publish).
func (c *Client) LibWriteFile(ino uint64, data []byte, trunc bool) syscall.Errno {
	fd, _ := c.file(ino)
	fd, errno := c.liveFD(ino, fd, func(fd *fileData) syscall.Errno {
		in, errno := c.getattr(ino, c.cfg.CTO == "strict" || !c.fresh())
		if errno != 0 {
			return errno
		}
		fd.observe(in)
		return 0
	})
	if errno != 0 {
		return errno
	}
	err := fd.ensureCurrent()
	fd.addOpen()
	fd.writers++
	fd.mu.Unlock()
	who := new(int) // this open file (fileData.by)
	defer func() {
		fd.mu.Lock()
		fd.dropOpen()
		fd.dropWriter(who)
		fd.mu.Unlock()
		fd.closeIdle()
	}()
	if err != nil {
		return syscall.EIO
	}
	if trunc {
		if err := fd.truncateBy(who, 0); err != nil {
			return syscall.EIO
		}
	}
	if len(data) > 0 {
		if _, err := fd.writeBy(who, data, 0); err != nil {
			return ioErrno(err)
		}
	}
	return fd.publishClose(who)
}

func (c *Client) LibRename(p1 uint64, n1 string, p2 uint64, n2 string) syscall.Errno {
	return c.renameEntry(p1, n1, p2, n2, 0)
}

// LibRenameFlags is LibRename with rename(2) flags (wire2.ORename:
// RENAME_NOREPLACE = 1, RENAME_EXCHANGE = 2).
func (c *Client) LibRenameFlags(p1 uint64, n1 string, p2 uint64, n2 string, flags uint32) syscall.Errno {
	return c.renameEntry(p1, n1, p2, n2, flags)
}

// LibRenameIf is LibRename over a target that must still be ifDest ("*":
// it exists; "<ino>.<ver>": that inode at that version), checked in
// metad's rename transaction: ESTALE (nothing done) when it is not.
func (c *Client) LibRenameIf(p1 uint64, n1 string, p2 uint64, n2 string, ifDest string) syscall.Errno {
	return c.renameEntryIf(p1, n1, p2, n2, 0, ifDest)
}

// LibCreate: open(O_CREAT|O_EXCL) of an empty file, closed at once.
func (c *Client) LibCreate(parent uint64, name string, mode uint32) (uint64, syscall.Errno) {
	in, _, errno := c.createEntry(wire2.OCreate, parent, name, mode, 0, 0, true, "", 0)
	if errno != 0 {
		return 0, errno
	}
	return in.Ino, 0
}

// LibWriteFrom: open(O_WRONLY|O_TRUNC), copy r in from offset 0 in
// ChunkSize pieces, close (publish). The bytes go through the same data
// cache and publish as a FUSE write, so a file of any size is never held
// in memory. Returns the bytes written.
func (c *Client) LibWriteFrom(ino uint64, r io.Reader) (int64, syscall.Errno) {
	fd, _ := c.file(ino)
	fd, errno := c.liveFD(ino, fd, func(fd *fileData) syscall.Errno {
		in, errno := c.getattr(ino, true)
		if errno != 0 {
			return errno
		}
		fd.observe(in)
		return 0
	})
	if errno != 0 {
		return 0, errno
	}
	err := fd.ensureCurrent()
	fd.addOpen()
	fd.writers++
	fd.streamed = true
	fd.mu.Unlock()
	who := new(int) // this open file (fileData.by)
	defer func() {
		fd.mu.Lock()
		fd.dropOpen()
		fd.dropWriter(who)
		fd.mu.Unlock()
		fd.closeIdle()
	}()
	if err != nil {
		return 0, syscall.EIO
	}
	if err := fd.truncateBy(who, 0); err != nil {
		return 0, syscall.EIO
	}
	buf := make([]byte, wire2.ChunkSize)
	var off int64
	for {
		n, rerr := io.ReadFull(r, buf)
		if n > 0 {
			if _, err := fd.writeBy(who, buf[:n], off); err != nil {
				return off, ioErrno(err)
			}
			off += int64(n)
			fd.writeBehind(off)
		}
		if rerr == io.EOF || rerr == io.ErrUnexpectedEOF {
			break
		}
		if rerr != nil {
			return off, syscall.EIO
		}
	}
	return off, fd.publishClose(who)
}

// LibSetMtime: utimes(2) of the modification time only (unix ns).
func (c *Client) LibSetMtime(ino uint64, mtimeNs int64) (*wire2.Inode, syscall.Errno) {
	return c.setattrEntry(wire2.Req{Op: wire2.OSetattr, Ino: ino, Set: wire2.SetMtime, Mtime: mtimeNs})
}

// LibReaddir: the entries of a dir (the mount's view: cache or metad).
func (c *Client) LibReaddir(ino uint64) ([]wire2.Dirent, syscall.Errno) {
	return c.readdir(ino)
}

// PauseApplyForTest stalls this client's event applier for d (checker fault
// injection: a subscriber stream that lags; received frames queue up).
func (c *Client) PauseApplyForTest(d time.Duration) {
	c.testHold.Store(true)
	time.AfterFunc(d, func() { c.testHold.Store(false) })
}

// SlowApplyForTest makes this client's applier sleep per event for d
// (checker fault injection: a slow subscriber, its caches trickling behind).
func (c *Client) SlowApplyForTest(perEvent, d time.Duration) {
	c.testApplyDelay.Store(int64(perEvent))
	time.AfterFunc(d, func() { c.testApplyDelay.Store(0) })
}

// ResyncForTest makes this client drop its caches as on a stream resync
// (checker fault injection: listings are then rebuilt from lookups, partial).
func (c *Client) ResyncForTest() { c.pushResync(c.k.stamp.Load().(string)) }

// LibRmdir mirrors node.Rmdir.
func (c *Client) LibRmdir(parent uint64, name string) syscall.Errno {
	return c.rmdirEntry(parent, name)
}

func (c *Client) LibUnlink(parent uint64, name string) syscall.Errno {
	return c.unlinkEntry(parent, name, 0)
}

// LibFsync: fsync(fd) of a file or a dir: durable when it returns 0.
func (c *Client) LibFsync(ino uint64) syscall.Errno {
	if fd := c.fileIf(ino); fd != nil {
		if errno := fd.publish(); errno != 0 {
			return errno
		}
	}
	return c.flushFor(ino)
}

// LibLookup: the mount's view of parent/name (cache or metad).
func (c *Client) LibLookup(parent uint64, name string) (*wire2.Inode, syscall.Errno) {
	return c.lookup(parent, name)
}

// LibServerLookup asks metad directly (resolving an op of unknown outcome).
func (c *Client) LibServerLookup(parent uint64, name string) (*wire2.Inode, syscall.Errno) {
	r, errno := c.call(wire2.Req{Op: wire2.OLookup, Parent: parent, Name: name})
	if errno != 0 {
		return nil, errno
	}
	return r.Inode, 0
}

// Stats is the /stats map.
func (c *Client) LibStats() map[string]any { return c.Stats() }

// ReleaseAll flushes and releases every lease (graceful stop).
func (c *Client) ReleaseAll() { c.releaseAll("stop", time.Now().Add(4*c.cfg.ReqTimeout)) }

// LibCAS: one compare-and-swap of a small file's bytes (a conditional
// publish in shared mode: commits iff the file is still at version base).
// On ESTALE, cur is the current inode as metad answered it (with its bytes
// when small), or nil from a metad that does not send it.
func (c *Client) LibCAS(ino, base uint64, data []byte) (cur *wire2.Inode, errno syscall.Errno) {
	cur, _, errno = c.LibCASHint(ino, base, data)
	return cur, errno
}

// LibCASHint is LibCAS that also returns metad's retry hint for a loser
// (ms; 0 = none).
func (c *Client) LibCASHint(ino, base uint64, data []byte) (cur *wire2.Inode, retryMs int, errno syscall.Errno) {
	done, e := c.shared(c.parentOf(ino))
	if e != 0 {
		return nil, 0, e
	}
	r, errno := c.call(wire2.Req{Op: wire2.OPublish, Ino: ino, BaseVer: base, Size: int64(len(data)), Data: data, Mtime: time.Now().UnixNano()})
	done()
	if r != nil && r.Inode != nil {
		cur = r.Inode
	}
	if r != nil && errno == syscall.ESTALE {
		retryMs = r.RetryMs
	}
	if errno == 0 && !c.settle(r.Stamp) {
		c.putInode(r.Inode)
	}
	return cur, retryMs, errno
}

// LibPublishList makes ino's content a list of chunks it does not upload:
// chunks (sha256 hex of raw bytes, "" = hole) that the store already holds,
// as a restore names an earlier version's chunks. size and mtime as for a
// publish; with no chunks, data is the inline content. Unconditional (base
// version 0).
func (c *Client) LibPublishList(ino uint64, size, mtimeNs int64, chunks []string, data []byte) (*wire2.Inode, syscall.Errno) {
	if fd := c.fileIf(ino); fd != nil {
		// local writes not yet published would land over this later
		if errno := fd.publish(); errno != 0 {
			return nil, errno
		}
	}
	done, e := c.shared(c.parentOf(ino), ino)
	if e != 0 {
		return nil, e
	}
	r, errno := c.call(wire2.Req{Op: wire2.OPublish, Ino: ino, Size: size, Mtime: mtimeNs, Chunks: chunks, Data: data})
	if errno == 0 && !c.settle(r.Stamp) {
		c.applyLate(r.Stamp, func() { c.putInode(r.Inode) })
	}
	done()
	if errno != 0 {
		return nil, errno
	}
	return r.Inode, 0
}

// LibSymlink mirrors node.Symlink.
func (c *Client) LibSymlink(parent uint64, name, target string) (uint64, syscall.Errno) {
	in, _, errno := c.createEntry(wire2.OSymlink, parent, name, 0, 0, 0, false, target, 0)
	if errno != 0 {
		return 0, errno
	}
	return in.Ino, 0
}

// LibSetattr: chmod and utimes(2) of the modification time (set: the
// wire2.SetMode and SetMtime bits; mode: permission bits).
func (c *Client) LibSetattr(ino uint64, set, mode uint32, mtimeNs int64) (*wire2.Inode, syscall.Errno) {
	return c.setattrEntry(wire2.Req{Op: wire2.OSetattr, Ino: ino, Set: set & (wire2.SetMode | wire2.SetMtime), Mode: mode, Mtime: mtimeNs})
}

// LibGetattr: the inode as metad has it now (no cache).
func (c *Client) LibGetattr(ino uint64) (*wire2.Inode, syscall.Errno) {
	r, errno := c.call(wire2.Req{Op: wire2.OGetattr, Ino: ino})
	if errno != 0 {
		return nil, errno
	}
	return r.Inode, 0
}

// LibForget drops a closed, fully published file's data cache (forget).
func (c *Client) LibForget(ino uint64) { c.forget(ino) }
