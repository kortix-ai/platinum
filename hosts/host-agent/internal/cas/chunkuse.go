package cas

import (
	"encoding/hex"
	"sync/atomic"
	"time"
)

// Chunk use tracking for the local chunk cache (L1).
//
// Under disk pressure the host evicts the least recently USED chunks. The
// filesystem cannot tell it which those are: a materialize places a cached
// chunk with FICLONERANGE, which never reads the source file, so its atime
// does not move under any mount option, and prod mounts with relatime or
// noatime anyway. A base-template chunk that every create clones would look
// exactly as old as the day it was written.
//
// So the cache marks use itself, relatime-style: the first time a chunk is
// served from L1 on a given day its atime is set to now, by a background
// goroutine, and every later hit that day costs one array lookup. Eviction
// orders by max(atime, mtime).

// useDaySlots is a direct-mapped table of (chunk hash, day) already touched.
// A collision only causes an extra touch.
const useDaySlots = 1 << 20

var (
	useTouched [useDaySlots]atomic.Uint64
	touchQueue = make(chan string, 4096)
	touchStart atomic.Bool
)

// shaKey folds the first 8 bytes of a hex SHA-256 into a table key. Zero is
// reserved for "empty", so it maps to 1.
func shaKey(sha string) uint64 {
	if len(sha) < 16 {
		return 0
	}
	var b [8]byte
	if _, err := hex.Decode(b[:], []byte(sha[:16])); err != nil {
		return 0
	}
	k := uint64(b[0])<<56 | uint64(b[1])<<48 | uint64(b[2])<<40 | uint64(b[3])<<32 |
		uint64(b[4])<<24 | uint64(b[5])<<16 | uint64(b[6])<<8 | uint64(b[7])
	if k == 0 {
		k = 1
	}
	return k
}

// noteL1Use records that sha was just served from the local cache. Never
// blocks: when the toucher is behind, the touch is skipped and retried on the
// chunk's next hit.
func noteL1Use(sha string) {
	k := shaKey(sha)
	if k == 0 {
		return
	}
	day := uint64(time.Now().Unix() / 86400)
	v := (k &^ 0xffff) | (day & 0xffff)
	slot := &useTouched[k&(useDaySlots-1)]
	if slot.Load() == v {
		return
	}
	if touchStart.CompareAndSwap(false, true) {
		go func() {
			for p := range touchQueue {
				touchChunkAtime(p)
			}
		}()
	}
	// The path is resolved here, not in the toucher, which outlives any one
	// caller: it must touch the cache this hit came from.
	select {
	case touchQueue <- LocalChunkPath(sha):
		slot.Store(v)
	default:
	}
}

// Chunks evicted from L1 and later needed again. A direct-mapped set of
// evicted hashes: the next fetch of one counts the tier that served it, so
// "evicted then re-read" shows how much eviction cost and whether the L2 was
// there to absorb it.
const evictedSlots = 1 << 20

var (
	evictedSet                         [evictedSlots]atomic.Uint64
	evictedRefetchL2, evictedRefetchS3 atomic.Int64
)

// NoteEvicted records that sha was removed from the local cache.
func NoteEvicted(sha string) {
	if k := shaKey(sha); k != 0 {
		evictedSet[k&(evictedSlots-1)].Store(k)
	}
}

func noteRefetch(sha string, src ChunkSource) {
	k := shaKey(sha)
	if k == 0 {
		return
	}
	slot := &evictedSet[k&(evictedSlots-1)]
	if slot.Load() != k || !slot.CompareAndSwap(k, 0) {
		return
	}
	switch src {
	case ChunkSourceL2:
		evictedRefetchL2.Add(1)
	default:
		evictedRefetchS3.Add(1)
	}
}

// EvictedRefetches reports how many evicted chunks were fetched again since
// the agent started, by the tier that served them (S3 includes quarantine).
func EvictedRefetches() (l2, s3 int64) {
	return evictedRefetchL2.Load(), evictedRefetchS3.Load()
}

// EncodeForTransport returns the bytes a chunk is stored as in S3 and the
// regional cache under the host's configured codec.
func EncodeForTransport(raw []byte) []byte {
	if compressEnabled {
		return encodeChunk(raw)
	}
	return raw
}
