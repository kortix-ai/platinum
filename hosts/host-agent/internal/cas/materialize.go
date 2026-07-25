package cas

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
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

// zeroChunkBuf is a fixed all-zero buffer, one ChunkSize long. Sliced
// (never mutated) wherever we need to reason about or hash an all-zero
// chunk's logical bytes without allocating or touching disk.
var zeroChunkBuf [ChunkSize]byte

// zeroChunkFullSHA is the sha256 (lowercase hex) of a full ChunkSize
// all-zero buffer, computed once at package init since it's the sha
// every non-tail all-zero chunk in every manifest carries — by far the
// common case (every chunk except at most the last one per template).
var zeroChunkFullSHA = func() string {
	h := sha256.Sum256(zeroChunkBuf[:])
	return hex.EncodeToString(h[:])
}()

// zeroChunkTailSHACache memoizes the sha256 of an all-zero buffer for
// chunk lengths OTHER than the full ChunkSize — i.e. the possibly-short
// tail chunk (manifest.TotalSize % ChunkSize). A given host materializes
// a bounded set of distinct templates, so this cache stays tiny (one
// entry per distinct tail length ever seen) — nothing like a per-chunk
// cost, and computed lazily so package init doesn't need to guess which
// tail lengths will show up.
var (
	zeroChunkTailSHAMu    sync.RWMutex
	zeroChunkTailSHACache = map[int]string{}
)

// zeroChunkSHAForLength returns the sha256 (lowercase hex) of an all-zero
// buffer of exactly `length` bytes. Callers must have already validated
// 0 < length <= ChunkSize (IsZeroChunkSHA does this); this helper trusts
// its caller and just does the lookup/compute.
func zeroChunkSHAForLength(length int) string {
	if length == ChunkSize {
		return zeroChunkFullSHA
	}
	zeroChunkTailSHAMu.RLock()
	v, ok := zeroChunkTailSHACache[length]
	zeroChunkTailSHAMu.RUnlock()
	if ok {
		return v
	}

	h := sha256.Sum256(zeroChunkBuf[:length])
	v = hex.EncodeToString(h[:])

	zeroChunkTailSHAMu.Lock()
	zeroChunkTailSHACache[length] = v
	zeroChunkTailSHAMu.Unlock()
	return v
}

// IsZeroChunkSHA reports whether sha (a lowercase-hex sha256 digest, the
// same shape as a Manifest.Chunks entry) is the hash of an all-zero chunk
// of exactly `length` bytes. materialize uses this to decide whether a
// chunk can be skipped entirely — left as the sparse hole the .tmp file's
// initial truncate already created — instead of fetched and WriteAt'd.
//
// HARD length guard: length must be in (0, ChunkSize]. Every real chunk
// length manifest.chunkSizeFor ever produces falls in that range (either
// the full ChunkSize or a positive short tail); a length outside it means
// the caller passed something we don't trust. We refuse the match rather
// than risk comparing sha against the WRONG length's zero-sha — that
// mismatch-of-lengths is the one way a "match" here could silently paper
// over real, non-zero content (sha256 of an all-zero N-byte buffer is a
// different digest for every distinct N, so getting the length wrong,
// not a hash collision, is the realistic failure mode this guards).
func IsZeroChunkSHA(sha string, length int) bool {
	if length <= 0 || length > ChunkSize {
		return false
	}
	return sha == zeroChunkSHAForLength(length)
}

// fullVerifyEnabled reports whether PT_CAS_VERIFY_FULL is set, gating the
// opt-in full-content verify pass after materialize.
//
// Unset (default): materialize relies on per-chunk sha equivalence —
// every fetched chunk's sha256 is already checked against the manifest in
// fetchChunk, and every skipped chunk's sha is checked against the exact-
// length zero-sha by IsZeroChunkSHA above — which is strictly stronger
// than the pre-existing local-cache trust model (length-only). No extra
// read happens in this mode.
//
// Set: after materializing, re-read the resulting file honestly
// (SHA256File) and compare it against an incremental hash built while
// materializing (zero regions folded in analytically, everything else
// read back). A mismatch means the zero-skip bookkeeping itself diverged
// from what actually landed on disk — see materializeAttempt.
func fullVerifyEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("PT_CAS_VERIFY_FULL"))) {
	case "1", "true", "on", "yes":
		return true
	}
	return false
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

	// Singleflight: per-templateID in-flight materialize. The second
	// caller blocks on the first's WaitGroup and reads the shared error.
	mu       sync.Mutex
	inflight map[string]*materializeJob

	// testChunkDir overrides LocalChunkDir for this instance when
	// non-empty. Production callers (NewMaterializer) never set it, so
	// they keep using the real /var/platinum/data/cas-chunks path — this
	// exists purely so tests can point the local chunk cache at a
	// t.TempDir() instead of requiring write access to a real,
	// root-owned system path.
	testChunkDir string

	// testForceVerifyMismatch, when non-nil, lets a test simulate an
	// incremental-hash/actual-disk divergence without needing a real
	// corrupted chunk (which the zero-skip design otherwise makes hard to
	// produce honestly — see materialize_test.go). Called with the
	// allowZeroSkip value of the in-progress attempt; returning true
	// forces that attempt's full-verify check to report a mismatch. nil
	// in every production path.
	testForceVerifyMismatch func(allowZeroSkip bool) bool
}

// chunkDirPath returns the local chunk cache directory this instance
// uses: testChunkDir when set (tests only), otherwise the real
// LocalChunkDir every production Materializer uses.
func (m *Materializer) chunkDirPath() string {
	if m.testChunkDir != "" {
		return m.testChunkDir
	}
	return LocalChunkDir
}

// localChunkPath mirrors LocalChunkPath but honors chunkDirPath, so a
// test-overridden Materializer reads/writes its isolated directory
// instead of the real global one.
func (m *Materializer) localChunkPath(sha string) string {
	return path.Join(m.chunkDirPath(), sha[:2], sha)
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

	// 2. Pre-flight disk space — refuse to start materialization if we
	// can't fit it. Better to fail-start the sandbox now than leak a
	// partial .tmp file.
	if err := checkDiskSpace(rootfsPath, manifest.TotalSize); err != nil {
		return fmt.Errorf("cas.materialize disk check: %w", err)
	}

	// Derive chunk prefix from the manifest key (NOT the local host's
	// m.prefix). Lets a host with a different PT_S3_PREFIX still find
	// chunks written by the original builder. See chunkKeyPrefixFromManifest.
	chunkPrefix := chunkKeyPrefixFromManifest(manifestS3Key)

	// 3-6. Create+truncate+fetch+write+rename, with the sparse zero-skip
	// optimization enabled, retrying once (zero-skip disabled) on a
	// PT_CAS_VERIFY_FULL mismatch. See materializeWithRetry.
	stats, err := m.materializeWithRetry(ctx, templateID, rootfsPath, manifest, chunkPrefix)
	if err != nil {
		return err
	}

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
	log.Printf("[cas] materialized template=%s chunks=%d local_hit=%d s3_hit=%d bytes_fetched=%d zero_skip=%d elapsed=%s path=%s",
		templateID, manifest.ChunkCount, stats.localHits, stats.s3Hits,
		stats.bytesFetched, stats.zeroSkip, dur, rootfsPath)
	return nil
}

// materializeWithRetry runs materializeAttempt with zero-skip enabled and,
// if PT_CAS_VERIFY_FULL flags a mismatch, retries the whole
// create+truncate+fetch+write+rename sequence EXACTLY ONCE with zero-skip
// disabled — that retry is what tells us whether an observed mismatch
// was the new skip bookkeeping diverging from disk (retry clears it) or
// something else entirely (retry still fails, so we propagate a real
// error instead of silently trusting a bad rootfs).
//
// Split out from doMaterialize so this orchestration — the part that's
// meaningfully testable without a real S3 manifest round-trip — can be
// exercised directly against a hand-built manifest in tests.
func (m *Materializer) materializeWithRetry(ctx context.Context, templateID, rootfsPath string, manifest *Manifest, chunkPrefix string) (materializeStats, error) {
	stats, err := m.materializeAttempt(ctx, templateID, rootfsPath, manifest, chunkPrefix, true)
	if err == nil {
		return stats, nil
	}
	var mismatch *verifyMismatchError
	if !errors.As(err, &mismatch) {
		return stats, err
	}
	log.Printf("[cas] materialize FULL VERIFY MISMATCH template=%s zero_skip=%d expected=%s got=%s — retrying once with zero-skip disabled",
		mismatch.TemplateID, mismatch.ZeroSkip, mismatch.Expected, mismatch.Got)
	stats, err = m.materializeAttempt(ctx, templateID, rootfsPath, manifest, chunkPrefix, false)
	if err != nil {
		return stats, fmt.Errorf("cas.materialize template=%s: retry after full-verify mismatch (zero_skip=%d) also failed: %w",
			templateID, mismatch.ZeroSkip, err)
	}
	return stats, nil
}

// materializeStats tallies one materializeAttempt's chunk-fetch outcomes
// for the caller's log line.
type materializeStats struct {
	localHits    int64
	s3Hits       int64
	bytesFetched int64
	zeroSkip     int64
}

// verifyMismatchError is returned by materializeAttempt when
// PT_CAS_VERIFY_FULL is set and the fast incremental content hash (built
// while materializing, folding zero-skip regions in analytically rather
// than reading them back) disagrees with an honest SHA256File re-read of
// the resulting tmp file. doMaterialize matches on this type specifically
// to trigger its one-shot zero-skip-disabled retry.
type verifyMismatchError struct {
	TemplateID string
	ZeroSkip   int64
	Expected   string // SHA256File(tmpPath) — the honest, unconditional read
	Got        string // incremental hash built during materialize
}

func (e *verifyMismatchError) Error() string {
	return fmt.Sprintf("cas.materialize template=%s: full-verify mismatch (zero_skip=%d expected=%s got=%s)",
		e.TemplateID, e.ZeroSkip, e.Expected, e.Got)
}

// materializeAttempt does the create+truncate+fetch+write+rename sequence
// for one materialize try. Split out of doMaterialize so a full-verify
// mismatch can retry this exact sequence once with allowZeroSkip=false,
// without re-fetching the manifest or re-checking disk space.
//
// When allowZeroSkip is true, a chunk whose manifest sha matches the
// well-known all-zero sha for its exact length (IsZeroChunkSHA) is never
// fetched or WriteAt'd — the .tmp file's initial truncate already left
// that region as a sparse hole, and skipping is what PRESERVES that
// sparseness instead of filling the hole with zeros we just fetched.
// When false (the post-mismatch retry), every chunk — including all-zero
// ones — is fetched and WriteAt'd for real, i.e. behaves exactly like
// materialize did before this feature existed.
func (m *Materializer) materializeAttempt(ctx context.Context, templateID, rootfsPath string, manifest *Manifest, chunkPrefix string, allowZeroSkip bool) (materializeStats, error) {
	var stats materializeStats

	// Open the target as a sparse .tmp file. Truncate to full size up
	// front so concurrent WriteAt calls don't grow the file in arbitrary
	// orders. The file is sparse until we write to it — backing storage
	// only commits on actual writes, and any chunk we deliberately don't
	// WriteAt (zero-skip) stays a hole all the way to materialize's caller.
	if err := os.MkdirAll(filepath.Dir(rootfsPath), 0o755); err != nil {
		return stats, fmt.Errorf("cas.materialize mkdir: %w", err)
	}
	tmpPath := rootfsPath + ".tmp"
	// Remove any stale .tmp from a previous interrupted run (or, on the
	// retry call, from this same materialize's first attempt).
	_ = os.Remove(tmpPath)
	out, err := os.Create(tmpPath)
	if err != nil {
		return stats, fmt.Errorf("cas.materialize create tmp: %w", err)
	}
	defer func() {
		_ = out.Close()
		// If we return without an os.Rename below, the .tmp is garbage.
		// The defer guards every error path.
		_ = os.Remove(tmpPath)
	}()
	if err := out.Truncate(manifest.TotalSize); err != nil {
		return stats, fmt.Errorf("cas.materialize truncate tmp: %w", err)
	}

	// Ensure the local chunk dir exists. infra/01-bootstrap.sh creates
	// /var/platinum/data/cas-chunks; if the host predates that change, create
	// it here defensively so we don't fail on first write. (Tests use
	// chunkDirPath()'s override instead of the real system path.)
	if err := os.MkdirAll(m.chunkDirPath(), 0o755); err != nil {
		return stats, fmt.Errorf("cas.materialize chunk dir: %w", err)
	}

	// Parallel chunk fetch. Each worker: check zero-skip first (pure
	// manifest math, no I/O) → if not skipped, try local cache → if miss,
	// pull from S3 + verify sha + write to local cache → pwrite into the
	// .tmp file at the right offset.
	parallel := m.parallel
	if parallel <= 0 {
		parallel = 8
	}
	sem := make(chan struct{}, parallel)
	var wg sync.WaitGroup
	var firstErr atomic.Value
	var localHits, s3Hits, bytesFetched, zeroSkip atomic.Int64

	// isZero records, per chunk index, whether that chunk was zero-
	// skipped — populated regardless of allowZeroSkip's value being read
	// per-goroutine below, but only ever set true when allowZeroSkip is
	// true. Only allocated when full-verify needs it, since it's one bool
	// per chunk (a few KB even for a huge template — cheap either way,
	// but no reason to pay it in the hot default path).
	fullVerify := fullVerifyEnabled()
	var isZero []bool
	if fullVerify {
		isZero = make([]bool, manifest.ChunkCount)
	}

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

			if allowZeroSkip && IsZeroChunkSHA(sha, expectedLen) {
				zeroSkip.Add(1)
				if fullVerify {
					isZero[idx] = true
				}
				return // leave the truncate-created hole sparse
			}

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
	stats = materializeStats{
		localHits:    localHits.Load(),
		s3Hits:       s3Hits.Load(),
		bytesFetched: bytesFetched.Load(),
		zeroSkip:     zeroSkip.Load(),
	}
	if e := firstErr.Load(); e != nil {
		return stats, e.(error)
	}

	// Opt-in full verify: compare an honest re-read of the tmp file
	// against the incremental hash built from the same zero/non-zero
	// bookkeeping the write loop just used. See incrementalContentHash
	// and verifyMismatchError's doc comments for what a mismatch means.
	if fullVerify {
		expected, herr := SHA256File(tmpPath)
		if herr != nil {
			return stats, fmt.Errorf("cas.materialize template=%s full-verify read: %w", templateID, herr)
		}
		got, herr := incrementalContentHash(out, manifest, isZero)
		if herr != nil {
			return stats, fmt.Errorf("cas.materialize template=%s full-verify incremental hash: %w", templateID, herr)
		}
		// Test-only fault injection: simulate a divergence between the
		// incremental hash and the honest re-read without needing a real
		// corrupted chunk. nil (and thus a no-op) on every production path.
		if m.testForceVerifyMismatch != nil && m.testForceVerifyMismatch(allowZeroSkip) {
			got = "forced-mismatch-for-test"
		}
		if got != expected {
			_ = out.Close()
			_ = os.Remove(tmpPath)
			_ = os.Remove(rootfsPath + ".manifest-etag")
			return stats, &verifyMismatchError{
				TemplateID: templateID,
				ZeroSkip:   stats.zeroSkip,
				Expected:   expected,
				Got:        got,
			}
		}
	}

	// Close + atomic rename.
	if err := out.Sync(); err != nil {
		return stats, fmt.Errorf("cas.materialize fsync: %w", err)
	}
	if err := out.Close(); err != nil {
		return stats, fmt.Errorf("cas.materialize close: %w", err)
	}
	if err := os.Rename(tmpPath, rootfsPath); err != nil {
		return stats, fmt.Errorf("cas.materialize rename: %w", err)
	}
	// The deferred os.Remove(tmpPath) above is now a no-op (path moved).
	// We can't unset the defer, but Remove on a non-existent file is
	// harmless (logs nothing, returns ENOENT we ignore).
	return stats, nil
}

// incrementalContentHash builds the sha256 of the tmp file's LOGICAL
// content in chunk order: for indices flagged in isZero it folds in the
// well-known zero buffer for that chunk's length WITHOUT reading the
// (sparse-hole) disk region; for every other index it reads the bytes
// back from out (the file this same materialize attempt just wrote) and
// folds those in.
//
// In the absence of a bug this is byte-for-byte identical to
// SHA256File(tmpPath) — both represent the exact same logical byte
// sequence, just arrived at differently (one trusts the zero-skip
// bookkeeping and skips reading holes, the other honestly reads
// everything including holes, which any POSIX filesystem hands back as
// zero bytes). The comparison in materializeAttempt exists to catch a
// DIVERGENCE between the two, i.e. an implementation bug in the zero-skip
// bookkeeping itself (wrong length threaded through, an index mismatch
// between the write loop's skip decision and this hash, a forgotten
// truncate) — not to re-derive trust in individual chunk content, which
// is already established per-chunk: every fetched chunk's sha is checked
// against the manifest in fetchChunk, and every skipped chunk's sha is
// checked against the exact-length zero-sha by IsZeroChunkSHA.
func incrementalContentHash(out *os.File, manifest *Manifest, isZero []bool) (string, error) {
	h := sha256.New()
	buf := make([]byte, manifest.ChunkSize)
	for i := 0; i < manifest.ChunkCount; i++ {
		length := manifest.chunkSizeFor(i)
		if isZero[i] {
			h.Write(zeroChunkBuf[:length])
			continue
		}
		offset := int64(i) * int64(manifest.ChunkSize)
		if _, err := out.ReadAt(buf[:length], offset); err != nil {
			return "", fmt.Errorf("chunk %d readback: %w", i, err)
		}
		h.Write(buf[:length])
	}
	return hex.EncodeToString(h.Sum(nil)), nil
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
	d1 := path.Dir(manifestKey) // .../templates/<id>
	d2 := path.Dir(d1)          // .../templates
	d3 := path.Dir(d2)          // .../<prefix> or "."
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
	localPath := m.localChunkPath(sha)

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
