package metad

import (
	"encoding/hex"
	"errors"
	"net/http"
	"runtime"
	"sync"
	"sync/atomic"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Small files (InlineKeep < size <= InlineMax) arrive as inline Data (one
// round trip, unchanged client protocol) but are stored content-addressed:
// the version becomes a normal one-chunk version whose chunk lives as an
// immutable FDB row (prefix+"-oblob", org)|sha -> codec-encoded bytes (the
// volume's org; (prefix+"-blob")|sha for a volume with none), written in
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

// blobKey: the legacy row of a small-file chunk, one per sha for the whole
// cluster. Written only for volumes with no org; a volume with one wrote
// its blobs here before blob rows were org-scoped, so its reads fall back
// to it: in a transaction of the volume (whose inode names the chunk), or
// over HTTP for a caller proven a member of the org (chunkAccess).
func (s *Server) blobKey(sha []byte) []byte { return cat(pack(s.cfg.Prefix+"-blob"), sha) }

// orgBlobKey: org's row of a small-file chunk. Rows are per org, so bytes
// one org wrote are never served to another by digest; dedupe stays within
// the org. "-oblob" ends in "-blob": the same shared keyspace (kv_pg.go
// sharedKeyspace) and key tag.
func (s *Server) orgBlobKey(org string, sha []byte) []byte {
	return cat(pack(s.cfg.Prefix+"-oblob", org), sha)
}

// blobKeys: where a volume of org looks for a small-file chunk, in order;
// the first is where it writes one.
func (s *Server) blobKeys(org string, sha []byte) [][]byte {
	if org == "" {
		return [][]byte{s.blobKey(sha)}
	}
	return [][]byte{s.orgBlobKey(org, sha), s.blobKey(sha)}
}

// orgName: the volume's recorded org ("" for none). Read when the volume
// is opened, so cached on every path that gets here.
func (v *Volume) orgName() string {
	o, _ := v.org()
	return o
}

// blobSnap (inside a volume's txn): the stored bytes of small-file chunk
// raw (snapshot reads), nil when absent.
func (c *txc) blobSnap(raw []byte) []byte {
	for _, k := range c.v.srv.blobKeys(c.v.orgName(), raw) {
		if b := must(c.tx.SnapGet(k)); b != nil {
			return b
		}
	}
	return nil
}

// smallChunk stores data as a blob row in this txn if it qualifies and
// returns its chunk name ("" = keep inline).
func (c *txc) smallChunk(data []byte) string {
	if len(data) <= c.v.srv.inlineKeep() || len(data) > wire2.InlineMax {
		return ""
	}
	org, err := c.v.org()
	if err != nil {
		return "" // the org is not known: keep it inline
	}
	sha := shaHex(data)
	raw, _ := hex.DecodeString(sha)
	c.tx.Set(c.v.srv.blobKeys(org, raw)[0], dedupe.EncodeFast(data))
	c.claim(raw) // a sweep must not delete the row this version names (blobgc.go)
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

// getBlob reads a small-file chunk's stored bytes for org: org's row, then
// the legacy row only when legacy (the caller is entitled to org's bytes).
func (s *Server) getBlob(org, sha string, legacy bool) ([]byte, error) {
	raw, err := hex.DecodeString(sha)
	if err != nil || len(raw) != 32 {
		return nil, ErrNotFound
	}
	ks := s.blobKeys(org, raw)
	if !legacy {
		ks = ks[:len(ks)-1]
	}
	if len(ks) == 0 {
		return nil, ErrNotFound
	}
	r, err := s.kv.Read(func(tx Tx) (any, error) {
		for _, k := range ks {
			if b := must(tx.Get(k)); b != nil {
				return b, nil
			}
		}
		return nil, nil
	})
	if err != nil {
		return nil, err
	}
	b, _ := r.([]byte)
	if b == nil {
		return nil, ErrNotFound
	}
	return b, nil
}

// getChunkAny: the local chunk store, org's blob rows (getBlob), then the
// remote tiers (peer, S3). Stored form.
//
// A small file's chunk is a blob row, never in the chunk store, so it used
// to be looked for in S3 first: a miss there costs an S3 round trip
// (milliseconds, seconds in its tail) for every small file a client reads
// by chunk, one at a time. The blob row is one point read, so it goes
// before the remote tiers; a large chunk missing locally pays that read on
// its way to S3, a small part of the S3 GET it then makes.
func (s *Server) getChunkAny(cs *ChunkStore, org, sha string, localOnly, legacy bool) ([]byte, error) {
	b, err := cs.Get(sha)
	if !errors.Is(err, ErrNotFound) {
		return b, err
	}
	b, err = s.getBlob(org, sha, legacy)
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
		b = nil
		for _, k := range c.v.srv.blobKeys(c.v.orgName(), raw) {
			if b = must(c.tx.Get(k)); b != nil {
				break
			}
		}
		if b == nil {
			return nil, ErrNotFound
		}
	} else if err != nil {
		return nil, err
	}
	return dedupe.Verify(sha, b)
}

// getChunkRaw: verified raw bytes from any tier of cs (outside a txn), for
// a volume of org whose version names the chunk.
func (s *Server) getChunkRaw(cs *ChunkStore, org, sha string) ([]byte, error) {
	b, err := s.getChunkAny(cs, org, sha, false, true)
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
		f []Future // one per blobKeys row, read in parallel
	}
	var ps []pend
	org := c.v.orgName()
	for i := range ins {
		if smallEligible(&ins[i]) {
			raw, _ := hex.DecodeString(ins[i].C1)
			ks := c.v.srv.blobKeys(org, raw)
			p := pend{i: i, f: make([]Future, len(ks))}
			for j, k := range ks {
				p.f[j] = c.tx.SnapGet(k)
			}
			ps = append(ps, p)
		}
	}
	// The reads are collected in order (a store's futures are not all safe
	// to wait on from several goroutines); decoding and checking the bytes
	// is most of a listing page's cost (a 1000-entry page of 8 KiB files:
	// 22 ms against 2.6 ms without them) and each entry is independent, so
	// a long page spreads that across cores.
	got := make([][]byte, len(ps))
	for j, p := range ps {
		for _, f := range p.f {
			if v, err := f.Get(); err == nil && v != nil {
				got[j] = v
				break
			}
		}
	}
	one := func(j int) {
		in := &ins[ps[j].i]
		if got[j] == nil {
			return
		}
		if raw, err := dedupe.Verify(in.C1, got[j]); err == nil && int64(len(raw)) == in.Size {
			in.Inline = raw
		}
	}
	w := min(runtime.GOMAXPROCS(0), len(ps)/smallPerWorker)
	if w <= 1 {
		for j := range ps {
			one(j)
		}
		return
	}
	var wg sync.WaitGroup
	var next atomic.Int64
	for range w {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := int(next.Add(1) - 1); j < len(ps); j = int(next.Add(1) - 1) {
				one(j)
			}
		}()
	}
	wg.Wait()
}

// smallPerWorker: entries per decoding goroutine in attachSmallTx.
const smallPerWorker = 32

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
	// a replica stores the primary's stored form as sent; a streamed
	// replica copy is the client's body, encoded as the primary encodes it
	if len(b) == len(raw) && h.Get("X-Sfs-Replica") != replicaStored && h.Get("X-Sfs-Codec") == "" {
		b = dedupe.Encode(raw)
	}
	// stored as its raw bytes: whoever encoded it (the client, its peer,
	// or the line above) found that it does not compress
	return b, &freshChunk{raw: raw, bare: len(b) == len(raw), state: state}, nil
}
