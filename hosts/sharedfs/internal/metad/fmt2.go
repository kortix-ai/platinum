package metad

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/volfmt"
)

// The S3 tier stores chunks in volume format 2, the block volumes' format
// (hosts/volfmt, the same bytes hosts/host-agent/internal/volimg writes),
// in the block volumes' store of the volume's org (orgstore.go):
//
//   recipes/<sha[:2]>/<sha>   one per chunk, keyed by the chunk's name (the
//                             sha256 of its bytes, as before); its spans
//                             cover bytes [0, n) of an n-byte chunk, so a
//                             full 1 MiB chunk's recipe is exactly the block
//                             volumes' recipe of that block (recipes.go)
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
// old layout, in the base store) still read: an org store that has no
// recipe for a chunk reads the base store's copy and stores it in format 2
// (orgstore.go).

const (
	kBlocks  = "blocks"
	kRecipes = "recipes"
	kPacks   = "packs"
	kLoose   = "chunks"
)

// packTarget: raw bytes of new pieces per pack: the block writers' pack
// size (volfmt.PackTarget, as volimg's), so a 1 GiB write is about 128
// pack PUTs, and small files written together share a pack. A pack is cut
// at whatever a batch holds: with -durability s3 a batch fills for at most
// batchFillAck, so an ack never waits for a pack to fill.
const packTarget = volfmt.PackTarget

// batchBytes: stored bytes of queued chunks one upload batch takes (its
// packs are per packTarget). A worker holds its batch's chunks, so
// packWorkers x batchBytes bounds what the upload reads back into memory:
// 256 MiB, as with 8 workers of 32 MiB.
const batchBytes = 8 << 20

// zeroChunk: the name of a 1 MiB chunk of zeros (shaHex), a constant: not
// hashed at package init, which every pt-sharedfs command (a mount
// included) would pay at start (TestZeroChunkName checks it).
const zeroChunk = "30e14955ebf1352266dc2ff8067e68104607e750abb9d3b36582b8af909fcb58"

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
func (s *ChunkStore) readPieces(ctx context.Context, refs []volfmt.ChunkRef) ([][]byte, error) {
	return s.readPiecesV(refs, true)
}

// readPiecesTrusted is readPieces without hashing each piece: for a chunk
// whose assembled bytes are checked against its name (assembleRaw), one
// hash of the chunk instead of one of every piece and then the chunk.
func (s *ChunkStore) readPiecesTrusted(_ context.Context, refs []volfmt.ChunkRef) ([][]byte, error) {
	return s.readPiecesV(refs, false)
}

func (s *ChunkStore) readPiecesV(refs []volfmt.ChunkRef, verify bool) ([][]byte, error) {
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
			s.fetchFrames(mine)
		}
		var again []volfmt.ChunkRef
		for _, r := range miss {
			f := wait[frameID{r.Pack, r.Off}]
			<-f.done
			if f.err != nil {
				if try > 0 {
					return nil, f.err
				}
				again = append(again, r) // another reader's fetch failed: try ourselves
				continue
			}
			frames[frameID{r.Pack, r.Off}] = f.b
		}
		miss = again
	}
	out := make([][]byte, len(refs))
	for i, r := range refs {
		of := volfmt.SliceOf
		if verify {
			of = volfmt.ChunkOf
		}
		c, err := of(r, frames[frameID{r.Pack, r.Off}])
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

// driveBlock resolves an aligned whole block in this org only. Verify
// the decoded bytes before serving them or extracting a file tail.
func (s *ChunkStore) driveBlock(sha string) ([]byte, error) {
	key := s.s3.objKey(kBlocks, sha)
	var blob []byte
	var err error
	for i := 0; i < 5; i++ {
		blob, err = s.s3.getObject(key, 2*volfmt.BlockSize)
		if err == nil || !retryable(err) {
			break
		}
		time.Sleep(backoff(i))
	}
	if errors.Is(err, ErrNotFound) {
		if s.s3.copyObject(s.s3.trashKey(kBlocks, sha), key) == nil {
			s.restored.Add(1)
			blob, err = s.s3.getObject(key, 2*volfmt.BlockSize)
		}
	}
	if err != nil {
		return nil, err
	}
	raw, err := volfmt.Decode(blob)
	if err != nil {
		return nil, err
	}
	if len(raw) > volfmt.BlockSize || shaHex(raw) != sha {
		return nil, fmt.Errorf("invalid adopted block %.12s", sha)
	}
	if len(raw) < volfmt.BlockSize {
		// Short upload blocks cannot be adopted. Keep looking for legacy data.
		return nil, ErrNotFound
	}
	s.s3Gets.Add(1)
	s.s3GetBytes.Add(int64(len(blob)))
	return raw, nil
}

// fetchS3 reads a chunk's stored form: its recipe and the ranged GETs of
// its frames (a recipe found naming a pack that is gone is read again from
// the store once: another writer replaced it); else, in the base store, its
// loose object of the old layout (put back from trash if need be); else, in
// an org store, the base store's copy, which is then stored in format 2
// under the org (queued like a PUT).
func (s *ChunkStore) fetchS3(sha string) ([]byte, error) {
	if sha == zeroChunk {
		return rawStored(make([]byte, 1<<20)), nil
	}
	h := mustSHA(sha)
	for try := 0; try < 2; try++ {
		rec, err := s.recipeGet(h)
		if err != nil {
			return nil, err
		}
		if rec == nil {
			break
		}
		b, err := s.assemble(sha, rec)
		if try > 0 && s.org != "" && errors.Is(err, ErrNotFound) {
			// A stale recipe must not hide an independently claimed block.
			break
		}
		if err == nil || try > 0 || !errors.Is(err, ErrNotFound) {
			return b, err
		}
		s.recipes.del(h) // stale: re-read it
	}
	if s.org != "" {
		// An aligned Drive block needs no duplicate recipe or pack.
		raw, err := s.driveBlock(sha)
		if err == nil {
			return rawStored(raw), nil
		}
		if !errors.Is(err, ErrNotFound) {
			return nil, err
		}
	}
	if s.legacy != nil {
		b, err := s.legacy.fetchS3(sha)
		if err != nil {
			return nil, err
		}
		s.legacyReads.Add(1)
		// into the org's store: kept locally unconfirmed, so it is uploaded
		if err := s.putLocal(sha, b); err != nil {
			log.Printf("metad chunks: %.12s from the base store not kept under org %s: %v", sha, s.org, err)
		}
		return b, nil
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
	s.s3Gets.Add(1)
	s.looseGets.Add(1)
	s.s3GetBytes.Add(int64(len(b)))
	return b, nil
}

var errBadRecipe = errors.New("recipe does not assemble its chunk")

// assemble builds chunk sha from its recipe blob (pieces read from S3) and
// verifies it; the result is the chunk's stored form.
func (s *ChunkStore) assemble(sha string, blob []byte) ([]byte, error) {
	raw, rec, err := s.assembleRaw(sha, blob)
	if err != nil {
		return nil, err
	}
	s.s3Gets.Add(1)
	s.ra.readPacks.Add(int64(len(rec.Packs())))
	// served (and cached) compressed when its frames were: the loose
	// layout served the client's compressed object, and a compressible
	// chunk is a fraction of the bytes on the way to the reader
	var stored, frameRaw uint64
	seen := map[frameID]bool{}
	for _, c := range rec.Chunks {
		if k := (frameID{c.Pack, c.Off}); !seen[k] {
			seen[k] = true
			stored, frameRaw = stored+uint64(c.Stored), frameRaw+uint64(c.FrameRaw)
		}
	}
	if stored*10 < frameRaw*9 {
		return dedupe.EncodeFast(raw), nil
	}
	return rawStored(raw), nil
}

// assembleRaw builds chunk sha's raw bytes from its recipe blob and
// verifies them.
func (s *ChunkStore) assembleRaw(sha string, blob []byte) ([]byte, *volfmt.Recipe, error) {
	rec, err := decodeRecipe(blob)
	if err != nil {
		return nil, nil, fmt.Errorf("chunk %.12s: %w: %v", sha, errBadRecipe, err)
	}
	buf := make([]byte, volfmt.BlockSize)
	for i := 0; i < 3; i++ {
		if err = rec.Assemble(context.Background(), buf, s.readPiecesTrusted); err == nil || !retryable(err) {
			break
		}
		time.Sleep(backoff(i))
	}
	if err != nil {
		return nil, nil, fmt.Errorf("chunk %.12s: %w", sha, err)
	}
	raw := buf[:recipeLen(rec)]
	if shaHex(raw) != sha {
		// A block writer's recipe of the same name leaves the block's
		// trailing zeros out (volimg chunkplan.go: zero units get no span),
		// and a recipe is replaced by whichever writer comes last: the chunk
		// is then the whole 1 MiB block.
		if len(raw) == len(buf) || shaHex(buf) != sha {
			return nil, nil, fmt.Errorf("chunk %.12s: %w", sha, errBadRecipe)
		}
		raw = buf
	}
	return raw, rec, nil
}

func mustSHA(sha string) volfmt.SHA {
	var h volfmt.SHA
	hex.Decode(h[:], []byte(sha))
	return h
}
