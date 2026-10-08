package regionalcache

import (
	"bytes"
	"io"
	"os"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

// What the cache holds, not just how it is used: how old its objects are,
// which of them were never served, what eviction throws away. The exact parts
// are counters kept on the paths that already hold the store mutex (one
// addition each); the distributions come from a bounded random sample taken
// off the request path. Nothing here walks the index or the disk.

// InsightAgeEdges are the upper bounds, in seconds, of every age histogram
// Insight reports; the last bucket is everything older.
var InsightAgeEdges = []int64{15 * 60, 3600, 6 * 3600, 12 * 3600, 24 * 3600, 48 * 3600, 72 * 3600, 7 * 24 * 3600}

const insightBuckets = 9 // len(InsightAgeEdges) + 1

// Hit buckets: 0, 1, 2-3, 4-15, 16+.
var insightHitEdges = []uint32{1, 2, 4, 16}

func ageBucket(seconds int64) int {
	for i, e := range InsightAgeEdges {
		if seconds < e {
			return i
		}
	}
	return len(InsightAgeEdges)
}

func hitBucket(h uint32) int {
	for i, e := range insightHitEdges {
		if h < e {
			return i
		}
	}
	return len(insightHitEdges)
}

// insightCounters is guarded by Store.mu.
type insightCounters struct {
	unreadEntries int64
	unreadBytes   int64
	// Cumulative since the process started.
	evictedBytes       uint64
	evictedUnread      uint64
	evictedUnreadBytes uint64
	evictedScanned     uint64
	evictAgeBytes      [insightBuckets]uint64
	firstRead          [insightBuckets]uint64
	// Per class (chunkclass index): what is held now and what eviction took.
	class [numClasses]classCounters
}

const numClasses = 7 // len(chunkclass.All)

type classCounters struct {
	entries, bytes, unreadBytes int64
	evictedBytes, readBytes     uint64
}

func (c *insightCounters) onAdd(e entry) {
	cc := &c.class[e.class%numClasses]
	cc.entries++
	cc.bytes += e.size
	if !e.scanned {
		c.unreadEntries++
		c.unreadBytes += e.size
		cc.unreadBytes += e.size
	}
}

func (c *insightCounters) onDrop(e entry) {
	cc := &c.class[e.class%numClasses]
	cc.entries--
	cc.bytes -= e.size
	if !e.scanned && e.hits == 0 {
		c.unreadEntries--
		c.unreadBytes -= e.size
		cc.unreadBytes -= e.size
	}
}

// onReclass moves an entry's accounting from its class to class.
func (c *insightCounters) onReclass(e entry, class uint8) {
	c.onDrop(e)
	e.class = class
	c.onAdd(e)
	if !e.scanned && e.hits > 0 {
		// onAdd counted it unread; it was not.
		c.unreadEntries--
		c.unreadBytes -= e.size
		c.class[class%numClasses].unreadBytes -= e.size
	}
}

func (c *insightCounters) onRead(e *entry, now time.Time) {
	cc := &c.class[e.class%numClasses]
	cc.readBytes += uint64(e.size)
	if e.hits == 0 && !e.scanned {
		c.unreadEntries--
		c.unreadBytes -= e.size
		cc.unreadBytes -= e.size
		c.firstRead[ageBucket(now.Unix()-e.written)]++
	}
	if e.hits < ^uint32(0) {
		e.hits++
	}
}

func (c *insightCounters) onEvict(e entry, now time.Time) {
	c.onDrop(e)
	c.class[e.class%numClasses].evictedBytes += uint64(e.size)
	c.evictedBytes += uint64(e.size)
	c.evictAgeBytes[ageBucket(now.Unix()-e.written)] += uint64(e.size)
	switch {
	case e.scanned:
		c.evictedScanned++
	case e.hits == 0:
		c.evictedUnread++
		c.evictedUnreadBytes += uint64(e.size)
	}
}

// InsightSample is one sampled object, shipped so the control plane can check
// it against what is still referenced and against hosts' L1 caches.
type InsightSample struct {
	SHA   string `json:"sha"`
	Size  int64  `json:"size"`
	AgeS  int64  `json:"age_s"`
	IdleS int64  `json:"idle_s"`
	// Hits is -1 when unknown (indexed by the startup scan).
	Hits int64 `json:"hits"`
	// Vol marks a volume-block frame: its key is org-salted, so it can be
	// matched against neither the CAS reference set nor a host's L1.
	Vol bool `json:"vol"`
	// Class is the object's chunk class ("" when unknown).
	Class string `json:"class,omitempty"`
}

// ClassStat is the store's exact holding for one chunk class. Bytes read and
// evicted are cumulative since the process started.
type ClassStat struct {
	Class        string `json:"class"`
	Entries      int64  `json:"entries"`
	Bytes        int64  `json:"bytes"`
	UnreadBytes  int64  `json:"unread_bytes"`
	ReadBytes    uint64 `json:"read_bytes"`
	EvictedBytes uint64 `json:"evicted_bytes"`
}

// Insight is the node's content profile at one moment. Byte histograms are
// estimates scaled from the sample to the whole store; the unread and evicted
// figures are exact.
type Insight struct {
	SampledAt     time.Time `json:"sampled_at"`
	Entries       int       `json:"entries"`
	UsedBytes     int64     `json:"used_bytes"`
	SampleEntries int       `json:"sample_entries"`
	AgeEdgesS     []int64   `json:"age_edges_s"`
	AgeBytes      []int64   `json:"age_bytes"`
	IdleBytes     []int64   `json:"idle_bytes"`
	// HitBytes are bytes by times served: 0, 1, 2-3, 4-15, 16+. Objects with
	// an unknown history are in UnknownHitBytes instead.
	HitBytes        []int64 `json:"hit_bytes"`
	UnknownHitBytes int64   `json:"unknown_hit_bytes"`
	UnreadEntries   int64   `json:"unread_entries"`
	UnreadBytes     int64   `json:"unread_bytes"`
	// LRUIdleS is how long the next eviction victim has gone unread: the
	// store's effective retention for an object nobody reads.
	LRUIdleS           int64           `json:"lru_idle_s"`
	Evictions          uint64          `json:"evictions"`
	EvictedBytes       uint64          `json:"evicted_bytes"`
	EvictedUnread      uint64          `json:"evicted_unread"`
	EvictedUnreadBytes uint64          `json:"evicted_unread_bytes"`
	EvictedScanned     uint64          `json:"evicted_scanned"`
	EvictAgeBytes      []uint64        `json:"evict_age_bytes"`
	FirstRead          []uint64        `json:"first_read"`
	VolSampleBytes     int64           `json:"vol_sample_bytes"`
	Classes            []ClassStat     `json:"classes"`
	Eviction           *EvictionState  `json:"eviction,omitempty"`
	Sample             []InsightSample `json:"sample"`
}

// classStatsLocked snapshots the per-class counters. Callers hold s.mu.
func (s *Store) classStatsLocked() []ClassStat {
	out := make([]ClassStat, 0, numClasses)
	for i := range s.ins.class {
		cc := s.ins.class[i]
		if cc.entries == 0 && cc.evictedBytes == 0 && cc.readBytes == 0 {
			continue
		}
		out = append(out, ClassStat{
			Class: chunkclass.Label(i), Entries: cc.entries, Bytes: cc.bytes,
			UnreadBytes: cc.unreadBytes, ReadBytes: cc.readBytes, EvictedBytes: cc.evictedBytes,
		})
	}
	return out
}

// ClassStats is the exact per-class holding right now.
func (s *Store) ClassStats() []ClassStat {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.classStatsLocked()
}

// Insight samples up to sampleN objects (holding the store mutex only while
// copying them out) and ships the first shipN of them. Go map iteration starts
// at a random position and keys are SHA-256 values, so the sample is unbiased
// with respect to age, size and use.
func (s *Store) Insight(sampleN, shipN int) Insight {
	type picked struct {
		sha string
		e   entry
	}
	now := s.now()
	s.mu.Lock()
	out := Insight{
		SampledAt:          now.UTC(),
		Entries:            len(s.entries),
		UsedBytes:          s.used,
		AgeEdgesS:          InsightAgeEdges,
		UnreadEntries:      s.ins.unreadEntries,
		UnreadBytes:        s.ins.unreadBytes,
		Evictions:          s.evicted.Load(),
		EvictedBytes:       s.ins.evictedBytes,
		EvictedUnread:      s.ins.evictedUnread,
		EvictedUnreadBytes: s.ins.evictedUnreadBytes,
		EvictedScanned:     s.ins.evictedScanned,
		EvictAgeBytes:      append([]uint64(nil), s.ins.evictAgeBytes[:]...),
		FirstRead:          append([]uint64(nil), s.ins.firstRead[:]...),
		Classes:            s.classStatsLocked(),
	}
	if next, ok := s.nextVictimLocked(); ok {
		out.LRUIdleS = int64(now.Sub(next.lastAccess) / time.Second)
	}
	sample := make([]picked, 0, min(sampleN, len(s.entries)))
	for sha, e := range s.entries {
		if len(sample) >= sampleN {
			break
		}
		sample = append(sample, picked{sha, e})
	}
	s.mu.Unlock()
	ev := s.Eviction()
	out.Eviction = &ev

	out.SampleEntries = len(sample)
	out.AgeBytes = make([]int64, insightBuckets)
	out.IdleBytes = make([]int64, insightBuckets)
	out.HitBytes = make([]int64, len(insightHitEdges)+1)
	var sampled int64
	for _, p := range sample {
		sampled += p.e.size
		out.AgeBytes[ageBucket(now.Unix()-p.e.written)] += p.e.size
		out.IdleBytes[ageBucket(int64(now.Sub(p.e.lastAccess)/time.Second))] += p.e.size
		if p.e.scanned {
			out.UnknownHitBytes += p.e.size
		} else {
			out.HitBytes[hitBucket(p.e.hits)] += p.e.size
		}
	}
	scale := func(v int64) int64 {
		if sampled == 0 {
			return 0
		}
		return int64(float64(v) / float64(sampled) * float64(out.UsedBytes))
	}
	for i := range out.AgeBytes {
		out.AgeBytes[i] = scale(out.AgeBytes[i])
		out.IdleBytes[i] = scale(out.IdleBytes[i])
	}
	for i := range out.HitBytes {
		out.HitBytes[i] = scale(out.HitBytes[i])
	}
	out.UnknownHitBytes = scale(out.UnknownHitBytes)

	if shipN > len(sample) {
		shipN = len(sample)
	}
	out.Sample = make([]InsightSample, 0, shipN)
	for _, p := range sample[:shipN] {
		hits := int64(p.e.hits)
		if p.e.scanned {
			hits = -1
		}
		vol := s.isVolFrame(p.sha)
		if vol {
			out.VolSampleBytes += p.e.size
		}
		out.Sample = append(out.Sample, InsightSample{
			SHA: p.sha, Size: p.e.size, Hits: hits, Vol: vol, Class: chunkclass.Name(int(p.e.class)),
			AgeS:  now.Unix() - p.e.written,
			IdleS: int64(now.Sub(p.e.lastAccess) / time.Second),
		})
	}
	return out
}

// isVolFrame reads an object's first four bytes: a volume block is stored as
// a self-describing "PTL2" frame (volframe.go), a CAS chunk is not.
func (s *Store) isVolFrame(sha string) bool {
	path, err := s.chunkPath(sha)
	if err != nil {
		return false
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	var head [4]byte
	if _, err := io.ReadFull(f, head[:]); err != nil {
		return false
	}
	return bytes.Equal(head[:], volFrameMagic[:])
}

func init() {
	if len(chunkclass.All) != numClasses {
		panic("regionalcache: numClasses does not match chunkclass.All")
	}
}
