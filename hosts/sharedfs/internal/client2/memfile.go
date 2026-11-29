package client2

// Small files never touch the local disk (exp "memfile"; always for the files
// this mount creates: node.Create). A new cache entry
// starts as an in-memory buffer and spills to <cache>/data/<ino>-<seq> once
// it grows past memFileMax or the process-wide budget is used up. tar x /
// bun install / git checkout create tens of thousands of small files; each
// one used to cost a local file create + write (+ a later unlink) inside the
// FUSE WRITE handler (profile.md 2.1: 22% of tar's wall time).

import (
	"io"
	"os"
	"sync/atomic"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/pagecache"
)

const (
	memFileMax    = 64 << 10
	memFileBudget = 128 << 20
)

var memFileBytes atomic.Int64 // all clients in this process (tests run several)

type cacheFile interface {
	io.ReaderAt
	io.WriterAt
	Truncate(size int64) error
	Close() error
}

type memFile struct {
	buf []byte
}

func (m *memFile) ReadAt(p []byte, off int64) (int, error) {
	if off >= int64(len(m.buf)) {
		return 0, io.EOF
	}
	n := copy(p, m.buf[off:])
	if n < len(p) {
		return n, io.EOF
	}
	return n, nil
}

func (m *memFile) WriteAt(p []byte, off int64) (int, error) {
	end := off + int64(len(p))
	if end > int64(len(m.buf)) {
		m.grow(end)
	}
	copy(m.buf[off:], p)
	return len(p), nil
}

func (m *memFile) grow(n int64) {
	old := int64(len(m.buf))
	if n <= int64(cap(m.buf)) {
		m.buf = m.buf[:n]
		clear(m.buf[old:])
		return
	}
	nb := make([]byte, n, n+n/4)
	copy(nb, m.buf)
	memFileBytes.Add(int64(cap(nb) - cap(m.buf)))
	m.buf = nb
}

func (m *memFile) Truncate(n int64) error {
	if n > int64(len(m.buf)) {
		m.grow(n)
	} else {
		m.buf = m.buf[:n]
	}
	return nil
}

func (m *memFile) Close() error {
	memFileBytes.Add(-int64(cap(m.buf)))
	m.buf = nil
	return nil
}

// fh returns the cache file, creating it on first use (in memory with
// "memfile", or for a file this mount created, while the budget lasts,
// else on disk). fd.mu held (or the caller is the only user).
func (fd *fileData) fh() cacheFile {
	if fd.f == nil {
		if !fd.onDisk && (fd.created || fd.smallRead || fd.c.exp("memfile")) && memFileBytes.Load() < memFileBudget {
			fd.f = &memFile{}
		} else {
			fd.f = fd.diskFile()
		}
	}
	return fd.f
}

// fhFor is fh, spilling an in-memory file to disk first when it would grow
// past memFileMax.
func (fd *fileData) fhFor(end int64) cacheFile {
	f := fd.fh()
	if m, ok := f.(*memFile); ok && end > memFileMax {
		df := fd.diskFile()
		if len(m.buf) > 0 {
			if _, err := df.WriteAt(m.buf, 0); err != nil {
				fd.c.logf("cache file ino=%d: spill: %v", fd.ino, err)
			}
		}
		m.Close()
		fd.f = df
		return df
	}
	return f
}

// writeBehind: a streamed file is written up to end; its cache file's pages
// more than a window behind are written out and dropped (pagecache), so a
// copy of many GiB holds a few MiB of page cache. The chunks a write
// completes are read for the write-behind upload before that (wbQueue).
func (fd *fileData) writeBehind(end int64) {
	fd.mu.Lock()
	defer fd.mu.Unlock()
	if df, ok := fd.f.(*os.File); ok && fd.streamed && !fd.dropped {
		pagecache.WriteBehind(df, end)
	}
}

func (fd *fileData) diskFile() *os.File {
	f, err := os.OpenFile(fd.path, os.O_RDWR|os.O_CREATE, 0o600)
	if err == nil {
		fd.onDisk = true // closeIdle may close it: fh() reopens this file, never a fresh memFile
	}
	if err != nil {
		// every read/write of this op fails (EIO) instead of silently
		// hitting a stand-in file; the next op tries to open it again
		fd.c.logf("cache file ino=%d: %v", fd.ino, err)
		return os.NewFile(^uintptr(0), fd.path)
	}
	return f
}

// dropCache closes the cache file and deletes it if it is on disk (fd.mu
// held). With "memfile" the delete runs off the caller's path.
func (fd *fileData) dropCache() {
	if fd.f == nil {
		if fd.onDisk { // closed by closeIdle: the file is still there
			fd.onDisk = false
			os.Remove(fd.path)
		}
		return
	}
	df, onDisk := fd.f.(*os.File)
	if !onDisk {
		fd.f.Close() // memFile: returns its bytes to the budget
		fd.f = nil
		return
	}
	fd.f = nil
	fd.onDisk = false
	if fd.c.exp("memfile") {
		fd.c.reclaim(df, fd.path)
		return
	}
	df.Close()
	os.Remove(fd.path)
}

type deadFile struct {
	f    *os.File
	path string
}

// reclaim closes and deletes a dead cache file in the background: an
// unlink is then only map updates (rm -rf paid one local file delete per
// file on its critical path). Cache file names are never reused.
func (c *Client) reclaim(f *os.File, path string) {
	c.reclaimOnce.Do(func() {
		c.reclaimQ = make(chan deadFile, 1<<16)
		go func() {
			for d := range c.reclaimQ {
				d.f.Close()
				os.Remove(d.path)
			}
		}()
	})
	select {
	case c.reclaimQ <- deadFile{f, path}:
	default: // queue full: pay it inline
		f.Close()
		os.Remove(path)
	}
}
