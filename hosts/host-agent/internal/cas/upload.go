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
	"os"
	"path"
	"sync"
	"sync/atomic"
	"time"

	"github.com/minio/minio-go/v7"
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
	var firstErr atomic.Value // first error encountered, returned to caller

	// Lower THIS goroutine's (the producer's — it does every f.ReadAt over the
	// whole rootfs) I/O priority to idle when the caller asked. See the option doc.
	if opts.LowerIOPriority != nil {
		if _, unlock := opts.LowerIOPriority(); unlock != nil {
			defer unlock()
		}
	}

	sem := make(chan struct{}, opts.Parallelism)
	var wg sync.WaitGroup

	for i := 0; i < chunkCount; i++ {
		if e := firstErr.Load(); e != nil {
			break
		}
		// Read the chunk on the producer goroutine so f.ReadAt's serial
		// behaviour doesn't bottleneck the workers. Each goroutine gets
		// its own slice.
		buf := make([]byte, ChunkSize)
		offset := int64(i) * int64(ChunkSize)
		n, rerr := f.ReadAt(buf, offset)
		if rerr != nil && rerr != io.EOF {
			return nil, fmt.Errorf("cas.upload read chunk %d: %w", i, rerr)
		}
		chunk := buf[:n]
		if len(chunk) == 0 {
			// Should never happen given the chunkCount math, but guard.
			continue
		}

		h := sha256.Sum256(chunk)
		shaHex := hex.EncodeToString(h[:])
		manifest.Chunks[i] = shaHex

		wg.Add(1)
		sem <- struct{}{}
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

			// HEAD first to avoid re-uploading existing chunks. ~80%
			// hit rate in practice on derived templates.
			if !opts.SkipExistenceCheck {
				sctx, scancel := context.WithTimeout(ctx, 5*time.Second)
				_, serr := mc.StatObject(sctx, bucket, key, minio.StatObjectOptions{})
				scancel()
				if serr == nil {
					// Already in S3, but also drop a copy in the local
					// chunk cache for the source host. Without this, a
					// cross-host migration that lands BACK on the upload
					// host (common during /resume bouncing) re-pulls
					// this chunk from S3 even though we just produced
					// the bytes ourselves. Measured impact: ~80 MB of
					// avoidable S3 GET on the second pt-base migrate
					// round-trip; scales with workload diff.
					//
					// Background goroutine: caching is best-effort and
					// must not stall the upload worker. Holding the sem
					// slot while writing 1 MiB to disk turned 7 s memory
					// uploads into 28 s (768 sequential writes blocking
					// the next round of S3 PUTs). Spawn a detached writer
					// and release the upload slot immediately.
					go primeLocalCache(sha, data)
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
			body := data
			if compressEnabled {
				body = encodeChunk(data)
			}
			// Retry transient scw stalls — one slow chunk PUT must not fail the
			// whole snapshot upload (which would force cross-host migrate onto
			// the rsync fallback). 60s per try, 3 tries.
			if perr := putWithRetry(ctx, s3, bucket, key, body, "application/octet-stream", 60*time.Second, 3); perr != nil {
				firstErr.CompareAndSwap(nil, fmt.Errorf("chunk %d (%s) PUT: %w", idx, sha, perr))
				return
			}
			uploaded.Add(1)
			bytesUploaded.Add(int64(len(body)))
			// Same primer for newly-uploaded chunks. Background for the
			// same reason as the HEAD-hit branch above: writing the chunk
			// to local disk must not block the next round of S3 PUTs.
			go primeLocalCache(sha, data)
		}(i, shaHex, chunk)
	}

	wg.Wait()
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

	dur := time.Since(tStart)
	log.Printf("[cas] uploaded id=%s chunks=%d new=%d bytes_new=%d elapsed=%s manifest=%s",
		templateID, chunkCount, uploaded.Load(), bytesUploaded.Load(), dur, mkey)
	return manifest, nil
}

// putWithRetry PUTs an object, retrying transient failures (a stalled scw
// connection that trips the per-try context deadline, a 5xx, a reset) with a
// fresh per-try context and linear backoff. Each attempt gets its own `perTry`
// timeout; the parent ctx (the 30-min snap→S3 budget) still bounds the total.
// One transient stall on any single object must not fail the whole snapshot
// upload and demote cross-host migration to the (cross-DC-broken) rsync path.
func putWithRetry(ctx context.Context, s3 S3Uploader, bucket, key string, body []byte, contentType string, perTry time.Duration, tries int) error {
	var last error
	for a := 0; a < tries; a++ {
		if a > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(a) * 500 * time.Millisecond):
			}
		}
		pctx, cancel := context.WithTimeout(ctx, perTry)
		_, err := s3.Mc().PutObject(pctx, bucket, key,
			bytes.NewReader(body), int64(len(body)),
			minio.PutObjectOptions{ContentType: contentType})
		cancel()
		if err == nil {
			return nil
		}
		last = err
		log.Printf("[cas] PUT %s attempt %d/%d failed: %v", key, a+1, tries, err)
	}
	return last
}
