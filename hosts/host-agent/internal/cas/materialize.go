package cas

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"math/rand"
	"os"
	"path"
	"path/filepath"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/minio/minio-go/v7"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
	pts3 "github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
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

// chunkFetchTries bounds attempts per chunk on the read path. Three is chosen
// against the shape of the failure it exists for: a per-bucket request-rate
// throttle clears in tens to hundreds of ms, so two backed-off retries cover it,
// while a genuinely missing or corrupt chunk fails fast enough that a stalled
// spawn is still bounded (worst case ~0.9 s of sleep before the caller errors).
const chunkFetchTries = 3

// chunkGetTimeout bounds ONE S3 GET of one chunk, and it grows per attempt:
// 8 s, 16 s, 32 s. A chunk is at most 1 MiB, which a healthy endpoint serves in
// well under a second even with PT_CAS_PARALLELISM GETs in flight; the slowest
// healthy prod samples land in the 2.5-5 s bucket. A GET still running at 8 s
// is almost always a stalled connection, not a slow transfer, and a fresh
// request on a new connection is the fix for that.
//
// It used to be a flat 60 s per attempt. Prod 2026-09-24: one chunk's GET
// stalled on all three attempts, so a fetch_snap sat 189 s on a single 1 MiB
// object before failing. Escalating rather than flat keeps the last attempt
// patient enough for a genuinely saturated link, while the sum (56 s plus
// backoff) stays under the warmer's 60 s bound on a whole fetchChunk.
func chunkGetTimeout(attempt int) time.Duration {
	return (8 * time.Second) << uint(attempt)
}

// manifestHeadTries bounds attempts on the freshness HEAD. Same shape of
// failure as chunkFetchTries (per-bucket throttle / a single 503 / a dropped
// connection, all of which clear in tens to hundreds of ms), and the same
// bound on the damage: worst case ~0.45 s of sleep before we stop asking and
// re-materialize. It exists because the alternative to a retry here is a full
// re-materialize, so one cheap extra round-trip is much cheaper than the
// fallback it avoids.
const manifestHeadTries = 3

// A valid 256 GiB resume image at the current 1 MiB chunk size produces a
// manifest well below this. The cap prevents a poisoned S3 object from being
// read unboundedly before DecodeManifest gets a chance to reject it.
const maxManifestBytes int64 = 64 << 20

// defaultEncodedChunkCacheTimeout is deliberately much shorter than chunkGetTimeout,
// the S3 bound. The regional cache is an optional latency optimization: a
// slow or partitioned cache must be skipped quickly enough that it cannot make
// the authoritative S3 path slower than it was before the cache existed.
const defaultEncodedChunkCacheTimeout = time.Second

// encodedChunkCacheFallbackLogInterval prevents a regional-cache outage from
// producing one log line per chunk. A single cold rootfs can contain tens of
// thousands of chunks; the fallback itself is expected and S3 remains healthy.
const encodedChunkCacheFallbackLogInterval = time.Minute

// ErrEncodedChunkCacheMiss is returned by EncodedChunkCache.Get when the cache
// does not own a chunk. Materializer treats misses and failures identically for
// correctness (both fall through to S3), but the sentinel lets cache clients
// classify their own metrics without string matching.
var ErrEncodedChunkCacheMiss = fs.ErrNotExist

// ErrEncodedChunkCacheDisabled is the dependency-neutral counterpart for "this
// host was never granted L2 at all" (regionalcache.ErrDisabled wraps the same
// errors.ErrUnsupported). Same reasoning as ErrEncodedChunkCacheMiss above:
// attribution needs to tell "never attempted" from "attempted and failed"
// without importing the cache package.
//
// That said, matching errors.ErrUnsupported via errors.Is does not itself
// prove "never granted L2": since Go 1.21, syscall.Errno.Is aliases
// ENOTSUP/EOPNOTSUPP/ENOSYS onto errors.ErrUnsupported, so a genuine
// transport error carrying one of those underneath (a url.Error/net.OpError/
// os.SyscallError chain, or the stdlib's http.ErrNotSupported) would also
// match and get classified as "disabled" instead of a real error. This is a
// known, accepted imprecision in classifyL2Err (see its comment) rather than
// a guarantee this sentinel upholds — it is attribution-only and practically
// unreachable on a Linux TCP client in this path.
var ErrEncodedChunkCacheDisabled = errors.ErrUnsupported

// retryWait waits before retry attempt n: pts3.ServerWait when the last
// error was the bucket refusing the request, else sleepBackoff.
func retryWait(ctx context.Context, lastErr error, attempt int) error {
	if pts3.ServerFailure(lastErr) {
		return pts3.SleepCtx(ctx, pts3.ServerWait(lastErr, attempt))
	}
	return sleepBackoff(ctx, attempt)
}

// sleepBackoff waits before retry attempt n (n >= 1): ~100ms, ~300ms, with up
// to 50% jitter subtracted so concurrent fetchers spread out instead of
// re-bursting in lockstep. Returns ctx.Err() if the context ends first, so a
// cancelled materialize doesn't sit in a sleep.
func sleepBackoff(ctx context.Context, attempt int) error {
	base := time.Duration(1<<uint(attempt-1)) * 150 * time.Millisecond
	if base > 2*time.Second {
		base = 2 * time.Second
	}
	d := base - time.Duration(rand.Int63n(int64(base/2)+1))
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// LocalChunkDir is where chunks live on each host's disk. Multiple
// templates referencing the same SHA share one file here — that's the
// per-host dedup win. The directory is created by infra/01-bootstrap.sh
// (mkdir -p /var/platinum/data/cas-chunks); host-agent verifies on startup.
//
// Derived from DATA_ROOT, which the systemd unit already documents as an
// optional override. It used to be a hardcoded const while cmd/host-agent's
// dataRoot honoured the env var, so a host with DATA_ROOT set put its VMs,
// templates and snapshots in one place and its chunk cache in another. That
// was always wrong (GC and disk accounting walked a directory the rest of the
// agent wasn't using) and it became load-bearing with extent cloning: the
// clone requires source and destination on the SAME filesystem, so a split
// root makes every clone fail EXDEV and silently fall back to copying — the
// feature would appear to work while doing nothing.
var LocalChunkDir = func() string {
	root := strings.TrimSpace(os.Getenv("DATA_ROOT"))
	if root == "" {
		root = "/var/platinum/data"
	}
	return path.Join(root, "cas-chunks")
}()

// LocalChunkPath returns the on-disk path for a chunk by sha. Mirrors
// ChunkKey's two-char shard so directory entry counts stay bounded
// (256 sub-dirs * a few thousand files each instead of one fat dir).
func LocalChunkPath(sha string) string {
	return path.Join(LocalChunkDir, sha[:2], sha)
}

// placeChunk puts one chunk's bytes at offset in the file being assembled,
// preferring an extent clone from the local cache over copying them. It reports
// whether the clone took. A clone failure of ANY kind — no reflink on this
// filesystem, chunk not cached, unaligned length, older kernel — falls through
// to the pwrite, which is the contract; only the pwrite can return an error.
//
// The assembly loop and its tests both go through this one function on purpose.
// A test that re-implements clone-then-fall-back exercises the test's copy of
// the sequence, not production's, and the two drift.
func placeChunk(out *os.File, sha string, data []byte, offset int64) (bool, error) {
	if cloneChunkInto(out, LocalChunkPath(sha), int64(len(data)), offset) == nil {
		return true, nil
	}
	if _, err := out.WriteAt(data, offset); err != nil {
		return false, err
	}
	return false, nil
}

// publishChunkFile writes `data` into the local chunk cache at localPath through
// a temp file that is UNIQUE TO THIS WRITER, then renames it into place. EVERY
// local-cache write in this package goes through here, for a reason that only
// shows up under load.
//
// The temp name used to be derived from the chunk's own sha (localPath +
// ".tmp." + sha[:8]) at three separate sites. That makes the temp path a
// function of the CONTENT, so two goroutines fetching the SAME chunk share one
// temp file — and they genuinely do fetch the same chunk at the same time: a
// measured 20480-chunk materialize logged s3_hit=5923 against 5913 unique shas,
// i.e. ten chunks had a second fetcher in flight. os.WriteFile opens O_TRUNC, so
// writer B truncated the file writer A was about to rename and A published a
// 0-length (or partial) chunk under its FINAL, content-addressed name:
//
//	[cas] local chunk 30e14955…fcb58 has wrong length (0, want 1048576) — refetching
//
// fetchChunk's length check self-heals that, but only AFTER a reader has already
// been handed the short file, and the window widens with every step up in
// parallelism — the exact direction this package is moving. A per-writer temp
// makes the failure structurally impossible: a rename can only publish bytes the
// renaming goroutine finished writing itself.
//
// The ".tmp." infix is deliberate, not cosmetic. cmd/host-agent's CAS GC skips
// any name containing it (gc.go's skippedTmp), so a temp caught mid-write is
// never mistaken for an orphan chunk and swept out from under its writer.
//
// Returns an error so callers choose their own policy: the cache-priming paths
// swallow it (correctness comes from S3, the cache is an optimization), the
// warmer reports it since populating the cache IS its job.
func publishChunkFile(localPath string, data []byte) error {
	if CacheAdmit != nil && !CacheAdmit() {
		return ErrCacheWriteRefused
	}
	dir := filepath.Dir(localPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, filepath.Base(localPath)+".tmp.")
	if err != nil {
		return err
	}
	tmp := f.Name()
	// Every failure past this point removes the temp. An orphan is invisible to
	// readers (they look chunks up by sha, never by temp name) and invisible to
	// the GC (see the ".tmp." note above) while still holding a full chunk of
	// disk — a leak nothing on the host would ever account for.
	if _, werr := f.Write(data); werr != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return werr
	}
	if cerr := f.Close(); cerr != nil {
		_ = os.Remove(tmp)
		return cerr
	}
	// os.CreateTemp makes 0600; the cache has always held 0644 files. Match it so
	// swapping the write mechanism doesn't quietly change what a reader can open.
	if merr := os.Chmod(tmp, 0o644); merr != nil {
		_ = os.Remove(tmp)
		return merr
	}
	if rerr := os.Rename(tmp, localPath); rerr != nil {
		_ = os.Remove(tmp)
		return rerr
	}
	return nil
}

// CacheAdmit, when set, is asked before every local chunk-cache write. The
// host agent refuses them while the data disk is inside the reserve it keeps
// for running guests. A refused write changes nothing for the caller's result:
// assembly falls back from the extent clone to writing the bytes it already
// holds, and the next reader fetches the chunk again.
var CacheAdmit func() bool

// ErrCacheWriteRefused is publishChunkFile's answer when CacheAdmit refuses.
var ErrCacheWriteRefused = errors.New("local chunk cache write refused: data disk inside its reserve")

// primeLocalCache writes `data` into /var/platinum/data/cas-chunks/<sha>
// best-effort. Called from the uploader's worker goroutines for chunks
// we either just PUT to S3 or HEAD-confirmed are already there — in
// both cases the local cache should hold the bytes so a future
// cross-host migration BACK to this host doesn't re-pull from S3.
//
// Best-effort: every error path is swallowed. The local cache is a
// performance optimization; correctness comes from S3. The atomic
// write-then-rename lives in publishChunkFile, which is also what keeps
// two concurrent primers of the same sha from publishing each other's
// half-written bytes.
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
	_ = publishChunkFile(dst, data)
}

// EncodedChunkCache is an optional regional cache for immutable CAS transport
// blobs. Values are the exact bytes stored in S3 (legacy raw v1 or zstd-wrapped
// v2), not decoded L1 bytes. Materializer always decodes and SHA-verifies a Get
// before publishing it to L1. Put is best-effort and receives only a blob that
// has already passed that verification.
//
// Implementations should return ErrEncodedChunkCacheMiss for a clean miss.
// They must honor ctx: both methods are placed behind a short deadline because
// this cache may never become a dependency of the authoritative S3 path.
type EncodedChunkCache interface {
	Get(ctx context.Context, sha string) ([]byte, error)
	Put(ctx context.Context, sha string, encoded []byte) error
}

// ProducerEncodedChunkCache is the synchronous producer-side extension. The
// uploader invokes it only after the same SHA is authoritative in S3 and waits
// for the bounded attempt before publishing the manifest. This makes a fresh
// stop snapshot eligible for its first cross-host resume instead of relying on
// a later S3 read to warm L2.
type ProducerEncodedChunkCache interface {
	PutProducer(ctx context.Context, sha string, encoded []byte) error
}

// verifiedEncodedChunkCache is an optional hot-path extension. A cache that
// implements it returns plaintext it has already decoded, bounded, and
// SHA-verified against sha. Materializer still checks the manifest length and
// publishes atomically, but avoids a second zstd decode on every L2 hit.
type verifiedEncodedChunkCache interface {
	GetVerified(ctx context.Context, sha string) (encoded, verifiedPlaintext []byte, err error)
}

// MaterializeOptions tweaks a materialize operation. Kept exactly for API
// compatibility with existing external callers.
type MaterializeOptions struct {
	// Parallelism is the max in-flight S3 GETs. Same trade-off as the
	// uploader: higher fills the pipe faster but each GET holds a minio
	// HTTP connection.
	Parallelism int
}

// MaterializerOptions configures a Materializer. Zero values preserve the
// pre-L2 local-cache -> S3/trash path exactly.
type MaterializerOptions struct {
	// SeedTemplateRoot limits optional restore seeds to the host template tree.
	SeedTemplateRoot string
	// Parallelism is the max number of in-flight chunk fetches. Zero keeps the
	// existing defaultParallelism.
	Parallelism int

	// EncodedChunkCache inserts an optional regional cache between L1 and S3.
	EncodedChunkCache EncodedChunkCache

	// EncodedChunkCacheTimeout bounds each cache Get and best-effort Put. Zero
	// uses defaultEncodedChunkCacheTimeout.
	EncodedChunkCacheTimeout time.Duration
}

// ChunkSource identifies the tier that supplied verified raw chunk bytes.
// It is returned internally instead of the old fromS3 bool so metrics can
// distinguish L2 hits without collapsing S3 and quarantine reads together.
type ChunkSource uint8

const (
	ChunkSourceL1 ChunkSource = iota
	ChunkSourceL2
	ChunkSourceS3
	ChunkSourceTrash
)

// Materializer fetches templates from S3 to local disk. One instance per
// host-agent process. The internal singleflight collapses concurrent
// materialize calls for the same templateID into a single S3 fetch
// sequence — without it a 200-sandbox burst on a fresh host would issue
// 200 redundant GET storms for every chunk.
type Materializer struct {
	mc                       *minio.Client
	bucket                   string
	prefix                   string
	parallel                 int
	encodedChunkCache        EncodedChunkCache
	encodedChunkCacheTimeout time.Duration
	l2FallbackLastLog        atomic.Int64
	l2FallbackSuppressed     atomic.Int64

	// Singleflight: per-templateID in-flight materialize. The second
	// caller blocks on the first's WaitGroup and reads the shared error.
	mu       sync.Mutex
	inflight map[string]*materializeJob

	// Distinct templates and stop snapshots can share most of their chunks. A
	// host-wide per-SHA flight keeps those resumes from multiplying L2/S3 GET,
	// decode, verification, and L1 publication work during a burst.
	chunkMu       sync.Mutex
	chunkInflight map[string]*chunkFetchJob

	compactionMu     sync.Mutex
	compacting       map[string]*compactionJob
	compactionQ      chan *compactionJob
	compactionOnce   sync.Once
	compactFile      compactFileFunc
	fileExtents      func(string) (int, error)
	seedTemplateRoot string

	// statObject is the manifest HEAD, overridable so the freshness
	// decision can be driven without an S3 endpoint. It has to be a seam:
	// minio-go retries 5xx and connection failures INSIDE a single
	// StatObject call, so a fake endpoint cannot express "this HEAD
	// attempt failed and the next one succeeded", which is exactly the
	// transient case manifestHeadTries exists for. nil means production
	// (go straight to minio) — see statManifest.
	statObject func(ctx context.Context, bucket, key string) (minio.ObjectInfo, error)

	// getChunkBlob is the chunk GET, overridable by focused tests. Keeping the
	// bucket in this seam guards the cross-region invariant: chunks must be read
	// from the resolved manifest bucket, not silently from m.bucket.
	getChunkBlob func(ctx context.Context, bucket, key string) ([]byte, error)

	// hedgeDelay / hedgeSlots drive hedged foreground chunk GETs (hedge.go).
	// hedgeDelay 0 or a nil hedgeSlots disables hedging.
	hedgeDelay time.Duration
	hedgeSlots chan struct{}
}

type materializeJob struct {
	wg       sync.WaitGroup
	identity string
	err      error
}

type chunkFetchJob struct {
	done   chan struct{}
	data   []byte
	source ChunkSource
	trace  fetchTrace
	err    error
}

// NewMaterializer wires the fetch side to an S3 client. The returned
// Materializer is safe for concurrent use across many spawn goroutines.
// Parallelism comes from PT_CAS_PARALLELISM (default 64, see manifest.go).
func NewMaterializer(mc *minio.Client, bucket, prefix string) *Materializer {
	return NewMaterializerWithOptions(mc, bucket, prefix, MaterializerOptions{})
}

// NewMaterializerWithOptions adds optional behaviour while keeping
// NewMaterializer and all existing callers unchanged.
func NewMaterializerWithOptions(mc *minio.Client, bucket, prefix string, opts MaterializerOptions) *Materializer {
	parallel := opts.Parallelism
	if parallel <= 0 {
		parallel = defaultParallelism
	}
	cacheTimeout := opts.EncodedChunkCacheTimeout
	if cacheTimeout <= 0 {
		cacheTimeout = defaultEncodedChunkCacheTimeout
	}
	return &Materializer{
		mc:                       mc,
		bucket:                   bucket,
		prefix:                   prefix,
		parallel:                 parallel,
		encodedChunkCache:        opts.EncodedChunkCache,
		encodedChunkCacheTimeout: cacheTimeout,
		inflight:                 make(map[string]*materializeJob),
		chunkInflight:            make(map[string]*chunkFetchJob),
		hedgeDelay:               hedgeDelayFromEnv(),
		hedgeSlots:               make(chan struct{}, hedgeBudgetFromEnv()),
		seedTemplateRoot:         opts.SeedTemplateRoot,
		compacting:               make(map[string]*compactionJob),
		compactionQ:              make(chan *compactionJob, compactionQueueSize),
		compactFile:              compactTemplateFile,
		fileExtents:              templateFileExtents,
	}
}

// statManifest HEADs one object. Falls back to minio when no seam is
// installed, so a Materializer built by NewMaterializer needs no wiring.
func (m *Materializer) statManifest(ctx context.Context, bucket, key string) (minio.ObjectInfo, error) {
	if m.statObject != nil {
		return m.statObject(ctx, bucket, key)
	}
	return m.mc.StatObject(ctx, bucket, key, minio.StatObjectOptions{})
}

// headManifestETag returns the CURRENT ETag of the manifest object, or an
// error if it could not establish one within manifestHeadTries attempts.
//
// The error is the whole point of this function: callers must be able to tell
// "the manifest is definitively unchanged" from "I could not find out". A 200
// with no ETag counts as the latter — it identifies nothing, so it can't be
// compared against a recorded one.
func (m *Materializer) headManifestETag(ctx context.Context, bucket, key string) (string, error) {
	var lastErr error
	for attempt := 0; attempt < pts3.Rounds(lastErr, manifestHeadTries); attempt++ {
		if attempt > 0 {
			if err := retryWait(ctx, lastErr, attempt); err != nil {
				return "", fmt.Errorf("manifest HEAD (key=%s) cancelled during backoff: %w", key, err)
			}
		}
		hctx, hcancel := context.WithTimeout(ctx, 5*time.Second)
		info, err := m.statManifest(hctx, bucket, key)
		hcancel()
		if err != nil {
			lastErr = err
			continue
		}
		if info.ETag == "" {
			lastErr = fmt.Errorf("manifest HEAD (key=%s) returned no ETag", key)
			continue
		}
		return info.ETag, nil
	}
	return "", fmt.Errorf("manifest HEAD (key=%s) after %d attempts: %w", key, pts3.Rounds(lastErr, manifestHeadTries), lastErr)
}

// Materialize ensures the rootfs at rootfsPath exists on local disk by
// fetching the template's manifest + chunks from S3. Idempotent: if the
// file already exists at rootfsPath with the right size, it's a no-op.
// Concurrent calls for the same templateID share one fetch.
//
// On success, rootfsPath is a complete ext4 file ready for the existing
// XFS-reflink-then-startVM path. We deliberately don't change the path
// or its semantics — chunked is a purely additive download mechanism.
// Materialize fetches a template from THIS host's configured bucket. Unchanged
// entry point for every caller whose object lives in the local bucket.
func (m *Materializer) Materialize(ctx context.Context, templateID, manifestS3Key, rootfsPath string, expectedSize int64) error {
	return m.materializeFrom(ctx, "", templateID, manifestS3Key, rootfsPath, expectedSize, "", nil, nil)
}

// MaterializePinned is the immutable-snapshot variant of Materialize. The
// descriptor commits to the canonical manifest body's SHA-256, so a mutable or
// accidentally overwritten object at the right S3 key is rejected before any
// of its chunk pointers are trusted.
func (m *Materializer) MaterializePinned(ctx context.Context, templateID, manifestS3Key, rootfsPath string, expectedSize int64, manifestSHA256 string) error {
	return m.materializeFrom(ctx, "", templateID, manifestS3Key, rootfsPath, expectedSize, manifestSHA256, nil, nil)
}

// MaterializePinnedFrom combines an immutable manifest commitment with an
// explicit source bucket. Stop snapshots can outlive a regional bucket change,
// so resolving them against the target host's current bucket is incorrect.
func (m *Materializer) MaterializePinnedFrom(ctx context.Context, bucket, templateID, manifestS3Key, rootfsPath string, expectedSize int64, manifestSHA256 string) error {
	return m.materializeFrom(ctx, bucket, templateID, manifestS3Key, rootfsPath, expectedSize, manifestSHA256, nil, nil)
}

// MaterializeRequest is the explicit form of a materialize call. Threaded
// through instead of a context value: this package has no context-collector
// seam anywhere else (house style is injected package vars, constructor
// options, and struct fields overridable by tests — see statObject,
// getChunkBlob), and a ctx collector would silently report nothing on the two
// paths that never reach doMaterialize at all (the fresh-ETag return and the
// per-path materialize singleflight below).
type MaterializeRequest struct {
	Bucket, TemplateID, ManifestS3Key, RootfsPath string
	ExpectedSize                                  int64
	ManifestSHA256                                string
	// Stats is an optional out-param. Nil (the zero value) reproduces every
	// existing call's behaviour exactly — this is the rollback story if
	// attribution itself is ever suspected of a regression.
	Stats *MaterializeStats
	// LowerIOPriority, if set, is called at the top of each chunk-WRITE worker
	// and pins that worker to its OS thread, dropping the fetch+pwrite to the
	// idle I/O class (ionice -c 3 for the in-process path — the same guard
	// builds and CAS uploads already carry). Set it ONLY for BACKGROUND
	// materializes (warm, prewarm, rebalance/migrate target-pull): a co-resident
	// guest boot's best-effort reads then always preempt the fetch, so loading a
	// box onto a host stops stomping the boots already running there. Leave it
	// nil for a FOREGROUND user create/resume — that materialize IS what the user
	// is waiting on and must not yield. nil reproduces today's behaviour exactly.
	LowerIOPriority func() (ok bool, unlock func())
}

// MaterializeWith is MaterializePinnedFrom with attribution: identical
// fetch/fallback/publication behaviour, plus an optional stats out-param
// filled in once before returning. Existing callers are unaffected — this is
// additive, not a replacement for the four methods above.
func (m *Materializer) MaterializeWith(ctx context.Context, req MaterializeRequest) error {
	return m.materializeFrom(ctx, req.Bucket, req.TemplateID, req.ManifestS3Key, req.RootfsPath, req.ExpectedSize, req.ManifestSHA256, req.Stats, req.LowerIOPriority)
}

// MaterializeFrom is Materialize against an EXPLICIT bucket.
//
// A manifest key carries no bucket (cas/upload.go emits
// "<prefix>/templates/<id>/manifest.json"), so a reader has always resolved it
// against its own PT_S3_BUCKET. That is correct with one bucket and wrong with
// two: a US host handed an EU-built template would look in the US bucket and
// 404. The control plane now records which bucket the builder actually wrote to
// (templates.manifest_s3_bucket) and ships it in the spawn payload.
//
// An empty bucket means "mine", so every existing caller and every template
// built before the column existed behaves exactly as it does today.
//
// Chunk fetches follow the manifest: chunks for a foreign manifest live in that
// same foreign bucket, which is why the bucket is threaded through rather than
// applied only to the manifest GET.
func (m *Materializer) MaterializeFrom(ctx context.Context, bucket, templateID, manifestS3Key, rootfsPath string, expectedSize int64) error {
	return m.materializeFrom(ctx, bucket, templateID, manifestS3Key, rootfsPath, expectedSize, "", nil, nil)
}

// Fresh reports whether rootfsPath already holds the current bytes behind
// manifestS3Key: the case in which MaterializeFrom returns without moving a
// byte. It changes nothing on disk and does not retry: one stat, one sidecar
// read, one manifest HEAD, then the stat and sidecar read again (sameCachedFile).
//
// It lets a caller skip the host's heavy-op gate for a hot template. That gate's
// two slots are held for seconds at a time by snapshot fetches, and on prod (one
// day to 2026-10-14) 91 creates queued there p50 8.6 s, max 32 s, for a template
// that was already on disk.
//
// False means "ask MaterializeFrom", never "stale". An unanswered HEAD, a
// missing sidecar, a wrong size and a materialize already in flight for this
// path all answer false, and MaterializeFrom then decides exactly as before.
func (m *Materializer) Fresh(ctx context.Context, bucket, manifestS3Key, rootfsPath string, expectedSize int64) bool {
	if bucket == "" {
		bucket = m.bucket
	}
	fi, err := os.Stat(rootfsPath)
	if err != nil || (expectedSize != 0 && fi.Size() != expectedSize) {
		return false
	}
	cached, _ := os.ReadFile(rootfsPath + ".manifest-etag")
	cachedEtag := strings.TrimSpace(string(cached))
	if cachedEtag == "" {
		return false
	}
	m.mu.Lock()
	busy := m.inflight[rootfsPath] != nil
	m.mu.Unlock()
	if busy {
		return false
	}
	hctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	info, err := m.statManifest(hctx, bucket, manifestS3Key)
	cancel()
	if err != nil || info.ETag == "" || info.ETag != cachedEtag {
		return false
	}
	return m.sameCachedFile(rootfsPath, fi, cached)
}

func (m *Materializer) materializeFrom(ctx context.Context, bucket, templateID, manifestS3Key, rootfsPath string, expectedSize int64, expectedManifestSHA string, stats *MaterializeStats, lowerIO func() (ok bool, unlock func())) error {
	// Seed the out-param before any return can happen, including the
	// validation and follower-wait failures below that never reach the
	// later `*stats = ...` assignments. Without this, those paths leave
	// stats at its zero value and emit outcome="" — a label outside the
	// documented set — instead of a valid "failed".
	if stats != nil {
		*stats = MaterializeStats{Outcome: materializeOutcomeFailed}
	}
	if bucket == "" {
		bucket = m.bucket
	}
	if lowerIO == nil {
		// Foreground: a user's create or resume is waiting on these chunks, so a
		// stalled GET may be hedged (hedge.go). Background callers pass lowerIO.
		ctx = withChunkHedging(ctx)
	}
	if expectedManifestSHA != "" {
		if len(expectedManifestSHA) != sha256.Size*2 || strings.ToLower(expectedManifestSHA) != expectedManifestSHA {
			return fmt.Errorf("cas.materialize invalid pinned manifest sha256 %q", expectedManifestSHA)
		}
		if _, err := hex.DecodeString(expectedManifestSHA); err != nil {
			return fmt.Errorf("cas.materialize invalid pinned manifest sha256 %q: %w", expectedManifestSHA, err)
		}
	}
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
	//
	// The ETag comparison FAILS CLOSED: an unresolved HEAD means
	// re-materialize, not "use what's on disk". This path is not only the
	// template path — /resume goes through it twice per sandbox, for
	// vms/<sbxID>/rootfs.manifest and vms/<sbxID>/memory.manifest, and those
	// keys are STABLE across snapshot generations (uploadVMDirToS3 overwrites
	// them on every pause) while the object sizes are identical generation to
	// generation (same ext4 image, same guest RAM size). So on the resume path
	// the ETag is the ONLY thing that distinguishes this snapshot from the
	// previous one, the size gate below discriminates nothing, and trusting a
	// warm local replica because the HEAD errored resumes the guest from the
	// PREVIOUS snapshot: every file and every page of RAM written since the
	// last pause is gone, silently, with the sandbox reporting a clean resume.
	// A failed spawn is loud and recoverable; a silent rollback is neither.
	sidecarPath := rootfsPath + ".manifest-etag"
	manifestSHAPath := rootfsPath + ".manifest-sha256"
	if fi, err := os.Stat(rootfsPath); err == nil {
		if expectedSize == 0 || fi.Size() == expectedSize {
			cached, _ := os.ReadFile(sidecarPath)
			cachedEtag := strings.TrimSpace(string(cached))
			cachedManifestSHA, _ := os.ReadFile(manifestSHAPath)
			pinnedFresh := expectedManifestSHA == "" || strings.TrimSpace(string(cachedManifestSHA)) == expectedManifestSHA
			// HEAD the current manifest object — cheap (~80 ms) round-trip;
			// runs once per spawn placement, not per chunk. Retried
			// (manifestHeadTries) so a single throttle or dropped connection
			// costs one more round-trip instead of a whole re-materialize.
			curEtag, herr := m.headManifestETag(ctx, bucket, manifestS3Key)
			switch {
			case herr == nil && cachedEtag != "" && curEtag == cachedEtag && pinnedFresh && m.sameCachedFile(rootfsPath, fi, cached):
				if stats != nil {
					*stats = MaterializeStats{Outcome: materializeOutcomeFresh}
				}
				return nil
			case herr == nil && cachedEtag != "" && curEtag == cachedEtag && pinnedFresh:
				// The manifest is the same, but the file is not the one stat saw:
				// an eviction or a publication replaced or removed it during the HEAD.
				log.Printf("[cas] template=%s cached rootfs changed during the manifest HEAD — re-materializing", templateID)
			case herr == nil && cachedEtag != "" && curEtag == cachedEtag && !pinnedFresh:
				// Keep the existing bytes until the pinned re-fetch succeeds. They are
				// not trusted for this call, but deleting first would turn a transient
				// S3 outage into avoidable local data loss.
				log.Printf("[cas] template=%s cached manifest sha does not match immutable descriptor — re-materializing", templateID)
			case herr == nil:
				log.Printf("[cas] template=%s manifest changed (etag %q → %q) — re-materializing",
					templateID, cachedEtag, curEtag)
				// Nothing is deleted here. This check runs OUTSIDE the per-path
				// singleflight below, so what it saw can be stale by the time it
				// acts: a concurrent caller may have published a fresh rootfs (and
				// its sidecar) between this caller's stat and its HEAD. Deleting
				// then removed the file the other caller's create was about to
				// boot from — both creates of a just-built template failed with
				// "rootfs missing on this host (not built here)" on the build host
				// itself (giga, dev 2026-10-16). doMaterialize publishes with an
				// atomic rename over the old bytes, so the stale copy never needs
				// removing first; the sidecar is rewritten after the rename.
				if expectedManifestSHA != "" {
					// Descriptor-pinned restores validate the remote manifest before
					// creating their replacement. Preserve the last complete local
					// generation until that proof succeeds.
					log.Printf("[cas] template=%s preserving prior local generation until pinned manifest verifies", templateID)
				}
			default:
				// Freshness unknown. Re-materialize, and do NOT delete the
				// local copy first: if the re-fetch fails too (the same
				// outage that killed the HEAD is the likely cause), the
				// cached bytes are still there for the next attempt, which
				// will re-run this same check rather than use them blind.
				//
				// The re-fetch is nowhere near as expensive as it sounds
				// when the manifest really is unchanged: doMaterialize
				// clones every chunk it already has out of the local CAS
				// cache, so the S3 cost is one manifest GET plus only the
				// chunks this host has genuinely never seen.
				log.Printf("[cas] template=%s manifest freshness unresolved (%v) — re-materializing rather than trusting the local copy at %s",
					templateID, herr, rootfsPath)
			}
		} else {
			// Wrong size — likely an interrupted prior attempt that left a
			// truncated file. Remove and re-materialize.
			log.Printf("[cas] template=%s rootfs at %s has wrong size (%d, want %d) — re-materializing",
				templateID, rootfsPath, fi.Size(), expectedSize)
			// Not deleted here either (see the manifest-changed case): the atomic
			// rename in doMaterialize replaces it, and a concurrent caller may
			// already be publishing the right bytes at this path.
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
	// Publication is serialized by destination path, not only logical id. Two
	// different immutable generations can legitimately race for one sandbox's
	// rootfs.ext4; allowing both temp-file renames concurrently makes the last
	// scheduler wakeup win, which can roll the local copy backwards. Equal
	// identities share the work. Different identities wait, then re-evaluate the
	// local sidecars and publish their own generation in order.
	flightKey := rootfsPath
	identity := bucket + "\x00" + manifestS3Key + "\x00" + expectedManifestSHA + "\x00" + strconv.FormatInt(expectedSize, 10)
	m.mu.Lock()
	if existing := m.inflight[flightKey]; existing != nil {
		m.mu.Unlock()
		done := make(chan struct{})
		go func() { existing.wg.Wait(); close(done) }()
		followerTimeout := followerWaitTimeout()
		t := time.NewTimer(followerTimeout)
		defer t.Stop()
		select {
		case <-done:
			if existing.identity == identity {
				if stats != nil {
					*stats = MaterializeStats{Outcome: materializeOutcomeCoalesced}
				}
				return existing.err
			}
			return m.materializeFrom(ctx, bucket, templateID, manifestS3Key, rootfsPath, expectedSize, expectedManifestSHA, stats, lowerIO)
		case <-ctx.Done():
			return fmt.Errorf("cas.materialize template=%s: follower ctx cancelled while waiting on first caller: %w", templateID, ctx.Err())
		case <-t.C:
			return fmt.Errorf("cas.materialize template=%s: follower wait timed out after %s (first caller still in flight)", templateID, followerTimeout)
		}
	}
	job := &materializeJob{identity: identity}
	job.wg.Add(1)
	m.inflight[flightKey] = job
	m.mu.Unlock()

	defer func() {
		m.mu.Lock()
		delete(m.inflight, flightKey)
		m.mu.Unlock()
		job.wg.Done()
		if job.err == nil && compactsAfterPublish(ctx) {
			m.startTemplateCompaction(templateID, rootfsPath, lowerIO)
		}
	}()

	job.err = m.doMaterialize(ctx, bucket, templateID, manifestS3Key, rootfsPath, expectedManifestSHA, stats, lowerIO)
	return job.err
}

// materializeInflight bounds CHUNK OPERATIONS IN FLIGHT ACROSS THE WHOLE HOST.
// It is hostInflight (upload.go) for the download direction, and it exists for
// the same defect: m.parallel (64) bounds ONE materialize, nothing bounded the
// number of concurrent ones, so the fan-out multiplied. heavyOpsGate admits 2
// heavy CAS ops and each downloadVMDirFromS3 forks the rootfs and memory
// materializes side by side (snapshot_s3.go), so 4 x 64 = 256 chunk workers hit
// one filesystem at once — more, since template.patch materializes off that gate.
//
// AND THOSE SLOTS ARE NOT S3 REQUESTS ANY MORE. defaultParallelism is documented
// as "the in-flight S3 request count", sized so 64 saturates this NIC before the
// endpoint's per-key throttling does. That premise expired when the
// clone-before-read fast path below landed. Measured on prod node-1/2/3 over
// 2026-08-06..13 — 8,264 materializes, 119,265,792 chunk operations:
//
//	local cache hit (FICLONERANGE, no network)  114,619,229   96.10%
//	S3 GET                                        4,646,563    3.90%
//	issued a clone                              119,204,256   99.95%
//
// So this semaphore's slots are overwhelmingly spent on in-kernel XFS extent-map
// work, which a NIC-sized fan-out has no business governing. FICLONE moves no
// data; its cost is metadata, and it does not get cheaper by running 256 of them.
//
// WHAT IT COST, node-1 2026-08-13. The 15 slowest materializes of that week were
// 72-100% local hit — clone work, not downloads. Per-materialize clone rate fell
// from p50 9,908/s alone to 2,390/s with 5+ in flight (p10 6,744/s -> 29/s), and
// one 20,480-chunk materialize that fetched 15 chunks from S3 took 12m48s while
// a backup reflink beside it took 583s.
//
// Sized to the previous single-call default, deliberately and for hostInflight's
// reason: one materialize alone still gets its full 64 and behaves exactly as
// before — 2,452 of the 5,330 local-dominated materializes in that window ran
// with no peer at all, and that path was never the problem. Four now share 64
// instead of demanding 256.
//
// NOT cas-gc, which is where the 2026-08-13 cordon pointed. Its sweep logged
// "scanned 2,150,000 local chunks" beside the wedged clones, but 28 of those 39s
// were the S3 manifest fetch and the disk-touching walk was 11s: the 583s backup
// reflink, the 768s materialize and the 773s restore clone overlapped that walk
// by 4s, 2s and 0s of their lives. Across the week the walk is 0.23-0.48% of
// wall clock per host, and ops that START inside one are not slower (materialize
// p50 2.90s inside vs 2.56s outside, n=30; create clone 1.84s vs 1.97s, n=2).
// Yielding the GC to clones would have bought that and risked a disk leak.
var materializeInflight = make(chan struct{}, defaultParallelism)

// fetchInflight bounds NETWORK chunk fetches in flight across the host (L1 read
// miss → L2 → S3 GET → decode → verify → L1 publish), separately from
// materializeInflight's local clone/pwrite work — see the worker loop in
// doMaterialize for why one shared budget was the remote-resume tail.
// PT_CAS_FETCH_INFLIGHT sizes it (default: defaultParallelism, i.e. the same
// S3 fan-out ceiling as before, now without clones and pwrites competing for
// it); 0 restores the single shared budget. Capped at 256 for the same reason
// PT_CAS_PARALLELISM is: minio-go opens a connection per in-flight request.
var fetchInflight = func() chan struct{} {
	n := defaultParallelism
	if v := os.Getenv("PT_CAS_FETCH_INFLIGHT"); v != "" {
		if k, err := strconv.Atoi(v); err == nil && k >= 0 && k <= 256 {
			n = k
			log.Printf("[cas] fetch in-flight budget = %d (from PT_CAS_FETCH_INFLIGHT; 0 = shared with clones)", n)
		}
	}
	if n == 0 {
		return nil
	}
	return make(chan struct{}, n)
}()

// casMaterializeManifestTries is the per-manifest retry budget on the START
// path. The GC sweep has had one since it was written —
//
//	casGCManifestFetchTries = 8
//	"so a transient S3 blip doesn't needlessly skip a sweep"
//
// — but materialize, the path every sandbox start runs through, had none: a
// single GetObject under one 30s deadline, and a read that outlasted it failed
// the start outright.
//
// WHY minio-go's OWN RETRIES DO NOT COVER THIS. minio-go retries 5xx and
// connection errors internally, but every one of those attempts spends the same
// context. Once that 30s deadline fires there is nothing left to retry with, so
// the failure that reaches the caller is `context deadline exceeded` — the one
// shape minio-go cannot do anything about. The fix is an OUTER attempt with a
// FRESH deadline, which is exactly the shape gc.go already uses.
//
// PROD, 2026-09-25 12:38, host_12592VNS37J85Q1PYZ4SWQCDK1:
//
//	sandbox.start: snap fetch before start: rootfs materialize:
//	cas.materialize manifest read: Get ".../rootfs.manifest":
//	context deadline exceeded
//
// One occurrence, one host, one sandbox — and that start was simply lost. A
// blip that must not skip a sweep must not kill a start either.
//
// Budget is 4, not the sweep's 8: a sweep runs unattended at night, a start has
// a caller waiting on it. Worst case here is 4 attempts plus 3s of backoff.
const casMaterializeManifestTries = 4

// materializeManifestAttemptTimeout bounds ONE attempt, not the sequence. A var
// so the retry test can drive it down; nothing in production writes it.
var materializeManifestAttemptTimeout = 30 * time.Second

// fetchManifest gets the manifest object, retrying transport failures with the
// same backoff shape the GC sweep uses. Each attempt owns its own deadline and
// closes its own object, and the caller's ctx always wins over the budget.
// etag is the ETag of the GET that returned body ("" when it carried none):
// the identity of exactly these bytes, which a later HEAD is not.
func (m *Materializer) fetchManifest(ctx context.Context, bucket, manifestS3Key string) (body []byte, etag string, err error) {
	var lastErr error
	// A GET the bucket refused gets pts3.ServerRounds with ServerWait between
	// them (the patience the client's ten sends used to give each attempt).
	for attempt := 0; attempt < pts3.Rounds(lastErr, casMaterializeManifestTries); attempt++ {
		if ctx.Err() != nil {
			return nil, "", ctx.Err()
		}
		if attempt > 0 {
			// Backoff, but bail immediately if the start is already aborting.
			wait := time.Duration(attempt) * 500 * time.Millisecond
			if pts3.ServerFailure(lastErr) {
				wait = pts3.ServerWait(lastErr, attempt)
			}
			if pts3.SleepCtx(ctx, wait) != nil {
				return nil, "", ctx.Err()
			}
		}
		body, etag, err := m.fetchManifestOnce(ctx, bucket, manifestS3Key)
		if err == nil {
			return body, etag, nil
		}
		lastErr = err
	}
	return nil, "", fmt.Errorf("cas.materialize manifest after %d attempts: %w", pts3.Rounds(lastErr, casMaterializeManifestTries), lastErr)
}

// fetchManifestOnce performs a single get+read under its own fresh deadline.
func (m *Materializer) fetchManifestOnce(ctx context.Context, bucket, manifestS3Key string) ([]byte, string, error) {
	mctx, mcancel := context.WithTimeout(ctx, materializeManifestAttemptTimeout)
	defer mcancel()
	mObj, err := m.mc.GetObject(mctx, bucket, manifestS3Key, minio.GetObjectOptions{})
	if err != nil {
		return nil, "", fmt.Errorf("cas.materialize manifest GET: %w", err)
	}
	defer mObj.Close()
	body, err := io.ReadAll(io.LimitReader(mObj, maxManifestBytes+1))
	if err != nil {
		return nil, "", fmt.Errorf("cas.materialize manifest read: %w", err)
	}
	// The GET's own response headers, already read: no second request.
	etag := ""
	if info, serr := mObj.Stat(); serr == nil {
		etag = info.ETag
	}
	return body, etag, nil
}

// bucket is already resolved by MaterializeFrom (empty => this host's own).
func (m *Materializer) doMaterialize(ctx context.Context, bucket, templateID, manifestS3Key, rootfsPath, expectedManifestSHA string, stats *MaterializeStats, lowerIO func() (ok bool, unlock func())) error {
	tStart := time.Now()

	// Attribution accumulator for this one call. outcome starts pessimistic —
	// every return path up to the final one is a failure — and the snapshot
	// only runs if a caller asked for it (stats != nil is the whole cost).
	// The process-wide tier totals are folded in unconditionally, failures
	// included, so every caller shows up on the heartbeat.
	c := &materializeCounters{}
	labels := chunkclass.From(ctx)
	outcome := materializeOutcomeFailed
	defer func() {
		c.addToTotals(labels)
		if stats != nil {
			*stats = c.snapshot(outcome, time.Since(tStart))
		}
	}()

	// Independent read-only local records can be parsed beside the target GET.
	// No seed bytes are trusted until its fingerprint is checked at cloning.
	var seedRecords func() []loadedSeedRecord
	if labels.Class == chunkclass.SnapRootfs && m.seedTemplateRoot != "" {
		var join func()
		seedRecords, join = startSeedRecordLoad(ctx, m.seedTemplateRoot)
		defer join()
	}

	// 1. Fetch + validate manifest. Transport failures retry with a fresh
	//    deadline; a manifest that ARRIVES and is wrong does not — that stays
	//    fail-closed below.
	body, manifestETag, err := m.fetchManifest(ctx, bucket, manifestS3Key)
	if err != nil {
		return err
	}
	if int64(len(body)) > maxManifestBytes {
		return fmt.Errorf("cas.materialize manifest exceeds %d bytes", maxManifestBytes)
	}
	manifestSum := sha256.Sum256(body)
	manifestSHA := hex.EncodeToString(manifestSum[:])
	if expectedManifestSHA != "" && manifestSHA != expectedManifestSHA {
		return fmt.Errorf("cas.materialize manifest sha256 mismatch (key=%s got=%s want=%s)", manifestS3Key, manifestSHA, expectedManifestSHA)
	}
	manifest, err := DecodeManifest(body)
	if err != nil {
		return fmt.Errorf("cas.materialize manifest decode (%s): %w", manifestS3Key, err)
	}
	c.chunks = int64(manifest.ChunkCount)

	// 2. Pre-flight disk space — refuse to start materialization if we
	// can't fit it. Better to fail-start the sandbox now than leak a
	// partial .tmp file.
	if err := checkDiskSpace(rootfsPath, manifest.TotalSize); err != nil {
		return fmt.Errorf("cas.materialize disk check: %w", err)
	}

	// 3. Open the target as a sparse .tmp file. Truncate to full size up
	// front so concurrent WriteAt calls don't grow the file in arbitrary
	// orders. The file is sparse until we write to it — backing storage
	// only commits on actual writes.
	if err := os.MkdirAll(filepath.Dir(rootfsPath), 0o755); err != nil {
		return fmt.Errorf("cas.materialize mkdir: %w", err)
	}
	// UNIQUE per attempt. A fixed "<rootfs>.tmp" is shared by every materialize
	// of the same PATH, and the singleflight above keys on templateID — which is
	// not the same thing. Prod 2026-08-09 carried four template IDs mapping to
	// one rootfs_path (a base plus its renamed/deprecated descendants), so two
	// IDs materialized concurrently, and whichever ran the stale-tmp cleanup or
	// hit an error path deleted the OTHER attempt's file out from under it. The
	// loser's write, Sync and Close all succeed on the unlinked fd — only the
	// rename fails, with an ENOENT that reads like a vanished directory:
	//
	//   cas.materialize rename: rename …/rootfs.ext4.tmp …/rootfs.ext4:
	//   no such file or directory
	//
	// A per-attempt name means no attempt can ever touch another's file, whether
	// the collision comes from a shared path, a retry, or a second process.
	tmpPath := fmt.Sprintf("%s.tmp.%d.%d", rootfsPath, os.Getpid(), time.Now().UnixNano())
	// Orphan sweep, replacing the old blanket Remove of the fixed name. Bounded
	// by AGE so it can only ever reap a genuinely abandoned file: a live
	// materialize is bounded by the follower timeout (10 min default), so
	// anything older than twice that belongs to a process that is gone.
	sweepStaleTmp(rootfsPath, 2*followerWaitTimeout())
	var out *os.File
	memoryTransferred := false
	if labels.Class == chunkclass.SnapMem {
		out, memoryTransferred = takeMemorySeed(ctx, tmpPath, manifestSHA, manifest.TotalSize)
	}
	if out == nil {
		out, err = os.Create(tmpPath)
	}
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

	var seed *Manifest
	if labels.Class == chunkclass.SnapRootfs {
		if seedRecords != nil {
			seed, err = seedTemplateFromRecords(ctx, out, manifest, seedRecords())
		}
		if err != nil {
			return err
		}
	}

	if memoryTransferred {
		seed = manifest
	}
	if labels.Class == chunkclass.SnapMem && !memoryTransferred {
		ok, seedErr := cloneMemorySeed(ctx, out, manifestSHA, manifest.TotalSize)
		if seedErr != nil {
			return seedErr
		}
		if ok {
			seed = manifest
		} // exact verified bytes, including every zero range
	}

	// 4. Ensure the local chunk dir exists. infra/01-bootstrap.sh creates
	// /var/platinum/data/cas-chunks; if the host predates that change, create
	// it here defensively so we don't fail on first write.
	if err := os.MkdirAll(LocalChunkDir, 0o755); err != nil {
		return fmt.Errorf("cas.materialize chunk dir: %w", err)
	}

	// 5. Parallel chunk fetch. Each worker: try local cache → if miss,
	// pull from S3 + verify sha + write to local cache → pwrite into the
	// .tmp file at the right offset. `parallel` bounds THIS call;
	// materializeInflight bounds the host.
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
	// atomic.Pointer, NOT atomic.Value. atomic.Value.CompareAndSwap PANICS when
	// two calls pass different concrete types — "compare and swap of
	// inconsistently typed value into Value" — and the stores below are not one
	// type: the chunk-error paths store *fmt.wrapError while the ctx.Done() path
	// stores ctx.Err(), which is *errors.errorString. A materialize cancelled
	// while any chunk was already failing therefore panicked, and a panic in a
	// chunk worker is not a failed materialize: it is an unrecovered panic on a
	// goroutine, so it takes the whole host-agent process down and every VM's
	// vsock control channel with it. atomic.Pointer is typed, so its
	// CompareAndSwap cannot panic for any error whatsoever and the invariant
	// stops being something each new store site has to remember.
	var firstErr atomic.Pointer[error]
	// cloned vs copied is how an operator sees whether reflink is actually
	// engaging on this host — a filesystem without reflink reports cloned=0
	// and keeps working, so this is the only signal that the fast path is
	// live. zeroed counts the chunks below that cost nothing at all. These,
	// and the per-tier hit/byte/latency counters further down, all live on
	// `c` (attribution.go) rather than as loose locals, so their meaning is
	// documented once instead of at every increment site.

	// A chunk of pure zeros needs neither a clone nor a write: out was just
	// created and truncated to TotalSize, so every byte of it already reads as
	// zero, out of a hole, on any filesystem. Cloning the cached zero chunk
	// over that hole produces the identical bytes and an EXTENT.
	//
	// That extent is the whole regression. Measured on prod 2026-08-13:
	//
	//   - a 20 GiB CAS-assembled rootfs carries 20,618 extents, one per 1 MiB
	//     chunk, because ChunkSize (1 MiB) == the RAID0 swidth so XFS
	//     stripe-aligns every FICLONERANGE into a different AG and nothing ever
	//     coalesces (0.998 extents per MiB across 2,212 files >= 1 GiB);
	//   - 14,387 of those 20,618 — 69.8%, and 69.8/72.8% on the other rootfs
	//     files sampled — point at ONE physical megabyte, startblock
	//     1006633088, whose contents hash to zeroChunkSHA(ChunkSize);
	//   - every whole-file reflink is O(extents) at ~2.1 ms/extent, so that
	//     rootfs costs 48.3 s to clone, and it is cloned on the create path,
	//     the restore path, the staging path and once an hour by its backup.
	//
	// Skipping them takes that file from 20,618 extents to ~6,231 and its
	// clone from 48.3 s to ~14.6 s at unchanged contention. It also stops ~10
	// million references per host piling onto one AG's refcount btree record,
	// which is the serialization point behind clones of UNRELATED files
	// finishing in the same second after ten minutes each.
	//
	// Byte-identical, and strictly less work: no S3 GET, no ioctl, no page
	// cache. It needs no re-upload — the manifest still names the zero chunk,
	// so an older host-agent keeps cloning it and stays correct.
	zeroFull := zeroChunkSHA(manifest.ChunkSize)
	zeroTail := zeroChunkSHA(manifest.chunkSizeFor(manifest.ChunkCount - 1))

	for i := 0; i < manifest.ChunkCount; i++ {
		if e := firstErr.Load(); e != nil {
			break
		}
		if seed != nil && seed.Chunks[i] == manifest.Chunks[i] {
			continue // exact bytes already supplied by the immutable seed
		}
		wg.Add(1)
		sem <- struct{}{}
		go func(idx int) {
			defer wg.Done()
			defer func() { <-sem }()
			defer func() {
				if recovered := recover(); recovered != nil {
					err := fmt.Errorf("chunk %d worker panic: %v", idx, recovered)
					firstErr.CompareAndSwap(nil, &err)
					log.Printf("[cas] %v\n%s", err, debug.Stack())
					Report(err, "cas-materialize-worker-panic", map[string]string{
						"chunk": strconv.Itoa(idx),
					})
				}
			}()
			// Idle the I/O class for THIS worker's fetch+pwrite when the caller
			// asked for it (a BACKGROUND materialize). Pinned to the worker's OS
			// thread for the duration, exactly as the CAS uploader does, so the
			// idle class actually covers the pwrite below. nil (a foreground user
			// materialize) leaves it at best-effort — that boot must not yield.
			if lowerIO != nil {
				if _, unlock := lowerIO(); unlock != nil {
					defer unlock()
				}
			}
			sha := manifest.Chunks[idx]
			expectedLen := manifest.chunkSizeFor(idx)

			offset := int64(idx) * int64(manifest.ChunkSize)

			// Zeros are already there (see zeroFull above). Compared against
			// the digest for THIS chunk's length so the short tail is judged
			// by its own length and not the full one.
			//
			// BEFORE any host-wide budget: comparing two digests needs no slot.
			// It used to sit below the slot acquire, so every zero chunk took and
			// returned a host-wide slot — 10,075 of a 10,240-chunk snapshot
			// rootfs, 2,303 of a 4,096-chunk memory file — and a resume's real
			// fetches queued behind its own zeros (prod .122, 2026-10-17).
			zeroSHA := zeroFull
			if expectedLen != manifest.ChunkSize {
				zeroSHA = zeroTail
			}
			if sha == zeroSHA {
				c.zeroed.Add(1)
				return
			}

			// Host-wide budgets, held across ONE chunk operation. Per-chunk, not
			// per-materialize: a slot comes back in milliseconds, so a queued
			// worker's wait is bounded by the queue ahead of it and no
			// materialize can ever be parked behind another's whole run.
			//
			// TWO budgets (fetchInflight, below): materializeInflight governs
			// the LOCAL work — the FICLONERANGE it was sized for and the pwrite —
			// and fetchInflight the NETWORK fetch. One shared budget made a remote
			// chunk hold a local slot for its whole GET + decode + verify +
			// publish (100-200 ms on prod against a 25-50 ms GET), so concurrent
			// resumes' fetches and every clone on the host queued for the same 64
			// slots: on prod .122 a 13.5 s remote resume spent 6.45 s of its
			// 6.67 s memory phase with workers waiting for a slot.
			//
			// slot_wait stays ONE sample per chunk that touched a host budget:
			// the sum of its waits, acquired or not (a chunk that fetches waits
			// up to three times: local, fetch, local). slot_occupied_ms is the
			// wall-clock union of every wait, as before.
			var held chan struct{}
			var waited time.Duration
			waitedAny := false
			defer func() {
				if held != nil {
					<-held
				}
				if waitedAny {
					c.slotWait.observe(waited)
				}
			}()
			take := func(sem chan struct{}) bool {
				slotStart := time.Now()
				waitedAny = true
				c.slotOcc.enter(slotStart)
				select {
				case sem <- struct{}{}:
				case <-ctx.Done():
					now := time.Now()
					c.slotOcc.exit(now)
					waited += now.Sub(slotStart)
					e := ctx.Err()
					firstErr.CompareAndSwap(nil, &e)
					return false
				}
				slotAcquired := time.Now()
				c.slotOcc.exit(slotAcquired)
				waited += slotAcquired.Sub(slotStart)
				held = sem
				return true
			}
			drop := func() {
				if held != nil {
					<-held
					held = nil
				}
			}
			if !take(materializeInflight) {
				return
			}

			// Clone BEFORE reading. On a cache hit the bytes are already on
			// this filesystem, so pointing the target's extents at them needs
			// no read at all — and reading first would pull the whole template
			// through memory just to discard it, which is most of the cost this
			// change exists to remove.
			//
			// Trust model is unchanged from fetchChunk's local-hit path: the
			// file was sha-verified when it was written. The length check is
			// implicit — cloning expectedLen from a shorter file fails, and a
			// failure falls through to the read-and-verify path below.
			if cloneChunkInto(out, LocalChunkPath(sha), int64(expectedLen), offset) == nil {
				c.l1Clone.Add(1)
				c.cloned.Add(1)
				noteL1Use(sha)
				return
			}

			if fetchInflight != nil {
				drop()
				if !take(fetchInflight) {
					return
				}
			}
			fetchStart := time.Now()
			c.fetchOcc.enter(fetchStart)
			data, source, trace, err := m.fetchChunkTraced(ctx, bucket, sha, expectedLen, chunkPrefix)
			fetchEnd := time.Now()
			c.fetchOcc.exit(fetchEnd)
			if err != nil {
				e := fmt.Errorf("chunk %d (%s): %w", idx, sha, err)
				firstErr.CompareAndSwap(nil, &e)
				return
			}
			c.consume(source, trace, len(data), fetchEnd.Sub(fetchStart))
			if fetchInflight != nil {
				drop()
				if !take(materializeInflight) {
					return
				}
			}

			// An S3 fetch has just written the chunk to the local cache, so a
			// clone can still succeed here and save the pwrite.
			placeStart := time.Now()
			didClone, err := placeChunk(out, sha, data, offset)
			c.place.observe(time.Since(placeStart))
			if err != nil {
				e := fmt.Errorf("chunk %d pwrite: %w", idx, err)
				firstErr.CompareAndSwap(nil, &e)
				return
			}
			if didClone {
				c.cloned.Add(1)
			} else {
				c.copied.Add(1)
			}
		}(i)
	}
	wg.Wait()
	if e := firstErr.Load(); e != nil {
		return *e
	}

	// 6. Close + atomic rename.
	if err := out.Sync(); err != nil {
		return fmt.Errorf("cas.materialize fsync: %w", err)
	}
	if labels.Class == chunkclass.Template && m.seedTemplateRoot != "" &&
		filepath.Dir(filepath.Dir(rootfsPath)) == filepath.Clean(m.seedTemplateRoot) {
		if info, err := out.Stat(); err == nil {
			rememberTemplateSeed(out, info, rootfsPath, manifest)
		}
	}
	if err := out.Close(); err != nil {
		return fmt.Errorf("cas.materialize close: %w", err)
	}
	// The old generation's identity goes before the new bytes are visible:
	// between the rename and the new sidecars, a reader must find none (a
	// re-verification) rather than the old ones beside new bytes.
	sidecarPath := rootfsPath + ".manifest-etag"
	_ = os.Remove(rootfsPath + ".manifest-sha256")
	_ = os.Remove(sidecarPath)
	if err := os.Rename(tmpPath, rootfsPath); err != nil {
		return fmt.Errorf("cas.materialize rename: %w", err)
	}
	if err := writeIdentitySidecar(rootfsPath+".manifest-sha256", []byte(manifestSHA)); err != nil {
		// Without the sidecar a descriptor-pinned caller cannot take the local
		// fast path safely. The bytes are still complete and usable; the next call
		// will re-verify rather than silently trust them.
		log.Printf("[cas] template=%s could not persist manifest sha sidecar: %v", templateID, err)
	}
	// The deferred os.Remove(tmpPath) above is now a no-op (path moved).
	// We can't unset the defer, but Remove on a non-existent file is
	// harmless (logs nothing, returns ENOENT we ignore).

	// Persist the manifest's S3 ETag so subsequent Materialize calls can
	// detect when the manifest behind manifestS3Key has been replaced
	// (e.g. operator re-chunkifies after a build-script bugfix) and re-
	// materialize instead of using a now-stale cached rootfs.
	//
	// The ETag of the GET that produced these bytes, not a HEAD after the
	// rename: a manifest overwritten while this ran would give the HEAD the
	// NEW ETag, labelling the old bytes fresh for good on unpinned paths.
	if manifestETag != "" {
		if err := writeIdentitySidecar(sidecarPath, []byte(manifestETag)); err != nil {
			log.Printf("[cas] template=%s could not persist manifest ETag sidecar: %v", templateID, err)
		}
	} else {
		// No ETag to record, and the old sidecar is already gone: the fast
		// path reads that file as "these bytes are the manifest with this
		// ETag", and pairing an old ETag with freshly fetched bytes is the
		// one way it could hand back a false "fresh". Costs a re-materialize
		// next time; that is the direction we want to be wrong in.
		log.Printf("[cas] template=%s materialized but its manifest GET carried no ETag — no freshness sidecar at %s",
			templateID, sidecarPath)
	}
	// The rename and both sidecars survive a crash together: without this
	// a power loss could keep the new rootfs entry and lose its sidecars, or
	// the reverse.
	if d, err := os.Open(filepath.Dir(rootfsPath)); err == nil {
		if err := d.Sync(); err != nil {
			log.Printf("[cas] template=%s fsync of %s after publishing: %v", templateID, filepath.Dir(rootfsPath), err)
		}
		_ = d.Close()
	}

	dur := time.Since(tStart)
	// One line per materialize, not one per chunk — a cold rootfs can carry
	// tens of thousands of chunks, and this line is meant to be grepped
	// across a fleet, not scrolled through. Everything after zeroed=... is
	// additive tier attribution: l2_get/s3_get are attempts/hits-or-misses
	// (as applicable)/timeouts/errors, fill is offered/accepted/declined/
	// disabled, and slot_wait_ms/fetch_ms are wall-clock OCCUPIED time
	// (union across concurrent workers), not a sum of per-chunk waits.
	log.Printf("[cas] materialized template=%s chunks=%d local_hit=%d l2_hit=%d s3_hit=%d trash_hit=%d bytes_fetched=%d cloned=%d copied=%d zeroed=%d elapsed=%s path=%s "+
		"l1_clone=%d l1_read=%d coalesced=%d l2_get=%d/%d/%d/%d/%d s3_get=%d/%d fill=%d/%d/%d/%d slot_wait_ms=%d fetch_ms=%d class=%s cause=%s snap_age_h=%d",
		templateID, manifest.ChunkCount, c.localHits(), c.l2Hit.Load(), c.s3Hit.Load(), c.trashHit.Load(),
		c.bytesFetched(), c.cloned.Load(), c.copied.Load(), c.zeroed.Load(), dur, rootfsPath,
		c.l1Clone.Load(), c.l1Read.Load(), c.coalesced.Load(),
		c.l2Attempts.Load(), c.l2Hit.Load(), c.l2Misses.Load(), c.l2Timeouts.Load(), c.l2Errors.Load(),
		c.s3Attempts.Load(), c.s3Errors.Load(),
		c.fillOffered.Load(), c.fillAccepted.Load(), c.fillDeclined.Load(), c.fillDisabled.Load(),
		c.slotOcc.totalMS(), c.fetchOcc.totalMS(),
		logLabel(labels.Class), logLabel(labels.Cause), int64(labels.SnapshotAge/time.Hour))
	outcome = materializeOutcomeMaterialized
	return nil
}

// logLabel keeps a materialize line's label fields one token each, so the
// line stays grep- and awk-able when a caller did not label its fetch.
func logLabel(v string) string {
	if v == "" {
		return "-"
	}
	return v
}

func writeIdentitySidecar(filename string, data []byte) (retErr error) {
	tmp, err := os.CreateTemp(filepath.Dir(filename), "."+filepath.Base(filename)+".tmp-*")
	if err != nil {
		_ = os.Remove(filename)
		return err
	}
	tmpName := tmp.Name()
	defer func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		if retErr != nil {
			// A previous generation's identity must never survive beside new
			// bytes. Missing metadata costs a re-verification; stale metadata can
			// create a false local-cache hit.
			_ = os.Remove(filename)
		}
	}()
	if err := tmp.Chmod(0o644); err != nil {
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		return err
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, filename)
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
	// Generation-scoped VM manifests are nested several levels below vms/;
	// chunks are not. Both the template and VM uploader always write chunks at
	// <global-prefix>/chunks, so anchor on the namespace instead of counting
	// path components from the filename.
	leadingSlash := strings.HasPrefix(path.Clean(manifestKey), "/")
	clean := strings.TrimPrefix(path.Clean(manifestKey), "/")
	for _, namespace := range []string{"templates", "vms"} {
		if strings.HasPrefix(clean, namespace+"/") {
			return ""
		}
		if idx := strings.Index(clean, "/"+namespace+"/"); idx >= 0 {
			prefix := clean[:idx]
			if leadingSlash {
				return "/" + prefix
			}
			return prefix
		}
	}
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

// fetchChunk returns the chunk's raw bytes. It tries L1, then the optional
// encoded regional cache, then S3 with retries. Caches successful remote reads
// to /var/platinum/data/cas-chunks/<2>/<sha> via atomic write-then-rename.
func (m *Materializer) fetchChunk(ctx context.Context, bucket, sha string, expectedLen int, chunkPrefix string) ([]byte, ChunkSource, error) {
	data, source, _, err := m.fetchChunkTraced(ctx, bucket, sha, expectedLen, chunkPrefix)
	return data, source, err
}

// fetchChunkTraced is fetchChunk plus a fetchTrace describing exactly which
// remote requests were made to produce the result — by this call if it led
// the singleflight, or by whichever call did if this one coalesced onto it.
// Fetch/fallback/publication behaviour is byte-identical to fetchChunk; the
// trace is pure observation riding along the existing singleflight.
func (m *Materializer) fetchChunkTraced(ctx context.Context, bucket, sha string, expectedLen int, chunkPrefix string) ([]byte, ChunkSource, fetchTrace, error) {
	flightKey := fmt.Sprintf("%s:%d", sha, expectedLen)
	m.chunkMu.Lock()
	if job, ok := m.chunkInflight[flightKey]; ok {
		m.chunkMu.Unlock()
		select {
		case <-job.done:
			// A leader cancelled by its own caller must not poison an otherwise
			// live follower. Retry under the follower's context after the flight
			// has been removed; all other outcomes are immutable and shareable.
			if ctx.Err() == nil && (errors.Is(job.err, context.Canceled) || errors.Is(job.err, context.DeadlineExceeded)) {
				return m.fetchChunkTraced(ctx, bucket, sha, expectedLen, chunkPrefix)
			}
			// The channel close is the happens-before edge: job.trace was
			// written by the leader before close(job.done), so this read
			// after <-job.done is race-free without its own lock.
			tr := job.trace
			tr.coalesced = true
			return job.data, job.source, tr, job.err
		case <-ctx.Done():
			return nil, ChunkSourceS3, fetchTrace{}, ctx.Err()
		}
	}
	job := &chunkFetchJob{done: make(chan struct{})}
	m.chunkInflight[flightKey] = job
	m.chunkMu.Unlock()

	job.data, job.source, job.trace, job.err = m.fetchChunkLeader(ctx, bucket, sha, expectedLen, chunkPrefix)
	m.chunkMu.Lock()
	delete(m.chunkInflight, flightKey)
	close(job.done)
	m.chunkMu.Unlock()
	return job.data, job.source, job.trace, job.err
}

func (m *Materializer) fetchChunkLeader(ctx context.Context, bucket, sha string, expectedLen int, chunkPrefix string) ([]byte, ChunkSource, fetchTrace, error) {
	var tr fetchTrace
	localPath := LocalChunkPath(sha)

	// Local cache hit. We trust the local file — it was sha-verified the
	// first time it was written. (If the disk corrupts it, the next
	// sandbox boot sees a bad rootfs; that's a separate disk-integrity
	// concern not specific to chunked CAS.)
	if data, err := os.ReadFile(localPath); err == nil {
		if len(data) == expectedLen {
			tr.l1Read = true
			noteL1Use(sha)
			return data, ChunkSourceL1, tr, nil
		}
		// Length mismatch — local cache is corrupt. Fall through to S3
		// and rewrite.
		log.Printf("[cas] local chunk %s has wrong length (%d, want %d) — refetching", sha, len(data), expectedLen)
		_ = os.Remove(localPath)
	}

	// Optional regional L2. Any miss, timeout, transport error, malformed
	// envelope, length mismatch, or hash mismatch fails open to S3. The shared
	// verifier publishes to L1 only after the bytes prove they match `sha`, so a
	// compromised or corrupt cache cannot poison the compute host's local cache.
	if m.encodedChunkCache != nil {
		l2Start := time.Now()
		l2ctx, cancel := context.WithTimeout(ctx, m.encodedChunkCacheTimeout)
		var blob, verifiedPlaintext []byte
		var err error
		if verified, ok := m.encodedChunkCache.(verifiedEncodedChunkCache); ok {
			blob, verifiedPlaintext, err = verified.GetVerified(l2ctx, sha)
		} else {
			blob, err = m.encodedChunkCache.Get(l2ctx, sha)
		}
		cancel()
		tr.l2Wait = time.Since(l2Start)
		if err == nil {
			var data []byte
			var derr error
			if verifiedPlaintext != nil {
				data, derr = m.acceptVerifiedCacheTraced(verifiedPlaintext, expectedLen, localPath, &tr)
			} else {
				data, derr = m.decodeVerifyCacheTraced(blob, sha, expectedLen, localPath, &tr)
			}
			if derr == nil {
				tr.l2 = l2Hit
				noteRefetch(sha, ChunkSourceL2)
				return data, ChunkSourceL2, tr, nil
			} else {
				tr.l2 = l2Error
				m.logEncodedChunkCacheFallback("verification", sha, derr)
			}
		} else {
			tr.l2 = classifyL2Err(err)
			if !errors.Is(err, ErrEncodedChunkCacheMiss) {
				m.logEncodedChunkCacheFallback("unavailable", sha, err)
			}
		}
	}

	// S3 fetch with retry. Prefix comes from the manifest key (not the local
	// host's m.prefix) so cross-prefix deployments still resolve the chunks
	// correctly.
	//
	// Retries BACK OFF. They used to fire back-to-back, which is the wrong
	// response to the failure that actually matters here: object storage
	// answering 503/SlowDown. This path runs at PT_CAS_PARALLELISM (64) wide,
	// so an instant retry re-sends 64 requests to an endpoint that just asked
	// us to slow down, and then gives up — turning a transient throttle into a
	// failed spawn. The uploader has had linear backoff since a scw stall in
	// June (putWithRetry); the read side simply never got it.
	//
	// Jitter matters more than the delay: without it, 64 goroutines that
	// started together stay in lockstep and retry in a single burst, which is
	// the same thundering herd one layer down.
	key := path.Join(chunkPrefix, ChunkKeyPrefix, sha[:2], sha)
	//
	// A GET the bucket refused (a 5xx, SlowDown, a dropped connection) gets
	// ServerRounds with ServerWait between them: the S3 client sends each
	// request at most twice, so the patience its ten sends used to give
	// every attempt comes from here. A stalled or corrupt fetch keeps
	// chunkFetchTries.
	var lastErr error
	for attempt := 0; attempt < pts3.Rounds(lastErr, chunkFetchTries); attempt++ {
		if attempt > 0 {
			if err := retryWait(ctx, lastErr, attempt); err != nil {
				return nil, ChunkSourceS3, tr, fmt.Errorf("chunk fetch (key=%s) cancelled during backoff: %w", key, err)
			}
		}
		attemptStart := time.Now()
		slot := min(attempt, chunkFetchTries-1)
		blob, err := m.s3GetChunkBlobHedged(ctx, bucket, key, chunkGetTimeout(slot), &tr)
		tr.s3Wait[slot] += time.Since(attemptStart)
		tr.s3Attempts++
		if err != nil {
			lastErr = err
			tr.s3Errors++
			continue
		}
		data, derr := m.decodeVerifyCacheTraced(blob, sha, expectedLen, localPath, &tr)
		if derr != nil {
			lastErr = derr
			tr.s3Errors++
			continue
		}
		tr.fill = m.fillEncodedChunkCache(ctx, sha, blob)
		noteRefetch(sha, ChunkSourceS3)
		return data, ChunkSourceS3, tr, nil
	}

	// Quarantine fallback. The control-plane sweep no longer deletes an orphaned
	// chunk outright: it copies it to a sibling chunks-trash/ prefix and drops
	// the original, so that a sweep which misjudges a chunk is recoverable rather
	// than permanent. The judgement CAN be wrong — the live set is computed
	// before the delete phase, and a build or stop-snapshot that dedups onto a
	// chunk mid-sweep publishes a manifest referencing something already on the
	// way out.
	//
	// This used to say the writer self-heals, "its dedup HEAD misses and it
	// re-uploads". That only describes a writer whose HEAD lands AFTER the move.
	// The common ordering is the other one: the writer HEAD-HITS a chunk already
	// classified and about to move, skips its upload, and publishes a manifest
	// owning nothing — and because a HEAD does not move LastModified, the 48 h
	// freshness cutoff protected that re-reference not at all. Prod 2026-08-19:
	// 27,866 of 27,875 quarantined-but-referenced SHAs had no live copy left; the
	// "writer re-uploads" rescue reached 9 of them, 0.03%. This branch is not a
	// belt beside a working brace. For half of prod's templates it IS the brace.
	//
	// Deliberately after the retry loop: this is the rare path, and a chunk that
	// is merely slow to fetch must not be served from quarantine while the live
	// object is fine. Logged loudly because reaching here means the sweep took
	// something that was still referenced, which an operator wants to know.
	//
	// Either way the live copy just failed every fetch (a 404 or not: forgetting
	// costs one HEAD), so this host stops
	// believing it is there: its next upload of this chunk HEADs it (and PUTs or
	// refreshes it) instead of skipping on a knownChunks entry.
	if kid, ok := knownChunkID(m.mc, bucket, key, sha); ok {
		knownChunks.forget(kid)
	}
	trashKey := TrashChunkKey(chunkPrefix, sha)
	data, outcome := m.fetchFromQuarantine(ctx, bucket, trashKey, sha, expectedLen, localPath)
	if outcome == "" {
		log.Printf("[cas] chunk %s served from quarantine (%s) — it was swept while still referenced", sha, trashKey)
		// Put it back. Every precondition for doing so is already proven at
		// this line and nowhere else: the chunk is REFERENCED (a live manifest
		// is being materialized from it right now), and the bytes are VERIFIED
		// (decodeVerifyCache just checked them against sha). The restored
		// object lands with a fresh LastModified, so the sweep's 48 h window
		// covers it from here on.
		//
		// Without this, a chunk that lost its live copy stays dependent on the
		// trash FOREVER — every future spawn takes the same slow path, and the
		// day anything reclaims chunks-trash/ they all become unbootable at
		// once. With it, each residual race is a one-time event, and the
		// existing 27,866-chunk backlog drains lazily as those templates get
		// used.
		restoreFromQuarantine(m.mc, bucket, trashKey, key, sha)
		// Reported, not just logged. Reaching here proves the sweep's live
		// set was wrong about a chunk somebody still needs, and the only
		// reason this was survivable is that this host happens to run a
		// binary that knows to look here. On the fleet that does not, the
		// same event is a failed materialize with no explanation. It is
		// also the one signal that tells an operator a sweep is
		// misclassifying BEFORE the trash is ever reclaimed.
		//
		// KEPT despite the restore above, deliberately. The restore repairs the
		// damage; it does not make the sweep stop misclassifying. This alert's
		// rate is the only measurement of whether the writer-side fix worked,
		// and it must fall to zero on its own rather than be silenced.
		reportQuarantineHit(sha, trashKey)
		tr.trash = true
		noteRefetch(sha, ChunkSourceTrash)
		return data, ChunkSourceTrash, tr, nil
	}
	// The live key's error alone reads "does not exist" whatever happened in
	// the quarantine, so an alert could not tell a chunk that is gone from one
	// whose quarantined copy was merely unreadable for a moment. Say both.
	return nil, ChunkSourceS3, tr, fmt.Errorf("chunk fetch (key=%s) after retry: %w; %s", key, lastErr, outcome)
}

// fetchFromQuarantine reads a chunk's quarantined copy with the same rounds,
// backoff and per-attempt timeouts as the live read above. It returns the
// verified bytes and "", or nil and what the quarantine said, for the final
// error: not there either, found but corrupt, or a read that kept failing.
func (m *Materializer) fetchFromQuarantine(ctx context.Context, bucket, trashKey, sha string, expectedLen int, localPath string) ([]byte, string) {
	var lastErr error
	corrupt := false
	attempts := 0
	for attempt := 0; attempt < pts3.Rounds(lastErr, chunkFetchTries); attempt++ {
		if attempt > 0 {
			if err := retryWait(ctx, lastErr, attempt); err != nil {
				return nil, quarantineOutcome(trashKey, attempts, lastErr, corrupt, err)
			}
		}
		attempts++
		blob, err := m.s3GetChunkBlob(ctx, bucket, trashKey, chunkGetTimeout(min(attempt, chunkFetchTries-1)))
		if err != nil {
			lastErr, corrupt = err, false
			continue
		}
		data, derr := m.decodeVerifyCache(blob, sha, expectedLen, localPath)
		if derr != nil {
			lastErr, corrupt = derr, true
			continue
		}
		return data, ""
	}
	if corrupt {
		log.Printf("[cas] quarantined chunk %s failed verification: %v", sha, lastErr)
		// Worse than a miss: the chunk was found and is not usable, so this
		// materialize fails with the bytes in hand.
		Report(fmt.Errorf("quarantined cas chunk %s failed verification: %w", sha, lastErr),
			"cas-quarantine-corrupt", map[string]string{"sha": sha, "key": trashKey})
	}
	return nil, quarantineOutcome(trashKey, attempts, lastErr, corrupt, nil)
}

// quarantineOutcome is the quarantine half of a failed chunk fetch's error.
func quarantineOutcome(trashKey string, attempts int, lastErr error, corrupt bool, cancelled error) string {
	switch {
	case cancelled != nil:
		return fmt.Sprintf("quarantine (key=%s): cancelled after %d attempt(s): %v (last: %v)", trashKey, attempts, cancelled, lastErr)
	case corrupt:
		return fmt.Sprintf("quarantine (key=%s): found but failed verification after %d attempt(s): %v", trashKey, attempts, lastErr)
	case isNoSuchKey(lastErr):
		return fmt.Sprintf("quarantine (key=%s): not there either (%d attempt(s))", trashKey, attempts)
	default:
		return fmt.Sprintf("quarantine (key=%s): read failed after %d attempt(s): %v", trashKey, attempts, lastErr)
	}
}

// quarantineRestoreTimeout bounds one restore copy. Server-side, 1 MiB, no
// payload crosses this host — generous enough that a throttled endpoint still
// completes, short enough that a wedged one releases the slot.
const quarantineRestoreTimeout = 30 * time.Second

// quarantineRestoreSlots bounds how many restore copies this host has in flight.
//
// The fan-out is the reason: a memory manifest is 40,960 chunks, and a snapshot
// taken across a bad sweep can have every one of them quarantined. Spawning a
// goroutine per hit would answer a storage-side incident by opening forty
// thousand connections to the storage that is already unhappy. Acquisition is
// NON-BLOCKING — when the slots are full the restore is skipped rather than
// queued, because it is pure repair: the caller already has its verified bytes,
// and the next materialize of the same chunk gets another chance. A repair that
// can wait must never be allowed to make the incident worse.
var quarantineRestoreSlots = make(chan struct{}, 8)

// restoreFromQuarantine copies a verified quarantined chunk back into the live
// chunks/ namespace, server-side.
//
// STRICTLY BEST-EFFORT, and asynchronous for that reason: it runs after the
// caller already holds verified bytes, so there is no outcome it can improve for
// this materialize and no failure of it that should be visible to one. A spawn
// must not pay a round-trip, let alone fail, for a repair. The detached context
// is deliberate — the fetch's ctx is cancelled the moment the materialize
// finishes, which is exactly when this work would otherwise be killed.
//
// Idempotent by construction: content-addressed key, identical bytes. Two hosts
// restoring the same chunk concurrently write the same object.
func restoreFromQuarantine(mc *minio.Client, bucket, trashKey, liveKey, sha string) {
	if mc == nil {
		return
	}
	select {
	case quarantineRestoreSlots <- struct{}{}:
	default:
		return
	}
	go func() {
		defer func() { <-quarantineRestoreSlots }()
		ctx, cancel := context.WithTimeout(context.Background(), quarantineRestoreTimeout)
		defer cancel()
		if _, err := mc.CopyObject(ctx,
			minio.CopyDestOptions{Bucket: bucket, Object: liveKey},
			minio.CopySrcOptions{Bucket: bucket, Object: trashKey}); err != nil {
			// Logged, not reported: reportQuarantineHit already raised the alert
			// that matters, and a failed repair is not a second incident.
			log.Printf("[cas] chunk %s could not be restored from quarantine to %s: %v", sha, liveKey, err)
			return
		}
		log.Printf("[cas] chunk %s restored from quarantine to %s — the live copy is back", sha, liveKey)
	}()
}

func (m *Materializer) acceptVerifiedCacheTraced(data []byte, expectedLen int, localPath string, tr *fetchTrace) ([]byte, error) {
	if len(data) != expectedLen {
		return nil, fmt.Errorf("chunk size mismatch (post-decode): got %d, want %d", len(data), expectedLen)
	}
	publishStart := time.Now()
	_ = publishChunkFile(localPath, data)
	if tr != nil {
		tr.publishWait = time.Since(publishStart)
	}
	return data, nil
}

// logEncodedChunkCacheFallback reports at most once per interval per
// Materializer. Normal misses are intentionally not passed here. Cache
// availability is an aggregate metric, not a per-chunk error condition.
func (m *Materializer) logEncodedChunkCacheFallback(kind, sha string, err error) {
	now := time.Now().UnixNano()
	last := m.l2FallbackLastLog.Load()
	if last != 0 && now-last < int64(encodedChunkCacheFallbackLogInterval) {
		m.l2FallbackSuppressed.Add(1)
		return
	}
	if !m.l2FallbackLastLog.CompareAndSwap(last, now) {
		m.l2FallbackSuppressed.Add(1)
		return
	}
	suppressed := m.l2FallbackSuppressed.Swap(0)
	log.Printf("[cas] regional cache %s for chunk %s (%v) — falling back to S3 (suppressed_since_last=%d)",
		kind, sha, err, suppressed)
}

// fillEncodedChunkCache is best-effort. Concrete caches should enqueue Put
// quickly; the deadline is a final guard so a broken implementation can delay
// a miss by at most the configured cache budget, never fail materialization.
//
// The returned fillOutcome is for attribution only — it does not change what
// this function does, only what the caller can report about it. fillNone
// means the fill was never offered (no cache configured); fillDisabled means
// this host was never granted L2 and could not have taken the write; anything
// else that isn't a clean accept is fillDeclined.
func (m *Materializer) fillEncodedChunkCache(ctx context.Context, sha string, blob []byte) fillOutcome {
	if m.encodedChunkCache == nil {
		return fillNone
	}
	putCtx, cancel := context.WithTimeout(ctx, m.encodedChunkCacheTimeout)
	defer cancel()
	putCtx = chunkclass.WithClass(putCtx, chunkclass.ForFill(chunkclass.From(ctx).Class))
	err := m.encodedChunkCache.Put(putCtx, sha, blob)
	if err != nil && !errors.Is(err, context.Canceled) {
		// Reuse the outage limiter: a bounded client can reject thousands of
		// fills during a burst, but that must remain one aggregate operational
		// signal rather than one line per chunk.
		m.logEncodedChunkCacheFallback("fill failed", sha, err)
	}
	if err == nil {
		return fillAccepted
	}
	return classifyFillErr(err)
}

// decodeVerifyCache turns transport bytes into verified chunk data and populates
// the local cache. Split out so the live and quarantine paths cannot drift on
// how strictly they check what they got.
func (m *Materializer) decodeVerifyCache(blob []byte, sha string, expectedLen int, localPath string) ([]byte, error) {
	return m.decodeVerifyCacheTraced(blob, sha, expectedLen, localPath, nil)
}

// decodeVerifyCacheTraced is decodeVerifyCache that also records, on tr when it
// is non-nil, how long the decode+verify and the L1 publish each took.
func (m *Materializer) decodeVerifyCacheTraced(blob []byte, sha string, expectedLen int, localPath string, tr *fetchTrace) ([]byte, error) {
	decodeStart := time.Now()
	// Decode handles both v1 (raw, no envelope) and v2 (zstd-wrapped)
	// formats. The codec auto-detects via 4-byte magic so the reader
	// stays agnostic to whichever producer wrote the object. Manifest
	// is unchanged across codec versions — the SHA is what binds the
	// chunk identity, not its on-disk envelope.
	data, derr := decodeChunk(blob)
	if (derr != nil || len(data) != expectedLen || hexSHA(data) != sha) && len(blob) == expectedLen && hexSHA(blob) == sha {
		// A raw chunk that starts with the v2 magic, stored bare before
		// producers wrapped such chunks, is still those bytes.
		data, derr = blob, nil
	}
	if derr != nil {
		return nil, derr
	}
	// Catch length mismatch AFTER decode: the manifest's expected
	// length is in raw-bytes terms. For v1 this is identical to the
	// transport length; for v2 the transport length is the compressed
	// size and only post-decode comparison is meaningful.
	if len(data) != expectedLen {
		return nil, fmt.Errorf("chunk size mismatch (post-decode): got %d, want %d", len(data), expectedLen)
	}
	// Verify content matches its key. The SHA is over RAW bytes by
	// construction (upload-side hashes before encoding), so this
	// check works identically for v1 and v2 blobs.
	h := sha256.Sum256(data)
	got := hex.EncodeToString(h[:])
	if got != sha {
		return nil, fmt.Errorf("hash mismatch for %s: got %s", sha, got)
	}
	publishStart := time.Now()
	if tr != nil {
		tr.decodeWait = publishStart.Sub(decodeStart)
	}
	// Cache locally. Best-effort — a failed write here just means
	// the next sandbox refetches. We DON'T return an error.
	//
	// Through publishChunkFile because this is the hottest of the three
	// cache-write sites: it runs once per S3 chunk miss, at the full fetch
	// fan-out, which is precisely where two fetchers of one sha collide.
	_ = publishChunkFile(localPath, data)
	if tr != nil {
		tr.publishWait = time.Since(publishStart)
	}
	return data, nil
}

// s3GetChunkBlob fetches the chunk's transport bytes (the v2 envelope
// or the legacy v1 raw payload) — the caller is responsible for decoding
// and SHA-verifying. The length isn't validated here because for v2
// blobs the transport length is the compressed size, which doesn't have
// a tight a priori bound; only the post-decode raw size is meaningful.
func (m *Materializer) s3GetChunkBlob(ctx context.Context, bucket, key string, timeout time.Duration) ([]byte, error) {
	gctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if m.getChunkBlob != nil {
		return m.getChunkBlob(gctx, bucket, key)
	}
	obj, err := m.mc.GetObject(gctx, bucket, key, minio.GetObjectOptions{})
	if err != nil {
		return nil, err
	}
	defer obj.Close()
	return io.ReadAll(obj)
}

// sweepStaleTmp removes abandoned per-attempt temp files next to rootfsPath.
//
// The old code deleted a FIXED "<rootfs>.tmp" unconditionally before writing,
// which is what let one attempt destroy another's in-flight file. Temp names
// are now unique per attempt, so nothing needs clearing to make room — but a
// crashed or killed process still leaves its file behind, and without a sweep
// those accumulate on a disk that has hit ENOSPC before (2026-07-21).
//
// Age-bounded on purpose: a live materialize is bounded by the follower
// timeout, so only files older than `olderThan` can belong to a process that is
// no longer running. Never touches a file young enough to still be in use, so
// it cannot reintroduce the race it exists because of.
//
// Best-effort throughout: a failed sweep must never fail a materialize.
func sweepStaleTmp(rootfsPath string, olderThan time.Duration) {
	dir := filepath.Dir(rootfsPath)
	prefix := filepath.Base(rootfsPath) + ".tmp"
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-olderThan)
	for _, e := range entries {
		if e.IsDir() || !strings.HasPrefix(e.Name(), prefix) {
			continue
		}
		info, err := e.Info()
		if err != nil || info.ModTime().After(cutoff) {
			continue
		}
		_ = os.Remove(filepath.Join(dir, e.Name()))
	}
}

// A HEAD performed outside the publication fence cannot certify a file that
// eviction detached while the request was in flight. A writer registered for
// the path since then is no reason to refuse: eviction never detaches under a
// writer, and a publication replaces the inode, which SameFile sees. No lock:
// an eviction after this look is the caller's to survive with or without one.
func (m *Materializer) sameCachedFile(path string, before os.FileInfo, sidecar []byte) bool {
	after, err := os.Stat(path)
	if err != nil || !os.SameFile(before, after) || before.Size() != after.Size() || !before.ModTime().Equal(after.ModTime()) {
		return false
	}
	current, err := os.ReadFile(path + ".manifest-etag")
	return err == nil && string(current) == string(sidecar)
}
