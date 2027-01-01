package volimg

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"sort"
)

// FileSource is the content of a file being written into a scratch image.
type FileSource interface {
	Size() int64
	// Runs are the file ranges holding data (fs-block aligned), each with
	// the physical phase (fs blocks modulo 1 MiB) that lets whole image
	// blocks be shared with the source. NoPhase: no preference.
	Runs() []SourceRun
	// Share returns a stored block whose 1 MiB equals the file bytes
	// [off, off+1 MiB), when one exists.
	Share(off int64) (SHA, bool)
	// ReadAt reads file bytes; holes and bytes past the end read as zero.
	ReadAt(p []byte, off int64) (int, error)
}

// SourceRun is one data range of a FileSource.
type SourceRun struct {
	Off, Len int64
	Phase    uint32
}

// ImageFile is a file inside an image, described by its index entry.
type ImageFile struct {
	Img interface {
		ReadAt(p []byte, off int64) (int, error)
	}
	// BlockSHA returns the stored sha of an image block when the block is
	// clean (not only in memory); a hole is the zero sha.
	BlockSHA func(i int64) (SHA, bool)
	Entry    *Entry
}

func (f *ImageFile) Size() int64 { return int64(f.Entry.Size) }

func (f *ImageFile) Runs() []SourceRun {
	var out []SourceRun
	size := f.Size()
	for _, x := range f.Entry.Extents {
		off := int64(x.FileOff)
		if off >= size {
			break
		}
		n := min(int64(x.Len), roundUp(size, FSBlockSize)-off)
		out = append(out, SourceRun{Off: off, Len: n, Phase: uint32((x.ImageOff / FSBlockSize) % (BlockSize / FSBlockSize))})
	}
	return out
}

func (f *ImageFile) Share(off int64) (SHA, bool) {
	if f.BlockSHA == nil || off+BlockSize > f.Size() {
		return SHA{}, false
	}
	for _, x := range f.Entry.Extents {
		xo := int64(x.FileOff)
		if off >= xo && off+BlockSize <= xo+int64(x.Len) {
			img := int64(x.ImageOff) + off - xo
			if img%BlockSize != 0 {
				return SHA{}, false
			}
			return f.BlockSHA(img / BlockSize)
		}
	}
	return SHA{}, false
}

func (f *ImageFile) ReadAt(p []byte, off int64) (int, error) {
	clear(p)
	end := off + int64(len(p))
	for _, x := range f.Entry.Extents {
		xo, xl := int64(x.FileOff), int64(x.Len)
		lo, hi := max(off, xo), min(end, xo+xl, f.Size())
		if lo >= hi {
			continue
		}
		if _, err := f.Img.ReadAt(p[lo-off:hi-off], int64(x.ImageOff)+lo-xo); err != nil {
			return 0, err
		}
	}
	return len(p), nil
}

// ChunkedFile is file content given as 1 MiB chunk shas (the upload
// protocol): chunk k covers file bytes [k MiB, (k+1) MiB), the last one may
// be short, and every full chunk is an image block as-is.
type ChunkedFile struct {
	Ctx    context.Context
	St     BlockStore
	Org    string
	Len    int64
	Chunks []SHA // zero sha: all-zero chunk
}

func (c *ChunkedFile) Size() int64 { return c.Len }

func (c *ChunkedFile) Runs() []SourceRun {
	if c.Len == 0 {
		return nil
	}
	return []SourceRun{{Off: 0, Len: roundUp(c.Len, FSBlockSize), Phase: 0}}
}

func (c *ChunkedFile) Share(off int64) (SHA, bool) {
	k := off / BlockSize
	if off%BlockSize != 0 || off+BlockSize > c.Len || int(k) >= len(c.Chunks) {
		return SHA{}, false
	}
	return c.Chunks[k], true
}

func (c *ChunkedFile) ReadAt(p []byte, off int64) (int, error) {
	clear(p)
	n := 0
	for n < len(p) {
		pos := off + int64(n)
		if pos >= c.Len {
			break
		}
		k := pos / BlockSize
		bo := pos % BlockSize
		want := min(int64(len(p)-n), BlockSize-bo, c.Len-pos)
		if int(k) < len(c.Chunks) && !c.Chunks[k].IsZero() {
			raw, err := c.St.Get(c.Ctx, c.Org, c.Chunks[k].String())
			if err != nil {
				return n, err
			}
			if bo < int64(len(raw)) {
				copy(p[n:n+int(want)], raw[bo:])
			}
		}
		n += int(want)
	}
	return len(p), nil
}

// BytesFile is in-memory content (a single PUT). Chunks that were already
// stored are listed in Stored so they can be shared.
type BytesFile struct {
	Data   []byte
	Stored map[int64]SHA // chunk index -> sha of a stored full chunk
}

func (b *BytesFile) Size() int64 { return int64(len(b.Data)) }
func (b *BytesFile) Runs() []SourceRun {
	if len(b.Data) == 0 {
		return nil
	}
	return []SourceRun{{Off: 0, Len: roundUp(int64(len(b.Data)), FSBlockSize), Phase: 0}}
}
func (b *BytesFile) Share(off int64) (SHA, bool) {
	if off%BlockSize != 0 {
		return SHA{}, false
	}
	s, ok := b.Stored[off/BlockSize]
	return s, ok
}
func (b *BytesFile) ReadAt(p []byte, off int64) (int, error) {
	clear(p)
	if off < int64(len(b.Data)) {
		copy(p, b.Data[off:])
	}
	return len(p), nil
}

func roundUp(n, to int64) int64 { return (n + to - 1) / to * to }

// WriteStats counts how file content reached the scratch image.
type WriteStats struct {
	SharedBlocks int
	CopiedBytes  int64
}

// WriteFile creates path as a regular file with src's content: runs are
// allocated at the source's phase, whole image blocks the source already
// stores are assigned (no bytes move), everything else is copied.
func WriteFile(fs *Volfs, img *Layered, path string, a Attrs, src FileSource, ws *WriteStats) (*Entry, error) {
	size := src.Size()
	// A phased run goes to pt-volfs one 1 MiB piece at a time, each with its
	// own aligned goal. ext2fs_fallocate fills a longer piece from its goal
	// and, where group metadata cuts the free space, carries on at the next
	// free block, off the 1 MiB grid: the rest of that piece could then share
	// no block, and every one of its chunks was copied (measured: 89 of 256
	// shared for a 256 MiB upload, 58 s of serial S3 reads for 1 GiB).
	// Contiguous pieces still merge into one extent. Unphased runs keep
	// 64 MiB pieces.
	piece := uint64((64 << 20) / FSBlockSize)
	var runs []AllocRun
	for _, r := range src.Runs() {
		if r.Len <= 0 {
			continue
		}
		lb := uint64(r.Off / FSBlockSize)
		end := uint64(roundUp(r.Off+r.Len, FSBlockSize) / FSBlockSize)
		phase := r.Phase
		if size < BlockSize {
			phase = NoPhase // nothing to share; do not spend alignment slack
		}
		step := piece
		if phase != NoPhase {
			step = BlockSize / FSBlockSize
		}
		for lb < end {
			nb := min(end-lb, step)
			runs = append(runs, AllocRun{LBlk: lb, NBlk: nb, Phase: phase})
			lb += nb
		}
	}
	e, err := fs.Create(path, a, uint64(size), runs)
	if err != nil {
		return nil, err
	}
	if err := fillFile(img, e, src, ws); err != nil {
		return nil, err
	}
	return e, nil
}

func fillFile(img *Layered, e *Entry, src FileSource, ws *WriteStats) error {
	size := src.Size()
	limit := roundUp(size, FSBlockSize)
	buf := make([]byte, BlockSize)
	exts := append([]Extent(nil), e.Extents...)
	sort.Slice(exts, func(i, j int) bool { return exts[i].FileOff < exts[j].FileOff })
	for _, x := range exts {
		pos := int64(x.FileOff)
		end := min(int64(x.FileOff+x.Len), limit)
		for pos < end {
			imgOff := int64(x.ImageOff) + pos - int64(x.FileOff)
			bo := imgOff % BlockSize
			if bo == 0 && end-pos >= BlockSize && pos+BlockSize <= size {
				if sha, ok := src.Share(pos); ok {
					img.Assign(imgOff/BlockSize, sha)
					if ws != nil {
						ws.SharedBlocks++
					}
					pos += BlockSize
					continue
				}
			}
			n := min(BlockSize-bo, end-pos)
			b := buf[:n]
			if _, err := src.ReadAt(b, pos); err != nil && !errors.Is(err, io.EOF) {
				return fmt.Errorf("volimg: read source: %w", err)
			}
			if pos+n > size { // the tail of the last block reads as zeros
				clear(b[max(size-pos, 0):])
			}
			if _, err := img.WriteAt(b, imgOff); err != nil {
				return err
			}
			if ws != nil {
				ws.CopiedBytes += n
			}
			pos += n
		}
	}
	return nil
}

// PutEntry writes a non-file entry (dir, symlink, fifo, socket, device) with
// e's metadata. An existing dir at path only gets its metadata replaced.
func PutEntry(fs *Volfs, path string, e *Entry) (*Entry, error) {
	a := AttrsOf(e)
	var out *Entry
	var err error
	switch e.Type {
	case TypeDir:
		out, err = fs.Stat(path)
		if err != nil {
			if !isNotFound(err) {
				return nil, err
			}
			out, err = fs.Mkdir(path, a)
		} else if out.Type != TypeDir {
			return nil, fmt.Errorf("volimg: %s exists and is not a dir", path)
		}
	case TypeSymlink:
		out, err = fs.Symlink(path, e.Target, a)
	case TypeFile:
		return nil, errors.New("volimg: PutEntry of a regular file")
	default:
		a.Mode = e.Mode
		out, err = fs.Mknod(path, a)
	}
	if err != nil {
		return nil, err
	}
	if len(e.Xattrs) > 0 || len(out.Xattrs) > 0 || out.Mode&0o7777 != e.Mode&0o7777 || out.UID != e.UID ||
		out.GID != e.GID || out.MtimeNs != e.MtimeNs {
		out, err = fs.SetAttr(path, a, true, e.Xattrs)
	}
	return out, err
}

// SameFileBytes reports whether two files hold the same bytes: a whole
// image block both store is compared by its sha, the rest byte by byte.
// maxRead bounds the bytes read from each file, not the file's size: the
// shas are compared first, and a file whose unshared blocks come to more
// than maxRead reads as different (false) without a byte read. A large file
// whose blocks both sides share (a version only re-owned or touched) is
// compared whole for the cost of its edges.
func SameFileBytes(a, b *ImageFile, maxRead int64) (bool, error) {
	if a.Size() != b.Size() {
		return false, nil
	}
	var reads []int64
	var toRead int64
	for off := int64(0); off < a.Size(); off += BlockSize {
		if sa, ok := a.Share(off); ok {
			if sb, ok := b.Share(off); ok {
				if sa != sb {
					return false, nil
				}
				continue
			}
		}
		reads = append(reads, off)
		if toRead += min(BlockSize, a.Size()-off); toRead > maxRead {
			return false, nil
		}
	}
	ba, bb := make([]byte, BlockSize), make([]byte, BlockSize)
	for _, off := range reads {
		n := min(BlockSize, a.Size()-off)
		if _, err := a.ReadAt(ba[:n], off); err != nil {
			return false, err
		}
		if _, err := b.ReadAt(bb[:n], off); err != nil {
			return false, err
		}
		if !bytes.Equal(ba[:n], bb[:n]) {
			return false, nil
		}
	}
	return true, nil
}
