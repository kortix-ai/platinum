package metad

import (
	"crypto/sha256"
	"encoding"
	"encoding/hex"
	"io"
	"net/http"
	"sync/atomic"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
)

// Chunks on their way from a PUT to a pack.
//
// A chunk a client PUTs is checked against its name, stored locally and
// queued for upload; the upload then cuts it, hashes its pieces and hashes
// the pack it builds. What the PUT already learned is kept for the upload
// (freshChunk) so it is not learned twice:
//   - the raw bytes, so the upload does not read the local copy back and
//     decode it;
//   - whether whoever encoded the chunk (the client, or acceptChunk) found
//     that it does not compress: its pieces then go into frames stored raw
//     without another compression sample (volfmt AddRef);
//   - the sha256 state after its raw bytes: a pack that begins with exactly
//     those bytes (a chunk of fresh data that dedupes nothing is one such
//     pack) is named by resuming that state over its footer instead of
//     hashing the whole pack again (volfmt KnownPrefix).
//
// Held in memory up to freshMax bytes; a chunk beyond that, or one whose
// upload is retried, takes the old path (read, decode, sample, hash).

type freshChunk struct {
	raw   []byte
	bare  bool   // stored as its raw bytes because they do not compress
	state []byte // sha256 state after raw (nil: unknown)
	// base: the chunk a delta PUT laid its ranges over ("" none), and the
	// extent [lo, hi) of the ranges: outside it raw is base's bytes, so
	// the upload reuses base's FastCDC pieces there (delta.go reuseCuts)
	base   string
	lo, hi int
}

// freshMax bounds the raw bytes held for queued uploads, across every org
// store of the process (freshTotal).
const freshMax = 256 << 20

var freshTotal atomic.Int64

// freshFull counts chunks not kept because freshMax was reached (their
// upload reads them back).
var freshFull atomic.Int64

func (s *ChunkStore) addFresh(sha string, fc *freshChunk) { s.keepFresh(sha, fc) }

// keepFresh is addFresh, reporting whether fc was kept (false: one is
// kept already, or the budget is spent).
func (s *ChunkStore) keepFresh(sha string, fc *freshChunk) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := int64(len(fc.raw))
	if s.fresh[sha] != nil {
		return false
	}
	if freshTotal.Load()+n > freshMax {
		freshFull.Add(1)
		return false
	}
	if s.fresh == nil {
		s.fresh = map[string]*freshChunk{}
	}
	s.fresh[sha] = fc
	s.freshBytes += n
	freshTotal.Add(n)
	return true
}

// takeFresh hands the upload what the chunk's PUT kept, once.
func (s *ChunkStore) takeFresh(sha string) *freshChunk {
	s.mu.Lock()
	defer s.mu.Unlock()
	fc := s.fresh[sha]
	if fc != nil {
		delete(s.fresh, sha)
		s.freshBytes -= int64(len(fc.raw))
		freshTotal.Add(-int64(len(fc.raw)))
	}
	return fc
}

// verifyState is dedupe.Verify that also returns the sha256 state after the
// raw bytes (nil for a pre-codec object verified by its stored bytes).
func verifyState(sha string, stored []byte) ([]byte, []byte, error) {
	if raw, err := dedupe.Decode(stored); err == nil {
		h := sha256.New()
		h.Write(raw)
		st, _ := h.(encoding.BinaryMarshaler).MarshalBinary()
		var sum [32]byte
		if hex.EncodeToString(h.Sum(sum[:0])) == sha {
			return raw, st, nil
		}
	}
	raw, err := dedupe.Verify(sha, stored)
	return raw, nil, err
}

// readChunkBody reads a chunk PUT's body, sized by its Content-Length when
// it has one (io.ReadAll grows its buffer by copying, 2 MiB allocated and
// 1 MiB copied for every 1 MiB chunk).
func readChunkBody(r *http.Request) ([]byte, error) {
	lim := io.LimitReader(r.Body, dedupe.MaxStored+1)
	if n := r.ContentLength; n >= 0 && n <= dedupe.MaxStored {
		b := make([]byte, n)
		if _, err := io.ReadFull(lim, b); err != nil {
			return nil, err
		}
		return b, nil
	}
	return io.ReadAll(lim)
}
