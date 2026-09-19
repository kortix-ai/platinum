package fs

import (
	"context"
	"errors"
	"syscall"
	"time"

	gofs "github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	"github.com/kortix-ai/platinum/hosts/ptlixfs/client"
)

// handle is one open file description. It carries no state of its own: the
// buffer lives on the node, so two descriptors on the same file see each
// other's writes immediately, which is what POSIX requires for a single inode.
type handle struct {
	n *node
}

// Open loads the whole file into memory.
//
// There is no ranged read in Lix -- `lix_file.content` is one column of whole
// bytes -- so "open" and "read the entire file" are the same operation. A
// 64 MiB file costs 64 MiB of resident memory for as long as any descriptor on
// it is open. O_TRUNC is the one case that skips the fetch.
func (n *node) Open(ctx context.Context, flags uint32) (gofs.FileHandle, uint32, syscall.Errno) {
	if errno := rejectDirectIO(flags); errno != 0 {
		path, _ := n.abs()
		n.v.logf("open %s: O_DIRECT refused; ptlixfs has no unbuffered path "+
			"(Lix reads and writes whole rows)", path)
		return nil, 0, errno
	}
	path, errno := n.abs()
	if errno != 0 {
		return nil, 0, errno
	}

	trunc := flags&uint32(syscall.O_TRUNC) != 0

	n.mu.Lock()
	if n.buf != nil {
		n.buf.refs++
		if trunc && len(n.buf.data) > 0 {
			n.buf.data = n.buf.data[:0]
			n.buf.dirty = true
			n.buf.etag = ""
		}
		n.mu.Unlock()
		return &handle{n: n}, 0, 0
	}
	n.mu.Unlock()

	var data []byte
	var etag string
	if trunc {
		data, etag = nil, ""
	} else {
		var err error
		data, etag, err = n.loadWhole(path)
		if err != nil {
			return nil, 0, n.v.errno("open", path, err)
		}
	}

	n.mu.Lock()
	if n.buf == nil {
		n.buf = &fileBuf{data: data, etag: etag, loaded: true, dirty: trunc}
	}
	n.buf.refs++
	n.mu.Unlock()
	return &handle{n: n}, 0, 0
}

// loadWhole fetches a file, consulting the etag-validated read cache first.
func (n *node) loadWhole(path string) ([]byte, string, error) {
	ctx, cancel := n.v.ctx()
	defer cancel()

	// lixvold's GET /files carries no etag header (verified against the live
	// daemon), so the validator has to come from Stat, which computes a
	// sha256 of the content. One stat per open buys both the cache lookup and
	// the key the bytes are cached under; with no validator we do not cache at
	// all, because a cache without one is a correctness bug.
	validator := ""
	if n.v.cache != nil {
		if st, err := n.v.cl.Stat(ctx, path); err == nil && st.ETag != "" {
			validator = st.ETag
			if cached, ok := n.v.cache.get(path, validator); ok {
				cp := make([]byte, len(cached))
				copy(cp, cached)
				return cp, validator, nil
			}
		}
	}
	data, etag, err := n.v.cl.Get(ctx, path)
	if err != nil {
		if errors.Is(err, client.ErrNotFound) {
			// A path the sidecar knows but Lix has no row for (an empty file
			// that was never PUT, or a directory placeholder).
			if _, ok := n.v.meta.Get(path); ok {
				return nil, "", nil
			}
		}
		return nil, "", err
	}
	if etag == "" {
		etag = validator
	}
	n.v.cache.put(path, etag, data)
	return data, etag, nil
}

// Read serves from the buffer. It never touches the network.
func (n *node) Read(ctx context.Context, f gofs.FileHandle, dest []byte, off int64) (fuse.ReadResult, syscall.Errno) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.buf == nil || !n.buf.loaded {
		return nil, syscall.EBADF
	}
	nRead := readAt(n.buf.data, dest, off)
	return fuse.ReadResultData(dest[:nRead]), 0
}

// Write applies a pwrite to the buffer.
//
// THIS IS THE WHOLE POINT OF THE BUFFER. Lix cannot express "change bytes
// 100..200 of this file": `lix_file.content` is replaced wholesale or not at
// all. So a pwrite is serviced from memory here and becomes a whole-file PUT
// at flush time. The write itself is cheap; the flush is O(filesize).
func (n *node) Write(ctx context.Context, f gofs.FileHandle, data []byte, off int64) (uint32, syscall.Errno) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.buf == nil || !n.buf.loaded {
		return 0, syscall.EBADF
	}
	// Refuse BEFORE buffering anything that could not be written back.
	//
	// A whole-file write above the backend's ceiling does not merely fail: it
	// destroys the volume (see Options.MaxFileBytes). POSIX's answer to a
	// process exceeding a file size limit is EFBIG on write(2), so that is what
	// the guest gets, at the write that crosses the line rather than at close.
	if max := n.v.opts.MaxFileBytes; max > 0 {
		if end := off + int64(len(data)); end > max {
			n.v.limitOnce.Do(func() {
				n.v.logf("write refused with EFBIG at %d bytes: the Lix engine stops "+
					"committing once a volume holds ~64 MiB of content, so a single file "+
					"above %d bytes could never be stored (-max-file-bytes)", end, max)
			})
			return 0, syscall.EFBIG
		}
	}
	n.buf.data = writeAt(n.buf.data, data, off)
	n.buf.dirty = true
	n.buf.etag = ""
	return uint32(len(data)), 0
}

// Flush is close(2). It writes the whole buffer back if anything changed.
//
// Note that close() can therefore fail with ENOSPC or EIO -- a program that
// ignores the return value of close() will lose data on this filesystem. That
// is true of NFS too, but it is much more likely here, because on ptlixfs
// close() is when the write actually happens.
func (n *node) Flush(ctx context.Context, f gofs.FileHandle) syscall.Errno {
	path, errno := n.abs()
	if errno != 0 {
		// Unlinked while open: POSIX discards the data, so close() succeeds.
		n.mu.Lock()
		if n.buf != nil {
			n.buf.dirty = false
		}
		n.mu.Unlock()
		return 0
	}
	cctx, cancel := n.v.ctx()
	defer cancel()
	return n.flushLocked(cctx, path)
}

// Fsync forces the buffer out and, because a mode/owner change has nowhere
// else to live, flushes the sidecar too.
//
// What fsync DOES guarantee here: lixvold acknowledged the write, i.e. the
// bytes are committed to the local Lix repository.
// What it does NOT guarantee: that the commit reached the lix-server. Only the
// daemon's /sync/barrier proves that, and there is no fsync flag that can ask
// for it. See the README.
func (n *node) Fsync(ctx context.Context, f gofs.FileHandle, flags uint32) syscall.Errno {
	path, errno := n.abs()
	if errno != 0 {
		return 0
	}
	cctx, cancel := n.v.ctx()
	defer cancel()
	if e := n.flushLocked(cctx, path); e != 0 {
		return e
	}
	if err := n.v.meta.Flush(cctx); err != nil {
		n.v.logf("fsync %s: sidecar flush failed: %v", path, err)
		return syscall.EIO
	}
	return 0
}

// Release drops one descriptor. The last one frees the buffer, after a final
// write-back if something is still dirty.
func (n *node) Release(ctx context.Context, f gofs.FileHandle) syscall.Errno {
	path, errno := n.abs()

	var out syscall.Errno
	if errno == 0 {
		cctx, cancel := n.v.ctx()
		out = n.flushLocked(cctx, path)
		cancel()
	}

	n.mu.Lock()
	defer n.mu.Unlock()
	if n.buf == nil {
		return out
	}
	n.buf.refs--
	if n.buf.refs > 0 {
		return out
	}
	if !n.buf.dirty && n.buf.etag != "" && errno == 0 {
		n.v.cache.put(path, n.buf.etag, n.buf.data)
	}
	n.buf = nil
	return out
}

// flushLocked writes the buffer back if it is dirty, fanning the bytes out to
// every member of the file's emulated hard-link group.
func (n *node) flushLocked(ctx context.Context, path string) syscall.Errno {
	n.mu.Lock()
	if n.buf == nil || !n.buf.dirty {
		n.mu.Unlock()
		return 0
	}
	// Copy under the lock so a concurrent Write cannot mutate the slice we are
	// about to hand to the HTTP client.
	data := make([]byte, len(n.buf.data))
	copy(data, n.buf.data)
	n.mu.Unlock()

	if max := n.v.opts.MaxFileBytes; max > 0 && int64(len(data)) > max {
		n.v.logf("flush %s refused: %d bytes exceeds the %d byte backend ceiling; "+
			"sending it would destroy the volume", path, len(data), max)
		return syscall.EFBIG
	}

	targets := n.v.meta.LinkMembers(path)
	var firstErrno syscall.Errno
	for _, t := range targets {
		if _, err := n.v.cl.Put(ctx, t, data); err != nil {
			e := n.v.errno("flush", t, err)
			if firstErrno == 0 {
				firstErrno = e
			}
			continue
		}
		n.v.cache.invalidate(t)
	}
	if firstErrno != 0 {
		// Leave the buffer dirty: the caller may retry, and we must not
		// pretend the bytes landed.
		return firstErrno
	}

	now := time.Now().UnixNano()
	for _, t := range targets {
		n.v.meta.Update(t, func(e *MetaEntry) {
			if e.Mode == 0 {
				e.Mode = syscall.S_IFREG | n.v.opts.DefaultFileMode
			}
			e.MtimeNs, e.CtimeNs = now, now
		})
	}

	n.mu.Lock()
	if n.buf != nil && len(n.buf.data) == len(data) {
		n.buf.dirty = false
		// The PUT result carries no etag, so we have no validator for these
		// bytes and must not cache them on release. The next open re-fetches.
		n.buf.etag = ""
	}
	n.mu.Unlock()
	return 0
}
