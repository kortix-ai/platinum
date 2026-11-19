package cas

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path"
	"sync"
	"sync/atomic"
	"time"

	"github.com/minio/minio-go/v7"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
	pts3 "github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
)

// S3Uploader is the minimal slice of an S3 client we need. The host-agent's
// internal/s3 package implements GetObject/PutObject/StatObject via minio-go;
// we depend on the underlying mc directly here to avoid hauling our wrapper
// into a circular import. The wrapper-level *s3.Client gives us .Mc() below.
type S3Uploader interface {
	Bucket() string
	KeyPrefix() string
	Mc() *minio.Client
}

// ChunkKeyPrefix is the S3 key prefix where chunks live. Format:
// <root-prefix>/chunks/<first-2-of-sha>/<full-sha>. The two-char shard
// keeps any single S3 LIST page manageable (256 sub-prefixes).
const ChunkKeyPrefix = "chunks"

// ManifestKeyPrefix is the S3 key prefix for manifests. Format:
// <root-prefix>/templates/<template-id>/manifest.json.
const ManifestKeyPrefix = "templates"

// ChunkKey returns the S3 key for a chunk by its hex sha256.
func ChunkKey(prefix, sha string) string {
	// Shard by first 2 hex chars (256 buckets). Keeps LIST cardinality
	// bounded and avoids the "single prefix gets hammered" S3 throttle
	// failure mode on very busy templates.
	return path.Join(prefix, ChunkKeyPrefix, sha[:2], sha)
}

// TrashChunkKeyPrefix is where the control-plane sweep parks a chunk it believes
// is unreferenced, instead of deleting it.
//
// It is a SIBLING of ChunkKeyPrefix, and that separation is load-bearing rather
// than cosmetic: a LIST over chunks/ must not see the trash it just wrote, and a
// writer's dedup HEAD over chunks/ must not see a quarantined object and skip an
// upload on the strength of it.
//
// What the separation does NOT do is make the move safe to race, which is what
// this comment used to claim. The claimed rescue — "a concurrent writer
// HEAD-misses and simply re-uploads" — only holds for a writer whose HEAD lands
// AFTER the move. In the ordering that actually dominates, the writer HEADs a
// chunk the sweep has already classified and is about to move, HITS, skips its
// upload, and publishes a manifest referencing a doomed chunk. A HEAD does not
// move LastModified, so the sweep's 48 h freshness cutoff gives a chunk that was
// re-referenced one second ago exactly as much protection as one nothing has
// touched in a month: none.
//
// Measured on the prod bucket 2026-08-19: of 27,875 quarantined-but-still-
// referenced SHAs, 27,866 had NO live copy under chunks/. The re-upload rescue
// worked for 9 of them — 0.03%. 822 of 1,642 template manifests (50%) reference
// at least one quarantined chunk, i.e. half of prod's templates boot today only
// because of the reader fallback below.
//
// Two things close that window, neither of them the namespace split:
//   - the writer refreshes LastModified on a dedup hit (see the refresh branch in
//     ChunkAndUpload), which puts a re-referenced chunk back outside the 48 h
//     cutoff so the NEXT sweep cannot classify it, and
//   - the reader copies a verified quarantine hit back into chunks/ (see
//     Materializer.fetchChunk), which turns each residual race from a permanent
//     trash dependency into a one-time event.
//
// The fallback itself remains the last line: a chunk swept while still
// referenced is served rather than lost.
const TrashChunkKeyPrefix = "chunks-trash"

// TrashChunkKey is ChunkKey's counterpart in the quarantine namespace.
func TrashChunkKey(prefix, sha string) string {
	return path.Join(prefix, TrashChunkKeyPrefix, sha[:2], sha)
}

// TrashWireVersion is the quarantine-reader contract this binary implements: it
// says "my materializer falls back to TrashChunkKey() when a chunk is missing
// from ChunkKey()". The agent advertises it on register and on every heartbeat,
// and the control-plane sweep refuses to move a chunk into the quarantine while
// any host in the fleet reports less (apps/api/src/casGC.ts).
//
// That gate is the point. The sweep and the reader ship in the same commit but
// reach production on two different rollouts, and in between "quarantined" and
// "deleted" are the same thing to a host that does not look in the trash. Bump
// this ONLY together with a change to the key layout above, and expect the
// fleet to be refused a sweep until the roll completes — that refusal is the
// feature.
//
// A build constant rather than a runtime probe, unlike secretsWireVersion:
// there is nothing to arm. The fallback is a code path in Materializer, so a
// binary that contains it can always take it. A host with no S3 at all reports
// it too and is harmless — it never fetches a chunk from either namespace.
const TrashWireVersion = 1

// ManifestKey returns the S3 key for a template's manifest.
func ManifestKey(prefix, templateID string) string {
	return path.Join(prefix, ManifestKeyPrefix, templateID, "manifest.json")
}

// UploadOptions tweaks chunkAndUpload behaviour. Zero values give sensible defaults.
type UploadOptions struct {
	// Parallelism is the maximum number of in-flight chunk uploads.
	// Default: 8. Bumping higher fills the host's S3-bandwidth ceiling
	// faster but each PUT holds a fresh minio HTTP connection.
	Parallelism int
	// SkipExistenceCheck causes us to PUT every chunk unconditionally
	// instead of HEAD-then-PUT. Useful when you know a template is
	// completely new (saves one round-trip per chunk); not the default
	// because re-uploads of similar templates would re-PUT 80%+ of
	// chunks that S3 already holds.
	SkipExistenceCheck bool
	// ManifestKey overrides where the JSON manifest lands in S3. When
	// empty the package builds the default templates/<id>/manifest.json
	// key — that's the template path. Non-template callers (per-sandbox
	// stop-snap memory dumps, per-sandbox rootfs) pass an explicit key
	// like "vms/<sbxID>/memory.manifest" so the manifest doesn't collide
	// with the templates namespace.
	//
	// Chunks are unaffected — they keep the global chunks/<sha>/ prefix
	// so dedup spans templates and stop-snaps. A zero-page chunk in a
	// kortix memory dump is the SAME content as a zero-page chunk in
	// any template's rootfs.ext4, so they share one S3 object and one
	// local-cache file.
	ManifestKey string
	// LowerIOPriority, if set, is invoked at the top of the producer loop AND
	// each upload worker goroutine to drop that goroutine's OS thread to the
	// idle I/O class (ionice -c 3 equivalent). It returns an unlock func the
	// goroutine defers. Set by the host-agent for TEMPLATE-BUILD chunk uploads
	// so the rootfs read (ReadAt over the whole 6-20 GB file) + local-cache
	// writes can NEVER starve a co-resident guest boot's disk I/O — the same
	// starvation the build ionice guards against, but for the in-process CAS
	// path there's no subprocess to wrap. nil (the default, e.g. cross-host
	// resume) leaves priority at best-effort where fetch latency matters.
	LowerIOPriority func() (ok bool, unlock func())
	// ProducerEncodedChunkCache publishes each distinct chunk THIS UPLOAD
	// CREATED to L2, only after that chunk is authoritative in S3. The bounded
	// synchronous call completes before the manifest is published, so the first
	// consumer of fresh content can hit L2. Cache failures never fail the
	// authoritative upload.
	//
	// A dedup hit is deliberately NOT offered: see the dedup branch in
	// ChunkAndUpload for why re-offering content S3 already holds was ~99% of
	// this host's L2 write traffic and stored almost nothing.
	ProducerEncodedChunkCache ProducerEncodedChunkCache
	// Class is the chunk class (chunkclass.Template, SnapMem, SnapRootfs) the
	// producer PUTs carry to L2, so a node can tell what it holds. Empty
	// sends none, as before.
	Class string
	// DropReadCache drops each chunk from the page cache once it is read. Set
	// for a stop snapshot's upload, which reads a reflink clone that is deleted
	// after it: a clone shares extents, not page cache, so every byte read came
	// in as a second cached copy of an image the host already holds. Prod
	// 2026-10-29: uploads read 453 GiB/h through the cache on one host (395 of
	// it snapshot clones) against ~144 GB of page cache, so a stopped sandbox's
	// own memory image was gone from the cache 26-57 s after its stop (12 GB
	// cached -> 4 MB) and every resume past ~10 min read it back from disk.
	DropReadCache bool
	// CloneSourceCache enables SHA-verified source-range cache reflinks for
	// staged memory uploads only. All clone errors retain byte-write fallback.
	CloneSourceCache bool
}

// ChunkAndUpload reads localPath, splits it into 1 MiB chunks, uploads
// any chunks not already in S3, and writes the manifest. Returns the
// manifest so the caller can persist its key + sha256 + chunk count to
// the DB.
//
// Idempotent: re-running with the same input is safe — chunks key off
// content, so identical chunks just hit "object exists" and skip. The
// manifest PUT is also content-stable (canonical JSON) so re-uploads
// produce the same bytes.
//
// Cost model for a 13 GB template, 8-way parallel, 100 MB/s sustained
// per connection: about 20 s wall-clock of which most is hashing (CPU)
// and PUTs. Re-uploads of a near-duplicate template (e.g. version bump
// that touched a few packages): typically <5 s because 95%+ of chunks
// HEAD-hit.
func ChunkAndUpload(ctx context.Context, s3 S3Uploader, localPath, templateID string, opts UploadOptions) (*Manifest, error) {
	if opts.Parallelism <= 0 {
		opts.Parallelism = defaultParallelism
	}

	f, err := os.Open(localPath)
	if err != nil {
		return nil, fmt.Errorf("cas.upload open: %w", err)
	}
	defer f.Close()

	fi, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("cas.upload stat: %w", err)
	}
	totalSize := fi.Size()
	if totalSize == 0 {
		return nil, errors.New("cas.upload: empty file")
	}

	chunkCount := int((totalSize + int64(ChunkSize) - 1) / int64(ChunkSize))
	manifest := &Manifest{
		Version:    ManifestVersion,
		ChunkSize:  ChunkSize,
		TotalSize:  totalSize,
		ChunkCount: chunkCount,
		HashAlgo:   "sha256",
		Chunks:     make([]string, chunkCount),
	}

	tStart := time.Now()
	var uploaded atomic.Int64 // count of chunks we actually PUT (not dedup-skipped)
	var bytesUploaded atomic.Int64
	// refreshed = dedup hits whose LastModified we bumped so the sweep can see
	// this manifest's reference; refreshErrs = bumps that failed and left the
	// chunk exposed to the next classification. Both are in the summary line
	// because "how many references are invisible to the GC" is the number that
	// tells us whether this fix is working, and there is no other place a
	// per-upload count of it survives.
	var refreshed, refreshErrs atomic.Int64
	// reuploaded = dedup hits whose refresh failed AND whose read-back did not
	// return these bytes, so the chunk was PUT again (see the refresh branch).
	var reuploaded atomic.Int64
	// heads = dedup HEADs actually sent; knownSkips = chunks this host had
	// already proven young in S3 within knownChunkMaxAge, so no HEAD was needed
	// (see knownChunks for why that is the same decision the HEAD would make).
	var heads, knownSkips atomic.Int64
	var firstErr atomic.Value // first error encountered, returned to caller
	var producerFills, producerFillErrors atomic.Int64
	var producerFillAttempted sync.Map
	uploadAttempted := make(map[string]struct{})
	dupSkipped := 0 // repeats of a sha already owned by a worker in this upload (producer goroutine only)
	fillCtx := ctx
	if opts.Class != "" {
		fillCtx = chunkclass.WithClass(ctx, opts.Class)
	}
	fillProducerCache := func(sha string, encoded []byte) {
		if opts.ProducerEncodedChunkCache == nil {
			return
		}
		// Memory snapshots contain thousands of identical zero-page chunks. One
		// authoritative PUT per distinct SHA is sufficient and avoids turning
		// producer warming into duplicate cache traffic.
		if _, loaded := producerFillAttempted.LoadOrStore(sha, struct{}{}); loaded {
			return
		}
		if err := opts.ProducerEncodedChunkCache.PutProducer(fillCtx, sha, encoded); err != nil {
			producerFillErrors.Add(1)
			return
		}
		producerFills.Add(1)
	}
	var primeWG sync.WaitGroup
	primeSourceCache := func(sha string, data []byte, offset int64) {
		primeWG.Add(1)
		go func() {
			defer primeWG.Done()
			// Wait for a cache-write slot, or give up when the upload is cancelled.
			// A cancelled stop-snapshot upload is waited on by the stop that
			// superseded it (pause.go acquireSnapUploadLockForStop), and the producer
			// queues dedup-hit primers far faster than one disk writes them: draining
			// that backlog after cancel was 2.4-3.0 s of every repeated stop on Dev
			// (2026-10-17). The bytes are only a cache warm-up; skipping them is free.
			select {
			case primeSlots <- struct{}{}:
			case <-ctx.Done():
				return
			}
			defer func() { <-primeSlots }()
			if ctx.Err() != nil {
				return
			}
			if opts.CloneSourceCache && opts.Class == chunkclass.SnapMem && primeSourceRange(sha, data, f, offset) {
				return
			}
			primeLocal(sha, data)
		}()
	}

	// Lower THIS goroutine's (the producer's — it does every f.ReadAt over the
	// whole rootfs) I/O priority to idle when the caller asked. See the option doc.
	if opts.LowerIOPriority != nil {
		if _, unlock := opts.LowerIOPriority(); unlock != nil {
			defer unlock()
		}
	}

	sem := make(chan struct{}, opts.Parallelism)
	var wg sync.WaitGroup
	var readErr error
	holes := newHoleCursor(f)
	holeChunks := 0 // chunks named without a read (producer goroutine only)
	zeroDigests := map[int]string{}
	zeroDigest := func(n int) string {
		if d, ok := zeroDigests[n]; ok {
			return d
		}
		d := zeroChunkSHA(n)
		zeroDigests[n] = d
		return d
	}

	for i := 0; i < chunkCount; i++ {
		if e := firstErr.Load(); e != nil {
			break
		}
		if ctx.Err() != nil {
			// Cancelled: stop reading. Recorded as the upload's error so a partial
			// manifest can never be published from here.
			firstErr.CompareAndSwap(nil, fmt.Errorf("cas.upload cancelled: %w", ctx.Err()))
			break
		}
		offset := int64(i) * int64(ChunkSize)
		size := totalSize - offset
		if size > int64(ChunkSize) {
			size = int64(ChunkSize)
		}
		var chunk []byte
		var shaHex string
		if holes.covers(offset, size) {
			// All hole: it reads as zeros, so its digest is known without reading
			// or hashing it (see holeCursor). Same manifest, same one worker for
			// the zero chunk; no read, no 1 MiB buffer, no SHA-256.
			holeChunks++
			shaHex = zeroDigest(int(size))
			if _, attempted := uploadAttempted[shaHex]; attempted {
				manifest.Chunks[i] = shaHex
				dupSkipped++
				continue
			}
			chunk = make([]byte, size)
		} else {
			// Read the chunk on the producer goroutine so f.ReadAt's serial
			// behaviour doesn't bottleneck the workers. Each goroutine gets
			// its own slice.
			buf := make([]byte, ChunkSize)
			n, rerr := f.ReadAt(buf, offset)
			if rerr != nil && rerr != io.EOF {
				readErr = fmt.Errorf("cas.upload read chunk %d: %w", i, rerr)
				break
			}
			if opts.DropReadCache {
				dropReadCache(f, offset, int64(n))
			}
			chunk = buf[:n]
			if len(chunk) == 0 {
				// Should never happen given the chunkCount math, but guard.
				continue
			}
			h := sha256.Sum256(chunk)
			shaHex = hex.EncodeToString(h[:])
		}
		manifest.Chunks[i] = shaHex
		// Memory snapshots repeat the zero-page SHA thousands of times. Prod saw
		// 2,151 cancelled chunk PUTs in two hours and one zero SHA PUT 387 times;
		// one S3 worker per distinct SHA preserves every manifest position while
		// making exactly one worker responsible for storing that content.
		if _, attempted := uploadAttempted[shaHex]; attempted {
			dupSkipped++
			continue
		}
		uploadAttempted[shaHex] = struct{}{}

		select {
		case sem <- struct{}{}:
		case <-ctx.Done():
			firstErr.CompareAndSwap(nil, fmt.Errorf("cas.upload cancelled: %w", ctx.Err()))
		}
		if ctx.Err() != nil {
			break
		}
		wg.Add(1)
		go func(idx int, sha string, data []byte) {
			defer wg.Done()
			defer func() { <-sem }()

			// Idle-class this worker's OS thread too: primeLocalCache writes each
			// chunk to the local cache disk, which must not starve a guest boot.
			if opts.LowerIOPriority != nil {
				if _, unlock := opts.LowerIOPriority(); unlock != nil {
					defer unlock()
				}
			}

			key := ChunkKey(s3.KeyPrefix(), sha)
			mc := s3.Mc()
			bucket := s3.Bucket()
			encodedBody := func() []byte {
				// Raw bytes that start with the v2 magic would decode as
				// zstd, so they are wrapped even with compression off.
				if compressEnabled || hasCompressMagic(data) {
					return encodeChunk(data)
				}
				return data
			}

			kid, kidOK := knownChunkID(mc, bucket, key, sha)

			// HEAD first to avoid re-uploading existing chunks. ~80%
			// hit rate in practice on derived templates.
			if !opts.SkipExistenceCheck {
				if kidOK && knownChunks.fresh(kid) {
					// This host PUT, refreshed or HEAD-read this exact object
					// within knownChunkMaxAge, so its LastModified is younger than
					// dedupRefreshMaxAge: the HEAD below would hit and skip the
					// refresh. Same outcome, no round trip. See knownChunks.
					knownSkips.Add(1)
					primeSourceCache(sha, data, int64(idx)*int64(ChunkSize))
					return
				}
				heads.Add(1)
				sctx, scancel := context.WithTimeout(ctx, 5*time.Second)
				oi, serr := mc.StatObject(sctx, bucket, key, minio.StatObjectOptions{})
				scancel()
				dedup := serr == nil
				// claimedAt is the lower bound on LastModified this upload can
				// prove for the live copy, or zero when it proves none young.
				var claimedAt time.Time
				if dedup {
					claimedAt = oi.LastModified
				}
				// A dedup hit is a REFERENCE, and until now it left no trace S3
				// could see. The control-plane sweep classifies a chunk as orphaned
				// from a LIST plus a 48 h LastModified cutoff, and a HEAD does not
				// move LastModified — so the chunk this manifest is about to depend
				// on can be classified, moved to chunks-trash/, and eventually
				// reclaimed, with the reference recorded nowhere the sweep looks.
				// See TrashChunkKeyPrefix for what that cost in prod. Touching the
				// object is how the reference becomes visible.
				if dedup && casNow().Sub(oi.LastModified) > dedupRefreshMaxAge {
					claimedAt = time.Time{}
					switch rerr := refreshChunkMTime(ctx, mc, bucket, key); {
					case rerr == nil:
						refreshed.Add(1)
						// Deliberately NOT a knownChunks entry. A refresh is the one
						// claim made on a chunk the sweep may already have classified,
						// so it is the one that can land inside the sweep's
						// stat-to-batched-DELETE window and be deleted anyway. The next
						// upload HEADs it instead: a hit reads the young LastModified
						// this refresh left and records THAT; a miss re-PUTs.
					case isNoSuchKey(rerr):
						// The object went away between the HEAD and the copy: the
						// sweep moved it in exactly the window this whole branch
						// exists because of. We are holding the chunk's bytes, so
						// fall through to the normal PUT and put a live copy back
						// under chunks/. This is the self-heal the old comment
						// claimed already happened by accident.
						dedup = false
					case ctx.Err() != nil:
						// The upload was abandoned mid-refresh; the chunk is not
						// suspect, and a read-back would fail for the same reason.
						firstErr.CompareAndSwap(nil, fmt.Errorf("cas.upload abandoned: %w", ctx.Err()))
						return
					default:
						// Anything else — throttle, 5xx, timeout — USUALLY leaves the
						// chunk where it was, and the dedup skip stays correct
						// bytes-wise. Usually is not always: a self-copy also fails
						// when the store can no longer read the source's bytes, and a
						// HEAD cannot tell. PROD 2026-10-14: chunk c6a050d2… (written
						// 2026-09-13, HEAD fine, ETag = the content MD5) answered every
						// GET with 0 bytes. Two builds on node-2 held its correct bytes,
						// failed exactly this refresh, deduped anyway and published
						// manifests that no other host could ever materialize: ~420
						// failed materializations, creates and resumes in a day. So read
						// it back; if it does not come back as these bytes, PUT them.
						refreshErrs.Add(1)
						if verr := verifyChunkReadable(ctx, mc, bucket, key, sha); verr != nil {
							log.Printf("[cas] chunk %s: refresh failed (%v) and read-back failed (%v) — re-uploading the bytes this upload holds", sha, rerr, verr)
							reuploaded.Add(1)
							dedup = false
						}
					}
				}
				if dedup {
					if kidOK && !claimedAt.IsZero() && casNow().Sub(claimedAt) < knownChunkMaxAge {
						knownChunks.record(kid, claimedAt)
					}
					// NOT offered to L2. A successful HEAD proves the immutable SHA
					// is already authoritative in S3, which means some earlier upload
					// created it and pushed it to L2 on the branch below. Re-offering
					// it on every subsequent snapshot is work whose expected value is
					// almost exactly zero: measured on the production node over 120 s,
					// 1,051 offered PUTs produced 218 refusals and only 125 new
					// entries, so ~88% of everything offered was redundant. A typical
					// stop-snap pushed ~40 GiB to store ~15 MB of genuinely new bytes,
					// and the refusals it manufactured fell on the writes that DID
					// carry new content.
					//
					// Dropping it costs one S3 fetch on a chunk L2 has since evicted —
					// the read-through fill path (Materializer.fillEncodedChunkCache)
					// puts it back on that first miss, which is exactly the pre-L2
					// behaviour and exactly what happens for any chunk this host never
					// uploaded in the first place.
					//
					// Already in S3, but still drop a copy in the local
					// chunk cache for the source host. Without this, a
					// cross-host migration that lands BACK on the upload
					// host (common during /resume bouncing) re-pulls
					// this chunk from S3 even though we just produced
					// the bytes ourselves. Measured impact: ~80 MB of
					// avoidable S3 GET on the second pt-base migrate
					// round-trip; scales with workload diff.
					//
					// Cache asynchronously relative to the upload slot. Holding the sem
					// slot while writing 1 MiB to disk turned 7 s memory
					// uploads into 28 s (768 sequential writes blocking
					// the next round of S3 PUTs). The separate wait group
					// releases that slot immediately while still ensuring
					// no cache writer survives ChunkAndUpload's return.
					primeSourceCache(sha, data, int64(idx)*int64(ChunkSize))
					return // already exists
				}
			}

			// Optionally compress the chunk payload for transport. The
			// SHA-256 key was computed over RAW bytes above, so dedup
			// across compressed/uncompressed producers remains intact:
			// a v1 chunk and a v2 chunk of the same plaintext keep
			// the same S3 key and the readers' decode auto-detects
			// the envelope. See cas/codec.go for the wire format and
			// rollout invariants.
			body := encodedBody()
			putStart := casNow()
			// Retry transient scw stalls — one slow chunk PUT must not fail the
			// whole snapshot upload (which would force cross-host migrate onto
			// the rsync fallback). 60s per try, 3 tries.
			if perr := putWithRetry(ctx, s3, bucket, key, body, "application/octet-stream", 60*time.Second, 3); perr != nil {
				firstErr.CompareAndSwap(nil, fmt.Errorf("chunk %d (%s) PUT: %w", idx, sha, perr))
				return
			}
			if kidOK {
				knownChunks.record(kid, putStart)
			}
			uploaded.Add(1)
			bytesUploaded.Add(int64(len(body)))
			// Never publish to L2 before S3 accepts the same immutable SHA.
			// This preserves S3 as the only durability and authorization origin.
			fillProducerCache(sha, body)
			// Same tracked asynchronous primer for newly-uploaded chunks.
			primeSourceCache(sha, data, int64(idx)*int64(ChunkSize))
		}(i, shaHex, chunk)
	}

	wg.Wait()
	primeWG.Wait()
	if readErr != nil {
		return nil, readErr
	}
	if e := firstErr.Load(); e != nil {
		return nil, e.(error)
	}

	// Upload manifest. Canonical JSON, content-hashed so the caller can
	// verify integrity when fetching it back.
	body, _, err := manifest.Encode()
	if err != nil {
		return nil, fmt.Errorf("cas.upload manifest encode: %w", err)
	}
	mkey := opts.ManifestKey
	if mkey == "" {
		mkey = ManifestKey(s3.KeyPrefix(), templateID)
	}
	// The manifest is the LAST object of the snapshot and the one the fast
	// migrate path checks for freshness — if it fails, the whole snap→S3 is
	// considered failed and cross-host migrate falls back to (cross-DC-broken)
	// rsync. A single transient scw stall on this small PUT must not sink it,
	// so retry. Observed 2026-06-14: a bare manifest PUT hit "context deadline
	// exceeded" at 30s and failed an otherwise-complete upload.
	if err := putWithRetry(ctx, s3, s3.Bucket(), mkey, body, "application/json", 30*time.Second, 4); err != nil {
		return nil, fmt.Errorf("cas.upload manifest PUT: %w", err)
	}

	if opts.Class == chunkclass.Template {
		rememberTemplateSeed(f, fi, localPath, manifest)
	} else if opts.Class == chunkclass.SnapMem && opts.CloneSourceCache {
		rememberMemorySeed(ctx, f, fi, manifest)
	}

	dur := time.Since(tStart)
	log.Printf("[cas] uploaded id=%s chunks=%d new=%d dup_skipped=%d holes=%d heads=%d known_skipped=%d refreshed=%d refresh_errs=%d refresh_reuploads=%d bytes_new=%d l2_producer_fills=%d l2_producer_errors=%d elapsed=%s manifest=%s",
		templateID, chunkCount, uploaded.Load(), dupSkipped, holeChunks, heads.Load(), knownSkips.Load(), refreshed.Load(), refreshErrs.Load(), reuploaded.Load(), bytesUploaded.Load(),
		producerFills.Load(), producerFillErrors.Load(), dur, mkey)
	return manifest, nil
}

// dedupRefreshMaxAge is how old a dedup-hit chunk may be before ChunkAndUpload
// touches it to record that this upload just took a reference on it.
//
// WHY 24 h, and why that is provably enough:
//
// The control-plane sweep can only classify a chunk as orphaned if its
// LastModified is at least 48 h old at LIST time (apps/api/src/casGC.ts). So a
// chunk younger than 24 h at HEAD-hit time is not classified now, and cannot be
// classified by any LIST that starts within the next 24 h either — by then it is
// at most 48 h old, which is exactly the boundary, and a sweep that starts
// before that boundary cannot cross it mid-run: prod sweeps run 4-9 h, and
// 24 + 9 = 33 < 48 leaves 15 h of margin. Anything old enough to be classifiable
// at all (>= 48 h) is by definition older than 24 h and is therefore ALWAYS
// refreshed. There is no age at which a chunk is both classifiable and skipped.
//
// The cost is bounded at one copy per distinct chunk per 24 h across the whole
// fleet, because the refresh is what makes the next HEAD read young. On the
// ~80%-dedup workload that is a few thousand zero-byte server-side copies a day
// against hundreds of thousands of HEADs.
const dedupRefreshMaxAge = 24 * time.Hour

// dedupRefreshTimeout bounds one refresh attempt, in the same spirit as the 5 s
// stat above it: a metadata-only server-side copy is a single round-trip with no
// payload, and this must never become a way for a stalled endpoint to hold an
// upload worker. There is no retry — a missed refresh costs one more sweep cycle
// of exposure for that chunk, not correctness, and the reader-side restore in
// Materializer.fetchChunk still covers the outcome.
const dedupRefreshTimeout = 10 * time.Second

// refreshChunkMTime bumps a chunk's LastModified without moving its bytes, by
// copying the object onto itself with the metadata-REPLACE directive. (S3
// rejects a self-copy that does NOT replace metadata — "this copy request is
// illegal" — so the directive is load-bearing, not decoration.)
//
// THE ETAG IS PRESERVED, and that is not incidental. Chunks are single-part
// 1 MiB PUTs, so their ETag is the content MD5, and a metadata-replacing
// server-side copy of a single-part object re-writes metadata around the same
// bytes and returns the same MD5. The control plane's quarantineChunk compares
// the ETag it copied against the ETag at rest and REFUSES to delete the source
// when they differ; if a refresh could change an ETag it would start failing
// those comparisons on chunks it never touched. The test fake asserts the
// preservation for the same reason.
//
// Content-Type is carried across explicitly because REPLACE means "the
// destination gets exactly the metadata in this request" — omitting it would
// silently retype every refreshed chunk. No storage class is sent, so a refresh
// writes the bucket default; that is correct today (no lifecycle transitions on
// this bucket) but is the thing to revisit first if chunks/ ever gets a cold
// tier, since a self-copy resets lifecycle age by design.
//
// Takes a hostInflight slot: this is an S3 request like any other, and the whole
// point of that gate is that the host's in-flight request count is bounded
// across all concurrent uploads (see hostInflight). A refresh storm during nine
// simultaneous stop-snapshots must not be the thing that reintroduces the
// oversubscription putWithRetry exists to prevent.
func refreshChunkMTime(ctx context.Context, mc *minio.Client, bucket, key string) error {
	select {
	case hostInflight <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	defer func() { <-hostInflight }()

	cctx, cancel := context.WithTimeout(ctx, dedupRefreshTimeout)
	defer cancel()
	_, err := mc.CopyObject(cctx,
		minio.CopyDestOptions{
			Bucket:          bucket,
			Object:          key,
			ReplaceMetadata: true,
			UserMetadata:    map[string]string{"Content-Type": "application/octet-stream"},
		},
		minio.CopySrcOptions{Bucket: bucket, Object: key})
	return err
}

// dedupVerifyTimeout bounds the read-back of a chunk whose refresh failed. A
// full 1 MiB GET, rarer than the refresh itself, so it can afford longer.
const dedupVerifyTimeout = 30 * time.Second

// verifyChunkReadable GETs a chunk and checks that it decodes to the bytes its
// key names. nil only when it does: any read error, a short body, or a hash
// mismatch means a manifest must not depend on this object as it stands.
func verifyChunkReadable(ctx context.Context, mc *minio.Client, bucket, key, sha string) error {
	select {
	case hostInflight <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	defer func() { <-hostInflight }()

	cctx, cancel := context.WithTimeout(ctx, dedupVerifyTimeout)
	defer cancel()
	obj, err := mc.GetObject(cctx, bucket, key, minio.GetObjectOptions{})
	if err != nil {
		return err
	}
	defer obj.Close()
	blob, err := io.ReadAll(obj)
	if err != nil {
		return err
	}
	raw, err := decodeChunk(blob)
	if err != nil {
		return err
	}
	h := sha256.Sum256(raw)
	if got := hex.EncodeToString(h[:]); got != sha {
		return fmt.Errorf("read back %d bytes hashing to %s", len(raw), got)
	}
	return nil
}

// isNoSuchKey reports whether an S3 error means the object is not there, as
// opposed to "the request failed". The distinction decides whether a failed
// refresh falls through to a re-upload (the chunk is gone, we hold its bytes) or
// keeps the dedup skip (the chunk is fine, our request was not). Both the S3
// error code and the bare 404 are accepted: object stores differ on which they
// send for a missing COPY SOURCE, and getting this wrong in the conservative
// direction costs a re-upload while getting it wrong the other way loses the
// self-heal entirely.
func isNoSuchKey(err error) bool {
	if err == nil {
		return false
	}
	resp := minio.ToErrorResponse(err)
	return resp.Code == "NoSuchKey" || resp.StatusCode == http.StatusNotFound
}

// putWithRetry PUTs an object, retrying transient failures (a stalled scw
// connection that trips the per-try context deadline, a 5xx, a reset) with a
// fresh per-try context and linear backoff. Each attempt gets its own `perTry`
// timeout; the parent ctx (the 30-min snap→S3 budget) still bounds the total.
// One transient stall on any single object must not fail the whole snapshot
// upload and demote cross-host migration to the (cross-DC-broken) rsync path.
// hostInflight bounds S3 PUTs IN FLIGHT ACROSS THE WHOLE HOST, not per upload.
//
// UploadOptions.Parallelism (64) bounds one ChunkAndUpload call. Nothing bounded
// the number of CONCURRENT calls, so the fan-out multiplied. Prod .119,
// 2026-07-29 20:59 — nine stop-snapshot uploads landing together:
//
//	uploaded id=sbx_…YXQ chunks=40960 new=14 bytes_new=14680064 elapsed=1m0.937s
//	uploaded id=sbx_…HZ3 chunks=40960 new=16 bytes_new=16777216 elapsed=1m0.636s
//	…7 more, all ~1m0.x
//
// Nine × 64 = ~576 requests at once. Each upload moved only ~15 MB of new data —
// work that takes about a second — yet every one took just over 60 s, because
// individual PUTs starved and tripped their 60 s per-try deadline before the
// retry succeeded. Over that day: 1216 first-attempt timeouts, 26 second, ZERO
// third. Nothing failed; the host just spent minutes waiting on connections it
// had oversubscribed itself.
//
// This is the 2026-07-21 archive-storm shape (see archiveGate) in a path that
// fix missed: pauseAndSave ships the stop-snapshot from a bare `go func()` with
// no gate at all, so every concurrent /stop multiplied the fan-out again.
//
// Capping the NUMBER OF UPLOADS would be the wrong lever — these are ~15 MB of
// deduped delta each, so serialising them behind a slot makes eight of them WAIT
// on work worth about a second. The contended resource is in-flight requests, so
// that is what is bounded: one upload alone still gets its full 64 and behaves
// exactly as before, while nine now share 64 instead of demanding 576.
//
// Sized to the previous single-upload default, deliberately: it was tuned
// against this NIC and endpoint (see defaultParallelism) and one upload's
// behaviour must not change.
var hostInflight = make(chan struct{}, defaultParallelism)

// primeLocal is the uploader's local-cache warm-up; a variable so tests can slow it.
var primeLocal = primeLocalCache

// primeSlots bounds the uploader's concurrent local-cache writes across the host.
// Unbounded, every dedup-hit chunk spawned its own writer: a backlog the disk drained
// long after the upload's real work, and one a cancelled upload had to wait out.
var primeSlots = make(chan struct{}, 8)

// casHedges bounds the straggler twins in flight across the host. A twin
// does not take a hostInflight slot: a stop snapshot keeps all of them busy,
// and a straggler holds its slot without moving bytes.
var casHedges = make(chan struct{}, max(2, defaultParallelism/8))

// hedgeRetry is how soon a straggler refused a twin asks again; maxTwins is
// the most twins one attempt sends.
const (
	hedgeRetry = 100 * time.Millisecond
	maxTwins   = 2
)

// putTail learns this host's PUT latency and rations twins; a variable so
// tests can give each case its own.
var putTail = pts3.DefaultPutTail

// putAttempt is one attempt of putWithRetry, holding a hostInflight slot it
// gives back. About one PUT in 500 to Scaleway gets no response for 26-30 s
// (measured 2026-11-01), so a snapshot of 1000+ chunks nearly always waited
// on one for its whole length. A request still running past
// putTail.HedgeAfter gets one twin, within the tracker's budget; the first
// to succeed wins, and the other is cancelled. A chunk key names its bytes,
// so both write the same object.
//
// The loser can still be reading body when putAttempt returns: callers must
// never write to body afterwards (ChunkAndUpload hands over a fresh buffer
// per chunk and per manifest, and keeps it read-only).
func putAttempt(ctx context.Context, s3 S3Uploader, bucket, key string, body []byte, contentType string, perTry time.Duration) error {
	actx, cancel := context.WithCancel(ctx)
	defer cancel()
	ch := make(chan error, 1+maxTwins)
	send := func(release func()) {
		pctx, pcancel := context.WithTimeout(actx, perTry)
		start := time.Now()
		_, err := s3.Mc().PutObject(pctx, bucket, key,
			bytes.NewReader(body), int64(len(body)),
			minio.PutObjectOptions{ContentType: contentType})
		pcancel()
		if err == nil {
			putTail.Observe(len(body), time.Since(start))
		}
		release() // before the result, so a failed attempt has given back every slot
		ch <- err
	}
	putTail.Started()
	go send(func() { <-hostInflight })
	after := putTail.HedgeAfter(len(body))
	timer := time.NewTimer(after)
	defer timer.Stop()
	pending, sent := 1, 1
	var last error
	for {
		select {
		case <-timer.C:
			// Stalls come in bursts, and a twin sent into one can stall too:
			// a twin still running after another HedgeAfter gets one more.
			if pending == sent && sent <= maxTwins {
				if startCASHedge() {
					pending++
					sent++
					go send(func() { <-casHedges })
					timer.Reset(after)
				} else {
					// A burst can spend the budget; it refills as other
					// PUTs start, so ask again shortly.
					timer.Reset(hedgeRetry)
				}
			}
		case err := <-ch:
			pending--
			if err == nil {
				return nil
			}
			last = err
			if pending == 0 {
				return last
			}
		}
	}
}

// startCASHedge admits one straggler twin: a casHedges slot without waiting,
// and one twin from putTail's budget.
func startCASHedge() bool {
	select {
	case casHedges <- struct{}{}:
	default:
		return false
	}
	if !putTail.Spend() {
		<-casHedges
		return false
	}
	return true
}

func putWithRetry(ctx context.Context, s3 S3Uploader, bucket, key string, body []byte, contentType string, perTry time.Duration, tries int) error {
	var last error
	// A PUT the bucket refused gets pts3.ServerRounds with ServerWait between
	// them: the client sends each request at most twice now, so the patience
	// its ten sends gave every try comes from here.
	for a := 0; a < pts3.Rounds(last, tries); a++ {
		if a > 0 {
			wait := time.Duration(a) * 500 * time.Millisecond
			if pts3.ServerFailure(last) {
				wait = pts3.ServerWait(last, a)
			}
			if pts3.SleepCtx(ctx, wait) != nil {
				return ctx.Err()
			}
		}
		// Take a host-wide slot for THIS attempt only. Acquired here, after the
		// backoff above, so a sleeping retry never occupies capacity another
		// uploader could be using. See hostInflight.
		select {
		case hostInflight <- struct{}{}:
		case <-ctx.Done():
			if last != nil {
				return last
			}
			return ctx.Err()
		}
		// When both select arms were ready the slot may have won: do not start
		// a request for an upload that has already been abandoned.
		err := ctx.Err()
		if err == nil {
			err = putAttempt(ctx, s3, bucket, key, body, contentType, perTry)
		} else {
			<-hostInflight
		}
		if err == nil {
			return nil
		}
		if errors.Is(ctx.Err(), context.Canceled) {
			// The CALLER abandoned the upload (a newer stop superseded this
			// stop-snapshot push, pause.go supersedeInFlightSnapUpload), and the
			// request was torn down with it. Nothing failed: no log line, no retry.
			// Prod logged ~450 of these in 48 h as "attempt 1/3 failed: context
			// canceled", indistinguishable from S3 refusing the PUT. A per-attempt
			// timeout is still a failure — pctx expired, ctx did not — and is
			// logged and retried below.
			return ctx.Err()
		}
		last = err
		log.Printf("[cas] PUT %s attempt %d/%d failed: %v", key, a+1, pts3.Rounds(err, tries), err)
	}
	return last
}
