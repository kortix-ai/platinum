package cas

import (
	"encoding/hex"
	"hash/fnv"
	"path"
	"sync"
	"time"

	"github.com/minio/minio-go/v7"
)

// knownChunks lets ChunkAndUpload skip the per-chunk dedup HEAD for a chunk this
// host has itself proven young in S3 recently.
//
// The HEAD is the expensive part of a stop snapshot, not the PUT. Prod:
//
//	[cas] uploaded ... chunks=40960 new=77 dup_skipped=23231 holes=22628
//
// is ~17.7k distinct chunks, 77 of them new: ~17.6k HEAD round trips to learn
// that the chunks the previous stop of the same sandbox wrote are still there.
//
// WHAT AN ENTRY MEANS. "At time t, the live copy under chunks/ existed and its
// LastModified was >= t." It is written in exactly three places, each of which
// proves that statement for the t it records:
//
//   - after a chunk PUT succeeds, with t = the instant before the first attempt
//     was sent (S3 stamps LastModified when it completes the write, so LM >= t);
//   - after a dedup HEAD that hit a chunk young enough to need no refresh, with
//     t = the LastModified the HEAD returned.
//
// It is NOT written after a dedup refresh, successful or not. A refresh is the
// only claim made on a chunk old enough for the sweep to have classified, so it
// is the only one that can lose the sweep's residual race (below). The next
// upload HEADs that chunk: a hit reads the young LastModified the refresh left
// and records it from there; a miss re-PUTs, the old self-heal.
//
// WHY A SKIP IS AS SAFE AS THE HEAD IT REPLACES. The existing HEAD branch skips
// both the upload and the refresh when it reads a chunk younger than
// dedupRefreshMaxAge (24 h), because the CP sweep cannot classify a chunk until
// it is 48 h old at LIST time (see dedupRefreshMaxAge for the arithmetic). An
// entry younger than knownChunkMaxAge proves LastModified is younger than
// knownChunkMaxAge, which is shorter than dedupRefreshMaxAge by a clock-skew
// margin. So a skipped chunk is always one the HEAD branch would have skipped the
// refresh for too, and the reference this upload is taking is protected by the
// same age bound. Every chunk older than that — every chunk the sweep could ever
// be interested in — misses here and goes through the HEAD and the refresh
// exactly as before.
//
// What the HEAD additionally proved was existence NOW. The only thing that
// removes a chunk younger than 48 h is the sweep losing its own residual race:
// it re-stats a classified chunk, sees it unchanged, and a writer's claim lands
// in the seconds between that stat and its batched DELETE. Only a refresh can be
// that claim — a PUT happens on a HEAD miss, i.e. after the object is already
// gone, and a young HEAD hit is on a chunk the sweep could not have classified —
// and refreshes never enter this set. Should an entry still go stale, the reader
// net is unchanged: chunks-trash/ serves the chunk and Materializer.fetchChunk
// copies it back, and any failed live fetch on this host forgets the entry.
//
// In-memory and per host by design: an agent restart forgets everything and the
// first upload after it pays the HEADs again, which is the old behaviour.
var knownChunks = newKnownChunkSet(knownChunkGenCap)

// casNow is the clock behind every age decision on the dedup path: the HEAD's
// "is this chunk old enough to refresh", and the t of every knownChunks entry.
// One clock so a test can move all of them together.
var casNow = time.Now

// knownChunkMaxAge bounds how old an entry may be and still skip the HEAD.
// dedupRefreshMaxAge (24 h) minus 4 h: an entry's t is host-clock time for a PUT
// or refresh and S3-clock time for a HEAD, and the bound it has to keep is on
// S3's LastModified. Four hours of skew is far past anything NTP leaves.
const knownChunkMaxAge = dedupRefreshMaxAge - 4*time.Hour

// knownChunkGenCap bounds memory: two generations of at most this many entries,
// ~60 B each, so ~32 MiB at worst. 256k distinct 1 MiB chunks per generation is
// ~15 stop snapshots of the prod shape above. When the current generation fills
// it becomes the previous one and the old previous is dropped; a hit in the
// previous generation is promoted, so the chunks still being used survive.
const knownChunkGenCap = 1 << 18

type knownChunkKey struct {
	store uint64
	sha   [32]byte
}

type knownChunkSet struct {
	mu        sync.Mutex
	cur, prev map[knownChunkKey]int64 // unix nanos of the entry's t
	genCap    int
}

func newKnownChunkSet(genCap int) *knownChunkSet {
	return &knownChunkSet{
		cur:    make(map[knownChunkKey]int64),
		prev:   make(map[knownChunkKey]int64),
		genCap: genCap,
	}
}

// knownChunkID names a chunk object in the set. The store part is the endpoint,
// the bucket and the "<prefix>/chunks" directory of the object key, so a writer
// (ChunkKey) and a reader (its own key join) of the same object agree on it, and
// two stores on one host never share an entry. ok is false for a sha that is not
// 64 hex characters, which then simply never skips.
func knownChunkID(mc *minio.Client, bucket, key, sha string) (knownChunkKey, bool) {
	var k knownChunkKey
	if len(sha) != 64 {
		return k, false
	}
	if _, err := hex.Decode(k.sha[:], []byte(sha)); err != nil {
		return k, false
	}
	h := fnv.New64a()
	if mc != nil {
		if u := mc.EndpointURL(); u != nil {
			h.Write([]byte(u.Host))
		}
	}
	h.Write([]byte{0})
	h.Write([]byte(bucket))
	h.Write([]byte{0})
	h.Write([]byte(path.Dir(path.Dir(key))))
	k.store = h.Sum64()
	return k, true
}

// fresh reports whether k has an entry younger than knownChunkMaxAge.
func (s *knownChunkSet) fresh(k knownChunkKey) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := casNow().UnixNano()
	if t, ok := s.cur[k]; ok {
		if now-t < int64(knownChunkMaxAge) {
			return true
		}
		delete(s.cur, k)
		return false
	}
	t, ok := s.prev[k]
	if !ok {
		return false
	}
	delete(s.prev, k)
	if now-t >= int64(knownChunkMaxAge) {
		return false
	}
	s.insertLocked(k, t)
	return true
}

// record notes that k's live copy existed with LastModified >= t. An older t
// never overwrites a younger one.
func (s *knownChunkSet) record(k knownChunkKey, t time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	ns := t.UnixNano()
	if old, ok := s.cur[k]; ok && old >= ns {
		return
	}
	if old, ok := s.prev[k]; ok {
		delete(s.prev, k)
		if old > ns {
			ns = old
		}
	}
	s.insertLocked(k, ns)
}

func (s *knownChunkSet) insertLocked(k knownChunkKey, ns int64) {
	if _, ok := s.cur[k]; !ok && len(s.cur) >= s.genCap {
		s.prev = s.cur
		s.cur = make(map[knownChunkKey]int64)
	}
	s.cur[k] = ns
}

// forget drops k, so the next upload that needs the chunk HEADs it.
func (s *knownChunkSet) forget(k knownChunkKey) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.cur, k)
	delete(s.prev, k)
}

func (s *knownChunkSet) reset() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cur = make(map[knownChunkKey]int64)
	s.prev = make(map[knownChunkKey]int64)
}
