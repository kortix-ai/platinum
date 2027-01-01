package metad

import (
	"sync"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
	"github.com/kortix-ai/platinum/hosts/volfmt"
)

// Delta PUTs (wire2/delta.go): a chunk sent as ranges over a chunk this
// store holds. The base comes from the raw bytes of the chunks PUT here
// last (an fsync's next delta names the chunk its previous fsync stored),
// else from the local copy. Bases are per store: a delta may only name a
// chunk of the store it is PUT to, as a whole-chunk PUT may only read one.

// deltaKeep bounds the raw bytes kept as delta bases, over every store.
const deltaKeep = 64 << 20

type rawKey struct {
	cs  *ChunkStore
	sha string
}

var recent = struct {
	sync.Mutex
	m     map[rawKey][]byte
	order []rawKey
	bytes int
}{m: map[rawKey][]byte{}}

// noteRaw keeps raw as a delta base for sha in s (raw is not changed after).
func (s *ChunkStore) noteRaw(sha string, raw []byte) {
	if len(raw) > wire2.ChunkSize || len(raw) == 0 {
		return
	}
	k := rawKey{s, sha}
	recent.Lock()
	defer recent.Unlock()
	if _, ok := recent.m[k]; ok {
		return
	}
	recent.m[k] = raw
	recent.order = append(recent.order, k)
	recent.bytes += len(raw)
	for recent.bytes > deltaKeep && len(recent.order) > 0 {
		old := recent.order[0]
		recent.order = recent.order[1:]
		recent.bytes -= len(recent.m[old])
		delete(recent.m, old)
	}
}

// deltaBase: the raw bytes of chunk sha of s, from memory or the local copy.
func (s *ChunkStore) deltaBase(sha string) ([]byte, error) {
	recent.Lock()
	raw := recent.m[rawKey{s, sha}]
	recent.Unlock()
	if raw != nil {
		s.deltaHits.Add(1)
		return raw, nil
	}
	b, err := s.Get(sha)
	if err != nil {
		return nil, err
	}
	return dedupe.Decode(b)
}

// applyDelta: the new chunk's raw bytes (not yet checked against its name).
func (s *ChunkStore) applyDelta(base string, body []byte) ([]byte, error) {
	if !validSha(base) {
		return nil, wire2.ErrDelta
	}
	b, err := s.deltaBase(base)
	if err != nil {
		return nil, err
	}
	return wire2.ApplyDelta(b, body)
}

// The upload of a delta chunk reuses its base's FastCDC pieces outside the
// delta's ranges (reuseCuts): an fsync of a 4 KiB page into a 1 MiB chunk
// cuts and hashes the piece or two around the page, not the whole chunk.
// The pieces of the chunks uploaded last are kept (cutKeep, over every
// store); a base not kept is cut whole, as before. Only how the cuts are
// found changes: the recipe names the same pieces a whole cut names.

const cutKeep = 4096

type cutList struct {
	lens []int // piece lengths, in order (they sum to n)
	shas []volfmt.SHA
	n    int
}

var recentCuts = struct {
	sync.Mutex
	m     map[rawKey]*cutList
	order []rawKey
}{m: map[rawKey]*cutList{}}

// noteCuts keeps the pieces of chunk sha of s as a delta base.
func (s *ChunkStore) noteCuts(sha string, lens []int, shas []volfmt.SHA, n int) {
	if n == 0 || n > wire2.ChunkSize || len(lens) != len(shas) {
		return
	}
	k := rawKey{s, sha}
	recentCuts.Lock()
	defer recentCuts.Unlock()
	if _, ok := recentCuts.m[k]; ok {
		return
	}
	recentCuts.m[k] = &cutList{lens: lens, shas: shas, n: n}
	recentCuts.order = append(recentCuts.order, k)
	for len(recentCuts.order) > cutKeep {
		delete(recentCuts.m, recentCuts.order[0])
		recentCuts.order = recentCuts.order[1:]
	}
}

func (s *ChunkStore) baseCuts(sha string) *cutList {
	recentCuts.Lock()
	defer recentCuts.Unlock()
	return recentCuts.m[rawKey{s, sha}]
}

// reuseCuts returns the FastCDC pieces of raw (lengths and shas, those of
// cdc.Split) given base's pieces, where raw is base's bytes outside [lo, hi).
//
// A cut depends only on the bytes from the piece's start to the cut, and
// on the chunk's length only for its last piece (a piece with no cut
// point ends at the chunk's end, or at Max). So every base piece that ends
// at or before lo, other than base's last, is also raw's. Raw is cut from
// there; with the same length, once a cut at or past hi lands on one of
// base's cuts, the rest of raw is base's bytes cut from the same point,
// and base's remaining pieces are raw's. A length change cuts to the end.
func reuseCuts(raw []byte, base *cutList, lo, hi int) ([]int, []volfmt.SHA) {
	n := len(raw)
	same := n == base.n
	if !same {
		hi = n
	}
	lo = min(lo, n, base.n)
	var lens []int
	var shas []volfmt.SHA
	off := 0
	for i, l := range base.lens {
		if off+l > lo || off+l >= base.n {
			break
		}
		lens, shas = append(lens, l), append(shas, base.shas[i])
		off += l
	}
	j, boff := len(lens), off // base's next piece and where it starts
	for off < n {
		l := cdc.Cut(raw[off:])
		lens, shas = append(lens, l), append(shas, volfmt.Sum(raw[off:off+l]))
		off += l
		if !same || off < hi || off >= n {
			continue
		}
		for j < len(base.lens) && boff < off {
			boff += base.lens[j]
			j++
		}
		if boff == off {
			lens = append(lens, base.lens[j:]...)
			shas = append(shas, base.shas[j:]...)
			break
		}
	}
	return lens, shas
}
