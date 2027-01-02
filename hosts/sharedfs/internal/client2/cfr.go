package client2

// copy_file_range in the daemon (exp "cfr"). Without it go-fuse answers
// ENOTSUP and the kernel falls back to a splice copy: every copied file is a
// READ of the source and a WRITE of the destination through /dev/fuse (plus
// the killpriv getxattr of the write). Here the bytes move inside the
// daemon: one request per copy.

import (
	"context"
	"sync"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
)

// Only small sources are copied here: their bytes are in the daemon's
// memory anyway, and the per-file round trips dominate. A large source is
// left to the kernel's splice fallback, which reads it from the FUSE page
// cache instead of the daemon's cache file (cp -r of a clone with its pack:
// 3x slower through the daemon).
const (
	cfrMax       = 64 << 20 // per request; the kernel loops for the rest
	cfrSmallFile = 1 << 20
)

// srcSize: the source's size if cheap to know, else -1.
func srcSize(fh fs.FileHandle) int64 {
	switch h := fh.(type) {
	case *handle:
		h.fd.mu.Lock()
		defer h.fd.mu.Unlock()
		return h.fd.length()
	case fs.FileGetattrer:
		var a fuse.AttrOut
		if h.Getattr(context.Background(), &a) == 0 {
			return int64(a.Size)
		}
	}
	return -1
}

var cfrBufs = sync.Pool{New: func() any { b := make([]byte, cs); return &b }}

var _ fs.NodeCopyFileRanger = (*node)(nil)

// cfrCopy moves up to n bytes from rd at offIn to wr at offOut in 1 MiB
// steps; it stops at the source's EOF.
func cfrCopy(ctx context.Context, rd fs.FileReader, offIn uint64, wr fs.FileWriter, offOut uint64, n uint64) (uint32, syscall.Errno) {
	defer track("c:cfr").done()
	if n > cfrMax {
		n = cfrMax
	}
	bp := cfrBufs.Get().(*[]byte)
	defer cfrBufs.Put(bp)
	buf := (*bp)[:min(n, uint64(cs))]
	var done uint64
	for done < n {
		want := min(n-done, uint64(len(buf)))
		rr, errno := rd.Read(ctx, buf[:want], int64(offIn+done))
		if errno != 0 {
			if done > 0 {
				break
			}
			return 0, errno
		}
		b, st := rr.Bytes(buf[:want])
		rr.Done()
		if !st.Ok() {
			if done > 0 {
				break
			}
			return 0, syscall.EIO
		}
		if len(b) == 0 {
			break // EOF of the source
		}
		w, errno := wr.Write(ctx, b, int64(offOut+done))
		done += uint64(w)
		if errno != 0 {
			if done > 0 {
				break
			}
			return 0, errno
		}
		if uint64(len(b)) < want {
			break
		}
	}
	return uint32(done), 0
}

func cfrHandles(fhIn, fhOut fs.FileHandle) (fs.FileReader, fs.FileWriter, bool) {
	rd, ok1 := fhIn.(fs.FileReader)
	wr, ok2 := fhOut.(fs.FileWriter)
	return rd, wr, ok1 && ok2
}

func (n *node) CopyFileRange(ctx context.Context, fhIn fs.FileHandle, offIn uint64, out *fs.Inode, fhOut fs.FileHandle, offOut uint64, ln uint64, flags uint64) (uint32, syscall.Errno) {
	n.c.revalOther(ctx, "copy_file_range", n.ino)
	defer track("copy_file_range").done()
	if !n.c.exp("cfr") || flags != 0 {
		return 0, syscall.EOPNOTSUPP // the kernel copies through READ/WRITE
	}
	if h, ok := fhOut.(*handle); ok && !h.write {
		return 0, syscall.EBADF
	} else if ok && h.writeLost() {
		return 0, syscall.EIO // a lock taken through it was lost (locks.go)
	}
	if hi, ok1 := fhIn.(*handle); ok1 {
		if ho, ok2 := fhOut.(*handle); ok2 {
			if done, ok := cfrClone(hi, ho, offIn, offOut, ln); ok {
				return done, 0
			}
		}
	}
	rd, wr, ok := cfrHandles(fhIn, fhOut)
	if sz := srcSize(fhIn); !ok || sz < 0 || sz > cfrSmallFile {
		return 0, syscall.EOPNOTSUPP
	}
	return cfrCopy(ctx, rd, offIn, wr, offOut, ln)
}

// cfrClone: a whole-file copy of a clean, chunked shared file into an empty
// shared file takes the source's chunk list (content-addressed): no bytes
// are read, written, hashed or uploaded. The destination's next publish
// (close) names the same chunks; its cache holds none of them (reads fetch
// them). The source's version must be committed first, so the chunks are
// stored before anything can name them (flushFor = fsync's wait).
func cfrClone(src, dst *handle, offIn, offOut, ln uint64) (uint32, bool) {
	if offIn != 0 || offOut != 0 || src.fd == dst.fd || dst.append || !dst.write {
		return 0, false
	}
	c := src.n.c
	clean := func(s *fileData) bool {
		return s.have && !s.isDirty() && s.shasKnown && !s.baseInline && !s.lost && !s.gone &&
			len(s.shas) > 0 && len(s.shas) == s.nbase && s.size > cfrSmallFile && uint64(s.size) <= ln && s.size < 1<<32-1
	}
	s := src.fd
	s.mu.Lock()
	ok := clean(s)
	s.mu.Unlock()
	if !ok {
		return 0, false
	}
	if errno := c.flushFor(s.ino); errno != 0 {
		return 0, false
	}
	s.mu.Lock()
	if !clean(s) {
		s.mu.Unlock()
		return 0, false
	}
	shas := append([]string(nil), s.shas...)
	size := s.size
	s.mu.Unlock()
	d := dst.fd
	w := c.writeLock(dst)
	d.mu.Lock()
	defer d.mu.Unlock()
	if !d.have || d.size != 0 || d.isDirty() || d.lost || d.gone || len(d.pre) > 0 {
		return 0, false
	}
	if err := d.fhFor(size).Truncate(size); err != nil {
		return 0, false
	}
	d.changes(dst)
	d.shas, d.shasKnown, d.baseInline, d.nbase = shas, true, false, len(shas)
	d.oldShas, d.known = nil, nil
	d.size = size
	d.present = make([]bool, len(shas))
	d.sizeDirty, d.cut = true, 0 // the next publish names the chunks
	d.noteLockedSize(w, 0)
	d.mtime = time.Now().UnixNano()
	d.lastEnd = -1
	c.stats.cfrClones.Add(1)
	return uint32(size), true
}
