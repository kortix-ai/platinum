package volimg

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/klauspost/compress/zstd"
	"github.com/minio/minio-go/v7"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
	pts3 "github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
)

// Kind is a content-addressed namespace under P/vol/<org>/.
type Kind string

const (
	KindBlocks Kind = "blocks"
	KindMaps   Kind = "maps"
	KindIdx    Kind = "idx"
)

// ErrNotFound is returned when an object is in none of org, trash, _platform.
// It is an fs.ErrNotExist, so callers that only know the standard library
// can tell a missing object from a failed read.
var ErrNotFound = fmt.Errorf("volimg: object not found: %w", fs.ErrNotExist)

// BlockStore is the storage surface vold and the gateway share. Get, Put and
// Has address image blocks; the Meta calls address map segments and index
// pages; the File calls address the per-commit files (image.json, index.bin)
// by key relative to P/vol/.
//
// Put hashes raw itself. An all-zero block is a hole and is never stored:
// Put returns the zero sha as "" with uploaded=false. Byte slices returned by
// the Get calls may be shared with a cache and must not be modified.
type BlockStore interface {
	Get(ctx context.Context, org, sha string) ([]byte, error)
	Put(ctx context.Context, org string, raw []byte) (sha string, uploaded bool, err error)
	Has(ctx context.Context, org, sha string) (bool, error)

	GetMeta(ctx context.Context, kind Kind, org, sha string) ([]byte, error)
	PutMeta(ctx context.Context, kind Kind, org string, raw []byte) (sha string, uploaded bool, err error)
	// Claim makes an existing block count as referenced now (claim-on-dedup)
	// without the caller holding its bytes, restoring it from trash or
	// _platform into the org namespace when needed.
	Claim(ctx context.Context, org, sha string) error

	GetFile(ctx context.Context, key string) ([]byte, error)
	PutFile(ctx context.Context, key string, body []byte) error
}

// S3Config configures S3Store.
type S3Config struct {
	Client      *minio.Client
	Bucket      string
	Root        string // "P/vol" (no trailing slash)
	Parallelism int    // in-flight requests across the host; default 64
	CacheBytes  int64  // decoded meta cache (maps, idx, files); default 256 MiB
	BlockCache  int64  // decoded block cache; default 256 MiB, 0 keeps the default, <0 disables
	// MetaDiskDir / MetaDiskBytes: file index pages also on this disk,
	// across restarts (metadisk.go). Empty dir or 0 bytes: memory only.
	// MetaDiskAdmit, when set, may refuse a write (the host's disk reserve).
	MetaDiskDir   string
	MetaDiskBytes int64
	MetaDiskAdmit func() bool
}

// S3Store implements BlockStore on S3 with the section 3 uploader rules.
type S3Store struct {
	mc     *minio.Client
	bucket string
	root   string
	sem    *fairSem

	knownMu sync.Mutex
	known   map[knownKey]time.Time

	meta   *lru
	disk   *metaDisk // index pages on disk, or nil
	blocks *lru
	frames *lru // decoded format 2 frames (chunkstore.go)

	puts   atomic.Int64 // PUTs in flight
	hedges atomic.Int64 // hedge requests in flight
	// quietUntil: the monoclock stamp until which no hedge starts, set when the
	// bucket last answered 503 SlowDown (noteThrottle).
	quietUntil atomic.Int64

	fallback atomic.Pointer[MetaFallback]
	blockFB  atomic.Pointer[BlockFallback]

	// chunkedOrgs: org -> when a read without a format last found a recipe.
	chunkedOrgs sync.Map

	// recipeDisk: the on-disk recipe cache (SetRecipeCache), nil when off.
	recipeDisk   atomic.Pointer[recipeDisk]
	recipeMu     sync.Mutex
	recipeFlight map[string]*recipeFlight
	recipeStripe [recipeStripes]sync.Mutex
	// absent: recipes WarmRecipes found missing, and when.
	absentMu sync.Mutex
	absent   map[string]time.Time

	// bundles: recipe bundles, a read accelerator over recipes/ (bundle.go).
	bundles bundleState
}

// BlockFallback reads a block S3 does not have yet: one a fast-acked commit
// holds on its writer and the regional L2 until its PUT lands. The store
// verifies the bytes against sha.
type BlockFallback func(ctx context.Context, org, sha string) ([]byte, error)

// blockWait is how long a block read waits for a fast-acked block to reach
// S3 (or the L2) before it reports the block missing.
const blockWait = 30 * time.Second

// SetBlockFallback installs the fallback for blocks S3 does not have. With
// one installed, a missing block is retried (fallback, then S3) for up to
// blockWait before the read fails.
func (s *S3Store) SetBlockFallback(f BlockFallback) {
	if f == nil {
		s.blockFB.Store(nil)
		return
	}
	s.blockFB.Store(&f)
}

// waitBlock retries a missing block through the fallback and S3.
func (s *S3Store) waitBlock(ctx context.Context, org string, sha SHA) ([]byte, error) {
	f := s.blockFB.Load()
	if f == nil {
		return nil, ErrNotFound
	}
	deadline := time.Now().Add(blockWait)
	for i := 0; ; i++ {
		if b, err := (*f)(ctx, org, sha.String()); err == nil && Sum(b) == sha {
			return b, nil
		}
		if time.Now().After(deadline) {
			return nil, ErrNotFound
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(min(time.Duration(i+1)*250*time.Millisecond, 2*time.Second)):
		}
		raw, err := s.getObject(ctx, KindBlocks, org, sha)
		if err == nil || !errors.Is(err, ErrNotFound) {
			return raw, err
		}
		// A format 2 commit acknowledged before its chunk write: the block
		// lands as a recipe, not as a whole block.
		if raw, err = assembleBlock(ctx, s, org, sha.String()); err == nil {
			return raw, nil
		}
	}
}

// MetaFallback reads a metadata object the control plane still holds: a
// commit acknowledged with its metadata inline whose flush to S3 has not
// landed yet. kind is "image" (image.json), "index" (index.bin), "maps" or
// "idx". The store verifies the bytes against sha.
type MetaFallback func(ctx context.Context, kind, org, sha string) ([]byte, error)

// SetMetaFallback installs the fallback for metadata S3 does not have.
func (s *S3Store) SetMetaFallback(f MetaFallback) {
	if f == nil {
		s.fallback.Store(nil)
		return
	}
	s.fallback.Store(&f)
}

// metaFallback asks the fallback for kind/sha and verifies what it returns.
func (s *S3Store) metaFallback(ctx context.Context, kind, org, sha string) ([]byte, error) {
	f := s.fallback.Load()
	if f == nil {
		return nil, ErrNotFound
	}
	b, err := (*f)(ctx, kind, org, sha)
	if err != nil {
		return nil, err
	}
	if got := Sum(b).String(); got != sha {
		return nil, fmt.Errorf("volimg: %s %s from the control plane hashes to %s", kind, sha, got)
	}
	return b, nil
}

type volumeCtxKey struct{}

// WithVolume names the volume whose metadata reads under ctx are for: the
// control plane serves its metadata fallback only to hosts that mount the
// volume or are its gateway, so the fallback needs the volume.
func WithVolume(ctx context.Context, volumeID string) context.Context {
	if volumeID == "" {
		return ctx
	}
	return context.WithValue(ctx, volumeCtxKey{}, volumeID)
}

// VolumeOf is the volume WithVolume named, or "".
func VolumeOf(ctx context.Context) string {
	v, _ := ctx.Value(volumeCtxKey{}).(string)
	return v
}

type progressCtxKey struct{}

// WithProgress has fn called each time a storage request under ctx gets its
// answer (a PUT, GET, HEAD or copy that S3 completed, a missing key
// included): a long job's watchdog tells a slow job from a stuck one by it.
func WithProgress(ctx context.Context, fn func()) context.Context {
	return context.WithValue(ctx, progressCtxKey{}, fn)
}

// Progressed reports progress to the WithProgress hook under ctx, if any.
func Progressed(ctx context.Context) {
	if fn, ok := ctx.Value(progressCtxKey{}).(func()); ok {
		fn()
	}
}

// GetFileSha reads a commit file (image.json or index.bin, kind "image" or
// "index") whose bytes hash to sha. When S3 has no such object yet, or has
// other bytes under the key (a redaction gave the commit a new image.json
// that is not flushed yet), a store with a metadata fallback asks the control
// plane. With nothing held there it returns what S3 has, and the caller
// reports the mismatch.
func GetFileSha(ctx context.Context, st BlockStore, key, kind, org, sha string) ([]byte, error) {
	b, err := st.GetFile(ctx, key)
	if sha == "" || (err == nil && Sum(b).String() == sha) || (err != nil && !errors.Is(err, ErrNotFound)) {
		return b, err
	}
	fb, ok := st.(interface {
		metaFallback(ctx context.Context, kind, org, sha string) ([]byte, error)
	})
	if !ok {
		return b, err
	}
	raw, ferr := fb.metaFallback(ctx, kind, org, sha)
	if ferr != nil {
		// The flush may have landed after the first read.
		return st.GetFile(ctx, key)
	}
	return raw, nil
}

type knownKey struct {
	org string
	sha SHA
}

// PackTrustedFor is the longest a writer takes a pack for live without
// asking S3: a claim that finds it touched within dedupRefreshAge does not
// touch it again, and the known set then trusts it for knownTTL more. A
// commit that reuses it lands up to its own time bound later, and the sum
// must stay below the sweep's trash window (vold's commitCap check).
const PackTrustedFor = dedupRefreshAge + knownTTL

const (
	dedupRefreshAge = 24 * time.Hour
	knownTTL        = 12 * time.Hour
	knownMax        = 2 << 20
	hedgeAfter      = 250 * time.Millisecond
	hedgePutAfter   = 200 * time.Millisecond
	// A small object (a map segment, an index page, image.json, index.bin,
	// or a block that compresses to a few KiB) PUTs in ~50 ms at p50 from
	// the hosts but has a long tail (p90 ~140 ms, p99 ~270 ms, measured
	// 2026-09-24), and a commit waits for the slowest of its ~10 objects.
	// Those get a first twin after smallHedgeAfter and a second after
	// smallHedgeAgain: on a wave of ten 2 KiB PUTs this took the slowest
	// object from 235 to 171 ms at p50 and from 393 to 284 ms at p99.
	smallObject     = 256 << 10
	smallHedgeAfter = 70 * time.Millisecond
	smallHedgeAgain = 150 * time.Millisecond
	// smallGetHedge is the GET twin delay for maps, index pages and commit
	// files, which are small; a block GET keeps hedgeAfter.
	smallGetHedge = 100 * time.Millisecond
	// metaPutWithoutHead: maps and index pages up to this size skip the
	// dedup HEAD.
	metaPutWithoutHead = 256 << 10
	// hedgePutMaxInFlight: above this many PUTs in flight the host is
	// bandwidth bound and a hedge would compete with the upload it hedges.
	hedgePutMaxInFlight = 16
	getTimeout          = 20 * time.Second
	putTimeout          = 60 * time.Second
	statTimeout         = 5 * time.Second
	// putStallBase and putStallRate bound one PUT request once it holds a
	// slot: putStallBase plus the body at putStallRate. A request past that
	// is stalled, not slow (a 1 MiB block PUTs in ~0.3 s at p99), and is
	// abandoned and sent again. On 2026-09-24 a bucket slowdown held single
	// block PUTs for 15-23 s, inside minio's own retries, with every hedge
	// off (the share was lowered, or more than 16 PUTs were in flight): the
	// commits waited out the stall. The later rounds get putDeadline, so a
	// link that is truly this slow still finishes.
	putStallBase = 2 * time.Second
	putStallRate = 4 << 20 // bytes per second
	// putDeadlineRate is the slowest upload putDeadline still lets finish.
	putDeadlineRate = 1 << 20 // bytes per second
	// putShortRounds are the rounds cut at putStallAfter; the rest are cut
	// at putDeadline.
	putShortRounds = 3
	// putRounds is a PUT's rounds for an error that is neither a stall nor
	// a failure of the bucket (those get pts3.ServerRounds).
	putRounds = 4
)

// putDeadlineBase is the per-request deadline of a PUT's later rounds before
// its body's share (putDeadline). A var for tests.
var putDeadlineBase = 15 * time.Second

// putDeadline is how long one PUT request of n bytes may run in the rounds
// after the short ones: putDeadlineBase plus the body at putDeadlineRate (a
// 1 MiB block 16 s, a 64 MiB index.bin 79 s). Those rounds used to run
// putTimeout (60 s) whatever the size: on 2026-12-03 one map segment PUT hung
// ~70 s before a 500 InternalError, the next round landed a second later,
// and the mount's unsaved age passed its 60 s RPO waiting on it.
func putDeadline(n int) time.Duration {
	return putDeadlineBase + time.Duration(n)*time.Second/putDeadlineRate
}

// putStallAfter is how long one PUT request of n bytes may run.
func putStallAfter(n int) time.Duration {
	return min(putStallBase+time.Duration(n)*time.Second/putStallRate, putTimeout)
}

// errPutStalled is a PUT request cut at putStallAfter.
var errPutStalled = errors.New("volimg: S3 PUT stalled")

// getStallAfter is how long one GET request may have run once it has
// received n bytes: the same budget as a PUT of n bytes, so a response still
// streaming at putStallRate is never cut. A commit building its index on a
// cold host reads base index pages from S3, and one GET held by a bucket
// stall held the commit for the whole getTimeout.
func getStallAfter(n int) time.Duration { return putStallAfter(n) }

// errGetStalled is a GET request cut at getStallAfter.
var errGetStalled = errors.New("volimg: S3 GET stalled")

// NewS3Store builds a store over an existing minio client.
func NewS3Store(cfg S3Config) *S3Store {
	if cfg.Parallelism <= 0 {
		cfg.Parallelism = 64
	}
	if cfg.CacheBytes <= 0 {
		cfg.CacheBytes = 256 << 20
	}
	bc := cfg.BlockCache
	if bc == 0 {
		bc = 256 << 20
	}
	s := &S3Store{
		mc:     cfg.Client,
		bucket: cfg.Bucket,
		root:   cfg.Root,
		sem:    newFairSem(cfg.Parallelism),
		known:  map[knownKey]time.Time{},
		meta:   newLRU(cfg.CacheBytes),
		// A frame is shared by the blocks around it: a cold read of a run of
		// blocks fetches each once.
		frames: newLRU(64 << 20),
		disk:   newMetaDisk(cfg.MetaDiskDir, cfg.MetaDiskBytes, cfg.MetaDiskAdmit),
	}
	if bc > 0 {
		s.blocks = newLRU(bc)
	}
	return s
}

func (s *S3Store) key(rel string) string {
	if s.root == "" {
		return rel
	}
	return s.root + "/" + rel
}

func (s *S3Store) acquire(ctx context.Context) error { return s.sem.acquire(ctx) }
func (s *S3Store) release(ctx context.Context)       { s.sem.release(ctx) }

// startHedge admits one hedge request, or says no. A hedge is optional: it
// never waits for a slot, never runs while the store's share is lowered or
// its slots are short (the host is near its request ceiling, and a twin
// would take a slot a guest read or a commit needs), and at most
// maxHedges(size) run at once. endHedge gives the slot back.
func (s *S3Store) startHedge() bool {
	if monoclock.Now() < s.quietUntil.Load() {
		return false
	}
	if s.hedges.Add(1) > int64(maxHedges(s.sem.size)) {
		s.hedges.Add(-1)
		return false
	}
	if !s.sem.tryAcquireSpare() {
		s.hedges.Add(-1)
		return false
	}
	return true
}

func (s *S3Store) endHedge() {
	s.sem.releaseHedge()
	s.hedges.Add(-1)
}

// noteThrottle stops new hedges for throttleQuiet when the bucket answered
// err itself: a 503 SlowDown or 429 asking for fewer requests, or any other
// 5xx. A hedge is for a request that stalls, not one the bucket refuses; it
// only doubles the rate of the requests being refused.
func (s *S3Store) noteThrottle(err error) {
	var r minio.ErrorResponse
	if err != nil && (pts3.Throttled(err) || errors.As(err, &r) && r.StatusCode >= 500) {
		s.quietUntil.Store(monoclock.Now() + int64(throttleQuiet))
	}
}

// throttleQuiet is how long one 5xx or 429 keeps hedging off store-wide.
const throttleQuiet = 5 * time.Second

// maxHedges bounds the hedge requests in flight across the store: an eighth
// of its request budget, and never fewer than 2.
func maxHedges(size int) int { return max(2, size/8) }

// SetShare caps the requests this store keeps in flight at n (at most its
// Parallelism). The host lowers it while deadline-bound snapshot and archive
// uploads share the bucket's request budget, and restores it after.
func (s *S3Store) SetShare(n int) { s.sem.setLimit(n) }

// Parallelism is the store's full request budget.
func (s *S3Store) Parallelism() int { return s.sem.size }

// Share is the requests the store keeps in flight now: its Parallelism, or
// less while SetShare has lowered it.
func (s *S3Store) Share() int {
	s.sem.mu.Lock()
	defer s.sem.mu.Unlock()
	return s.sem.limit
}

func isNoSuchKey(err error) bool {
	if err == nil {
		return false
	}
	r := minio.ToErrorResponse(err)
	return r.Code == "NoSuchKey" || r.StatusCode == http.StatusNotFound
}

// getOnce fetches one key with a per-request timeout and a single hedge after
// hedgeAfter: a stalled S3 GET (4 to 17 s measured) costs one extra request
// instead of the whole read.
func (s *S3Store) getOnce(ctx context.Context, key string, timeout time.Duration, cut bool) ([]byte, error) {
	return s.getHedged(ctx, key, timeout, maxObject+64, cut)
}

// getHedged is one GET with a hedge. With cut, each request that stops
// making progress past getStallAfter (counted once it holds its slot) is
// abandoned and reports errGetStalled, so the caller resends at once rather
// than wait out timeout; a caller's last attempt passes cut=false.
func (s *S3Store) getHedged(ctx context.Context, key string, timeout time.Duration, limit int64, cut bool) ([]byte, error) {
	return s.getHedgedRange(ctx, key, timeout, limit, cut, 0, -1)
}

// getHedgedRange is getHedged for n bytes at off (n < 0: the whole object).
func (s *S3Store) getHedgedRange(ctx context.Context, key string, timeout time.Duration, limit int64, cut bool, off, n int64) ([]byte, error) {
	hedge := hedgeAfter
	if !strings.Contains(key, "/"+string(KindBlocks)+"/") {
		hedge = smallGetHedge
	}
	type res struct {
		b   []byte
		err error
	}
	ch := make(chan res, 2)
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	fetch := func(hedge bool) {
		held := hedge // startHedge already admitted the hedge
		if !hedge {
			if err := s.acquire(cctx); err != nil {
				ch <- res{nil, err}
				return
			}
			held = true
		}
		release := func() {
			if held {
				if hedge {
					s.endHedge()
				} else {
					s.release(cctx)
				}
				held = false
			}
		}
		defer release()
		rctx, rcancel := context.WithCancel(cctx)
		defer rcancel()
		var stalled atomic.Bool
		var wd *time.Timer
		start := time.Now()
		if cut {
			wd = time.AfterFunc(getStallAfter(0), func() { stalled.Store(true); rcancel() })
			defer wd.Stop()
		}
		read := func() ([]byte, error) {
			var obj io.ReadCloser
			if n >= 0 {
				// A ranged read goes through Core, which sends the Range as
				// given (the Object reader manages offsets of its own).
				opts := minio.GetObjectOptions{}
				lo, hi := off, off+n-1
				if off < 0 {
					lo, hi = 0, -n // the last n bytes (all of a shorter object)
				}
				if err := opts.SetRange(lo, hi); err != nil {
					return nil, err
				}
				body, _, _, err := minio.Core{Client: s.mc}.GetObject(rctx, s.bucket, key, opts)
				if err != nil {
					return nil, err
				}
				obj = body
			} else {
				o, err := s.mc.GetObject(rctx, s.bucket, key, minio.GetObjectOptions{})
				if err != nil {
					return nil, err
				}
				obj = o
			}
			defer obj.Close()
			var out bytes.Buffer
			buf := make([]byte, 256<<10)
			lr := io.LimitReader(obj, limit)
			for {
				n, rerr := lr.Read(buf)
				out.Write(buf[:n])
				if n > 0 && wd != nil {
					// The budget grows with what has arrived: a response
					// still streaming is slow, not stalled.
					wd.Reset(time.Until(start.Add(getStallAfter(out.Len()))))
				}
				if rerr == io.EOF {
					return out.Bytes(), nil
				}
				if rerr != nil {
					return nil, rerr
				}
			}
		}
		var b []byte
		var err error
		for attempt := 0; ; attempt++ {
			b, err = read()
			s.noteThrottle(err)
			// MinIO treats a response-header timeout as a context deadline
			// and does not retry it. On the last, long round, resend only
			// while this round still has time; never reset its deadline.
			// Earlier rounds use their existing stall watchdog instead.
			if cut || attempt >= 4 || !errors.Is(err, context.DeadlineExceeded) || rctx.Err() != nil {
				break
			}
			release() // do not hold a scarce request slot during backoff
			timer := time.NewTimer(50 * time.Millisecond)
			select {
			case <-timer.C:
			case <-rctx.Done():
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				err = rctx.Err()
			}
			if rctx.Err() != nil {
				break
			}
			if hedge {
				if !s.startHedge() {
					break
				}
			} else if aerr := s.acquire(rctx); aerr != nil {
				err = aerr
				break
			}
			held = true
		}
		if err != nil && stalled.Load() && cctx.Err() == nil {
			err = fmt.Errorf("%w after %s: %v", errGetStalled, time.Since(start).Round(time.Millisecond), err)
		}
		ch <- res{b, err}
	}
	go fetch(false)
	timer := time.NewTimer(hedge)
	defer timer.Stop()
	pending := 1
	var lastErr error
	for {
		select {
		case <-timer.C:
			if pending == 1 && s.startHedge() {
				pending++
				go fetch(true)
			}
		case r := <-ch:
			pending--
			if r.err == nil {
				Progressed(ctx)
				return r.b, nil
			}
			if isNoSuchKey(r.err) {
				Progressed(ctx)
				return nil, ErrNotFound
			}
			lastErr = r.err
			if pending == 0 {
				return nil, lastErr
			}
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// getVerified GETs, decodes and checks the sha of one object. Transient errors
// retry twice; a missing object returns ErrNotFound at once.
func (s *S3Store) getVerified(ctx context.Context, key string, want SHA) ([]byte, error) {
	var err error
	for attempt := 0; attempt < pts3.Rounds(err, 3); attempt++ {
		var blob []byte
		// Each round waits longer. One object can stall for minutes at the
		// provider while every other GET is fast (measured on the rig: 117 s
		// for one block, 1.3 s for the same GET minutes later); a fixed
		// 20 s cut turned that stall into EIO in every guest reading it.
		blob, err = s.getOnce(ctx, key, getTimeout<<(2*min(attempt, 2)), attempt < 2)
		if err == nil {
			raw, derr := Decode(blob)
			if derr == nil && Sum(raw) == want {
				return raw, nil
			}
			// A block written before Encode wrapped magic-prefixed bytes
			// is stored bare; it is still those bytes.
			if Sum(blob) == want {
				return blob, nil
			}
			err = fmt.Errorf("volimg: %s failed verification", key)
		}
		if errors.Is(err, ErrNotFound) || ctx.Err() != nil {
			return nil, err
		}
		if errors.Is(err, errGetStalled) {
			continue // the stall already cost the wait; ask again now
		}
		if attempt+1 < pts3.Rounds(err, 3) && sleepCtx(ctx, getRetryWait(err, attempt)) != nil {
			return nil, err
		}
	}
	return nil, err
}

// getRetryWait is the pause before GET round attempt+2. A GET the bucket
// refused (a 5xx, SlowDown, a dropped connection) gets pts3.ServerRounds with
// pts3.ServerWait between them: the client sends each request at most twice,
// so the patience its ten sends gave every round comes from here, and a
// guest read rides out a short outage instead of failing with EIO.
func getRetryWait(err error, attempt int) time.Duration {
	if pts3.ServerFailure(err) {
		return pts3.ServerWait(err, attempt+1)
	}
	return time.Duration(attempt+1) * 200 * time.Millisecond
}

func (s *S3Store) put(ctx context.Context, key string, body []byte) error {
	// A winning hedge can return while a canceled request still reads its
	// body. Encode may have returned the caller's buffer unchanged, and the
	// caller may reuse it as soon as put returns. Own one immutable copy for
	// every retry and hedge; those readers keep it alive until they finish.
	body = bytes.Clone(body)
	var err error
	// The first putShortRounds rounds cut a request at putStallAfter, the
	// rest at putDeadline: no request runs unbounded by its size. A stall
	// or a PUT the bucket refused gets pts3.ServerRounds rounds, anything
	// else putRounds.
	for attempt := 0; ; attempt++ {
		stall := putStallAfter(len(body))
		if attempt >= putShortRounds {
			stall = putDeadline(len(body))
		}
		if err = s.putHedged(ctx, key, body, stall); err == nil || ctx.Err() != nil {
			return err
		}
		if attempt+1 >= putRoundsFor(err) {
			return err
		}
		if sleepCtx(ctx, putRetryWait(err, attempt)) != nil {
			return err
		}
	}
}

// putRoundsFor is how many rounds a PUT that failed with err gets.
func putRoundsFor(err error) int {
	if errors.Is(err, errPutStalled) {
		return pts3.ServerRounds
	}
	return pts3.Rounds(err, putRounds)
}

// putRetryWait is the pause before PUT round attempt+2. A stalled request
// already cost its wait, so the next round goes after a short jittered pause
// rather than at once in step with every other stalled PUT. A PUT the bucket
// refused (a 5xx, SlowDown, a dropped connection) waits pts3.ServerWait: the
// client sends each request at most twice, so the patience its ten sends
// gave every round comes from here, longest while the bucket is throttling.
func putRetryWait(err error, attempt int) time.Duration {
	switch {
	case errors.Is(err, errPutStalled):
		return pts3.Backoff(attempt + 1) // 125-250 ms, 250-500 ms, 0.5-1 s
	case pts3.ServerFailure(err):
		return pts3.ServerWait(err, attempt+1)
	}
	return time.Duration(attempt+1) * 500 * time.Millisecond
}

// sleepCtx waits d, or until ctx ends.
func sleepCtx(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// putHedged is one PUT with hedges: a commit waits on its slowest object,
// and one S3 PUT in a few stalls for 0.5 to several seconds. A PUT still
// running after the hedge delay gets a twin, and the first to finish wins;
// all write the same bytes to the same key. A large body gets one twin after
// hedgePutAfter and only while few PUTs are in flight (a bulk upload is
// bandwidth bound, and twins would only slow it); a small one gets up to two,
// sooner, since its twins cost requests, not bandwidth. Every twin is also
// under startHedge: bounded store-wide, and skipped outright while the host
// is near its request ceiling, where it would cost the requests it hedges.
// Each request is cut after stall, counted from when it holds its slot (a
// wait in the queue is not a stall), and reports errPutStalled.
func (s *S3Store) putHedged(ctx context.Context, key string, body []byte, stall time.Duration) error {
	// The round's own bound (its wait for a slot included) never cuts a
	// request inside its stall budget.
	cctx, cancel := context.WithTimeout(ctx, max(putTimeout, stall))
	defer cancel()
	ch := make(chan error, 3)
	one := func(hedge bool) {
		if !hedge {
			t0 := time.Now()
			err := s.acquire(cctx)
			noteSlotWait(ctx, time.Since(t0))
			if err != nil {
				ch <- err
				return
			}
		}
		s.puts.Add(1)
		rctx, rcancel := context.WithTimeout(cctx, stall)
		_, err := s.mc.PutObject(rctx, s.bucket, key, bytes.NewReader(body), int64(len(body)),
			minio.PutObjectOptions{ContentType: "application/octet-stream", DisableMultipart: true})
		s.noteThrottle(err)
		if err != nil && cctx.Err() == nil && errors.Is(rctx.Err(), context.DeadlineExceeded) {
			err = fmt.Errorf("%w after %s: %v", errPutStalled, stall, err)
		}
		rcancel()
		s.puts.Add(-1)
		if hedge {
			s.endHedge()
		} else {
			s.release(cctx)
		}
		ch <- err
	}
	go one(false)
	hedges := []time.Duration{hedgePutAfter}
	maxInFlight := int64(hedgePutMaxInFlight)
	if len(body) <= smallObject {
		hedges = []time.Duration{smallHedgeAfter, smallHedgeAgain}
		maxInFlight = 4 * hedgePutMaxInFlight
	}
	// Rechecked every tick rather than once: in a bulk upload the stragglers
	// are hedged as soon as the rest have finished and the host is no longer
	// bandwidth bound.
	tick := time.NewTicker(hedges[0] / 2)
	defer tick.Stop()
	start := time.Now()
	pending, next := 1, 0
	var lastErr error
	for {
		select {
		case <-tick.C:
			if next < len(hedges) && time.Since(start) >= hedges[next] && s.puts.Load() <= maxInFlight && s.startHedge() {
				next++
				pending++
				go one(true)
			}
		case err := <-ch:
			pending--
			if err == nil {
				Progressed(ctx)
				return nil
			}
			lastErr = err
			if pending == 0 {
				return lastErr
			}
		}
	}
}

// stat HEADs one key. A HEAD that stalls gets a twin after hedgeAfter, and
// a failed or timed-out round is tried twice more: a HEAD can stall for
// seconds, and one stall used to fail a whole upload.
func (s *S3Store) stat(ctx context.Context, key string) (minio.ObjectInfo, bool, error) {
	// A HEAD the bucket refused gets pts3.ServerRounds, waited like a GET:
	// every block of a commit is HEADed, and a short outage must not fail it.
	var lastErr error
	for attempt := 0; attempt < pts3.Rounds(lastErr, 3); attempt++ {
		oi, ok, err := s.statHedged(ctx, key)
		if err == nil || ctx.Err() != nil {
			return oi, ok, err
		}
		lastErr = err
		if attempt+1 < pts3.Rounds(err, 3) && sleepCtx(ctx, getRetryWait(err, attempt)) != nil {
			return minio.ObjectInfo{}, false, err
		}
	}
	return minio.ObjectInfo{}, false, lastErr
}

func (s *S3Store) statHedged(ctx context.Context, key string) (minio.ObjectInfo, bool, error) {
	type res struct {
		oi  minio.ObjectInfo
		ok  bool
		err error
	}
	cctx, cancel := context.WithTimeout(ctx, statTimeout)
	defer cancel()
	ch := make(chan res, 2)
	one := func(hedge bool) {
		if hedge {
			defer s.endHedge()
		} else {
			if err := s.acquire(cctx); err != nil {
				ch <- res{err: err}
				return
			}
			defer s.release(cctx)
		}
		oi, err := s.mc.StatObject(cctx, s.bucket, key, minio.StatObjectOptions{})
		s.noteThrottle(err)
		switch {
		case err == nil:
			ch <- res{oi: oi, ok: true}
		case isNoSuchKey(err):
			ch <- res{}
		default:
			ch <- res{err: err}
		}
	}
	go one(false)
	timer := time.NewTimer(hedgeAfter)
	defer timer.Stop()
	pending := 1
	var lastErr error
	for {
		select {
		case <-timer.C:
			if pending == 1 && s.startHedge() {
				pending++
				go one(true)
			}
		case r := <-ch:
			pending--
			if r.err == nil {
				Progressed(ctx)
				return r.oi, r.ok, nil
			}
			lastErr = r.err
			if pending == 0 {
				return minio.ObjectInfo{}, false, lastErr
			}
		}
	}
}

// refresh bumps LastModified with a metadata-replacing self-copy, the same
// claim-on-dedup rule template CAS uses.
func (s *S3Store) refresh(ctx context.Context, key string) error {
	return pts3.Retry(ctx, 3, func(ctx context.Context) error { return s.refreshOnce(ctx, key) })
}

func (s *S3Store) refreshOnce(ctx context.Context, key string) error {
	if err := s.acquire(ctx); err != nil {
		return err
	}
	defer s.release(ctx)
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	_, err := s.mc.CopyObject(cctx,
		minio.CopyDestOptions{Bucket: s.bucket, Object: key, ReplaceMetadata: true,
			UserMetadata: map[string]string{"Content-Type": "application/octet-stream"}},
		minio.CopySrcOptions{Bucket: s.bucket, Object: key})
	if err == nil {
		Progressed(ctx)
	}
	return err
}

func (s *S3Store) copyObj(ctx context.Context, from, to string) error {
	return pts3.Retry(ctx, 3, func(ctx context.Context) error { return s.copyOnce(ctx, from, to) })
}

func (s *S3Store) copyOnce(ctx context.Context, from, to string) error {
	if err := s.acquire(ctx); err != nil {
		return err
	}
	defer s.release(ctx)
	cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	_, err := s.mc.CopyObject(cctx, minio.CopyDestOptions{Bucket: s.bucket, Object: to},
		minio.CopySrcOptions{Bucket: s.bucket, Object: from})
	if err == nil {
		Progressed(ctx)
	}
	return err
}

func (s *S3Store) isKnown(org string, sha SHA) bool {
	s.knownMu.Lock()
	defer s.knownMu.Unlock()
	t, ok := s.known[knownKey{org, sha}]
	return ok && time.Since(t) < knownTTL
}

func (s *S3Store) markKnown(org string, sha SHA) {
	s.knownMu.Lock()
	defer s.knownMu.Unlock()
	if len(s.known) >= knownMax {
		s.known = map[knownKey]time.Time{}
	}
	s.known[knownKey{org, sha}] = time.Now()
}

// putObject is the one uploader (volimg.PutBlock in the contract): the host
// hashed raw itself; HEAD the org key; PUT on a miss; refresh LastModified on
// a hit older than 24 h; skip the HEAD for shas verified within 12 h.
func (s *S3Store) putObject(ctx context.Context, kind Kind, org string, raw []byte) (SHA, bool, error) {
	sha := Sum(raw)
	if s.isKnown(org, sha) {
		return sha, false, nil
	}
	key := s.key(ObjectKey(org, kind, sha.String()))
	if kind != KindBlocks && len(raw) <= metaPutWithoutHead {
		// A small map segment or index page costs less to PUT again than a
		// HEAD round trip saves, and a PUT is itself a claim: it sets
		// LastModified to now.
		if err := s.put(ctx, key, Encode(raw)); err != nil {
			return sha, false, err
		}
		s.markKnown(org, sha)
		return sha, true, nil
	}
	oi, ok, err := s.stat(ctx, key)
	if err != nil {
		return sha, false, err
	}
	if ok {
		if time.Since(oi.LastModified) <= dedupRefreshAge {
			s.markKnown(org, sha)
			return sha, false, nil
		}
		if s.refresh(ctx, key) == nil {
			s.markKnown(org, sha)
			return sha, false, nil
		}
		// Swept between the HEAD and the copy, or the copy failed (a
		// self-copy has one 10 s try, and one that hangs on a single key
		// failed every seed build that held the block): we hold the bytes,
		// and a PUT is a claim too, so fall through and PUT.
	}
	if err := s.put(ctx, key, Encode(raw)); err != nil {
		return sha, false, err
	}
	s.markKnown(org, sha)
	return sha, true, nil
}

func (s *S3Store) Put(ctx context.Context, org string, raw []byte) (string, bool, error) {
	if IsZero(raw) {
		return "", false, nil
	}
	sha, up, err := s.putObject(ctx, KindBlocks, org, raw)
	if err != nil {
		return "", false, err
	}
	if s.blocks != nil && len(raw) == BlockSize {
		s.blocks.put(knownKey{org, sha}, raw)
	}
	return sha.String(), up, nil
}

// PutFresh stores a block that is most likely new, such as a block a guest
// just wrote: it skips the dedup HEAD unless the sha is already known, and
// PUTs. A PUT over an existing object is a claim too (LastModified moves to
// now), so the uploader rules hold; the cost of a wrong guess is one
// redundant upload, and the saving is a HEAD per block, which on a
// request-rate-capped bucket halves the requests of a large commit.
func (s *S3Store) PutFresh(ctx context.Context, org string, raw []byte) (string, bool, error) {
	if IsZero(raw) {
		return "", false, nil
	}
	sha := Sum(raw)
	if s.isKnown(org, sha) {
		return sha.String(), false, nil
	}
	if err := s.put(ctx, s.key(ObjectKey(org, KindBlocks, sha.String())), Encode(raw)); err != nil {
		return "", false, err
	}
	s.markKnown(org, sha)
	if s.blocks != nil && len(raw) == BlockSize {
		s.blocks.put(knownKey{org, sha}, raw)
	}
	return sha.String(), true, nil
}

func (s *S3Store) PutMeta(ctx context.Context, kind Kind, org string, raw []byte) (string, bool, error) {
	sha, up, err := s.putObject(ctx, kind, org, raw)
	if err != nil {
		return "", false, err
	}
	s.meta.put(knownKey{org + "/" + string(kind), sha}, raw)
	if kind == KindIdx && s.disk != nil {
		// A commit's own pages are the next commit's base.
		s.disk.put(kind, org, sha, raw)
	}
	return sha.String(), up, nil
}

// getObject reads org, then trash (resurrecting the object into org), then
// _platform. A read for _platform itself (the gateway's seeds and empty
// images) then tries _platform's trash; an org's read does that only once
// every other place missed (Get, GetMeta), so its usual miss paths (a
// fast-acked block not landed yet, metadata the control plane still holds)
// cost nothing more.
func (s *S3Store) getObject(ctx context.Context, kind Kind, org string, sha SHA) ([]byte, error) {
	hexSha := sha.String()
	raw, err := s.getVerified(ctx, s.key(ObjectKey(org, kind, hexSha)), sha)
	if err == nil || !errors.Is(err, ErrNotFound) {
		return raw, err
	}
	if org != PlatformOrg {
		raw, err = s.getVerified(ctx, s.key(TrashKey(org, kind, hexSha)), sha)
		if err == nil {
			// Resurrect so the next sweep sees a live, fresh object.
			if cerr := s.copyObj(ctx, s.key(TrashKey(org, kind, hexSha)), s.key(ObjectKey(org, kind, hexSha))); cerr != nil {
				_ = s.put(ctx, s.key(ObjectKey(org, kind, hexSha)), Encode(raw))
			}
			return raw, nil
		}
		if !errors.Is(err, ErrNotFound) {
			return nil, err
		}
		return s.getVerified(ctx, s.key(ObjectKey(PlatformOrg, kind, hexSha)), sha)
	}
	return s.getPlatformTrash(ctx, kind, sha)
}

// getPlatformTrash reads a seed's or an empty image's object the control
// plane's _platform sweep quarantined (apps/api/src/vol/platformSweep.ts),
// and copies it back so the next sweep sees a live, fresh object. The sweep
// quarantines only what no retained commit names; this is the same safety
// net the org trash has, for a read of anything else.
func (s *S3Store) getPlatformTrash(ctx context.Context, kind Kind, sha SHA) ([]byte, error) {
	hexSha := sha.String()
	tk := s.key(TrashKey(PlatformOrg, kind, hexSha))
	raw, err := s.getVerified(ctx, tk, sha)
	if err != nil {
		return nil, err
	}
	if cerr := s.copyObj(ctx, tk, s.key(ObjectKey(PlatformOrg, kind, hexSha))); cerr != nil {
		_ = s.put(ctx, s.key(ObjectKey(PlatformOrg, kind, hexSha)), Encode(raw))
	}
	return raw, nil
}

func (s *S3Store) Get(ctx context.Context, org, shaHex string) ([]byte, error) {
	sha, err := ParseSHA(shaHex)
	if err != nil {
		return nil, err
	}
	if s.blocks != nil {
		if b, ok := s.blocks.get(knownKey{org, sha}); ok {
			return b, nil
		}
	}
	// A format 2 block is a recipe (chunkstore.go). A format 2 volume looks
	// there first; anything else only when no format 1 copy exists, so a
	// reader of either format reads both.
	var raw []byte
	err = ErrNotFound
	first := s.recipeFirst(ctx, org)
	// A chunked root disk (WithSeed): a block with no recipe in the org is
	// almost always its template seed's, stored whole under _platform. It is
	// looked up there next, before the trash and the org's whole blocks,
	// which then come in the usual order.
	seed := first && seedFirst(ctx)
	if first {
		rctx := ctx
		if seed {
			rctx = context.WithValue(ctx, orgRecipeOnlyKey{}, true)
		}
		raw, err = assembleBlock(rctx, s, org, shaHex)
	}
	if seed && errors.Is(err, ErrNotFound) {
		if raw, err = s.getVerified(ctx, s.key(ObjectKey(PlatformOrg, KindBlocks, shaHex)), sha); errors.Is(err, ErrNotFound) {
			raw, err = assembleBlock(ctx, s, org, shaHex)
		}
	}
	if errors.Is(err, ErrNotFound) {
		raw, err = s.getObject(ctx, KindBlocks, org, sha)
		if errors.Is(err, ErrNotFound) && !first {
			if raw, err = assembleBlock(ctx, s, org, shaHex); err == nil {
				s.noteChunked(ctx, org)
			}
		}
	}
	if errors.Is(err, ErrNotFound) && org != PlatformOrg {
		// One read before the fast-ack wait: a seed's block the _platform
		// sweep quarantined is in _platform's trash, not pending anywhere.
		raw, err = s.getPlatformTrash(ctx, KindBlocks, sha)
	}
	if errors.Is(err, ErrNotFound) {
		raw, err = s.waitBlock(ctx, org, sha)
	}
	if err != nil {
		return nil, err
	}
	if s.blocks != nil {
		s.blocks.put(knownKey{org, sha}, raw)
	}
	return raw, nil
}

func (s *S3Store) GetMeta(ctx context.Context, kind Kind, org, shaHex string) ([]byte, error) {
	sha, err := ParseSHA(shaHex)
	if err != nil {
		return nil, err
	}
	ck := knownKey{org + "/" + string(kind), sha}
	if b, ok := s.meta.get(ck); ok {
		return b, nil
	}
	onDisk := kind == KindIdx && s.disk != nil
	if onDisk {
		if b, ok := s.disk.get(kind, org, sha); ok {
			s.meta.put(ck, b)
			return b, nil
		}
	}
	raw, err := s.getObject(ctx, kind, org, sha)
	if errors.Is(err, ErrNotFound) && s.fallback.Load() != nil {
		if fb, ferr := s.metaFallback(ctx, string(kind), org, shaHex); ferr == nil {
			raw, err = fb, nil
		} else {
			// The control plane dropped its copy once the flush landed,
			// which was after the first read: S3 has it now.
			raw, err = s.getObject(ctx, kind, org, sha)
		}
	}
	if errors.Is(err, ErrNotFound) && org != PlatformOrg {
		// Last: a seed's or an empty image's segment or page the _platform
		// sweep quarantined.
		raw, err = s.getPlatformTrash(ctx, kind, sha)
	}
	if err != nil {
		return nil, err
	}
	s.meta.put(ck, raw)
	if onDisk {
		s.disk.put(kind, org, sha, raw)
	}
	return raw, nil
}

func (s *S3Store) Has(ctx context.Context, org, shaHex string) (bool, error) {
	sha, err := ParseSHA(shaHex)
	if err != nil {
		return false, err
	}
	if s.isKnown(org, sha) {
		return true, nil
	}
	oi, ok, err := s.stat(ctx, s.key(ObjectKey(org, KindBlocks, shaHex)))
	// A HEAD only reads. The known set means "referenced recently enough
	// that the sweep cannot take it", which an old object is not: marking
	// it would make a later Claim skip the refresh that protects it.
	if ok && time.Since(oi.LastModified) <= dedupRefreshAge {
		s.markKnown(org, sha)
	}
	return ok, err
}

// BlockLen reports the raw length of the org's block sha (ok=false when the
// org namespace lacks it), in one request: a ranged GET of the object's first
// bytes, whose Content-Range carries the stored size and whose envelope
// header carries the raw size of a compressed block. The upload plan uses it
// so a dedup hit is a block of the length the plan says, not merely one that
// hashes to the name the client gave.
func (s *S3Store) BlockLen(ctx context.Context, org, shaHex string) (int64, bool, error) {
	sha, err := ParseSHA(shaHex)
	if err != nil {
		return 0, false, err
	}
	key := s.key(ObjectKey(org, KindBlocks, shaHex))
	var lastErr error
	for attempt := 0; attempt < pts3.Rounds(lastErr, 3); attempt++ {
		head, total, mod, ok, err := s.headBytes(ctx, key, 32)
		if err == nil {
			if !ok {
				return 0, false, nil
			}
			if time.Since(mod) <= dedupRefreshAge {
				s.markKnown(org, sha)
			}
			n, err := rawLen(head, total)
			if err != nil {
				// An envelope without a size: read it whole.
				raw, gerr := s.getObject(ctx, KindBlocks, org, sha)
				if gerr != nil {
					return 0, false, gerr
				}
				return int64(len(raw)), true, nil
			}
			return n, true, nil
		}
		if ctx.Err() != nil {
			return 0, false, err
		}
		lastErr = err
		if attempt+1 < pts3.Rounds(err, 3) && sleepCtx(ctx, getRetryWait(err, attempt)) != nil {
			return 0, false, err
		}
	}
	return 0, false, lastErr
}

// rawLen is the raw size of a stored object from its first bytes and its
// stored size.
func rawLen(head []byte, total int64) (int64, error) {
	if len(head) < 4 || !bytes.Equal(head[:4], envelope[:]) {
		return total, nil
	}
	var h zstd.Header
	if err := h.Decode(head[4:]); err != nil || !h.HasFCS {
		return 0, fmt.Errorf("volimg: envelope without a content size")
	}
	return int64(h.FrameContentSize), nil
}

// headBytes GETs the first n bytes of key and the object's total size.
func (s *S3Store) headBytes(ctx context.Context, key string, n int64) ([]byte, int64, time.Time, bool, error) {
	if err := s.acquire(ctx); err != nil {
		return nil, 0, time.Time{}, false, err
	}
	defer s.release(ctx)
	cctx, cancel := context.WithTimeout(ctx, statTimeout)
	defer cancel()
	opts := minio.GetObjectOptions{}
	if err := opts.SetRange(0, n-1); err != nil {
		return nil, 0, time.Time{}, false, err
	}
	body, oi, hdr, err := minio.Core{Client: s.mc}.GetObject(cctx, s.bucket, key, opts)
	s.noteThrottle(err)
	if err != nil {
		if isNoSuchKey(err) {
			return nil, 0, time.Time{}, false, nil
		}
		if minio.ToErrorResponse(err).Code == "InvalidRange" {
			return nil, 0, time.Time{}, true, nil // an empty object
		}
		return nil, 0, time.Time{}, false, err
	}
	defer body.Close()
	b, err := io.ReadAll(io.LimitReader(body, n))
	if err != nil {
		return nil, 0, time.Time{}, false, err
	}
	total := int64(len(b))
	if cr := hdr.Get("Content-Range"); cr != "" {
		if i := strings.LastIndexByte(cr, '/'); i >= 0 {
			if v, perr := strconv.ParseInt(cr[i+1:], 10, 64); perr == nil {
				total = v
			}
		}
	} else if oi.Size > total {
		total = oi.Size
	}
	Progressed(ctx)
	return b, total, oi.LastModified, true, nil
}

func (s *S3Store) Claim(ctx context.Context, org, shaHex string) error {
	sha, err := ParseSHA(shaHex)
	if err != nil {
		return err
	}
	if s.isKnown(org, sha) {
		return nil
	}
	key := s.key(ObjectKey(org, KindBlocks, shaHex))
	oi, ok, err := s.stat(ctx, key)
	if err != nil {
		return err
	}
	if ok {
		if time.Since(oi.LastModified) > dedupRefreshAge {
			if s.refresh(ctx, key) == nil {
				s.markKnown(org, sha)
				return nil
			}
			// Swept, or the copy failed: store a fresh copy below.
		} else {
			s.markKnown(org, sha)
			return nil
		}
	}
	// Not in the org namespace (swept to trash, or a _platform block): take
	// the bytes from wherever they are and store an org copy.
	raw, err := s.Get(ctx, org, shaHex)
	if err != nil {
		return err
	}
	if err := s.put(ctx, key, Encode(raw)); err != nil {
		return err
	}
	s.markKnown(org, sha)
	return nil
}

func (s *S3Store) GetFile(ctx context.Context, key string) ([]byte, error) {
	var err error
	for attempt := 0; attempt < pts3.Rounds(err, 3); attempt++ {
		var b []byte
		// Retried like getVerified: a DNS or connection blip of a second
		// or two otherwise fails a merge or a pull outright.
		if b, err = s.getHedged(ctx, s.key(key), getTimeout<<(2*min(attempt, 2)), 64<<20, attempt < 2); err == nil {
			return b, nil
		}
		if errors.Is(err, ErrNotFound) || ctx.Err() != nil {
			return nil, err
		}
		if errors.Is(err, errGetStalled) {
			continue
		}
		if attempt+1 < pts3.Rounds(err, 3) && sleepCtx(ctx, getRetryWait(err, attempt)) != nil {
			return nil, err
		}
	}
	return nil, err
}

func (s *S3Store) PutFile(ctx context.Context, key string, body []byte) error {
	return s.put(ctx, s.key(key), body)
}

// IsZero reports whether b is all zero bytes.
func IsZero(b []byte) bool {
	for len(b) >= 8 {
		if b[0]|b[1]|b[2]|b[3]|b[4]|b[5]|b[6]|b[7] != 0 {
			return false
		}
		b = b[8:]
	}
	for _, c := range b {
		if c != 0 {
			return false
		}
	}
	return true
}

// ---- a small byte-bounded LRU for decoded immutable objects ----

type lruEntry struct {
	key        knownKey
	val        []byte
	prev, next *lruEntry
}

type lru struct {
	mu    sync.Mutex
	max   int64
	size  int64
	items map[knownKey]*lruEntry
	head  lruEntry // sentinel; head.next is most recent
}

func newLRU(max int64) *lru {
	l := &lru{max: max, items: map[knownKey]*lruEntry{}}
	l.head.next, l.head.prev = &l.head, &l.head
	return l
}

func (l *lru) unlink(e *lruEntry) { e.prev.next, e.next.prev = e.next, e.prev }
func (l *lru) front(e *lruEntry) {
	e.next, e.prev = l.head.next, &l.head
	l.head.next.prev = e
	l.head.next = e
}

func (l *lru) get(k knownKey) ([]byte, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	e, ok := l.items[k]
	if !ok {
		return nil, false
	}
	l.unlink(e)
	l.front(e)
	return e.val, true
}

func (l *lru) put(k knownKey, v []byte) {
	if int64(len(v)) > l.max/4 {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if e, ok := l.items[k]; ok {
		l.unlink(e)
		l.front(e)
		return
	}
	e := &lruEntry{key: k, val: v}
	l.items[k] = e
	l.front(e)
	l.size += int64(len(v))
	for l.size > l.max && l.head.prev != &l.head {
		old := l.head.prev
		l.unlink(old)
		delete(l.items, old.key)
		l.size -= int64(len(old.val))
	}
}
