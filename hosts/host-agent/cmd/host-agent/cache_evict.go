package main

// Cache eviction under disk pressure.
//
// Two caches live on the data disk and can be given back when it fills: the
// volume daemon's block cache (vol-blocks/, an LRU in vold) and the CAS chunk
// cache (cas-chunks/). Both are re-fetchable, so evicting them never loses
// data, but every byte evicted is a later read from a slower tier.
//
// The valve used to over-pay for that. Every 90 s pass at or above 85% halved
// the volume cache whether or not halving could help, and the chunk pass
// deleted everything older than a whole age rung in one go. On the rig
// (2026-10-07) that took the volume cache 155 GB → 10 GB in six minutes and
// 49 of 56 GB of chunks in one pass, and the disk still sat above 80%,
// because most of it was not cache at all.
//
// Now a pass:
//   - computes the bytes needed to get from the current usage down to
//     diskPressureTargetPct (5 points of hysteresis under the 85% trip),
//   - does nothing when even evicting both caches whole could not get the disk
//     back under the trip point, unless the disk is at the emergency mark,
//   - evicts at most evictPassMaxBytes per pass (the next pass, 90 s later,
//     continues),
//   - takes them from the volume cache first (vold's LRU tail): sandbox
//     lifecycle (create, resume, templates, snapshots) is built from chunks,
//     so volume caching yields before it does,
//   - takes only the remainder from the chunk cache, coldest first by last
//     use (see cas/chunkuse.go), so hot template and base chunks go last,
//     never a chunk used within chunkEvictMinAge,
//   - and when a regional cache (L2) is configured, writes each chunk to it
//     before deleting the local copy, so the next read is an L2 hit rather
//     than an S3 GET. A chunk whose demote fails stays for this pass.

import (
	"context"
	"errors"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
)

// diskPressureTargetPct is where a pressure pass stops evicting cache. The
// gap below diskPressureHighWaterPct keeps the valve from re-arming on the
// next tick.
const diskPressureTargetPct = 80

// diskPressureEmergencyPct is where cache goes regardless: above it the
// valve evicts even when non-cache usage alone keeps the disk over the trip
// point, and stops waiting on the L2 for demotes.
const diskPressureEmergencyPct = 92

// chunkEvictMinAge protects chunks used or written within the last hour:
// fresh stop-snapshot uploads and the chunks the current creates are using.
const chunkEvictMinAge = time.Hour

// demoteWorkers bounds concurrent demote PUTs, so an eviction pass never
// competes with sandbox I/O or the host's own L2 traffic for more than a few
// streams. Demote also waits for one of the node's write slots.
const demoteWorkers = 4

// demoteDownAfter consecutive failed demotes means the L2 is not taking
// writes; the pass then stops (or, at the emergency mark, evicts without).
const demoteDownAfter = 64

// evictPassMaxBytes caps one pass: 2% of the disk, at least 8 GiB.
func evictPassMaxBytes(total int64) int64 {
	return max(total*2/100, 8<<30)
}

// cacheEvictTotals are cumulative since the agent started; every pass logs them.
var cacheEvictTotals struct {
	volBytes, chunkBytes, chunks, demoted, demoteFailed atomic.Int64
}

// dataDiskBytes returns total and used (by Bavail, like dataDiskUsedPct).
func dataDiskBytes() (total, used int64, ok bool) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dataRoot, &st); err != nil {
		return 0, 0, false
	}
	total = int64(st.Blocks) * int64(st.Bsize)
	if total <= 0 {
		return 0, 0, false
	}
	used = total - int64(st.Bavail)*int64(st.Bsize)
	return total, max(used, 0), true
}

// cacheEvictPlan is how many bytes a pass takes from each cache.
type cacheEvictPlan struct {
	need, vol, chunk int64
	skip             string
}

// planCacheEviction decides one pass. chunkEvictable is the chunk cache
// older than chunkEvictMinAge.
func planCacheEviction(total, used, volBytes, chunkEvictable int64) cacheEvictPlan {
	need := used - total*diskPressureTargetPct/100
	if need <= 0 {
		return cacheEvictPlan{skip: "under target"}
	}
	evictable := max(volBytes, 0) + max(chunkEvictable, 0)
	if evictable <= 0 {
		return cacheEvictPlan{need: need, skip: "no evictable cache"}
	}
	if used*100 < total*diskPressureEmergencyPct && used-evictable >= total*diskPressureHighWaterPct/100 {
		return cacheEvictPlan{need: need, skip: "non-cache usage alone is over the high-water mark"}
	}
	take := need
	if evictable < take {
		take = evictable
	}
	if c := evictPassMaxBytes(total); c < take {
		take = c
	}
	// Volumes yield first. Chunks are what every create, resume and template
	// spawn is assembled from; a volume block evicted costs one volume read.
	vol := max(volBytes, 0)
	if vol > take {
		vol = take
	}
	return cacheEvictPlan{need: need, vol: vol, chunk: take - vol}
}

func evictCachesUnderPressure() {
	total, used, ok := dataDiskBytes()
	if !ok {
		return
	}
	hist := scanChunkAges(cas.LocalChunkDir, time.Now())
	vol := volL1Bytes.Load()
	plan := planCacheEviction(total, used, vol, hist.evictable)
	const mib = 1 << 20
	if plan.skip != "" {
		log.Printf("[cache-evict] skip: %s (need %d MiB to reach %d%%; volume cache %d MiB, evictable chunks %d MiB)",
			plan.skip, plan.need/mib, diskPressureTargetPct, vol/mib, hist.evictable/mib)
		return
	}
	emergency := used*100 >= total*diskPressureEmergencyPct
	var volFreed int64
	if plan.vol > 0 {
		volFreed = volEvictL1(plan.vol)
		cacheEvictTotals.volBytes.Add(volFreed)
	}
	var demote demoteFunc
	if !emergency && regionalCacheClient != nil {
		demote = regionalCacheClient.Demote
	}
	r := evictColdChunks(cas.LocalChunkDir, plan.chunk, hist, demote, time.Now())
	cacheEvictTotals.chunkBytes.Add(r.freed)
	cacheEvictTotals.chunks.Add(r.files)
	cacheEvictTotals.demoted.Add(r.demoted)
	cacheEvictTotals.demoteFailed.Add(r.demoteFailed)
	l2, s3 := cas.EvictedRefetches()
	log.Printf("[cache-evict] need %d MiB to reach %d%%: volume cache %d/%d MiB, chunks %d/%d MiB (%d files, last use older than %s; %d demoted to L2, %d demote failures%s) | since start: volume %d MiB, chunks %d MiB, demoted %d, demote failures %d, evicted chunks re-read from L2 %d, from S3 %d",
		plan.need/mib, diskPressureTargetPct, volFreed/mib, plan.vol/mib, r.freed/mib, plan.chunk/mib, r.files, r.cutoffAge.Round(time.Minute),
		r.demoted, r.demoteFailed, r.note,
		cacheEvictTotals.volBytes.Load()/mib, cacheEvictTotals.chunkBytes.Load()/mib, cacheEvictTotals.demoted.Load(), cacheEvictTotals.demoteFailed.Load(), l2, s3)
}

// volEvictL1 shrinks the volume daemon's block cache by need bytes (its LRU
// tail). Returns bytes freed (0 when volumes are off on this host).
func volEvictL1(need int64) int64 {
	c := volClient()
	if c == nil {
		return 0
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	freed, err := c.EvictL1(ctx, max(volL1Bytes.Load()-need, 0))
	if err != nil {
		log.Printf("[cache-evict] volume block cache eviction: %v", err)
		return 0
	}
	return freed
}

// chunkAgeBuckets is one bucket per hour of last-use age, the last holding
// everything older.
const chunkAgeBuckets = 24 * 60

type chunkAgeHist struct {
	bytes     [chunkAgeBuckets]int64
	evictable int64
}

// chunkLastUse is the later of atime and mtime.
func chunkLastUse(fi fs.FileInfo) time.Time {
	t := fi.ModTime()
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		if a := time.Unix(st.Atim.Sec, st.Atim.Nsec); a.After(t) {
			t = a
		}
	}
	return t
}

func chunkAgeBucket(age time.Duration) int {
	b := max(int(age/time.Hour), 0)
	if b > chunkAgeBuckets-1 {
		b = chunkAgeBuckets - 1
	}
	return b
}

func walkChunks(dir string, fn func(p, name string, fi fs.FileInfo) bool) {
	_ = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || strings.HasSuffix(d.Name(), ".tmp") {
			return nil
		}
		fi, err := d.Info()
		if err != nil {
			return nil
		}
		if !fn(p, d.Name(), fi) {
			return filepath.SkipAll
		}
		return nil
	})
}

// scanChunkAges builds the last-use histogram of the chunk cache: one walk,
// constant memory however many chunks there are.
func scanChunkAges(dir string, now time.Time) *chunkAgeHist {
	h := &chunkAgeHist{}
	walkChunks(dir, func(_, _ string, fi fs.FileInfo) bool {
		age := now.Sub(chunkLastUse(fi))
		h.bytes[chunkAgeBucket(age)] += fi.Size()
		if age >= chunkEvictMinAge {
			h.evictable += fi.Size()
		}
		return true
	})
	return h
}

// cutoff is the youngest bucket a pass of need bytes has to reach into,
// walking from the oldest.
func (h *chunkAgeHist) cutoff(need int64) int {
	minBucket := int(chunkEvictMinAge / time.Hour)
	var sum int64
	for b := chunkAgeBuckets - 1; b >= minBucket; b-- {
		sum += h.bytes[b]
		if sum >= need {
			return b
		}
	}
	return minBucket
}

type demoteFunc func(ctx context.Context, sha string, encoded []byte) error

type chunkEvictResult struct {
	freed, files, demoted, demoteFailed int64
	cutoffAge                           time.Duration
	note                                string
}

// evictColdChunks deletes up to need bytes of chunks, coldest first by hour
// of last use, and stops as soon as need is freed. With demote set,
// each chunk is written to the L2 first and deleted only once that succeeded.
func evictColdChunks(dir string, need int64, hist *chunkAgeHist, demote demoteFunc, now time.Time) chunkEvictResult {
	var r chunkEvictResult
	if need <= 0 {
		return r
	}
	cut := hist.cutoff(need)
	r.cutoffAge = time.Duration(cut) * time.Hour
	const batchSize = 256
	type cand struct {
		path, sha string
		size      int64
	}
	var batch []cand
	var queued int64
	consecutiveFail := 0
	stopped := false

	flush := func() bool {
		if len(batch) == 0 {
			return true
		}
		ok := make([]bool, len(batch))
		if demote == nil {
			for i := range ok {
				ok[i] = true
			}
		} else {
			var wg sync.WaitGroup
			next := atomic.Int64{}
			for w := 0; w < demoteWorkers; w++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for {
						i := int(next.Add(1) - 1)
						if i >= len(batch) {
							return
						}
						raw, err := os.ReadFile(batch[i].path)
						if err != nil {
							continue // gone already: nothing to evict
						}
						ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
						err = demote(ctx, batch[i].sha, cas.EncodeForTransport(raw))
						cancel()
						ok[i] = err == nil
						if err != nil && errors.Is(err, regionalcache.ErrDisabled) {
							ok[i] = true // no L2 on this host after all
						}
					}
				}()
			}
			wg.Wait()
		}
		for i, c := range batch {
			if !ok[i] {
				r.demoteFailed++
				consecutiveFail++
				continue
			}
			consecutiveFail = 0
			if demote != nil {
				r.demoted++
			}
			if err := os.Remove(c.path); err != nil {
				continue
			}
			cas.NoteEvicted(c.sha)
			r.freed += c.size
			r.files++
		}
		batch, queued = batch[:0], 0
		if consecutiveFail >= demoteDownAfter {
			r.note = "; L2 not taking writes, kept the rest for the next pass"
			return false
		}
		// Pace deletes so a pass never saturates the disk's metadata path.
		time.Sleep(10 * time.Millisecond)
		return r.freed < need
	}

	// Two walks: every bucket colder than the cutoff first (together they are
	// less than need), then the cutoff bucket only for the remainder. A
	// single walk would take the cutoff bucket's chunks in directory order,
	// mixed with colder ones.
	for _, inCutoff := range []bool{false, true} {
		walkChunks(dir, func(p, name string, fi fs.FileInfo) bool {
			age := now.Sub(chunkLastUse(fi))
			if age < chunkEvictMinAge || (chunkAgeBucket(age) == cut) != inCutoff || chunkAgeBucket(age) < cut {
				return true
			}
			batch = append(batch, cand{p, name, fi.Size()})
			queued += fi.Size()
			// Never queue more than the pass still needs.
			if len(batch) >= batchSize || r.freed+queued >= need {
				if !flush() {
					stopped = true
					return false
				}
			}
			return true
		})
		if !stopped {
			stopped = !flush()
		}
		if stopped {
			break
		}
	}
	return r
}
