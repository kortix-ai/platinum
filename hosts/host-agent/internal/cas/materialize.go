package cas

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/minio/minio-go/v7"
)

// followerWaitTimeout bounds how long a second caller waits on the first
// singleflight materialize. Tuned for 8 GiB templates over a slow link —
// override via PT_CAS_MATERIALIZE_FOLLOWER_TIMEOUT_S when warranted.
func followerWaitTimeout() time.Duration {
	if v := os.Getenv("PT_CAS_MATERIALIZE_FOLLOWER_TIMEOUT_S"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return time.Duration(n) * time.Second
		}
	}
	return 600 * time.Second
}

// LocalChunkDir is where chunks live on each host's disk. Multiple
// templates referencing the same SHA share one file here — that's the
// per-host dedup win. The directory is created by infra/01-bootstrap.sh
// (mkdir -p /var/platinum/data/cas-chunks); host-agent verifies on startup.
const LocalChunkDir = "/var/platinum/data/cas-chunks"

// LocalChunkPath returns the on-disk path for a chunk by sha. Mirrors
// ChunkKey's two-char shard so directory entry counts stay bounded
// (256 sub-dirs * a few thousand files each instead of one fat dir).
func LocalChunkPath(sha string) string {
	return path.Join(LocalChunkDir, sha[:2], sha)
}

// primeLocalCache writes `data` into /var/platinum/data/cas-chunks/<sha>
// best-effort. Called from the uploader's worker goroutines for chunks
// we either just PUT to S3 or HEAD-confirmed are already there — in
// both cases the local cache should hold the bytes so a future
// cross-host migration BACK to this host doesn't re-pull from S3.
//
// Best-effort: every error path is swallowed. The local cache is a
// performance optimization; correctness comes from S3. atomic write-
// then-rename (same pattern fetchChunk uses) avoids racing readers
// seeing a half-written file.
//
// We skip the existence check before writing — a re-write of a chunk
// already on disk is one extra fs.write but stays correct (content-
// addressed → identical bytes). Cheaper than the os.Stat+open+close
// the existence check would do.
func primeLocalCache(sha string, data []byte) {
	if len(sha) < 2 || len(data) == 0 {
		return
	}
	dst := LocalChunkPath(sha)
	// Fast skip when the cache already has the chunk. Cheap stat
	// avoids 768 redundant 1 MiB writes when nothing changed since
	// the previous pause of this sandbox — the dominant case once
	// the cache is warm.
	if _, err := os.Stat(dst); err == nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return
	}
	tmp := dst + ".tmp." + sha[:8]
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		_ = os.Remove(tmp)
		return
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
	}
}

// MaterializeOptions tweaks materialize behaviour. Zero values give defaults.
type MaterializeOptions struct {
	// Parallelism is the max in-flight S3 GETs. Default 8. Same trade-off
	// as the uploader: higher fills the pipe faster but each GET holds a
	// minio HTTP connection.
	Parallelism int
}

// Materializer fetches templates from S3 to local disk. One instance per
// host-agent process. The internal singleflight collapses concurrent
// materialize calls for the same templateID into a single S3 fetch
// sequence — without it a 200-sandbox burst on a fresh host would issue
// 200 redundant GET storms for every chunk.
type Materializer struct {
	mc       *minio.Client
	bucket   string
	prefix   string
	parallel int

	// EnsureSpace, if set, is called with the AUTHORITATIVE manifest.TotalSize
	// just before we allocate the target file. It must guarantee that many bytes
	// are free (e.g. by evicting stale local data) or return an error to refuse
	// the materialize cleanly. It returns a release func the materializer calls
	// (via defer) when the pull completes, so the gate can hold a reservation for
	// these bytes for the duration of the write — otherwise N concurrent gates
	// would all pass on the same freed space and then collectively ENOSPC. When
	// nil we fall back to the local checkDiskSpace pre-flight. The host-agent
	// wires this to its disk-pressure evictor so the evict-to-fit decision uses
	// the real size (the CP-sent size can be 0/stale) and is reservation-safe
	// across concurrent materializes.
	EnsureSpace func(needBytes int64) (release func(), err error)

	// Singleflight: per-templateID in-flight materialize. The second
	// caller blocks on the first's WaitGroup and reads the shared error.
	mu      sync.Mutex
	inflight map[string]*materializeJob
}

type materializeJob struct {
	wg  sync.WaitGroup
	err error
}

// NewMaterializer wires the fetch side to an S3 client. The returned
// Materializer is safe for concurrent use across many spawn goroutines.
// Parallelism comes from PT_CAS_PARALLELISM (default 16, see manifest.go).
func NewMaterializer(mc *minio.Client, bucket, prefix string) *Materializer {
	return &Materializer{
		mc:       mc,
		bucket:   bucket,
		prefix:   prefix,
		parallel: defaultParallelism,
		inflight: make(map[string]*materializeJob),
	}
}

// Materialize ensures the rootfs at rootfsPath exists on local disk by
// fetching the template's manifest + chunks from S3. Idempotent: if the
// file already exists at rootfsPath with the right size, it's a no-op.
// Concurrent calls for the same templateID share one fetch.
//
// On success, rootfsPath is a complete ext4 file ready for the existing
// XFS-reflink-then-startVM path. We deliberately don't change the path
// or its semantics — chunked is a purely additive download mechanism.
func (m *Materializer) Materialize(ctx context.Context, templateID, manifestS3Key, rootfsPath string, expectedSize int64) error {
	// Fast path: already materialized AND the manifest hasn't changed since.
	// Size alone isn't enough — re-chunkify of a same-size rootfs (common
	// after a build-script bugfix) produces a new manifest pointing at new
	// chunk bytes but our cached local file still has size==expectedSize.
	// We persist the materialized manifest's S3 ETag as a sidecar; if the
	// HEAD on the manifest object now reports a different ETag, the bytes
	// behind manifestS3Key changed and we must re-materialize. Without this
	// check, every host with a stale cache silently keeps the buggy rootfs
	// even after the operator re-uploads — verified on waw-3 with the
	// pt-base .ko.zst → .ko fix 2026-05-26.
	sidecarPath := rootfsPath + ".manifest-etag"
	if fi, err := os.Stat(rootfsPath); err == nil {
		if expectedSize == 0 || fi.Size() == expectedSize {
			cached, _ := os.ReadFile(sidecarPath)
			cachedEtag := strings.TrimSpace(string(cached))
			// HEAD the current manifest object — cheap (~80 ms) round-trip;
			// runs once per spawn placement, not per chunk.
			hctx, hcancel := context.WithTimeout(ctx, 5*time.Second)
			cur, herr := m.mc.StatObject(hctx, m.bucket, manifestS3Key, minio.StatObjectOptions{})
			hcancel()
			if herr == nil && cur.ETag != "" && cur.ETag == cachedEtag {
				return nil
			}
			if herr != nil {
				// HEAD failed — fall back to size-only check (better to use
				// the cached rootfs than fail the spawn entirely).
				log.Printf("[cas] template=%s manifest HEAD failed (%v) — using local cache by size", templateID, herr)
				return nil
			}
			log.Printf("[cas] template=%s manifest changed (etag %q → %q) — re-materializing",
				templateID, cachedEtag, cur.ETag)
			_ = os.Remove(rootfsPath)
			_ = os.Remove(sidecarPath)
		} else {
			// Wrong size — likely an interrupted prior attempt that left a
			// truncated file. Remove and re-materialize.
			log.Printf("[cas] template=%s rootfs at %s has wrong size (%d, want %d) — re-materializing",
				templateID, rootfsPath, fi.Size(), expectedSize)
			_ = os.Remove(rootfsPath)
			_ = os.Remove(sidecarPath)
		}
	}

	// Singleflight by templateID. A second caller arriving here while a
	// first is in flight just waits.
	//
	// Bounded follower-wait: if the first caller wedges (S3 503 storm,
	// network partition, or its own ctx with no deadline), an unbounded
	// wg.Wait() would block every subsequent spawn on this host forever.
	// We give followers PT_CAS_MATERIALIZE_FOLLOWER_TIMEOUT_S (default
	// 600 s = comfortably above an 8 GiB chunked pull) before bailing
	// with an error. The first caller is unaffected — it owns the slot
	// and either completes or its own ctx eventually trips.
	m.mu.Lock()
	if existing := m.inflight[templateID]; existing != nil {
		m.mu.Unlock()
		done := make(chan struct{})
		go func() { existing.wg.Wait(); close(done) }()
		followerTimeout := followerWaitTimeout()
		t := time.NewTimer(followerTimeout)
		defer t.Stop()
		select {
		case <-done:
			return existing.err
		case <-ctx.Done():
			return fmt.Errorf("cas.materialize template=%s: follower ctx cancelled while waiting on first caller: %w", templateID, ctx.Err())
		case <-t.C:
			return fmt.Errorf("cas.materialize template=%s: follower wait timed out after %s (first caller still in flight)", templateID, followerTimeout)
		}
	}
	job := &materializeJob{}
	job.wg.Add(1)
	m.inflight[templateID] = job
	m.mu.Unlock()

	defer func() {
		m.mu.Lock()
		delete(m.inflight, templateID)
		m.mu.Unlock()
		job.wg.Done()
	}()

	job.err = m.doMaterialize(ctx, templateID, manifestS3Key, rootfsPath)
	return job.err
}

func (m *Materializer) doMaterialize(ctx context.Context, templateID, manifestS3Key, rootfsPath string) error {
	tStart := time.Now()

	// 1. Fetch + validate manifest.
	mctx, mcancel := context.WithTimeout(ctx, 30*time.Second)
	defer mcancel()
	mObj, err := m.mc.GetObject(mctx, m.bucket, manifestS3Key, minio.GetObjectOptions{})
	if err != nil {
		return fmt.Errorf("cas.materialize manifest GET: %w", err)
	}
	defer mObj.Close()
	body, err := io.ReadAll(mObj)
	if err != nil {
		return fmt.Errorf("cas.materialize manifest read: %w", err)
	}
	manifest, err := DecodeManifest(body)
	if err != nil {
		return fmt.Errorf("cas.materialize manifest decode (%s): %w", manifestS3Key, err)
	}

	// 2. Pre-flight disk space — refuse to start materialization if we can't
	// fit it. Better to fail-start the sandbox now than leak a partial .tmp
	// file. With the authoritative manifest.TotalSize now in hand, hand the
	// evict-to-fit decision to EnsureSpace (the host's disk-pressure evictor)
	// when wired — it frees stale local data to make room, or refuses. This is
	// the single serialization point for concurrent materializes, and it uses
	// the real size even when the CP-sent size was 0. Falls back to a plain
	// local check when no hook is set.
	if m.EnsureSpace != nil {
		release, err := m.EnsureSpace(manifest.TotalSize)
		if err != nil {
			return fmt.Errorf("cas.materialize disk gate: %w", err)
		}
		if release != nil {
			defer release()
		}
	} else if err := checkDiskSpace(rootfsPath, manifest.TotalSize); err != nil {
		return fmt.Errorf("cas.materialize disk check: %w", err)
	}

	// 3. Open the target as a sparse .tmp file. Truncate to full size up
	// front so concurrent WriteAt calls don't grow the file in arbitrary
	// orders. The file is sparse until we write to it — backing storage
	// only commits on actual writes.
	if err := os.MkdirAll(filepath.Dir(rootfsPath), 0o755); err != nil {
		return fmt.Errorf("cas.materialize mkdir: %w", err)
	}
	tmpPath := rootfsPath + ".tmp"
	// Remove any stale .tmp from a previous interrupted run.
	_ = os.Remove(tmpPath)
	out, err := os.Create(tmpPath)
	if err != nil {
		return fmt.Errorf("cas.materialize create tmp: %w", err)
	}
	defer func() {
		_ = out.Close()
		// If we return without an os.Rename below, the .tmp is garbage.
		// The defer guards every error path.
		_ = os.Remove(tmpPath)
	}()
	if err := out.Truncate(manifest.TotalSize); err != nil {
		return fmt.Errorf("cas.materialize truncate tmp: %w", err)
	}

	// 4. Ensure the local chunk dir exists. infra/01-bootstrap.sh creates
	// /var/platinum/data/cas-chunks; if the host predates that change, create
	// it here defensively so we don't fail on first write.
	if err := os.MkdirAll(LocalChunkDir, 0o755); err != nil {
		return fmt.Errorf("cas.materialize chunk dir: %w", err)
	}

	// 5. Parallel chunk fetch. Each worker: try local cache → if miss,
	// pull from S3 + verify sha + write to local cache → pwrite into the
	// .tmp file at the right offset.
	parallel := m.parallel
	if parallel <= 0 {
		parallel = 8
	}
	// Derive chunk prefix from the manifest key (NOT the local host's
	// m.prefix). Lets a host with a different PT_S3_PREFIX still find
	// chunks written by the original builder. See chunkKeyPrefixFromManifest.
	chunkPrefix := chunkKeyPrefixFromManifest(manifestS3Key)
	sem := make(chan struct{}, parallel)
	var wg sync.WaitGroup
	var firstErr atomic.Value
	var localHits, s3Hits atomic.Int64
	var bytesFetched atomic.Int64

	for i := 0; i < manifest.ChunkCount; i++ {
		if e := firstErr.Load(); e != nil {
			break
		}
		wg.Add(1)
		sem <- struct{}{}
		go func(idx int) {
			defer wg.Done()
			defer func() { <-sem }()
			sha := manifest.Chunks[idx]
			expectedLen := manifest.chunkSizeFor(idx)

			data, fromS3, err := m.fetchChunk(ctx, sha, expectedLen, chunkPrefix)
			if err != nil {
				firstErr.CompareAndSwap(nil, fmt.Errorf("chunk %d (%s): %w", idx, sha, err))
				return
			}
			if fromS3 {
				s3Hits.Add(1)
				bytesFetched.Add(int64(len(data)))
			} else {
				localHits.Add(1)
			}

			offset := int64(idx) * int64(manifest.ChunkSize)
			if _, err := out.WriteAt(data, offset); err != nil {
				firstErr.CompareAndSwap(nil, fmt.Errorf("chunk %d pwrite: %w", idx, err))
				return
			}
		}(i)
	}
	wg.Wait()
	if e := firstErr.Load(); e != nil {
		return e.(error)
	}

	// 6. Close + atomic rename.
	if err := out.Sync(); err != nil {
		return fmt.Errorf("cas.materialize fsync: %w", err)
	}
	if err := out.Close(); err != nil {
		return fmt.Errorf("cas.materialize close: %w", err)
	}
	if err := os.Rename(tmpPath, rootfsPath); err != nil {
		return fmt.Errorf("cas.materialize rename: %w", err)
	}
	// The deferred os.Remove(tmpPath) above is now a no-op (path moved).
	// We can't unset the defer, but Remove on a non-existent file is
	// harmless (logs nothing, returns ENOENT we ignore).

	// Persist the manifest's S3 ETag so subsequent Materialize calls can
	// detect when the manifest behind manifestS3Key has been replaced
	// (e.g. operator re-chunkifies after a build-script bugfix) and re-
	// materialize instead of using a now-stale cached rootfs.
	{
		hctx, hcancel := context.WithTimeout(ctx, 5*time.Second)
		cur, herr := m.mc.StatObject(hctx, m.bucket, manifestS3Key, minio.StatObjectOptions{})
		hcancel()
		if herr == nil && cur.ETag != "" {
			_ = os.WriteFile(rootfsPath+".manifest-etag", []byte(cur.ETag), 0o644)
		}
	}

	dur := time.Since(tStart)
	log.Printf("[cas] materialized template=%s chunks=%d local_hit=%d s3_hit=%d bytes_fetched=%d elapsed=%s path=%s",
		templateID, manifest.ChunkCount, localHits.Load(), s3Hits.Load(),
		bytesFetched.Load(), dur, rootfsPath)
	return nil
}

// chunkKeyPrefixFromManifest extracts the bucket-internal prefix from a
// manifest's S3 key. The key shape is "<prefix>/templates/<tplID>/manifest.json"
// (possibly with empty prefix); chunks live at "<prefix>/chunks/<sha[:2]>/<sha>".
//
// Why we derive this instead of using the local host's PT_S3_PREFIX:
// the prefix gets baked into the manifest's key at build time on host A.
// If host B has a different (or empty) PT_S3_PREFIX, using the local
// value to build chunk keys would 404 every chunk. Deriving from the
// manifest key guarantees chunk lookups match whatever the builder used.
func chunkKeyPrefixFromManifest(manifestKey string) string {
	// Expect ".../templates/<id>/manifest.json" — strip the last 3
	// components and we have the prefix (possibly empty).
	d1 := path.Dir(manifestKey)            // .../templates/<id>
	d2 := path.Dir(d1)                     // .../templates
	d3 := path.Dir(d2)                     // .../<prefix> or "."
	if d3 == "." || d3 == "/" {
		return ""
	}
	return d3
}

// fetchChunk returns the chunk's bytes. Tries local cache first, falls
// back to S3 with one retry on sha mismatch. Caches successful S3 fetches
// to /var/platinum/data/cas-chunks/<2>/<sha> via atomic write-then-rename.
//
// Returned `fromS3` is true when we hit S3 (for metrics); false when local
// cache served the bytes.
func (m *Materializer) fetchChunk(ctx context.Context, sha string, expectedLen int, chunkPrefix string) ([]byte, bool, error) {
	localPath := LocalChunkPath(sha)

	// Local cache hit. We trust the local file — it was sha-verified the
	// first time it was written. (If the disk corrupts it, the next
	// sandbox boot sees a bad rootfs; that's a separate disk-integrity
	// concern not specific to chunked CAS.)
	if data, err := os.ReadFile(localPath); err == nil {
		if len(data) == expectedLen {
			return data, false, nil
		}
		// Length mismatch — local cache is corrupt. Fall through to S3
		// and rewrite.
		log.Printf("[cas] local chunk %s has wrong length (%d, want %d) — refetching", sha, len(data), expectedLen)
		_ = os.Remove(localPath)
	}

	// S3 fetch with retry on hash mismatch. Prefix comes from the
	// manifest key (not the local host's m.prefix) so cross-prefix
	// deployments still resolve the chunks correctly.
	key := path.Join(chunkPrefix, ChunkKeyPrefix, sha[:2], sha)
	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		blob, err := m.s3GetChunkBlob(ctx, key)
		if err != nil {
			lastErr = err
			continue
		}
		// Decode handles both v1 (raw, no envelope) and v2 (zstd-wrapped)
		// formats. The codec auto-detects via 4-byte magic so the reader
		// stays agnostic to whichever producer wrote the object. Manifest
		// is unchanged across codec versions — the SHA is what binds the
		// chunk identity, not its on-disk envelope.
		data, derr := decodeChunk(blob)
		if derr != nil {
			lastErr = derr
			continue
		}
		// Catch length mismatch AFTER decode: the manifest's expected
		// length is in raw-bytes terms. For v1 this is identical to the
		// transport length; for v2 the transport length is the compressed
		// size and only post-decode comparison is meaningful.
		if len(data) != expectedLen {
			lastErr = fmt.Errorf("chunk size mismatch (post-decode): got %d, want %d", len(data), expectedLen)
			continue
		}
		// Verify content matches its key. The SHA is over RAW bytes by
		// construction (upload-side hashes before encoding), so this
		// check works identically for v1 and v2 blobs.
		h := sha256.Sum256(data)
		got := hex.EncodeToString(h[:])
		if got != sha {
			lastErr = fmt.Errorf("hash mismatch for %s: got %s", sha, got)
			continue
		}
		// Cache locally. Best-effort — a failed write here just means
		// the next sandbox refetches. We DON'T return an error.
		if err := os.MkdirAll(filepath.Dir(localPath), 0o755); err == nil {
			tmp := localPath + ".tmp." + got[:8]
			if werr := os.WriteFile(tmp, data, 0o644); werr == nil {
				_ = os.Rename(tmp, localPath)
			} else {
				_ = os.Remove(tmp)
			}
		}
		return data, true, nil
	}
	return nil, false, fmt.Errorf("chunk fetch (key=%s) after retry: %w", key, lastErr)
}

// s3GetChunkBlob fetches the chunk's transport bytes (the v2 envelope
// or the legacy v1 raw payload) — the caller is responsible for decoding
// and SHA-verifying. The length isn't validated here because for v2
// blobs the transport length is the compressed size, which doesn't have
// a tight a priori bound; only the post-decode raw size is meaningful.
func (m *Materializer) s3GetChunkBlob(ctx context.Context, key string) ([]byte, error) {
	gctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	obj, err := m.mc.GetObject(gctx, m.bucket, key, minio.GetObjectOptions{})
	if err != nil {
		return nil, err
	}
	defer obj.Close()
	return io.ReadAll(obj)
}
