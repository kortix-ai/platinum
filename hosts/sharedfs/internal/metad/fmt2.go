package metad

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"sync"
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

func decodeRecipe(rec []byte) (*volfmt.Recipe, error) { return volfmt.DecodeRecipe(rec) }

// readPieces fetches the pieces refs name (ranged GETs of their frames,
// adjacent frames of a pack in one request, one GET per frame however many
// readers want it: readahead.go), each verified.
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
	for try := 0; len(miss) > 0; try++ {
		mine, wait := s.claimFrames(miss)
		if len(mine) > 0 {
			s.fetchFrames(mine, false)
		}
		var again []volfmt.ChunkRef
		for _, r := range miss {
			f := wait[frameID{r.Pack, r.Off}]
			<-f.done
			if f.err != nil {
				if try > 0 {
					return nil, f.err
				}
				again = append(again, r) // a read-ahead that failed: fetch it ourselves
				continue
			}
			frames[frameID{r.Pack, r.Off}] = f.b
		}
		miss = again
	}
	out := make([][]byte, len(refs))
	span := map[volfmt.SHA][2]uint64{}
	for i, r := range refs {
		c, err := volfmt.ChunkOf(r, frames[frameID{r.Pack, r.Off}])
		if err != nil {
			return nil, err
		}
		out[i] = c
		sp, ok := span[r.Pack]
		end := r.Off + uint64(r.Stored)
		if !ok {
			sp = [2]uint64{r.Off, end}
		}
		sp[0], sp[1] = min(sp[0], r.Off), max(sp[1], end)
		span[r.Pack] = sp
	}
	for pk, sp := range span {
		s.noteRead(pk, sp[0], sp[1])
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

// fetchS3 reads a chunk's stored form: its recipe row (moved back from the
// sweep's trash if it is there) and the ranged GETs of its frames; else its
// loose object of the old layout (put back from trash if need be).
func (s *ChunkStore) fetchS3(sha string) ([]byte, error) {
	if sha == zeroChunk {
		return rawStored(make([]byte, 1<<20)), nil
	}
	h := mustSHA(sha)
	var rec []byte
	if !s.legacy.has(sha) {
		m, err := s.recipesGet([]volfmt.SHA{h})
		if err != nil {
			return nil, err
		}
		if rec = m[h]; rec == nil {
			if rec, err = s.recipeRestore(h); err != nil {
				return nil, err
			}
		}
	}
	if rec != nil {
		s.recipeGets.Add(1)
		return s.assemble(sha, rec)
	}
	var b []byte
	var err error
	for i := 0; i < 5; i++ {
		if b, err = s.s3.getObject(s.s3.objKey(kLoose, sha), 64<<20); err == nil || !retryable(err) {
			break
		}
		time.Sleep(backoff(i))
	}
	if errors.Is(err, ErrNotFound) {
		if s.legacy.has(sha) { // moved into format 2 since (rehome)
			s.legacy.del(sha)
			return s.fetchS3(sha)
		}
		if s.s3.copyObject(s.s3.trashKey(kLoose, sha), s.s3.objKey(kLoose, sha)) == nil {
			s.restored.Add(1)
			b, err = s.s3.getObject(s.s3.objKey(kLoose, sha), 64<<20)
		}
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

var errBadRecipe = errors.New("recipe does not assemble its chunk")

// assemble builds chunk sha from its recipe blob (pieces read from S3) and
// verifies it.
func (s *ChunkStore) assemble(sha string, blob []byte) ([]byte, error) {
	rec, err := decodeRecipe(blob)
	if err != nil {
		return nil, fmt.Errorf("chunk %.12s: %w: %v", sha, errBadRecipe, err)
	}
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
		return nil, fmt.Errorf("chunk %.12s: %w", sha, errBadRecipe)
	}
	s.s3Gets.Add(1)
	return rawStored(raw), nil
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
