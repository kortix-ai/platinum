package volgw

import (
	"context"
	"fmt"
	"io"
	"strings"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// FileEntry is the API FileEntry (contract 4.1).
type FileEntry struct {
	Path  string `json:"path"`
	Type  string `json:"type"`
	Size  uint64 `json:"size"`
	Mtime int64  `json:"mtime"` // unix ms
	// Listings also carry what a mount needs to show an entry without a
	// stat per file (clients/ptfs). Stat sets its own fields of the same
	// names, which take precedence in its JSON.
	Mode          uint32  `json:"mode,omitempty"`
	UID           uint32  `json:"uid"`
	GID           uint32  `json:"gid"`
	SymlinkTarget *string `json:"symlinkTarget,omitempty"`
}

// Stat is the API Stat.
type Stat struct {
	FileEntry
	Mode          uint32  `json:"mode"`
	UID           uint32  `json:"uid"`
	GID           uint32  `json:"gid"`
	SymlinkTarget *string `json:"symlinkTarget"`
	Version       string  `json:"version"`
	CommitID      string  `json:"commitId"`
}

// ListResult is the list response.
type ListResult struct {
	Entries    []FileEntry `json:"entries"`
	NextCursor *string     `json:"nextCursor"`
	CommitID   string      `json:"commitId"`
}

func fileEntry(e *volimg.Entry) FileEntry {
	size := e.Size
	if e.Type == volimg.TypeDir {
		size = 0
	}
	fe := FileEntry{Path: "/" + e.Path, Type: typeName(e.Type), Size: size, Mtime: e.MtimeNs / 1_000_000,
		Mode: e.Mode & 0o7777, UID: e.UID, GID: e.GID}
	if e.Type == volimg.TypeSymlink {
		t := e.Target
		fe.SymlinkTarget = &t
	}
	return fe
}

func (g *Gateway) index(ctx context.Context, org, vol string, ref volimg.CommitRef) (*volimg.Index, error) {
	return volimg.LoadIndex(ctx, g.cfg.Store, org, vol, ref)
}

// List lists a directory (recursive: every descendant) from a commit's index.
func (g *Gateway) List(ctx context.Context, org, vol string, ref volimg.CommitRef, p string, recursive bool, limit int, cursor string) (*ListResult, error) {
	if limit <= 0 || limit > 10000 {
		limit = 1000
	}
	idx, err := g.index(ctx, org, vol, ref)
	if err != nil {
		return nil, err
	}
	d, ok, err := idx.Lookup(ctx, p)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, pathNotFound(p)
	}
	if d.Type != volimg.TypeDir {
		return nil, notADir(p)
	}
	// An encrypted directory's children are named in ciphertext: refused,
	// never presented as names (recursive listings check each entry below).
	guard, err := g.nameGuard(ctx, org, vol, ref)
	if err != nil {
		return nil, err
	}
	if err := guardRefusal(guard.Names(d), d); err != nil {
		return nil, err
	}
	after := ""
	if cursor != "" {
		c, err := volimg.CleanPath(cursor)
		if err != nil || !volimg.IsUnder(c, p) || c == p {
			return nil, badRequest("bad cursor")
		}
		after = c
	}
	res := &ListResult{Entries: []FileEntry{}, CommitID: ref.CommitID}
	var last string
	if !recursive {
		kids, err := idx.Children(ctx, p, after, limit+1)
		if err != nil {
			return nil, err
		}
		for i := range kids {
			if len(res.Entries) == limit {
				c := "/" + last
				res.NextCursor = &c
				break
			}
			res.Entries = append(res.Entries, fileEntry(&kids[i]))
			last = kids[i].Path
		}
		return res, nil
	}
	from := p
	if after != "" {
		from = after + "\x00"
	}
	prefix := ""
	if p != "" {
		prefix = p + "/"
	}
	it := idx.Seek(ctx, from)
	for {
		e := it.Next()
		if e == nil {
			if err := it.Err(); err != nil {
				return nil, err
			}
			break
		}
		if e.Path == p {
			continue
		}
		if !strings.HasPrefix(e.Path, prefix) {
			if e.Path >= p+"0" && p != "" {
				break
			}
			continue
		}
		if len(res.Entries) == limit {
			c := "/" + last
			res.NextCursor = &c
			break
		}
		if err := guardRefusal(guard.Encrypted(e), e); err != nil {
			return nil, err
		}
		res.Entries = append(res.Entries, fileEntry(e))
		last = e.Path
	}
	return res, nil
}

// Stat returns one entry.
func (g *Gateway) Stat(ctx context.Context, org, vol string, ref volimg.CommitRef, p string) (*Stat, error) {
	idx, err := g.index(ctx, org, vol, ref)
	if err != nil {
		return nil, err
	}
	e, ok, err := idx.Lookup(ctx, p)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, pathNotFound(p)
	}
	guard, err := g.nameGuard(ctx, org, vol, ref)
	if err != nil {
		return nil, err
	}
	if err := guardRefusal(guard.Encrypted(e), e); err != nil {
		return nil, err
	}
	st := &Stat{FileEntry: fileEntry(e), Mode: e.Mode & 0o7777, UID: e.UID, GID: e.GID,
		Version: volimg.VidString(e.Vid), CommitID: ref.CommitID}
	if e.Type == volimg.TypeSymlink {
		t := e.Target
		st.SymlinkTarget = &t
	}
	return st, nil
}

// Lookup returns the index entry for p (used by Read to set headers first).
func (g *Gateway) Lookup(ctx context.Context, org, vol string, ref volimg.CommitRef, p string) (*volimg.Entry, error) {
	idx, err := g.index(ctx, org, vol, ref)
	if err != nil {
		return nil, err
	}
	e, ok, err := idx.Lookup(ctx, p)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, pathNotFound(p)
	}
	if e.Type != volimg.TypeFile {
		return nil, notAFile(p, e.Type)
	}
	return e, nil
}

// readAhead is how many image blocks a read keeps in flight.
const readAhead = 16

// io.Writer must not modify or retain its input. Every read can share these
// immutable zeros, including allocated file extents in all-hole image blocks.
var readZeros [volimg.BlockSize]byte

// contentRefusal is why e's bytes must not be answered from img by its
// extents, or nil: an inode that keeps its bytes inside itself (inline_data)
// or holds ciphertext (encrypt) would read as zeros or as ciphertext
// (volimg.Ext4Guard). Every content read of the gateway (Read, and through it
// the host's sync and log apply) checks here, and so do putFromSide's copies
// (merges, sub_path images).
func (g *Gateway) contentRefusal(ctx context.Context, org string, img *volimg.ImageMap, e *volimg.Entry) error {
	guard, err := volimg.ImageGuardIfNeeded(ctx, g.cfg.Store, org, img)
	if err != nil {
		return err
	}
	return guardRefusal(guard.Content(e), e)
}

// nameGuard is the guard of a commit's image for presenting names: nil (which
// refuses nothing) unless the image carries encrypt or inline_data.
func (g *Gateway) nameGuard(ctx context.Context, org, vol string, ref volimg.CommitRef) (*volimg.Ext4Guard, error) {
	img, err := volimg.LoadImage(ctx, g.cfg.Store, org, vol, ref)
	if err != nil {
		return nil, err
	}
	return volimg.ImageGuardIfNeeded(ctx, g.cfg.Store, org, img)
}

// guardRefusal is a guard's refusal as the gateway's answer.
func guardRefusal(err error, e *volimg.Entry) error {
	if err == nil {
		return nil
	}
	return ext4Refused(err, map[string]any{"path": e.Path})
}

// Read streams file bytes [off, off+n) of e straight from image blocks,
// fetching up to readAhead blocks ahead in parallel.
func (g *Gateway) Read(ctx context.Context, org string, img *volimg.ImageMap, e *volimg.Entry, off, n int64, w io.Writer) error {
	if err := g.contentRefusal(ctx, org, img, e); err != nil {
		return err
	}
	end := min(off+n, int64(e.Size))
	if off >= end {
		return nil
	}
	// Plan the pieces: (image offset or hole, length) in file order.
	type piece struct {
		img  int64 // -1: hole
		n    int64
		blk  int64
		boff int64
	}
	var pieces []piece
	pos := off
	for pos < end {
		var found *volimg.Extent
		for i := range e.Extents {
			x := &e.Extents[i]
			if uint64(pos) >= x.FileOff && uint64(pos) < x.FileOff+x.Len {
				found = x
				break
			}
		}
		if found == nil {
			// A hole up to the next extent (or the end).
			next := end
			for _, x := range e.Extents {
				if int64(x.FileOff) > pos && int64(x.FileOff) < next {
					next = int64(x.FileOff)
				}
			}
			pieces = append(pieces, piece{img: -1, n: next - pos})
			pos = next
			continue
		}
		imo := int64(found.ImageOff) + pos - int64(found.FileOff)
		if found.ImageOff >= uint64(img.Desc.SizeBytes) || imo < 0 || imo >= img.Desc.SizeBytes {
			// The index describes a guest-written image: never trust an
			// extent to lie inside it.
			return fmt.Errorf("volgw: extent of %s outside the image", e.Path)
		}
		take := min(end, int64(found.FileOff+found.Len)) - pos
		take = min(take, volimg.BlockSize-imo%volimg.BlockSize)
		pieces = append(pieces, piece{img: imo, n: take, blk: imo / volimg.BlockSize, boff: imo % volimg.BlockSize})
		pos += take
	}
	type fetched struct {
		b   []byte
		err error
	}
	inflight := map[int64]chan fetched{}
	fetch := func(blk int64) chan fetched {
		if ch, ok := inflight[blk]; ok {
			return ch
		}
		ch := make(chan fetched, 1)
		inflight[blk] = ch
		sha, ok := img.BlockSHA(blk)
		if !ok {
			ch <- fetched{}
			return ch
		}
		go func() {
			var b []byte
			err := volimg.Safely(func() (err error) {
				b, err = g.cfg.Store.Get(ctx, org, sha.String())
				return err
			})
			if err == nil && len(b) != volimg.BlockSize {
				// A sha names bytes, not a length: never slice past them.
				err = fmt.Errorf("volgw: block %s is %d bytes, not an image block", sha, len(b))
			}
			ch <- fetched{b, err}
		}()
		return ch
	}
	zero := readZeros[:64<<10]
	next := 0 // next piece to prefetch
	for i, p := range pieces {
		for next = max(next, i); next < len(pieces) && len(inflight) < readAhead; next++ {
			if pieces[next].img >= 0 {
				fetch(pieces[next].blk)
			}
		}
		if p.img < 0 {
			for left := p.n; left > 0; {
				k := min(left, int64(len(zero)))
				if _, err := w.Write(zero[:k]); err != nil {
					return err
				}
				left -= k
			}
			continue
		}
		f := <-fetch(p.blk)
		// Keep the result for later pieces of the same block.
		ch := make(chan fetched, 1)
		ch <- f
		inflight[p.blk] = ch
		if f.err != nil {
			return f.err
		}
		var chunk []byte
		if f.b == nil {
			chunk = readZeros[:p.n]
		} else {
			chunk = f.b[p.boff : p.boff+p.n]
		}
		if _, err := w.Write(chunk); err != nil {
			return err
		}
		// A file hole has no image block. Retain the fetched block when
		// the next mapped piece still uses it, even across a hole.
		nextMapped := i + 1
		for nextMapped < len(pieces) && pieces[nextMapped].img < 0 {
			nextMapped++
		}
		if nextMapped == len(pieces) || pieces[nextMapped].blk != p.blk {
			delete(inflight, p.blk)
		}
	}
	return nil
}
