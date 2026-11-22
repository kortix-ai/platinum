package metad

import (
	"encoding/hex"
	"errors"
	"net/http"
	"sync/atomic"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Small files (InlineKeep < size <= InlineMax) arrive as inline Data (one
// round trip, unchanged client protocol) but are stored content-addressed:
// the version becomes a normal one-chunk version whose chunk lives as an
// immutable FDB row (prefix+"-blob", sha) -> codec-encoded bytes, written in
// the SAME transaction as the reference (blind set: same key, same value).
// So identical small files are stored once, the bytes are not copied into
// the inode, its history row and the event log, a crash can never leave a
// dangling reference, and the publish costs no chunk-file fsync. A chunk GET
// that misses the chunk store falls back to the blob row. The inode carries
// the chunk name (C1) so a reader skips getchunks.

// smallStored counts small-file versions stored as blob rows (process-wide).
var smallStored atomic.Int64

// DefaultInlineKeep: files up to this many bytes stay inline in the inode.
const DefaultInlineKeep = 64

func (s *Server) inlineKeep() int {
	switch {
	case s.cfg.InlineKeep < 0:
		return wire2.InlineMax // old behaviour: everything <= InlineMax inline
	case s.cfg.InlineKeep == 0:
		return DefaultInlineKeep
	}
	return s.cfg.InlineKeep
}

func (s *Server) blobKey(sha []byte) []byte { return cat(pack(s.cfg.Prefix+"-blob"), sha) }

// smallChunk stores data as a blob row in this txn if it qualifies and
// returns its chunk name ("" = keep inline).
func (c *txc) smallChunk(data []byte) string {
	if len(data) <= c.v.srv.inlineKeep() || len(data) > wire2.InlineMax {
		return ""
	}
	sha := shaHex(data)
	raw, _ := hex.DecodeString(sha)
	c.tx.Set(c.v.srv.blobKey(raw), dedupe.EncodeFast(data))
	smallStored.Add(1)
	return sha
}

// setSmall makes in a one-chunk version of chunk sha (rows for in.Ver).
func (c *txc) setSmall(in *wire2.Inode, sha string) {
	in.Inline, in.NChunks, in.C1, in.LR = nil, 1, sha, ""
}

// c1Only: a one-chunk version whose inode names the chunk (C1). Its chunk
// is in the inode record only: no ("c") or ("cv") rows (versions written
// before this also have the rows; they hold the same name).
func c1Only(in *wire2.Inode) bool { return in != nil && in.NChunks == 1 && in.C1 != "" }

// getBlob reads a small-file chunk's stored bytes from FDB.
func (s *Server) getBlob(sha string) ([]byte, error) {
	raw, err := hex.DecodeString(sha)
	if err != nil || len(raw) != 32 {
		return nil, ErrNotFound
	}
	r, err := s.kv.Read(func(tx Tx) (any, error) { return tx.Get(s.blobKey(raw)).Get() })
	if err != nil {
		return nil, err
	}
	b, _ := r.([]byte)
	if b == nil {
		return nil, ErrNotFound
	}
	return b, nil
}

// getChunkAny: the local chunk store, the blob rows, then the remote tiers
// (peer, S3). Stored form.
//
// A small file's chunk is a blob row, never in the chunk store, so it used
// to be looked for in S3 first: a miss there costs an S3 round trip
// (milliseconds, seconds in its tail) for every small file a client reads
// by chunk, one at a time. The blob row is one point read, so it goes
// before the remote tiers; a large chunk missing locally pays that read on
// its way to S3, a small part of the S3 GET it then makes.
func (s *Server) getChunkAny(cs *ChunkStore, sha string, localOnly bool) ([]byte, error) {
	b, err := cs.Get(sha)
	if !errors.Is(err, ErrNotFound) {
		return b, err
	}
	b, err = s.getBlob(sha)
	if err == nil || localOnly {
		return b, err
	}
	b, err2 := cs.getAny(sha)
	if errors.Is(err2, ErrNotFound) && err != nil && !errors.Is(err, ErrNotFound) {
		return nil, err // the blob read failed: not known to be missing
	}
	return b, err2
}

// chunkRaw (inside a txn): verified raw bytes from the chunk store or, for
// small-file chunks, the blob row read in this txn.
func (c *txc) chunkRaw(sha string) ([]byte, error) {
	cs, err := c.v.chunks()
	if err != nil {
		return nil, err
	}
	b, err := cs.getAny(sha)
	if errors.Is(err, ErrNotFound) {
		raw, _ := hex.DecodeString(sha)
		if b = must(c.tx.Get(c.v.srv.blobKey(raw))); b == nil {
			return nil, ErrNotFound
		}
	} else if err != nil {
		return nil, err
	}
	return dedupe.Verify(sha, b)
}

// getChunkRaw: verified raw bytes from any tier of cs (outside a txn).
func (s *Server) getChunkRaw(cs *ChunkStore, sha string) ([]byte, error) {
	b, err := s.getChunkAny(cs, sha, false)
	if err != nil {
		return nil, err
	}
	return dedupe.Verify(sha, b)
}

// Small-file bytes ride along in lookup/getattr/readdirplus replies (never
// in the stored record), so a cold read of a small deduped file costs no
// chunk GET. The reply carries a copy of the inode with Inline set and
// NChunks/C1 unchanged; the client fills its cache from it.

func smallEligible(in *wire2.Inode) bool {
	return in != nil && in.Type == "f" && in.NChunks == 1 && in.C1 != "" && in.Inline == nil &&
		in.Size > 0 && in.Size <= wire2.InlineMax
}

// withSmallTx (inside the read txn) returns in, or a copy carrying its
// small-file bytes from the blob row read in the same txn.
func (c *txc) withSmallTx(in *wire2.Inode) *wire2.Inode {
	if !smallEligible(in) {
		return in
	}
	ins := []wire2.Inode{*in}
	c.attachSmallTx(ins)
	if ins[0].Inline == nil {
		return in
	}
	return &ins[0]
}

// attachSmallTx fills Inline of the eligible inodes (copies owned by the
// caller) from blob rows read in parallel in tx.
func (c *txc) attachSmallTx(ins []wire2.Inode) {
	type pend struct {
		i int
		f Future
	}
	var ps []pend
	for i := range ins {
		if smallEligible(&ins[i]) {
			raw, _ := hex.DecodeString(ins[i].C1)
			ps = append(ps, pend{i, c.tx.SnapGet(c.v.srv.blobKey(raw))})
		}
	}
	for _, p := range ps {
		b, err := p.f.Get()
		if err != nil || b == nil {
			continue
		}
		if raw, err := dedupe.Verify(ins[p.i].C1, b); err == nil && int64(len(raw)) == ins[p.i].Size {
			ins[p.i].Inline = raw
		}
	}
}

// acceptChunk checks a PUT body (bare or enveloped) against its name (the
// sha of the RAW bytes) and returns the form to store: a bare body from an
// older client (no X-Sfs-Codec header) is compressed here.
func acceptChunk(sha string, b []byte, h http.Header) ([]byte, *freshChunk, error) {
	if len(b) > dedupe.MaxStored {
		return nil, nil, errors.New("chunk too big")
	}
	raw, state, err := verifyState(sha, b)
	if err != nil {
		return nil, nil, errors.New("sha mismatch")
	}
	if len(raw) > wire2.ChunkSize {
		return nil, nil, errors.New("chunk too big")
	}
	if len(b) == len(raw) && h.Get("X-Sfs-Replica") == "" && h.Get("X-Sfs-Codec") == "" {
		b = dedupe.Encode(raw)
	}
	// stored as its raw bytes: whoever encoded it (the client, its peer,
	// or the line above) found that it does not compress
	return b, &freshChunk{raw: raw, bare: len(b) == len(raw), state: state}, nil
}
