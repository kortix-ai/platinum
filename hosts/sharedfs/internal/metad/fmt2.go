package metad

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/volfmt"
)

// The S3 tier stores chunks in volume format 2, the block volumes' format
// (hosts/volfmt, the same bytes hosts/host-agent/internal/volimg writes):
//
//   recipes/<sha[:2]>/<sha>   one per chunk, named by the chunk's name (the
//                             sha256 of its bytes, as before); its spans
//                             cover bytes [0, n) of an n-byte chunk, so a
//                             full 1 MiB chunk's recipe is exactly the block
//                             volumes' recipe of that block
//   packs/<sha[:2]>/<sha>     FastCDC pieces (8/32/256 KiB) in zstd frames
//
// A chunk is cut into pieces, the pieces the catalog already stores are
// reused (their packs claimed), and the rest are packed. An edit of a few
// KiB in a 1 MiB chunk stores a piece or two, not the chunk.
//
// Tails and zero blocks. A chunk shorter than 1 MiB (a file's last chunk)
// keeps its own name, the sha256 of its n bytes; its length is the end of
// its recipe's last span, and the last span is never elided, so two chunks
// that differ only by trailing zeros never share a recipe. All-zero pieces
// before the last are left out of the recipe (format 2: bytes no span
// covers are zero) and cost nothing. The all-zero 1 MiB chunk is never
// stored at all: every reader knows its bytes.
//
// Chunks stored before this as loose objects (chunks/<sha[:2]>/<sha>, the
// old layout) still read: a read tries the recipe, then the loose object.
// Rehome (rehome.go) moves live loose chunks into format 2, and the sweep
// deletes a loose object once a recipe of the same chunk is retained.

const (
	kRecipes = "recipes"
	kPacks   = "packs"
	kLoose   = "chunks"
)

// packTarget: raw bytes of new pieces per pack. Four times the block
// volumes' 8 MiB writer target, so a fresh write's S3 PUTs stay within 3%
// of one per chunk (a recipe per chunk, plus a pack per 32 chunks). Packs
// are read by frame ranges, so their size does not change a read.
const packTarget = 32 << 20

var zeroChunk = func() string { return shaHex(make([]byte, 1<<20)) }()

func (s *S3) objKey(kind, sha string) string   { return s.Prefix + kind + "/" + sha[:2] + "/" + sha }
func (s *S3) trashKey(kind, sha string) string { return s.Prefix + "trash/" + kind + "/" + sha }

// rawStored is the stored (dedupe codec) form of raw bytes, uncompressed.
func rawStored(raw []byte) []byte {
	if len(raw) >= 4 && bytes.Equal(raw[:4], dedupe.Magic[:]) {
		out := make([]byte, 5+len(raw))
		copy(out, dedupe.Magic[:])
		out[4] = dedupe.CodecRaw
		copy(out[5:], raw)
		return out
	}
	return raw
}

// recipeLen: the chunk length a recipe describes (its last span's end).
func recipeLen(r *volfmt.Recipe) int {
	if len(r.Spans) == 0 {
		return 0
	}
	l := r.Spans[len(r.Spans)-1]
	return int(l.Off + l.Len)
}

// ---- local recipe cache ----

// recipeDir keeps every recipe this metad wrote or read, so a cold read of
// a chunk costs one ranged GET of its frames, not a recipe GET first.
// Recipes are about 0.2% of the bytes they describe; the cache is bounded
// (oldest dropped first) and is only ever a copy of S3.
type recipeDir struct {
	dir   string
	max   int64
	bytes atomic.Int64
	n     atomic.Int64
	mu    sync.Mutex
}

func newRecipeDir(dir string, max int64) *recipeDir {
	r := &recipeDir{dir: dir, max: max}
	os.MkdirAll(dir, 0o755)
	filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			if fi, err := d.Info(); err == nil {
				r.bytes.Add(fi.Size())
				r.n.Add(1)
			}
		}
		return nil
	})
	return r
}

func (r *recipeDir) path(sha string) string { return filepath.Join(r.dir, sha[:2], sha) }

func (r *recipeDir) get(sha string) []byte {
	if r == nil {
		return nil
	}
	b, err := os.ReadFile(r.path(sha))
	if err != nil {
		return nil
	}
	return b
}

func (r *recipeDir) put(sha string, blob []byte) {
	if r == nil {
		return
	}
	p := r.path(sha)
	if _, err := os.Stat(p); err == nil {
		return
	}
	os.MkdirAll(filepath.Dir(p), 0o755)
	tmp := fmt.Sprintf("%s.tmp%d", p, time.Now().UnixNano())
	if os.WriteFile(tmp, blob, 0o644) == nil && os.Rename(tmp, p) == nil {
		r.bytes.Add(int64(len(blob)))
		r.n.Add(1)
	} else {
		os.Remove(tmp)
	}
}

func (r *recipeDir) del(sha string) {
	if r == nil {
		return
	}
	if fi, err := os.Stat(r.path(sha)); err == nil && os.Remove(r.path(sha)) == nil {
		r.bytes.Add(-fi.Size())
		r.n.Add(-1)
	}
}

// trim drops the oldest recipes until the cache is under 90% of max.
func (r *recipeDir) trim() {
	if r == nil || r.max <= 0 || r.bytes.Load() <= r.max {
		return
	}
	if !r.mu.TryLock() {
		return
	}
	defer r.mu.Unlock()
	type ent struct {
		p  string
		t  int64
		sz int64
	}
	var es []ent
	filepath.WalkDir(r.dir, func(p string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			if fi, err := d.Info(); err == nil {
				es = append(es, ent{p, fi.ModTime().UnixNano(), fi.Size()})
			}
		}
		return nil
	})
	sort.Slice(es, func(i, j int) bool { return es[i].t < es[j].t })
	for _, e := range es {
		if r.bytes.Load() <= r.max*9/10 {
			break
		}
		if os.Remove(e.p) == nil {
			r.bytes.Add(-e.sz)
			r.n.Add(-1)
		}
	}
}

// drop empties the cache (cold-read tests).
func (r *recipeDir) drop() int {
	if r == nil {
		return 0
	}
	n := int(r.n.Load())
	os.RemoveAll(r.dir)
	os.MkdirAll(r.dir, 0o755)
	r.bytes.Store(0)
	r.n.Store(0)
	return n
}

// ---- frame cache ----

// frameCache holds recently decoded frames: a frame may hold the end of one
// chunk and the start of the next, and a sequential reader asks for both.
type frameCache struct {
	mu    sync.Mutex
	m     map[frameID][]byte
	order []frameID
	bytes int
}

type frameID struct {
	pack volfmt.SHA
	off  uint64
}

const frameCacheMax = 64 << 20

func (c *frameCache) get(id frameID) []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.m[id]
}

func (c *frameCache) clear() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.m, c.order, c.bytes = nil, nil, 0
}

func (c *frameCache) put(id frameID, b []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.m == nil {
		c.m = map[frameID][]byte{}
	}
	if _, ok := c.m[id]; ok {
		return
	}
	c.m[id] = b
	c.order = append(c.order, id)
	c.bytes += len(b)
	for c.bytes > frameCacheMax && len(c.order) > 0 {
		old := c.order[0]
		c.order = c.order[1:]
		c.bytes -= len(c.m[old])
		delete(c.m, old)
	}
}

// ---- reads ----

// errRetry: an object was missing but put back from the sweep's trash.
var errRetry = errors.New("restored from trash")

// getRestore reads key, else its trash copy, which it puts back first (as a
// block volume read does: the sweep restores live trash too).
func (s *ChunkStore) getRestore(kind, sha string, limit int64) ([]byte, error) {
	b, err := s.s3.getObject(s.s3.objKey(kind, sha), limit)
	if !errors.Is(err, ErrNotFound) {
		return b, err
	}
	if cerr := s.s3.copyObject(s.s3.trashKey(kind, sha), s.s3.objKey(kind, sha)); cerr != nil {
		return nil, err
	}
	s.restored.Add(1)
	return s.s3.getObject(s.s3.objKey(kind, sha), limit)
}

// readRecipe returns the decoded recipe of chunk sha (nil, ErrNotFound: the
// chunk has no recipe).
func (s *ChunkStore) readRecipe(sha string) (*volfmt.Recipe, error) {
	blob := s.recipes.get(sha)
	fromCache := blob != nil
	if blob == nil {
		var err error
		if blob, err = s.getRestore(kRecipes, sha, 4<<20); err != nil {
			return nil, err
		}
		s.recipeGets.Add(1)
	}
	raw, err := volfmt.Decode(blob)
	var rec *volfmt.Recipe
	if err == nil {
		rec, err = volfmt.DecodeRecipe(raw)
	}
	if err != nil {
		if fromCache {
			s.recipes.del(sha)
			return s.readRecipe(sha)
		}
		return nil, fmt.Errorf("recipe %.12s: %w", sha, err)
	}
	if !fromCache {
		s.recipes.put(sha, blob)
	}
	return rec, nil
}

// readPieces fetches the pieces refs name (ranged GETs of their frames,
// adjacent frames of a pack in one request), each verified.
func (s *ChunkStore) readPieces(_ context.Context, refs []volfmt.ChunkRef) ([][]byte, error) {
	frames := map[frameID][]byte{}
	var miss []volfmt.ChunkRef
	for _, r := range refs {
		id := frameID{r.Pack, r.Off}
		if _, ok := frames[id]; ok {
			continue
		}
		if b := s.frames.get(id); b != nil && len(b) == int(r.FrameRaw) {
			frames[id] = b
			continue
		}
		frames[id] = nil
		miss = append(miss, r)
	}
	if len(miss) > 0 {
		var mu sync.Mutex
		var firstErr error
		var wg sync.WaitGroup
		for _, pr := range volfmt.PlanReads(miss) {
			wg.Add(1)
			go func(pr volfmt.ReadRange) {
				defer wg.Done()
				body, err := s.packRange(pr.Pack.String(), int64(pr.Off), int64(pr.End-pr.Off))
				if err == nil {
					s.packGets.Add(1)
					s.s3GetBytes.Add(int64(len(body)))
				}
				for _, i := range pr.Refs {
					if err != nil {
						break
					}
					r := miss[i]
					var fr []byte
					fr, err = volfmt.DecodeFrame(r, body[r.Off-pr.Off:r.Off-pr.Off+uint64(r.Stored)])
					if err == nil {
						id := frameID{r.Pack, r.Off}
						mu.Lock()
						frames[id] = fr
						mu.Unlock()
						s.frames.put(id, fr)
					}
				}
				if err != nil {
					mu.Lock()
					if firstErr == nil {
						firstErr = err
					}
					mu.Unlock()
				}
			}(pr)
		}
		wg.Wait()
		if firstErr != nil {
			return nil, firstErr
		}
	}
	out := make([][]byte, len(refs))
	for i, r := range refs {
		c, err := volfmt.ChunkOf(r, frames[frameID{r.Pack, r.Off}])
		if err != nil {
			return nil, err
		}
		out[i] = c
	}
	return out, nil
}

// packRange reads a range of a pack, putting the pack back from trash first
// if the sweep took it.
func (s *ChunkStore) packRange(pk string, off, n int64) ([]byte, error) {
	var b []byte
	var err error
	for i := 0; i < 5; i++ {
		b, err = s.s3.getRange(s.s3.objKey(kPacks, pk), off, n)
		if errors.Is(err, ErrNotFound) && i == 0 {
			if s.s3.copyObject(s.s3.trashKey(kPacks, pk), s.s3.objKey(kPacks, pk)) == nil {
				s.restored.Add(1)
				continue
			}
			return nil, err
		}
		if err == nil || !retryable(err) {
			return b, err
		}
		time.Sleep(backoff(i))
	}
	return b, err
}

// fetchS3 reads a chunk's stored form from S3: its recipe and pieces, else
// its loose object (the old layout).
func (s *ChunkStore) fetchS3(sha string) ([]byte, error) {
	if sha == zeroChunk {
		return rawStored(make([]byte, 1<<20)), nil
	}
	var rec *volfmt.Recipe
	var err error
	if !s.legacy.has(sha) {
		for i := 0; i < 5; i++ {
			if rec, err = s.readRecipe(sha); err == nil || !retryable(err) {
				break
			}
			time.Sleep(backoff(i))
		}
	} else {
		err = ErrNotFound
	}
	if err == nil {
		buf := make([]byte, volfmt.BlockSize)
		for i := 0; i < 3; i++ {
			if err = rec.Assemble(context.Background(), buf, s.readPieces); err == nil || !retryable(err) {
				break
			}
			time.Sleep(backoff(i))
		}
		if err != nil {
			return nil, fmt.Errorf("chunk %.12s: %w", sha, err)
		}
		raw := buf[:recipeLen(rec)]
		if shaHex(raw) != sha {
			// a recipe cached from an older write may be damaged: read S3's
			s.recipes.del(sha)
			return nil, fmt.Errorf("chunk %.12s: recipe does not assemble its chunk", sha)
		}
		s.s3Gets.Add(1)
		return rawStored(raw), nil
	}
	if !errors.Is(err, ErrNotFound) {
		return nil, err
	}
	var b []byte
	for i := 0; i < 5; i++ {
		if b, err = s.getRestore(kLoose, sha, 64<<20); err == nil || !retryable(err) {
			break
		}
		time.Sleep(backoff(i))
	}
	if errors.Is(err, ErrNotFound) && s.legacy.has(sha) {
		// moved into format 2 (rehome) since this process last read it
		s.legacy.del(sha)
		return s.fetchS3(sha)
	}
	if err != nil {
		return nil, err
	}
	if !verifies(sha, b) {
		return nil, errors.New("s3 returned bad chunk")
	}
	s.legacy.put(sha)
	s.s3Gets.Add(1)
	s.looseGets.Add(1)
	s.s3GetBytes.Add(int64(len(b)))
	return b, nil
}

// shaSet is a bounded set of chunk names (dropped whole when full): chunks
// known to be stored the old way, whose reads skip the recipe GET.
type shaSet struct {
	mu sync.Mutex
	m  map[string]struct{}
}

func (l *shaSet) has(sha string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	_, ok := l.m[sha]
	return ok
}

func (l *shaSet) put(sha string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.m == nil || len(l.m) > 1<<20 {
		l.m = map[string]struct{}{}
	}
	l.m[sha] = struct{}{}
}

func (l *shaSet) del(sha string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.m, sha)
}

func mustSHA(sha string) volfmt.SHA {
	var h volfmt.SHA
	hex.Decode(h[:], []byte(sha))
	return h
}
