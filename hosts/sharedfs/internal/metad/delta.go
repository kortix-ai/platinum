package metad

import (
	"sync"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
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
