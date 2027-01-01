package client2

// Page-cache write-backs carry only the bytes that changed.
//
// The kernel writes a page written through a shared mmap back whole (a
// WRITE flagged WRITE_CACHE), so a mount that changed 4 bytes of the page
// also sends the 4092 it did not change, as they were when it read them.
// Two mounts changing different bytes of one page under different byte
// locks (SQLite: a reader's read mark under READ(i) while the writer
// rewrites the WAL index header under WRITE, both in the -shm's first
// page) then each publish their old copy of the other's bytes, and the
// later publish drops the other's change. So this mount keeps, for a small
// file open for writing, each page as the kernel last read it (base), and
// a write-back sends only the runs that differ from it: a publish then lays
// only those over another mount's version (mergeSpans), as for write(2).

import (
	"os"

	"github.com/hanwen/go-fuse/v2/fuse"
)

var pageSize = int64(os.Getpagesize())

// pageBaseMax: files past this size keep no bases (a write-back of theirs
// is sent whole, as before). A -shm is 32 KiB per 4096 WAL frames.
const pageBaseMax = 8 << 20

// notePageRead records the pages a READ of [off, off+len(dest)) filled in
// the kernel (bytes past n are zeros there: a short read). fd.mu not held.
func (fd *fileData) notePageRead(off int64, dest []byte, n int) {
	if off%pageSize != 0 {
		return // not a page-cache fill (direct I/O)
	}
	fd.mu.Lock()
	defer fd.mu.Unlock()
	if fd.writers == 0 || fd.size > pageBaseMax {
		return
	}
	if fd.pages == nil {
		fd.pages = map[int64][]byte{}
	}
	for p := int64(0); p < int64(len(dest)); p += pageSize {
		b := make([]byte, pageSize)
		if p < int64(n) {
			copy(b, dest[p:min(int64(n), p+pageSize)])
		}
		fd.pages[(off+p)/pageSize] = b
	}
}

// notePageWrite lays a write's bytes over the bases of the pages it covers:
// the kernel's copy of a cached page has them too. fd.mu held.
func (fd *fileData) notePageWrite(off int64, data []byte) {
	if fd.pages == nil {
		return
	}
	for len(data) > 0 {
		p, in := off/pageSize, off%pageSize
		k := min(int64(len(data)), pageSize-in)
		if b := fd.pages[p]; b != nil {
			copy(b[in:], data[:k])
		}
		off, data = off+k, data[k:]
	}
}

// notePageTruncate: the kernel drops the pages past n and zeros the rest
// of the page n falls in. fd.mu held.
func (fd *fileData) notePageTruncate(n int64) {
	for p, b := range fd.pages {
		switch {
		case p*pageSize >= n:
			delete(fd.pages, p)
		case (p+1)*pageSize > n:
			clear(b[n-p*pageSize:])
		}
	}
}

// changedRuns: the runs of a write-back of data at off (page aligned) that
// differ from the bases; a page with no base is one run.
func (fd *fileData) changedRuns(off int64, data []byte) [][2]int {
	fd.mu.Lock()
	defer fd.mu.Unlock()
	if fd.pages == nil || off%pageSize != 0 {
		return [][2]int{{0, len(data)}}
	}
	var runs [][2]int
	add := func(a, b int) {
		if n := len(runs); n > 0 && runs[n-1][1] == a {
			runs[n-1][1] = b
			return
		}
		runs = append(runs, [2]int{a, b})
	}
	for p := 0; p < len(data); p += int(pageSize) {
		e := min(len(data), p+int(pageSize))
		base := fd.pages[(off+int64(p))/pageSize]
		if base == nil {
			add(p, e)
			continue
		}
		for i := p; i < e; {
			if data[i] == base[i-p] {
				i++
				continue
			}
			j := i + 1
			for j < e && data[j] != base[j-p] {
				j++
			}
			add(i, j)
			i = j
		}
	}
	return runs
}

// cacheWrite sends a page-cache write-back as the runs that changed.
func (r *lockRaw) cacheWrite(cancel <-chan struct{}, in *fuse.WriteIn, data []byte) (uint32, fuse.Status) {
	r.c.mu.Lock()
	fd := r.c.files[in.NodeId]
	r.c.mu.Unlock()
	if fd == nil {
		return r.RawFileSystem.Writev(cancel, in, [][]byte{data})
	}
	runs := fd.changedRuns(int64(in.Offset), data)
	if len(runs) == 1 && runs[0] == [2]int{0, len(data)} {
		return r.RawFileSystem.Writev(cancel, in, [][]byte{data})
	}
	for _, run := range runs {
		part := *in
		part.Offset = in.Offset + uint64(run[0])
		part.Size = uint32(run[1] - run[0])
		if _, st := r.RawFileSystem.Writev(cancel, &part, [][]byte{data[run[0]:run[1]]}); !st.Ok() {
			return 0, st
		}
	}
	r.c.stats.pageRuns.Add(int64(len(runs)))
	return uint32(len(data)), fuse.OK
}

func (r *lockRaw) Writev(cancel <-chan struct{}, in *fuse.WriteIn, data [][]byte) (uint32, fuse.Status) {
	if in.WriteFlags&fuse.WRITE_CACHE == 0 {
		return r.RawFileSystem.Writev(cancel, in, data)
	}
	if len(data) == 1 {
		return r.cacheWrite(cancel, in, data[0])
	}
	var b []byte
	for _, d := range data {
		b = append(b, d...)
	}
	return r.cacheWrite(cancel, in, b)
}
