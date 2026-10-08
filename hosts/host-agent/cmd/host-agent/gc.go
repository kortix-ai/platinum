package main

import (
	"context"
	"fmt"
	"io"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
	"github.com/minio/minio-go/v7"
)

// casGCConcurrency bounds how many manifest.json objects we fetch from S3 in
// parallel while building the live-chunk set. Before this, the fetch was serial:
// one org with ~400 templates + thousands of resumable sandboxes = thousands of
// S3 round-trips end-to-end, so a single GC run could never finish before it was
// killed/restarted and NO orphaned local chunk was ever reclaimed — the store
// grew to 2.8 TB and filled the host disk (2026-07-21 ENOSPC incident). A bounded
// worker pool makes building the live set scale to thousands of manifests while
// staying polite to S3. Hardcoded (project rule: no slop env knobs); 16 is well
// within minio-go's default 100-conn pool and saturates S3 latency without
// hammering it.
const casGCConcurrency = 16

// casGCManifestFetchTries is the per-manifest retry budget. We only give up on a
// manifest (and thus abort the whole run, fail-closed) after this many failed
// attempts, so a transient S3 blip doesn't needlessly skip a sweep.
const casGCManifestFetchTries = 8

// casGCMu serializes casGC runs. Two concurrent runs would double the S3 fetch
// load and race the same local walk/delete for no benefit (and could thrash a
// host that's already disk-pressured — exactly when GC matters most). A second
// invocation while one is running logs and returns immediately.
var casGCMu sync.Mutex

// casGC reclaims orphaned local CAS chunks. A chunk is orphaned when NO live
// manifest references it — the CP's /internal/gc/chunk-manifests returns the
// global live set (active templates + every non-deleted sandbox's resumable
// stop-snap, rootfs + memory). We union those manifests' chunk SHAs and sweep
// any local cas-chunk not in the union.
//
// SAFE because every local chunk is S3-backed: primeLocalCache writes a chunk
// locally only after its S3 PUT/HEAD, so a chunk deleted here that turns out to
// be needed is simply re-fetched from S3 on the next materialize/resume — a
// latency cost, never data loss.
//
// FAIL-CLOSED: if the manifest list or ANY manifest can't be fetched/decoded
// (after its per-manifest retries) we abort WITHOUT deleting anything. This is
// the ONE invariant that must be airtight: deleting a chunk that is actually
// live (because the live set was built from an INCOMPLETE manifest union) is the
// only real danger here. An over-conservative abort is always safe — the chunks
// are S3-backed, so skipping a sweep costs nothing but disk that the next
// successful run reclaims. We therefore treat a single permanent manifest-fetch
// failure as a hard abort of the entire GC. Belt-and-braces: skip names
// containing ".tmp" (writes in flight) and chunks younger than the safety window
// (a chunk being written for a materialize whose manifest isn't the live one
// yet).
// casGCStats is what a sweep actually did. It exists because the cas.gc host
// command used to answer {"casGc":"ran"} — which is how ~1.9 TiB of dead
// archived-sandbox cache accumulated on prod node-1 without anyone seeing it.
// A sweep that reclaims nothing and a sweep that reclaims a terabyte must not
// look identical from the control plane.
type casGCStats struct {
	DryRun           bool  `json:"dryRun"`
	LiveManifests    int   `json:"liveManifests"`
	ArchivedUnpinned int   `json:"archivedUnpinned"`
	LiveChunks       int   `json:"liveChunks"`
	LocalChunks      int   `json:"localChunks"`
	LocalMiB         int64 `json:"localMiB"`
	Orphans          int   `json:"orphans"`
	FreedMiB         int64 `json:"freedMiB"`
	SkippedFresh     int   `json:"skippedFresh"`
	StaleTemps       int   `json:"staleTemps"`
	StaleTempMiB     int64 `json:"staleTempMiB"`
	TookMs           int64 `json:"tookMs"`
}

// gcManifest is one entry of the CP's live-manifest list.
type gcManifest struct {
	Bucket   *string `json:"bucket"`
	Key      string  `json:"key"`
	PinLocal *bool   `json:"pinLocal"`
}

// splitLocallyPinned separates the manifests this host must keep chunks for
// from the ones it need not. A nil PinLocal means PIN — the conservative
// reading — so a new agent against an older CP that never sends the field
// behaves exactly as before rather than treating the whole list as droppable.
// manifestKeyClass is the chunk class of a manifest from its S3 key: a
// template's templates/<id>/manifest.json, or a stop generation's
// vms/<id>/generations/<g>/{memory,rootfs}.manifest.
func manifestKeyClass(key string) string {
	switch {
	case strings.Contains(key, "/templates/") || strings.HasPrefix(key, "templates/"):
		return chunkclass.Template
	case strings.HasSuffix(key, "memory.manifest"):
		return chunkclass.SnapMem
	case strings.HasSuffix(key, "rootfs.manifest"):
		return chunkclass.SnapRootfs
	}
	return ""
}

func splitLocallyPinned(all []gcManifest) (pinned []gcManifest, unpinnedN int) {
	pinned = all[:0:0]
	for _, m := range all {
		if m.PinLocal == nil || *m.PinLocal {
			pinned = append(pinned, m)
		} else {
			unpinnedN++
		}
	}
	return pinned, unpinnedN
}

// casGC runs a sweep and discards the stats — for the callers (disk-reclaim
// ladder, hourly loop, boot) that only branch on the error.
func casGC(dryRun bool) error {
	_, err := casGCRun(dryRun)
	return err
}

func casGCRun(dryRun bool) (casGCStats, error) {
	// Guard: never run two GCs at once. TryLock so a second caller (e.g. the
	// hourly loop overlapping a still-running one-shot, or the operator kicking
	// a manual run) returns immediately instead of piling on.
	if !casGCMu.TryLock() {
		log.Printf("[cas-gc] another casGC run is already in progress — skipping this invocation")
		return casGCStats{}, nil
	}
	defer casGCMu.Unlock()

	if s3Client == nil {
		return casGCStats{}, fmt.Errorf("S3 not configured (PT_S3_* unset) — chunk GC needs S3 to enumerate manifests")
	}
	safetyWindow := casGCSafetyWindowFor(dataDiskUsedPct())
	if safetyWindow != casGCSafetyWindow {
		log.Printf("[cas-gc] data disk at/above %d%% — sweeping orphans older than %s instead of %s", casGCEarlyReclaimPct, safetyWindow, casGCSafetyWindow)
	}
	started := time.Now()

	// 1) Live manifest keys from the CP (global set across all templates+snaps).
	//
	// pinLocal splits that set. This dir is a CACHE in front of S3 —
	// materialize.go is explicit that "correctness comes from S3" and fetchChunk
	// falls back to S3 on a local miss. So the local sweep only has to keep what
	// this host can actually serve from disk, and the CP marks pinLocal:false
	// for the one class with no local presence: ARCHIVED sandboxes.
	//
	// Two independent reasons that is safe for an archived box. Its restore
	// reads the archive tarball (sandbox.unarchive via archive_s3_key), not
	// these chunks — the stop-snap manifests still hanging off older archived
	// rows are stale pointers. And even a path that did read them would
	// re-materialize from S3, which the S3 sweep still protects.
	//
	// Proven on dev 2026-08-03: archive a sandbox, age every chunk past the
	// window, run a real sweep that physically deleted 5,053 chunks / 5 GiB,
	// then restore — marker file intact, and a fresh create still materialized
	// from S3.
	//
	// That class was the whole leak. Archiving chunks a sandbox's files,
	// uploads them, and deletes the VM dir — but cacheLocal() leaves every
	// uploaded chunk behind, and pinning it here kept it forever, so archiving
	// freed a VM dir and deposited the same bytes into cas-chunks for a net
	// reclaim of ~zero. Measured on prod node-1: 2,023,977 chunks / 1976 GiB
	// resident for nothing but archived rows, against 1555 GiB legitimately
	// pinned.
	//
	// The S3 sweep (apps/api/src/casGC.ts) still protects EVERY manifest,
	// archived included — there a wrong delete is permanent loss. Here it is a
	// re-fetch. A missing pinLocal means pin, so this stays correct against an
	// older CP that doesn't send the field.
	var resp struct {
		Manifests []gcManifest `json:"manifests"`
	}
	if err := postJSON("/internal/gc/chunk-manifests", nil, &resp); err != nil {
		return casGCStats{}, fmt.Errorf("fetch live-manifest list from CP: %w", err)
	}
	pinned, unpinnedN := splitLocallyPinned(resp.Manifests)
	// Guard: the fleet always has active templates. An all-unpinned list means
	// the CP's live-set computation is broken, not that everything is garbage —
	// refuse rather than delete the entire cache.
	if len(pinned) == 0 {
		return casGCStats{}, fmt.Errorf("live-manifest list has 0 locally-pinned manifests (%d unpinned) — refusing to sweep", unpinnedN)
	}
	resp.Manifests = pinned
	log.Printf("[cas-gc] fetching %d locally-pinned live manifests (%d archived not pinned locally, %d workers)…",
		len(resp.Manifests), unpinnedN, casGCConcurrency)

	// 2) Union every live manifest's chunk SHAs, fetched in parallel with a
	//    bounded worker pool. Any manifest that permanently fails aborts the
	//    WHOLE run (fail-closed) — we cancel the context so in-flight workers
	//    stop, and we NEVER proceed to the delete phase with a partial live set.
	// Each live chunk remembers the strongest class of manifest that holds
	// it, so the walk below can say what this host's disk is spent on.
	live := make(map[string]uint8, 1<<20)
	var liveMu sync.Mutex

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	jobs := make(chan struct {
		bucket string
		key    string
	}, casGCConcurrency)

	var (
		wg          sync.WaitGroup
		fetched     int64 // manifests successfully fetched+decoded (progress)
		firstErr    error
		firstErrMu  sync.Mutex
		nextLogAt   int64 = 500 // log progress at each 500-manifest boundary
		nextLogAtMu sync.Mutex
	)
	fail := func(err error) {
		firstErrMu.Lock()
		if firstErr == nil {
			firstErr = err
		}
		firstErrMu.Unlock()
		cancel() // stop every other worker — we're going to abort regardless
	}

	worker := func() {
		defer wg.Done()
		for j := range jobs {
			// Abort fast if another worker already hit a permanent failure.
			if ctx.Err() != nil {
				return
			}
			shas, err := fetchManifestChunks(ctx, j.bucket, j.key)
			class := uint8(chunkclass.Index(manifestKeyClass(j.key)))
			if err != nil {
				// Context-cancelled means someone else already failed; don't
				// clobber the original error, just drain and exit.
				if ctx.Err() != nil {
					return
				}
				fail(fmt.Errorf("get manifest %s/%s (abort, fail-closed): %w", j.bucket, j.key, err))
				return
			}
			liveMu.Lock()
			for _, sha := range shas {
				if cur, ok := live[sha]; !ok || chunkclass.Strength(chunkclass.Name(int(class))) > chunkclass.Strength(chunkclass.Name(int(cur))) {
					live[sha] = class
				}
			}
			liveChunks := len(live)
			liveMu.Unlock()

			n := atomic.AddInt64(&fetched, 1)
			// Periodic progress so a long run is observable in the log.
			nextLogAtMu.Lock()
			if n >= nextLogAt {
				log.Printf("[cas-gc] progress: fetched %d/%d manifests (%d live chunks so far, %s elapsed)",
					n, len(resp.Manifests), liveChunks, time.Since(started).Round(time.Second))
				nextLogAt += 500
			}
			nextLogAtMu.Unlock()
		}
	}

	wg.Add(casGCConcurrency)
	for i := 0; i < casGCConcurrency; i++ {
		go worker()
	}
	for _, m := range resp.Manifests {
		bucket := s3Client.Bucket()
		if m.Bucket != nil && *m.Bucket != "" {
			bucket = *m.Bucket
		}
		select {
		case jobs <- struct {
			bucket string
			key    string
		}{bucket, m.Key}:
		case <-ctx.Done():
			// A worker already failed — stop feeding jobs.
		}
	}
	close(jobs)
	wg.Wait()

	// FAIL-CLOSED gate: if ANY manifest permanently failed, abort now and delete
	// NOTHING. `live` is (by construction above) an incomplete union, so acting
	// on it could delete chunks that are actually referenced. Skipping the sweep
	// is always safe.
	if firstErr != nil {
		return casGCStats{}, firstErr
	}
	// Defense in depth: the count of successfully-fetched manifests MUST equal
	// the count the CP handed us. If they diverge for any reason we didn't
	// explicitly surface as firstErr, treat the live set as incomplete and abort.
	if int(fetched) != len(resp.Manifests) {
		return casGCStats{}, fmt.Errorf("manifest fetch incomplete (%d/%d) — aborting fail-closed, deleting nothing",
			fetched, len(resp.Manifests))
	}
	// Non-empty guard, mirroring the S3 sweep's. Manifests that all decode to
	// zero chunks would make the entire local store look like garbage; that is
	// a broken live set, not an empty fleet.
	if len(live) == 0 {
		return casGCStats{}, fmt.Errorf("live set is empty after fetching %d manifests — refusing to sweep", len(resp.Manifests))
	}
	log.Printf("[cas-gc] live set built: %d manifests → %d unique chunks (%s)", len(resp.Manifests), len(live), time.Since(started).Round(time.Second))

	// 3) Walk local chunks; orphan = not live, not in-flight, older than window.
	//
	// DELIBERATELY UNGATED against in-flight clones, measured 2026-08-13. The
	// slow_boot_cordon on node-1 fired next to this sweep's "scanned 2,150,000
	// local chunks in 39s" and the obvious read was that the walk was starving
	// the reflinks wedged in D state. It was not. 28 of those 39s were the S3
	// manifest fetch above, which touches no local disk; the walk was 11s, and
	// the 583s backup reflink / 768s materialize / 773s restore clone beside it
	// overlapped that walk by 4s, 2s and 0s. Across 2026-08-06..13 the walk is
	// 0.23-0.48% of wall clock per host and ops that START during one are not
	// slower (materialize p50 2.90s inside vs 2.56s outside, n=30). The clones
	// were contending with each other — see materializeInflight in
	// internal/cas/materialize.go. Deferring this sweep would have bought that
	// 0.3% and put a disk leak behind it.
	cutoff := time.Now().Add(-safetyWindow)
	var localN, orphanN, skippedFresh, skippedTmp, staleTmpN, removedN int
	var localBytes, orphanBytes, freedBytes, staleTmpBytes int64
	var classBytes [8]int64
	if err := filepath.WalkDir(cas.LocalChunkDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		name := d.Name()
		if strings.Contains(name, ".tmp") {
			// An abandoned staging file from cas.publishChunkFile. That function
			// removes its own temp on every error path, so one can only survive a
			// process that died between create and rename: SIGKILL, OOM, power
			// loss. Nothing else reclaims it — readers resolve chunks by sha and
			// never look at a temp name, and the orphan sweep below cannot touch
			// it because a half-written file is not a chunk. So before this it was
			// disk that nothing on the host could account for, and it accumulated
			// one crash at a time.
			//
			// Age-bounded by the SAME 24 h window the orphan sweep uses, which is
			// orders of magnitude longer than any materialize runs, so this can
			// never delete a file a live writer is still filling — the property
			// that made the per-writer temp safe in the first place.
			//
			// Counted separately from orphans: an orphan is a chunk that fell out
			// of the live set, which is normal, while a stale temp is always the
			// residue of a crash and is worth being able to see on its own.
			info, ierr := d.Info()
			if ierr != nil || info.ModTime().After(cutoff) {
				skippedTmp++
				return nil
			}
			staleTmpN++
			staleTmpBytes += info.Size()
			if !dryRun {
				if rmErr := os.Remove(p); rmErr != nil {
					log.Printf("[cas-gc] remove stale temp %s: %v", name, rmErr)
					staleTmpN--
					staleTmpBytes -= info.Size()
				}
			}
			return nil
		}
		info, ierr := d.Info()
		if ierr != nil {
			return nil
		}
		localN++
		localBytes += info.Size()
		// Periodic progress on the scan so a multi-million-chunk walk is
		// observable in the log (this phase is disk-bound, not S3-bound).
		if localN%50000 == 0 {
			log.Printf("[cas-gc] progress: scanned %d local chunks (%d orphans, %d freed so far, %s elapsed)",
				localN, orphanN, freedBytes>>20, time.Since(started).Round(time.Second))
		}
		if class, ok := live[name]; ok {
			classBytes[int(class)%len(classBytes)] += info.Size()
			return nil // referenced — keep
		}
		if info.ModTime().After(cutoff) {
			skippedFresh++
			return nil // too fresh — keep (in-flight / pre-manifest write)
		}
		orphanN++
		orphanBytes += info.Size()
		if !dryRun {
			if rmErr := os.Remove(p); rmErr != nil {
				log.Printf("[cas-gc] remove %s: %v", name, rmErr)
			} else {
				removedN++
				freedBytes += info.Size()
			}
		}
		return nil
	}); err != nil {
		return casGCStats{}, fmt.Errorf("walk %s: %w", cas.LocalChunkDir, err)
	}

	// This walk already stat'd every chunk, so it doubles as the heartbeat's
	// chunk-cache count (see publishChunkTotals). Stale temps are not chunks.
	publishChunkTotals(localN-removedN, localBytes-freedBytes)

	mode := "DELETED orphans"
	if dryRun {
		mode = "dry-run (nothing deleted)"
	}
	log.Printf("[cas-gc] %s: liveManifests=%d (+%d archived unpinned) liveChunks=%d | local=%d (%d MiB) orphans=%d (%d MiB) freed=%d MiB | stale temps=%d (%d MiB) | skipped fresh=%d tmp=%d | took %s",
		mode, len(resp.Manifests), unpinnedN, len(live), localN, localBytes>>20, orphanN, orphanBytes>>20, freedBytes>>20, staleTmpN, staleTmpBytes>>20, skippedFresh, skippedTmp, time.Since(started).Round(time.Second))
	// What the kept chunks are, in MiB: live under a template manifest, a
	// stop snapshot's memory or rootfs, and unreferenced but too fresh to go.
	log.Printf("[cas-gc] l1_by_class template=%d snap-mem=%d snap-rootfs=%d unknown=%d fresh_unreferenced=%d (MiB)",
		classBytes[chunkclass.Index(chunkclass.Template)]>>20, classBytes[chunkclass.Index(chunkclass.SnapMem)]>>20,
		classBytes[chunkclass.Index(chunkclass.SnapRootfs)]>>20, classBytes[0]>>20,
		(localBytes-orphanBytes-classBytes[0]-classBytes[chunkclass.Index(chunkclass.Template)]-
			classBytes[chunkclass.Index(chunkclass.SnapMem)]-classBytes[chunkclass.Index(chunkclass.SnapRootfs)])>>20)
	return casGCStats{
		DryRun:           dryRun,
		LiveManifests:    len(resp.Manifests),
		ArchivedUnpinned: unpinnedN,
		LiveChunks:       len(live),
		LocalChunks:      localN,
		LocalMiB:         localBytes >> 20,
		Orphans:          orphanN,
		FreedMiB:         freedBytes >> 20,
		SkippedFresh:     skippedFresh,
		StaleTemps:       staleTmpN,
		StaleTempMiB:     staleTmpBytes >> 20,
		TookMs:           time.Since(started).Milliseconds(),
	}, nil
}

// fetchManifestChunks downloads one manifest.json from S3, decodes+validates it,
// and returns its chunk SHAs. It retries transient failures up to
// casGCManifestFetchTries times with a short backoff; only a PERMANENT failure
// (retries exhausted, or ctx cancelled by a peer's abort) returns an error — and
// per casGC's fail-closed contract that error aborts the entire run. A per-try
// timeout keeps one wedged object from stalling a worker forever.
func fetchManifestChunks(ctx context.Context, bucket, key string) ([]string, error) {
	var lastErr error
	for attempt := 0; attempt < casGCManifestFetchTries; attempt++ {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if attempt > 0 {
			// Backoff, but bail immediately if the run is already aborting.
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(time.Duration(attempt) * 500 * time.Millisecond):
			}
		}
		shas, err := getManifestChunksOnce(ctx, bucket, key)
		if err == nil {
			return shas, nil
		}
		lastErr = err
	}
	return nil, fmt.Errorf("after %d attempts: %w", casGCManifestFetchTries, lastErr)
}

// isTransientCasGcAbort reports a cas.gc that aborted fail-closed because S3
// or the CP timed out while the live set was being built. Nothing was deleted
// and the next run starts over, so it is logged but does not page. Prod
// 2026-09-27..30: once a night near 00:15Z every host spent its full retry
// budget on one manifest, aborted and paged, and the next run half an hour
// later succeeded everywhere. The control plane mirrors this
// (isTransientCasGcAbort in apps/api/src/buildRetry.ts); keep both narrow and
// byte-identical: a missing or undecodable manifest, or an empty live set,
// still pages, and a GC that never recovers pages as cas_gc_stuck.
var (
	casGCAbortRe     = regexp.MustCompile(`^cas\.gc: (get manifest \S+ \(abort, fail-closed\)|fetch live-manifest list from CP): `)
	casGCTransientRe = regexp.MustCompile(`context deadline exceeded|i/o timeout|connection reset by peer|TLS handshake timeout|SlowDown`)
)

func isTransientCasGcAbort(op, errMsg string) bool {
	return op == "cas.gc" && casGCAbortRe.MatchString(errMsg) && casGCTransientRe.MatchString(errMsg)
}

// getManifestChunksOnce performs a single get+read+decode of a manifest object.
// casGCManifestFetchTimeout bounds ONE attempt. A manifest is ~1.4 MB and
// reads in well under a second; what the attempt is really waiting out is a
// stalled connection. 2026-09-17 00:13–00:30Z, node-6 at 94 % disk: every
// sweep fetched ~500 manifests in 10 s and then hung on one GET for 60 s,
// three times over, and aborted fail-closed — a different template each run
// — so the host under the most pressure never completed a sweep (node-1 and
// node-4 hit the same at 00:10). Short attempts and more of them turn a
// stalled socket into a retry instead of an abort; fail-closed stays.
const casGCManifestFetchTimeout = 15 * time.Second

func getManifestChunksOnce(ctx context.Context, bucket, key string) ([]string, error) {
	gctx, cancel := context.WithTimeout(ctx, casGCManifestFetchTimeout)
	defer cancel()
	obj, err := s3Client.Mc().GetObject(gctx, bucket, key, minio.GetObjectOptions{})
	if err != nil {
		return nil, err
	}
	body, rerr := io.ReadAll(obj)
	obj.Close()
	if rerr != nil {
		return nil, fmt.Errorf("read: %w", rerr)
	}
	man, derr := cas.DecodeManifest(body)
	if derr != nil {
		return nil, fmt.Errorf("decode: %w", derr)
	}
	return man.Chunks, nil
}

// casGCSafetyWindow: a local chunk younger than this is never swept, so a
// chunk written for a push whose manifest is not yet in the live set (the
// "pre-manifest write") survives until the manifest lands.
const casGCSafetyWindow = 24 * time.Hour

// casGCSafetyWindowUnderPressure: the window once the data disk is at or
// above casGCEarlyReclaimPct. The race the window guards against is
// bounded by a push's own 30-minute deadline (pause.go) and a transfer's
// fetch_snap; two hours is four times the longest of them. 24 hours was
// chosen for a host that is not in trouble. node-6, 2026-09-16 23:55Z: at
// 96 % disk, 4.2 M of its 4.6 M local chunks were orphans the sweep skipped
// as "fresh" — every chunk on a host one day old is younger than a day — so
// unpinning could free nothing and the host climbed toward ENOSPC.
const casGCSafetyWindowUnderPressure = 2 * time.Hour

// Reclaim unreferenced cache before optional prefetch pauses at 80%, rather
// than letting 24h of snapshot churn accumulate until the 85% emergency sweep.
const casGCEarlyReclaimPct = 75

func casGCSafetyWindowFor(usedPct int, ok bool) time.Duration {
	if ok && usedPct >= casGCEarlyReclaimPct {
		return casGCSafetyWindowUnderPressure
	}
	return casGCSafetyWindow
}
