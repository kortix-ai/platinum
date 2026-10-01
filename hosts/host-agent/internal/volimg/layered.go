package volimg

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"syscall"
)

// Layered is a writable scratch image over an immutable ImageMap. Writes copy
// the 1 MiB block up into memory; Assign points a whole block at an existing
// sha without moving bytes (block sharing). The gateway and the merge actor
// apply pt-volfs changes to it, then Publish uploads what changed.
type Layered struct {
	ctx   context.Context
	st    BlockStore
	org   string
	base  *ImageMap
	limit int64

	mu       sync.Mutex
	dirty    map[int64][]byte
	assigned map[int64]SHA // zero sha: hole
	used     int64

	Fetched atomic.Int64 // blocks read from the store
}

// ErrScratchFull means a single mutation touched more blocks than the scratch
// budget allows.
var ErrScratchFull = errors.New("volimg: scratch image over budget")

// NewLayered opens a scratch image. limit bounds the copied-up bytes held in
// memory (default 1 GiB).
func NewLayered(ctx context.Context, st BlockStore, org string, base *ImageMap, limit int64) *Layered {
	if limit <= 0 {
		limit = 1 << 30
	}
	return &Layered{ctx: ctx, st: st, org: org, base: base, limit: limit,
		dirty: map[int64][]byte{}, assigned: map[int64]SHA{}}
}

// Size is the image size in bytes.
func (l *Layered) Size() int64 { return l.base.Desc.SizeBytes }

// Base is the image the scratch started from.
func (l *Layered) Base() *ImageMap { return l.base }

// Org is the org whose namespace backs the image.
func (l *Layered) Org() string { return l.org }

// Store is the backing store.
func (l *Layered) Store() BlockStore { return l.st }

func (l *Layered) fetch(sha SHA) ([]byte, error) {
	l.Fetched.Add(1)
	raw, err := l.st.Get(l.ctx, l.org, sha.String())
	if err != nil {
		return nil, err
	}
	// The sha names the bytes, not their length: an upload tail stored
	// under the same namespace is short, and an image block never is.
	if len(raw) != BlockSize {
		return nil, fmt.Errorf("volimg: block %s is %d bytes, not an image block: %w", sha, len(raw), syscall.EIO)
	}
	return raw, nil
}

// blockSource returns the current content source of block i without copying:
// the dirty buffer, or the sha (zero = hole).
func (l *Layered) blockSource(i int64) ([]byte, SHA) {
	if b, ok := l.dirty[i]; ok {
		return b, SHA{}
	}
	if s, ok := l.assigned[i]; ok {
		return nil, s
	}
	s, _ := l.base.BlockSHA(i)
	return nil, s
}

// CurrentSHA reports the sha block i would publish with if it is not dirty.
// dirty=true means its content lives in memory.
func (l *Layered) CurrentSHA(i int64) (sha SHA, dirty bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	b, s := l.blockSource(i)
	return s, b != nil
}

// ReadAt reads image bytes. Holes read as zeros.
func (l *Layered) ReadAt(p []byte, off int64) (int, error) {
	if off < 0 || off+int64(len(p)) > l.Size() {
		return 0, fmt.Errorf("volimg: read [%d,+%d) outside image", off, len(p))
	}
	n := 0
	for n < len(p) {
		i := (off + int64(n)) / BlockSize
		bo := (off + int64(n)) % BlockSize
		want := min(int64(len(p)-n), BlockSize-bo)
		l.mu.Lock()
		b, s := l.blockSource(i)
		if b != nil {
			copy(p[n:n+int(want)], b[bo:bo+want])
			l.mu.Unlock()
		} else {
			l.mu.Unlock()
			if s.IsZero() {
				clear(p[n : n+int(want)])
			} else {
				raw, err := l.fetch(s)
				if err != nil {
					return n, err
				}
				copy(p[n:n+int(want)], raw[bo:bo+want])
			}
		}
		n += int(want)
	}
	return n, nil
}

// WriteAt writes image bytes, copying partially written blocks up.
func (l *Layered) WriteAt(p []byte, off int64) (int, error) {
	if off < 0 || off+int64(len(p)) > l.Size() {
		return 0, fmt.Errorf("volimg: write [%d,+%d) outside image", off, len(p))
	}
	n := 0
	for n < len(p) {
		i := (off + int64(n)) / BlockSize
		bo := (off + int64(n)) % BlockSize
		want := min(int64(len(p)-n), BlockSize-bo)
		buf, err := l.writable(i, bo == 0 && want == BlockSize)
		if err != nil {
			return n, err
		}
		l.mu.Lock()
		copy(buf[bo:bo+want], p[n:n+int(want)])
		l.mu.Unlock()
		n += int(want)
	}
	return n, nil
}

// writable returns the in-memory buffer of block i, copying it up first
// unless the caller overwrites it whole.
func (l *Layered) writable(i int64, whole bool) ([]byte, error) {
	l.mu.Lock()
	if b, ok := l.dirty[i]; ok {
		l.mu.Unlock()
		return b, nil
	}
	_, s := l.blockSource(i)
	if l.used+BlockSize > l.limit {
		l.mu.Unlock()
		return nil, ErrScratchFull
	}
	l.mu.Unlock()
	buf := make([]byte, BlockSize)
	if !whole && !s.IsZero() {
		raw, err := l.fetch(s)
		if err != nil {
			return nil, err
		}
		copy(buf, raw)
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if b, ok := l.dirty[i]; ok { // lost a race with another writer of i
		return b, nil
	}
	l.dirty[i] = buf
	delete(l.assigned, i)
	l.used += BlockSize
	return buf, nil
}

// Assign makes block i an existing stored block (or a hole for the zero sha),
// discarding any copied-up bytes.
func (l *Layered) Assign(i int64, sha SHA) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, ok := l.dirty[i]; ok {
		delete(l.dirty, i)
		l.used -= BlockSize
	}
	l.assigned[i] = sha
}

// Zero punches a byte range to zeros (whole blocks become holes).
func (l *Layered) Zero(off, n int64) error {
	for n > 0 {
		i := off / BlockSize
		bo := off % BlockSize
		want := min(n, BlockSize-bo)
		if bo == 0 && want == BlockSize {
			l.Assign(i, SHA{})
		} else {
			buf, err := l.writable(i, false)
			if err != nil {
				return err
			}
			l.mu.Lock()
			clear(buf[bo : bo+want])
			l.mu.Unlock()
		}
		off += want
		n -= want
	}
	return nil
}

// Flush is a no-op: durability is Publish.
func (l *Layered) Flush() error { return nil }

// PublishStats describes one Publish.
type PublishStats struct {
	DirtyBlocks    int
	UploadedBlocks int
	UploadedBytes  int64
	SharedBlocks   int
}

// Prepare hashes every changed block, builds the new map and returns what
// must be uploaded for dir/image.json to be valid: the changed blocks (PUT
// with claim-on-dedup), the shared blocks (claimed), the new map segments and
// image.json itself. Nothing references these objects until the CP commits,
// so the caller uploads them all in one parallel wave (see UploadAll).
func (l *Layered) Prepare(ctx context.Context, dir string) (*ImageMap, string, []Upload, PublishStats, error) {
	var st PublishStats
	l.mu.Lock()
	type dblk struct {
		i int64
		b []byte
	}
	dirty := make([]dblk, 0, len(l.dirty))
	for i, b := range l.dirty {
		dirty = append(dirty, dblk{i, b})
	}
	assigned := make(map[int64]SHA, len(l.assigned))
	for i, s := range l.assigned {
		assigned[i] = s
	}
	l.mu.Unlock()

	shas := make([]string, len(dirty))
	g, _ := newGroup(ctx, 16)
	for k := range dirty {
		g.Go(func() error {
			if !IsZero(dirty[k].b) {
				shas[k] = Sum(dirty[k].b).String()
			}
			return nil
		})
	}
	_ = g.Wait()
	changes := make(map[int64]string, len(dirty)+len(assigned))
	var ups []Upload
	for k, d := range dirty {
		// A block written back with the bytes it already had is no change:
		// libext2fs rewrites whole bitmap and descriptor blocks freely.
		if cur, hole := l.base.Block(d.i); (hole && shas[k] == "") || (!hole && cur == shas[k]) {
			continue
		}
		changes[d.i] = shas[k]
		if shas[k] != "" {
			ups = append(ups, Upload{Block: d.b})
		}
	}
	for i, s := range assigned {
		if s.IsZero() {
			changes[i] = ""
			continue
		}
		changes[i] = s.String()
		ups = append(ups, Upload{Claim: s.String()})
	}
	for i, s := range changes {
		cur, hole := l.base.Block(i)
		if (hole && s == "") || (!hole && cur == s) {
			delete(changes, i)
		}
	}
	m, segs := l.base.With(changes)
	for _, s := range segs {
		if s.Raw != nil {
			ups = append(ups, Upload{Kind: KindMaps, Raw: s.Raw})
		}
	}
	raw, sha := m.Encode()
	ups = append(ups, Upload{File: dir + "/image.json", Raw: raw})
	rememberImage(sha, m)
	st.DirtyBlocks = len(dirty)
	st.SharedBlocks = len(assigned)
	return m, sha, ups, st, nil
}

// Publish is Prepare plus UploadAll.
func (l *Layered) Publish(ctx context.Context, dir string, parallel int) (*ImageMap, string, PublishStats, error) {
	m, sha, ups, st, err := l.Prepare(ctx, dir)
	if err != nil {
		return nil, "", st, err
	}
	res, err := UploadAll(ctx, l.st, l.org, ups, parallel)
	st.UploadedBlocks, st.UploadedBytes = res.Blocks, res.Bytes
	if err != nil {
		return nil, "", st, err
	}
	return m, sha, st, nil
}

// Upload is one object of a commit: a block (Block), a claim of an existing
// block (Claim), a map segment or index page (Kind+Raw) or a commit file
// (File+Raw).
type Upload struct {
	Block []byte
	Claim string
	Kind  Kind
	File  string
	Raw   []byte
}

// UploadResult counts what actually moved.
type UploadResult struct {
	Blocks int
	Bytes  int64
}

// UploadAll uploads a commit's objects concurrently.
func UploadAll(ctx context.Context, st BlockStore, org string, ups []Upload, parallel int) (UploadResult, error) {
	var res UploadResult
	var mu sync.Mutex
	g, gctx := newGroup(ctx, max(parallel, 1))
	for _, u := range ups {
		g.Go(func() error {
			switch {
			case u.Block != nil:
				_, up, err := st.Put(gctx, org, u.Block)
				if err == nil && up {
					mu.Lock()
					res.Blocks++
					res.Bytes += int64(len(u.Block))
					mu.Unlock()
				}
				return err
			case u.Claim != "":
				return st.Claim(gctx, org, u.Claim)
			case u.File != "":
				return st.PutFile(gctx, u.File, u.Raw)
			default:
				_, _, err := st.PutMeta(gctx, u.Kind, org, u.Raw)
				return err
			}
		})
	}
	err := g.Wait()
	return res, err
}
