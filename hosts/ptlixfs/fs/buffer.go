package fs

import (
	"container/list"
	"sync"
)

// The write model.
//
// Lix stores `lix_file.content` as whole bytes in one SQL row. There is no
// partial write, no append, no truncate and no ranged read at the SQL layer.
// The only expressible mutation is "replace the entire content of this row".
//
// So ptlixfs buffers:
//
//	open()   -> GET the whole file into memory
//	pread()  -> served from the buffer
//	pwrite() -> applied to the buffer (growing it with zeros for a sparse write)
//	flush()/release()/fsync() -> PUT the whole buffer back
//
// The cost is exact and unavoidable: one flush is O(filesize) bytes on the
// wire and O(filesize) resident memory while the file is open, no matter how
// few bytes changed. Writing one byte at offset 0 of a 64 MiB file transfers
// 64 MiB. A program that appends a line and fsyncs in a loop transfers the
// whole file per iteration; over N appends that is O(N * filesize) total.
//
// The functions below are the pure part of that model, kept separate so they
// can be tested without a daemon or a mount.

// writeAt applies a pwrite to buf, growing it (zero-filled) if off is beyond
// the current end. It returns the possibly-reallocated buffer.
func writeAt(buf []byte, data []byte, off int64) []byte {
	if off < 0 {
		return buf
	}
	end := off + int64(len(data))
	if end > int64(len(buf)) {
		if end > int64(cap(buf)) {
			grown := make([]byte, end, growCap(int64(cap(buf)), end))
			copy(grown, buf)
			buf = grown
		} else {
			// Extend into spare capacity, zeroing the gap we are about to expose.
			old := int64(len(buf))
			buf = buf[:end]
			for i := old; i < off; i++ {
				buf[i] = 0
			}
		}
	}
	copy(buf[off:], data)
	return buf
}

// growCap picks a new capacity: double until it covers `need`, so a sequential
// append pattern does not realloc on every write.
func growCap(cur, need int64) int64 {
	if cur < 4096 {
		cur = 4096
	}
	for cur < need {
		cur *= 2
	}
	return cur
}

// readAt copies from buf into dest at off, returning the byte count. A read
// wholly past the end returns 0 (EOF), which is what POSIX requires.
func readAt(buf []byte, dest []byte, off int64) int {
	if off < 0 || off >= int64(len(buf)) {
		return 0
	}
	return copy(dest, buf[off:])
}

// truncateBuf resizes buf to size, zero-filling any extension.
func truncateBuf(buf []byte, size int64) []byte {
	if size < 0 {
		size = 0
	}
	if size <= int64(len(buf)) {
		return buf[:size]
	}
	return truncateGrow(buf, size)
}

// truncateGrow is the grow half of truncateBuf, split out so the zero-fill is
// testable on its own.
func truncateGrow(buf []byte, size int64) []byte {
	if size <= int64(len(buf)) {
		return buf[:size]
	}
	if size > int64(cap(buf)) {
		grown := make([]byte, size, growCap(int64(cap(buf)), size))
		copy(grown, buf)
		return grown
	}
	old := len(buf)
	buf = buf[:size]
	for i := old; i < int(size); i++ {
		buf[i] = 0
	}
	return buf
}

// ------------------------------------------------------------ content cache

// contentCache is a byte-capped LRU of whole-file contents for files that are
// not currently open. It exists so that `grep -r` over a tree does not re-GET
// every file it already read, and so a close/open pair is cheap.
//
// An entry is only reused when the daemon's current etag matches the etag the
// bytes were fetched with, so a write by another host is never served stale
// from this cache. If the daemon returns no etag the entry is not cached at
// all — a cache with no validator is a correctness bug, not an optimisation.
type contentCache struct {
	mu      sync.Mutex
	cap     int64
	used    int64
	ll      *list.List
	entries map[string]*list.Element
}

type cacheEntry struct {
	path string
	etag string
	data []byte
}

func newContentCache(capBytes int64) *contentCache {
	if capBytes < 0 {
		capBytes = 0
	}
	return &contentCache{cap: capBytes, ll: list.New(), entries: map[string]*list.Element{}}
}

// get returns the cached bytes for path if the etag matches.
func (c *contentCache) get(path, etag string) ([]byte, bool) {
	if c == nil || c.cap == 0 || etag == "" {
		return nil, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	el, ok := c.entries[path]
	if !ok {
		return nil, false
	}
	ce := el.Value.(*cacheEntry)
	if ce.etag != etag {
		c.removeLocked(el)
		return nil, false
	}
	c.ll.MoveToFront(el)
	return ce.data, true
}

// put stores bytes for path. An entry larger than the whole cap is dropped
// rather than evicting everything else for one file.
func (c *contentCache) put(path, etag string, data []byte) {
	if c == nil || c.cap == 0 || etag == "" {
		return
	}
	sz := int64(len(data))
	if sz > c.cap {
		return
	}
	cp := make([]byte, len(data))
	copy(cp, data)

	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.entries[path]; ok {
		c.removeLocked(el)
	}
	el := c.ll.PushFront(&cacheEntry{path: path, etag: etag, data: cp})
	c.entries[path] = el
	c.used += sz
	for c.used > c.cap {
		back := c.ll.Back()
		if back == nil {
			break
		}
		c.removeLocked(back)
	}
}

// invalidate drops path (and, for a directory rename, everything under it).
func (c *contentCache) invalidate(path string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.entries[path]; ok {
		c.removeLocked(el)
	}
}

func (c *contentCache) invalidatePrefix(dir string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for p, el := range c.entries {
		if HasPrefixDir(dir, p) {
			c.removeLocked(el)
		}
	}
}

func (c *contentCache) removeLocked(el *list.Element) {
	ce := el.Value.(*cacheEntry)
	c.ll.Remove(el)
	delete(c.entries, ce.path)
	c.used -= int64(len(ce.data))
	if c.used < 0 {
		c.used = 0
	}
}

func (c *contentCache) stats() (used, capacity int64, n int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.used, c.cap, len(c.entries)
}
