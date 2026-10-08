package regionalcache

import (
	"container/heap"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

// Ranked eviction. Plain LRU let a burst of one-read snapshot writes push a
// template every create in the region reads out of the cache. Instead every
// object sits in exactly one rank, and a victim always comes from the lowest
// rank that has one; LRU (or write age) only orders within a rank. Ranking
// only reorders what goes first: nothing here deletes anything the old LRU
// would not also have deleted under the same pressure, and live data goes
// only after every dead, cold and unknown object is gone.
//
// Ranks, first evicted first:
const (
	rankDead     uint8 = iota // checked against the latest liveset, absent, and written before it was built
	rankCold                  // a host said the last manifest using it was replaced
	rankUnknown               // read-path fills, volume blocks, objects with no class
	rankMoved                 // live, but owned by another node now and handed to it
	rankLive                  // live snapshot data, oldest written first
	rankTemplate              // templates
	numRanks
)

var rankNames = [numRanks]string{"dead", "cold", "unknown", "moved", "live", "template"}

// RankName is a rank's label in stats and metrics.
func RankName(r int) string {
	if r < 0 || r >= int(numRanks) {
		return "unknown"
	}
	return rankNames[r]
}

// rankByAccess reports whether a rank orders by last access (true) or by
// write time (live snapshots: the oldest stop is the least likely resume).
func rankByAccess(r uint8) bool { return r != rankLive }

// A liveset older than this is ignored: dead-by-absence needs a recent list,
// and a control plane that stopped producing one must not leave its last
// answer in charge of what is evicted.
const livesetMaxAge = 72 * time.Hour

// evictingLiveWindow is how long one live eviction keeps evicting_live set,
// so a host polling /v1/stats every few minutes cannot miss it.
const evictingLiveWindow = 15 * time.Minute

// livesetState is the latest list of live chunk SHAs the node applied (PR
// liveset feed). Zero epoch: none yet, so nothing is dead by absence.
type livesetState struct {
	epoch     uint32
	builtAt   int64 // unix seconds; objects written before it and not listed are dead
	appliedAt time.Time
}

// rankCounters is guarded by Store.mu.
type rankCounters struct {
	entries      [numRanks]int64
	bytes        [numRanks]int64
	evicted      [numRanks]uint64
	evictedBytes [numRanks]uint64
	lastLive     time.Time
}

func (s *Store) livesetCurrentLocked() bool {
	return s.live.epoch != 0 && s.now().Sub(s.live.appliedAt) < livesetMaxAge
}

// rankOfLocked places one entry. Callers hold s.mu.
func (s *Store) rankOfLocked(e *entry) uint8 {
	class := chunkclass.Name(int(e.class))
	if class == chunkclass.Vol {
		// Volume blocks have org-salted keys no liveset lists; an unflushed
		// one is protected by its pin, not its rank.
		return rankUnknown
	}
	live := false
	if s.livesetCurrentLocked() {
		stamped := e.liveEpoch == s.live.epoch
		if e.deadEpoch == s.live.epoch && e.written < s.live.builtAt {
			if class == chunkclass.Template {
				// A template from another region's bucket is in no liveset
				// this node receives; never call a template dead by absence.
				return rankUnknown
			}
			return rankDead
		}
		// A cold hint is newer evidence than a liveset built before it.
		if e.coldAt != 0 && class != chunkclass.Template && !(stamped && s.live.builtAt > e.coldAt) {
			return rankCold
		}
		if stamped && e.handedTo != 0 {
			return rankMoved
		}
		live = stamped
	} else if e.coldAt != 0 && class != chunkclass.Template {
		return rankCold
	}
	switch class {
	case chunkclass.Template:
		return rankTemplate
	case chunkclass.SnapMem, chunkclass.SnapRootfs, chunkclass.Demote:
		return rankLive
	}
	if live {
		return rankLive
	}
	return rankUnknown
}

func (s *Store) rankKey(r uint8, e *entry) time.Time {
	if rankByAccess(r) {
		return e.lastAccess
	}
	return time.Unix(e.written, 0)
}

// pushRankLocked files item under e's rank. initialized is false only during
// the startup walk, which appends and heapifies once at the end.
func (s *Store) pushRankLocked(item *evictionItem, e *entry, initialized bool) {
	r := s.rankOfLocked(e)
	item.rank = r
	item.key = s.rankKey(r, e)
	if initialized {
		heap.Push(&s.ranks[r], item)
	} else {
		item.index = len(s.ranks[r])
		s.ranks[r] = append(s.ranks[r], item)
	}
	s.rankStat.entries[r]++
	s.rankStat.bytes[r] += e.size
}

func (s *Store) removeRankLocked(item *evictionItem, e *entry) {
	heap.Remove(&s.ranks[item.rank], item.index)
	s.rankStat.entries[item.rank]--
	s.rankStat.bytes[item.rank] -= e.size
}

// rerankLocked moves an indexed entry if its rank changed. e must already
// carry the new liveness/class fields and be stored back by the caller.
func (s *Store) rerankLocked(e *entry) {
	item := e.heapItem
	if item == nil || item.index < 0 {
		return
	}
	if r := s.rankOfLocked(e); r != item.rank {
		s.removeRankLocked(item, e)
		s.pushRankLocked(item, e, true)
	}
}

func (s *Store) noteEvictionLocked(r uint8, size int64) {
	s.rankStat.evicted[r]++
	s.rankStat.evictedBytes[r] += uint64(size)
	if r >= rankMoved {
		s.rankStat.lastLive = s.now()
	}
}

func (s *Store) popVictimLocked() (*evictionItem, entry, bool) {
	type held struct {
		item *evictionItem
	}
	pinned := make([]held, 0)
	defer func() {
		for _, h := range pinned {
			heap.Push(&s.ranks[h.item.rank], h.item)
		}
	}()
	for r := uint8(0); r < numRanks; r++ {
		for len(s.ranks[r]) > 0 {
			item := heap.Pop(&s.ranks[r]).(*evictionItem)
			e, ok := s.entries[item.sha]
			if !ok {
				continue
			}
			if want := s.rankOfLocked(&e); want != r {
				// Filed under a rank that no longer holds (a rerank pass
				// has not reached it yet): re-file it, never evict on it.
				s.rankStat.entries[r]--
				s.rankStat.bytes[r] -= e.size
				s.pushRankLocked(item, &e, true)
				continue
			}
			if _, busy := s.inflight[item.sha]; busy {
				pinned = append(pinned, held{item})
				continue
			}
			if until, ok := s.pins[item.sha]; ok {
				if s.now().Before(until) {
					pinned = append(pinned, held{item})
					continue
				}
				delete(s.pins, item.sha)
			}
			s.rankStat.entries[r]--
			s.rankStat.bytes[r] -= e.size
			return item, e, true
		}
	}
	return nil, entry{}, false
}

// heapLen is the number of indexed objects across every rank.
func (s *Store) heapLen() int {
	n := 0
	for r := range s.ranks {
		n += len(s.ranks[r])
	}
	return n
}

// nextVictimLocked is the object eviction would take next, ignoring pins.
func (s *Store) nextVictimLocked() (entry, bool) {
	for r := range s.ranks {
		if len(s.ranks[r]) > 0 {
			e, ok := s.entries[s.ranks[r][0].sha]
			return e, ok
		}
	}
	return entry{}, false
}

// MaxHintBatch bounds one /v1/cold or /v1/has request.
const MaxHintBatch = 4096

// Cold marks objects whose last referencing manifest a host has replaced, so
// they go before anything not known to be dead. Templates ignore it: a hint
// is a guess about one sandbox's snapshot, never about a template every
// create reads. It reports how many held objects it marked.
func (s *Store) Cold(shas []string) int {
	now := s.now().Unix()
	s.mu.Lock()
	defer s.mu.Unlock()
	marked := 0
	for _, sha := range shas {
		e, ok := s.entries[sha]
		if !ok || chunkclass.Name(int(e.class)) == chunkclass.Template {
			continue
		}
		e.coldAt = now
		s.rerankLocked(&e)
		s.entries[sha] = e
		marked++
	}
	return marked
}

// Has returns the subset of shas this node holds.
func (s *Store) Has(shas []string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]string, 0, len(shas))
	for _, sha := range shas {
		if _, ok := s.entries[sha]; ok {
			out = append(out, sha)
		}
	}
	return out
}

// RankStat is one rank's holding and what eviction has taken from it since
// the process started.
type RankStat struct {
	Rank         string `json:"rank"`
	Entries      int64  `json:"entries"`
	Bytes        int64  `json:"bytes"`
	Evictions    uint64 `json:"evictions"`
	EvictedBytes uint64 `json:"evicted_bytes"`
}

// EvictionState is the ranked-eviction half of /v1/stats.
type EvictionState struct {
	// EvictingLive is true while the node has evicted live data (rank moved
	// or above) in the last evictingLiveWindow: it is out of room for what
	// is still referenced. Hosts treat it as "do not drop L1 copies"; it is
	// also the add-a-node alarm.
	EvictingLive     bool      `json:"evicting_live"`
	LastLiveEviction time.Time `json:"last_live_eviction,omitempty"`
	LivesetEpoch     uint32    `json:"liveset_epoch"`
	LivesetBuiltAt   time.Time `json:"liveset_built_at,omitempty"`
	// LivesetAgeS is -1 when the node holds no current liveset.
	LivesetAgeS int64      `json:"liveset_age_s"`
	Ranks       []RankStat `json:"ranks"`
}

// Eviction reports the ranked-eviction state.
func (s *Store) Eviction() EvictionState {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	out := EvictionState{LivesetAgeS: -1, Ranks: make([]RankStat, 0, numRanks)}
	if !s.rankStat.lastLive.IsZero() {
		out.LastLiveEviction = s.rankStat.lastLive.UTC()
		out.EvictingLive = now.Sub(s.rankStat.lastLive) < evictingLiveWindow
	}
	if s.livesetCurrentLocked() {
		out.LivesetEpoch = s.live.epoch
		out.LivesetBuiltAt = time.Unix(s.live.builtAt, 0).UTC()
		out.LivesetAgeS = int64(now.Sub(out.LivesetBuiltAt) / time.Second)
	}
	for r := uint8(0); r < numRanks; r++ {
		out.Ranks = append(out.Ranks, RankStat{
			Rank: rankNames[r], Entries: s.rankStat.entries[r], Bytes: s.rankStat.bytes[r],
			Evictions: s.rankStat.evicted[r], EvictedBytes: s.rankStat.evictedBytes[r],
		})
	}
	return out
}
