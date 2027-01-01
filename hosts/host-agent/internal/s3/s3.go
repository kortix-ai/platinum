// Package s3 wraps the minimum S3 calls the host-agent needs for cross-host
// archive offload. Targets any S3-compatible endpoint (Scaleway, AWS, R2,
// Backblaze, MinIO). Keeps the surface tiny — Upload, Download, Delete,
// Stat — so we don't drag the full aws-sdk-v2 in.
package s3

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// Config is read once at process start from env vars. An empty Config (no
// endpoint set) means "S3 disabled" — archive falls back to local-only and
// unarchive errors out cross-host.
type Config struct {
	Endpoint  string // e.g. "s3.fr-par.scw.cloud"
	Region    string // e.g. "fr-par"
	Bucket    string // e.g. "platinum"
	AccessKey string
	SecretKey string
	Prefix    string // optional path prefix inside the bucket, e.g. "prod/"
	UseSSL    bool   // default true
	// Fallback, when set, answers object reads the primary 404s (a bucket
	// move between providers; fallback.go). Zero value: off.
	Fallback FallbackConfig
}

// FromEnv reads PT_S3_* env vars. Returns a zero-value Config if the
// endpoint isn't set — callers check Enabled().
func FromEnv() Config {
	useSSL := true
	if strings.EqualFold(os.Getenv("PT_S3_USE_SSL"), "false") {
		useSSL = false
	}
	return Config{
		Endpoint:  os.Getenv("PT_S3_ENDPOINT"),
		Region:    os.Getenv("PT_S3_REGION"),
		Bucket:    os.Getenv("PT_S3_BUCKET"),
		AccessKey: os.Getenv("PT_S3_ACCESS_KEY"),
		SecretKey: os.Getenv("PT_S3_SECRET_KEY"),
		Prefix:    os.Getenv("PT_S3_PREFIX"),
		UseSSL:    useSSL,
		Fallback:  fallbackFromEnv(),
	}
}

func (c Config) Enabled() bool { return c.Endpoint != "" && c.Bucket != "" && c.AccessKey != "" }

// Client is a thin wrapper around the minio client with our config baked in.
// Safe for concurrent use.
type Client struct {
	cfg Config
	mc  *minio.Client
}

// fallbackSummaryOnce starts the fallback summary logger for the first client
// that turns a fallback on (several clients share the process counters).
var fallbackSummaryOnce sync.Once

func New(cfg Config) (*Client, error) {
	if !cfg.Enabled() {
		return nil, errors.New("s3: not configured (PT_S3_ENDPOINT/BUCKET/ACCESS_KEY required)")
	}
	// minio's default transport keeps 16 idle connections per host, but the
	// volume stores run 64 requests at once: after every wave most of those
	// connections were closed and the next wave paid a TLS handshake each.
	endpoint, secure, err := splitEndpoint(cfg.Endpoint, cfg.UseSSL)
	if err != nil {
		return nil, err
	}
	tr, err := minio.DefaultTransport(secure)
	if err != nil {
		return nil, fmt.Errorf("s3: transport: %w", err)
	}
	tr.MaxIdleConnsPerHost = 256
	tr.DialContext = DialContext
	var rt http.RoundTripper = tr
	if cfg.Fallback.Enabled() {
		// A bad fallback is logged and left out, never fatal: failing New
		// turns S3 off for the whole host over an optional migration knob.
		if ft, ferr := newFallbackTransport(tr, cfg, endpoint); ferr != nil {
			log.Printf("[s3] read-fallback NOT active: %v", ferr)
		} else {
			log.Printf("[s3] read-fallback active: object reads that %s answers 404 retry on %s", endpoint, ft.fbHost)
			fallbackSummaryOnce.Do(startFallbackSummary)
			rt = ft
		}
	}
	mc, err := minio.New(endpoint, &minio.Options{
		Creds:     credentials.NewStaticV4(cfg.AccessKey, cfg.SecretKey, ""),
		Secure:    secure,
		Region:    cfg.Region,
		Transport: rt,
	})
	if err != nil {
		return nil, fmt.Errorf("s3: minio client: %w", err)
	}
	return &Client{cfg: cfg, mc: mc}, nil
}

// splitEndpoint accepts PT_S3_ENDPOINT in both forms operators write it: the bare
// host minio expects ("s3.nl-ams.scw.cloud", prod's value) and a URL
// ("https://s3.fr-par.scw.cloud", what the control plane's own S3 client and the
// cell S3 gateway (canonicalS3Endpoint) already accept). install.sh copies the
// CP's value into host.env verbatim, so a URL there used to make minio.New fail
// with "Endpoint url cannot have fully qualified paths." and the host silently
// ran with S3 disabled — local-only archives, no chunked templates — behind one
// log line. An explicit scheme decides TLS; a bare host keeps PT_S3_USE_SSL.
// A path is still refused, with an error that says so.
func splitEndpoint(raw string, useSSL bool) (host string, secure bool, err error) {
	raw = strings.TrimSpace(raw)
	if !strings.Contains(raw, "://") {
		return strings.TrimRight(raw, "/"), useSSL, nil
	}
	u, perr := url.Parse(raw)
	if perr != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil || u.RawQuery != "" {
		return "", false, fmt.Errorf("s3: invalid PT_S3_ENDPOINT %q: want host[:port] or http(s)://host[:port]", raw)
	}
	if p := strings.Trim(u.Path, "/"); p != "" {
		return "", false, fmt.Errorf("s3: PT_S3_ENDPOINT %q has a path (/%s); put the bucket in PT_S3_BUCKET and the prefix in PT_S3_PREFIX", raw, p)
	}
	return u.Host, strings.EqualFold(u.Scheme, "https"), nil
}

// Key joins the configured prefix with parts. Useful so callers don't have to
// remember to apply the prefix themselves.
func (c *Client) Key(parts ...string) string {
	all := append([]string{strings.TrimSuffix(c.cfg.Prefix, "/")}, parts...)
	out := strings.Join(all, "/")
	return strings.TrimPrefix(out, "/")
}

// Bucket returns the configured bucket name (handy for log lines / DB rows).
func (c *Client) Bucket() string { return c.cfg.Bucket }

// KeyPrefix returns the configured object-key prefix (trailing slash trimmed).
// Other packages (e.g. internal/cas) use it to build their own keys without
// reimplementing prefix handling.
func (c *Client) KeyPrefix() string { return strings.TrimSuffix(c.cfg.Prefix, "/") }

// Mc returns the underlying minio client. Exposed for packages that need
// the low-level GetObject/PutObject/StatObject APIs (range GETs, header-
// only HEADs, custom timeouts) that this wrapper's narrow surface doesn't
// cover. Treat the returned client as read-only — don't reconfigure it.
func (c *Client) Mc() *minio.Client { return c.mc }

// UploadPartSize is the multipart part size, and the unit a retry re-sends.
//
// 64 MiB, unchanged from the value PutObject was given before this path became
// explicit: it is a sweet spot for our archive sizes and it keeps the part
// count for the largest object on the fleet (19.8 GiB, measured over 14 days of
// prod) at ~317, well inside S3's 10,000-part ceiling.
const UploadPartSize = 64 << 20

// uploadParallelism is how many parts are in flight at once.
//
// 4, which is exactly what minio's PutObject did implicitly on this path
// (constants.go totalWorkers, reached via putObjectMultipartStreamFromReadAt
// because an *os.File is an io.ReaderAt). Stated here rather than inherited so
// that taking the multipart loop into our own hands did not silently serialise
// the fleet's uploads to a quarter of their throughput.
const uploadParallelism = 4

// UploadBytesPerSecond is the pessimistic throughput the upload budget assumes.
//
// MEASURED, 2026-09-15, over 11,549 successful prod backups in 14 days: the
// largest objects on the fleet (19.6-19.8 GiB) upload at 45-55 MiB/s and the
// whole command finishes in 6-7 minutes. 10 MiB/s is therefore ~5x pessimism —
// deliberately, because the failure this budget exists to survive is not the
// steady state but a host-wide collapse. On host .124 during the 2026-09-15
// 18:00-18:40 churn burst (246 sandbox.create + 245 sandbox.stop in 35 minutes)
// even 2 GiB backups fell to 4.5-7.3 MiB/s, a 6-10x drop.
//
// It is NOT sized to ride out that full 10x collapse. A host that degraded
// cannot finish 20 GiB inside the 60-minute backup interval no matter what this
// says, and pretending otherwise just queues work onto a host that is already
// the bottleneck. 5x is the band where a busy host still completes and a broken
// one still fails.
const UploadBytesPerSecond = 10 << 20

// UploadBudgetMin / UploadBudgetMax bound the size-derived budget.
//
// The minimum protects small objects, where a per-byte rate mints a deadline
// shorter than one TLS handshake plus a retry. The MAXIMUM is the one that
// carries real weight: a backup holds one of archiveGate's two host-wide slots
// (buildio.go) for its whole duration, so an upload allowed to sit for an hour
// would take half a host's backup capacity out of service for an entire
// backup_interval_min. Capping below the interval means a genuinely stuck
// upload gives the slot back in time for the next sandbox's turn.
const (
	UploadBudgetMin = 10 * time.Minute
	UploadBudgetMax = 40 * time.Minute
)

// uploadPartTimeout / uploadPartAttempts bound ONE part.
//
// This pair, not the overall budget, is the stall detector. 64 MiB in 5 minutes
// is 0.21 MiB/s — a floor no working link is under, so a part that trips it is
// hung rather than slow, and the retry re-sends 64 MiB instead of discarding
// the 9 GiB already uploaded. Before this existed the whole object shared one
// deadline: prod 2026-09-15 lost three consecutive 9 GiB uploads of
// sbx_01M2GRH45MTSYNQ389XG40D1GW that way, each re-staging a fresh tarball
// (~2.5 min) before re-sending every byte.
//
// var rather than const ONLY so tests can shrink them; nothing in production
// reassigns these. uploadPartSize shadows the exported UploadPartSize for the
// same reason — the exported constant is the documented contract, this is the
// value the loop reads.
var (
	uploadPartSize      int64 = UploadPartSize
	uploadPartTimeout         = 5 * time.Minute
	uploadPartAttempts        = 3
	uploadCreateTimeout       = 30 * time.Second
	uploadCreateBackoff       = 500 * time.Millisecond
)

const uploadCreateAttempts = 3

// completeTimeout bounds CompleteMultipartUpload and the size read-back. Both
// are small requests; S3 can take a while to assemble a many-part object, which
// is why this is minutes rather than seconds.
const completeTimeout = 2 * time.Minute

// UploadBudget is the wall-clock deadline for uploading `size` bytes.
//
// Exported because it is half of a CONTRACT: apps/api's backupVisibilityTimeoutS
// (hostCommandPolicy.ts) sizes the CP's reaper deadline from the same model and
// must stay strictly greater than this. If the two ever disagree the CP reaps a
// command the host is still working on — see that function's comment for the 31
// consecutive restore_clone commands that cost.
//
// Fractional on purpose. The previous form, size/(1024*1024*1024)*60 in integer
// arithmetic, TRUNCATED the GiB term, so a 9.07 GiB object scored 9 → 540 s and
// was then raised to the 10-minute floor: identical to the budget a 1 GiB object
// got, with the size term contributing nothing. That is the whole reason the
// 9 GiB backups above failed while the fleet's 19.8 GiB backups did not.
func UploadBudget(size int64) time.Duration {
	if size < 0 {
		size = 0
	}
	d := time.Duration(float64(size) / float64(UploadBytesPerSecond) * float64(time.Second))
	if d < UploadBudgetMin {
		return UploadBudgetMin
	}
	if d > UploadBudgetMax {
		return UploadBudgetMax
	}
	return d
}

// Upload streams a local file to s3://<bucket>/<key>. Returns the etag and the
// number of bytes object storage acknowledged. Objects at or below
// UploadPartSize go up as a single PUT (cheap, one round trip); anything larger
// goes through the explicit multipart loop below so one slow part costs one
// part.
func (c *Client) Upload(ctx context.Context, localPath, key string) (etag string, size int64, err error) {
	f, err := os.Open(localPath)
	if err != nil {
		return "", 0, fmt.Errorf("s3.upload open: %w", err)
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return "", 0, fmt.Errorf("s3.upload stat: %w", err)
	}

	uctx, cancel := context.WithTimeout(ctx, UploadBudget(st.Size()))
	defer cancel()

	if st.Size() <= uploadPartSize {
		// Single PUT: minio cannot start a multipart at this size, so there is
		// no upload to abort and no orphan parts to clean up on failure.
		// A fresh reader per round: a failed PUT may have consumed the file.
		var info minio.UploadInfo
		perr := Retry(uctx, RetryAttempts, func(ctx context.Context) (err error) {
			info, err = c.mc.PutObject(ctx, c.cfg.Bucket, key, io.NewSectionReader(f, 0, st.Size()), st.Size(),
				minio.PutObjectOptions{ContentType: "application/zstd"})
			return err
		})
		if perr != nil {
			return "", 0, fmt.Errorf("s3.upload PUT: %w", perr)
		}
		return info.ETag, info.Size, nil
	}
	return c.uploadMultipart(uctx, f, st.Size(), key)
}

// uploadMultipart sends one file as explicit multipart parts, retrying each
// part on its own.
//
// WHY NOT minio's PutObject, which does multipart by itself: it owns the upload
// ID, so a failure anywhere in the object can only be handled by throwing the
// entire upload away — and it does not expose the ID afterwards, which is why
// the abort this replaces had to list every incomplete upload under the key and
// guess. Holding the ID makes the retry granular and the abort exact.
//
// The parts are uploaded CONCURRENTLY but completed in part-number order: S3
// requires the CompleteMultipartUpload part list to be ascending, and `parts` is
// indexed by part number rather than appended to, so ordering does not depend on
// which goroutine finished first.
func (c *Client) uploadMultipart(ctx context.Context, f *os.File, size int64, key string) (string, int64, error) {
	core := minio.Core{Client: c.mc}
	uploadID, err := c.createMultipart(ctx, core, key)
	if err != nil {
		return "", 0, fmt.Errorf("s3.upload create-multipart: %w", err)
	}

	nParts := int((size + uploadPartSize - 1) / uploadPartSize)
	parts := make([]minio.CompletePart, nParts)

	gctx, cancel := context.WithCancel(ctx)
	defer cancel()

	idx := make(chan int)
	go func() {
		defer close(idx)
		for i := 0; i < nParts; i++ {
			select {
			case idx <- i:
			case <-gctx.Done():
				return
			}
		}
	}()

	var wg sync.WaitGroup
	errCh := make(chan error, uploadParallelism)
	for w := 0; w < uploadParallelism; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range idx {
				off := int64(i) * uploadPartSize
				n := uploadPartSize
				if rem := size - off; rem < n {
					n = rem
				}
				p, perr := c.putPart(gctx, core, key, uploadID, i+1, f, off, n)
				if perr != nil {
					errCh <- fmt.Errorf("part %d/%d: %w", i+1, nParts, perr)
					cancel() // stop the other workers; the object is already lost
					return
				}
				parts[i] = minio.CompletePart{PartNumber: p.PartNumber, ETag: p.ETag}
			}
		}()
	}
	wg.Wait()
	close(errCh)

	if perr := <-errCh; perr != nil {
		// Exact-ID abort, so a failed upload cannot leave parts behind billing
		// storage forever. Deliberately NOT left in place for a later attempt to
		// resume: every retry of sandbox.backup re-stages a FRESH tarball whose
		// bytes differ from this one (prod, same sandbox, consecutive backups:
		// 9,724,256,891 then 9,736,955,620), so parts from this attempt combined
		// with parts from the next would complete a corrupt object.
		c.abortMultipart(key, uploadID)
		return "", 0, fmt.Errorf("s3.upload PUT: %w", perr)
	}

	// Completion gets its OWN deadline, off the upload budget rather than inside
	// it. Otherwise a 20 GiB object whose last part lands with seconds left on
	// the clock is thrown away at the final small request, which is the one
	// place where giving up costs the whole transfer and saves nothing.
	cctx, ccancel := context.WithTimeout(context.WithoutCancel(ctx), completeTimeout)
	defer ccancel()
	var info minio.UploadInfo
	err = Retry(cctx, RetryAttempts, func(ctx context.Context) (err error) {
		info, err = core.CompleteMultipartUpload(ctx, c.cfg.Bucket, key, uploadID, parts, minio.PutObjectOptions{})
		return err
	})
	if err != nil {
		c.abortMultipart(key, uploadID)
		return "", 0, fmt.Errorf("s3.upload complete-multipart: %w", err)
	}

	// The size is read back with a HEAD rather than summed from the parts.
	// S3's UploadPart response carries no length and minio fills ObjectPart.Size
	// from the request, so totalling the parts would only restate what we meant
	// to send — it could never detect the short object the caller's own guard
	// ("wrote N bytes, local backup is M") exists to catch. One HEAD makes that
	// guard mean what it has always claimed to mean.
	stored, _, ok, serr := c.Stat(cctx, key)
	if serr != nil || !ok {
		// Not fatal: the object completed. Report what we sent and let the
		// caller's comparison pass, exactly as it did before this read existed.
		return info.ETag, size, nil
	}
	return info.ETag, stored, nil
}

// A proxy can return an HTML 408, which minio cannot classify as S3's XML
// RequestTimeout and does not retry. Before any part is sent, retry transient
// initiation failures with a fresh deadline inside the original upload budget.
// A lost initiation response can leave an empty upload ID, never uploaded parts;
// never list/abort other uploads by key (another writer may own them).
func (c *Client) createMultipart(ctx context.Context, core minio.Core, key string) (string, error) {
	var lastErr error
	attempt := 0
	for ; attempt < Rounds(lastErr, uploadCreateAttempts); attempt++ {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		if attempt > 0 {
			// A refused request waits ServerWait: the client no longer
			// spends ten sends' worth of patience inside each round.
			wait := time.Duration(attempt) * uploadCreateBackoff
			if ServerFailure(lastErr) {
				wait = ServerWait(lastErr, attempt)
			}
			if SleepCtx(ctx, wait) != nil {
				return "", ctx.Err()
			}
		}
		actx, cancel := context.WithTimeout(ctx, uploadCreateTimeout)
		id, err := core.NewMultipartUpload(actx, c.cfg.Bucket, key, minio.PutObjectOptions{ContentType: "application/zstd"})
		cancel()
		if err == nil {
			return id, nil
		}
		lastErr = err
		status := minio.ToErrorResponse(err).StatusCode
		var networkErr net.Error
		if !(status == http.StatusRequestTimeout || status == http.StatusTooManyRequests || status >= 500 && status <= 599 ||
			errors.Is(err, context.DeadlineExceeded) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.As(err, &networkErr)) {
			return "", err
		}
	}
	return "", fmt.Errorf("after %d attempts: %w", attempt, lastErr)
}

// putPart uploads one part, retrying it in isolation.
//
// A fresh SectionReader per attempt, never a rewound one: PutObjectPart consumes
// the reader, and a retry that re-sent a partially drained reader would store a
// short part that CompleteMultipartUpload happily accepts — silent corruption in
// the middle of an archive, which is the same failure class rangesFor's comment
// guards against on the download side.
func (c *Client) putPart(
	ctx context.Context, core minio.Core, key, uploadID string, partNum int,
	f *os.File, off, n int64,
) (minio.ObjectPart, error) {
	var lastErr error
	attempt := 1
	// A stalled part gets uploadPartAttempts; a part the bucket refused gets
	// ServerRounds with ServerWait between them, the patience the client's
	// ten sends used to give each attempt.
	for ; attempt <= Rounds(lastErr, uploadPartAttempts); attempt++ {
		// The parent context carries the whole-object budget, so a part can
		// never outlive it however many attempts remain.
		if attempt > 1 {
			wait := Backoff(attempt - 1)
			if ServerFailure(lastErr) {
				wait = ServerWait(lastErr, attempt-1)
			}
			_ = SleepCtx(ctx, wait)
		}
		if err := ctx.Err(); err != nil {
			if lastErr != nil {
				return minio.ObjectPart{}, fmt.Errorf("%w (after %v)", err, lastErr)
			}
			return minio.ObjectPart{}, err
		}
		pctx, pcancel := context.WithTimeout(ctx, uploadPartTimeout)
		p, err := core.PutObjectPart(pctx, c.cfg.Bucket, key, uploadID, partNum,
			io.NewSectionReader(f, off, n), n, minio.PutObjectPartOptions{})
		pcancel()
		if err == nil {
			return p, nil
		}
		lastErr = err
	}
	return minio.ObjectPart{}, fmt.Errorf("after %d attempts: %w", attempt-1, lastErr)
}

// abortMultipart discards an upload's parts. Best-effort and on its own short
// deadline: it runs on the failure path, where the parent context is usually
// already expired, so it deliberately does not inherit it.
func (c *Client) abortMultipart(key, uploadID string) {
	actx, acancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer acancel()
	core := minio.Core{Client: c.mc}
	_ = core.AbortMultipartUpload(actx, c.cfg.Bucket, key, uploadID)
}

// Download streams s3://<bucket>/<key> to localPath. Atomic-ish: writes to
// localPath+".tmp" then renames so a crashed download never leaves a
// truncated file in the way of a retry.
func (c *Client) Download(ctx context.Context, key, localPath string) (size int64, err error) {
	if err := os.MkdirAll(filepath.Dir(localPath), 0o755); err != nil {
		return 0, fmt.Errorf("s3.download mkdir: %w", err)
	}
	tmp := localPath + ".tmp"
	f, err := os.Create(tmp)
	if err != nil {
		return 0, fmt.Errorf("s3.download create: %w", err)
	}
	defer func() {
		_ = f.Close()
		if err != nil {
			_ = os.Remove(tmp)
		}
	}()

	dctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()

	// Big objects come down in parallel RANGES; small ones keep the single GET.
	//
	// One HTTP stream tops out around 170 MB/s against Scaleway regardless of how
	// fat the host NIC is, and this path carries whole sandbox archives. Measured
	// on prod 2026-08-06 against the same 2.4 GB object, same host, same disk:
	// single-stream ~170 MB/s vs 16 concurrent ranges ~896 MB/s. Production
	// unarchives were running 8.5 GB in 86.9s (98 MB/s), which is most of the
	// 45–113s an unarchive costs a waiting user.
	//
	// Note this is NOT what the CAS materializer does — that fans out 64-wide over
	// many SMALL objects (one GET per 1 MiB chunk). An archive is ONE large
	// object, so ranged GET had to be added rather than reused.
	//
	// A Stat failure is not fatal: fall through to the single-stream path, which
	// is exactly today's behaviour.
	if n, _, ok, serr := c.Stat(ctx, key); serr == nil && ok && n > rangedMinBytes {
		if terr := f.Truncate(n); terr != nil {
			return 0, fmt.Errorf("s3.download truncate: %w", terr)
		}
		if rerr := c.downloadRanged(dctx, key, f, n); rerr != nil {
			return 0, fmt.Errorf("s3.download ranged: %w", rerr)
		}
		if err = f.Close(); err != nil {
			return n, fmt.Errorf("s3.download close: %w", err)
		}
		if err = os.Rename(tmp, localPath); err != nil {
			return n, fmt.Errorf("s3.download rename: %w", err)
		}
		return n, nil
	}

	// A failed GET or stream starts over from byte 0 in an emptied file.
	var n int64
	err = Retry(dctx, RetryAttempts, func(ctx context.Context) error {
		n = 0
		if _, serr := f.Seek(0, io.SeekStart); serr != nil {
			return serr
		}
		if terr := f.Truncate(0); terr != nil {
			return terr
		}
		obj, gerr := c.mc.GetObject(ctx, c.cfg.Bucket, key, minio.GetObjectOptions{})
		if gerr != nil {
			return fmt.Errorf("GET: %w", gerr)
		}
		defer obj.Close()
		var cerr error
		if n, cerr = io.Copy(f, obj); cerr != nil {
			return fmt.Errorf("stream: %w", cerr)
		}
		return nil
	})
	if err != nil {
		return n, fmt.Errorf("s3.download %w", err)
	}
	if err := f.Close(); err != nil {
		return n, fmt.Errorf("s3.download close: %w", err)
	}
	if err := os.Rename(tmp, localPath); err != nil {
		return n, fmt.Errorf("s3.download rename: %w", err)
	}
	return n, nil
}

// rangedMinBytes is the size above which a download is worth splitting.
//
// Below this the 16 extra round-trips cost more than the parallelism buys, and
// most objects on this path (manifests, small snapshots) are tiny. 64 MiB sits
// well above them and well below any real archive.
const rangedMinBytes = 64 << 20

// rangedParallelism is how many concurrent range requests one download uses.
//
// 16, NOT 64 — deliberately, and this is the load-bearing decision here. 64-wide
// measured faster still (~1537 MB/s vs ~896 MB/s), but unarchive already runs
// behind heavyOpsGate=2, so 16-wide means up to 32 in-flight GETs per host while
// the CAS materializer may separately be running 64-wide, plus edge traffic on
// the same NIC. The 2026-07-21 archive storm was precisely uncapped archive
// concurrency saturating the NIC and taking the fleet down with it. 896 MB/s is
// already 5x the single-stream path; the extra 70% is not worth re-creating that
// incident.
const rangedParallelism = 16

// downloadRanged fetches one object as N concurrent byte ranges, writing each
// directly into its own offset of an already-truncated file. WriteAt is safe
// from multiple goroutines on non-overlapping ranges, so no locking is needed.
//
// Any part failing cancels the rest and fails the whole download; the caller
// removes the .tmp, so a partial file can never be renamed into place.
func (c *Client) downloadRanged(ctx context.Context, key string, f *os.File, size int64) error {
	spans := rangesFor(size, rangedParallelism)

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	var wg sync.WaitGroup
	errCh := make(chan error, len(spans))
	for _, sp := range spans {
		start, end := sp[0], sp[1]
		wg.Add(1)
		go func(start, end int64) {
			defer wg.Done()
			opts := minio.GetObjectOptions{}
			if err := opts.SetRange(start, end); err != nil {
				errCh <- fmt.Errorf("set range %d-%d: %w", start, end, err)
				cancel()
				return
			}
			// A failed range is fetched again from its start: it rewrites
			// only its own span, so a retry cannot leave a gap.
			err := Retry(ctx, RetryAttempts, func(ctx context.Context) error {
				obj, err := c.mc.GetObject(ctx, c.cfg.Bucket, key, opts)
				if err != nil {
					return fmt.Errorf("range %d-%d GET: %w", start, end, err)
				}
				defer obj.Close()
				// Copy straight into this part's offset. Each goroutine owns a
				// disjoint span, so concurrent WriteAt needs no coordination.
				n, err := io.Copy(&sectionWriter{f: f, off: start}, obj)
				if err != nil {
					return fmt.Errorf("range %d-%d stream: %w", start, end, err)
				}
				if want := end - start + 1; n != want {
					return fmt.Errorf("range %d-%d short read: got %d want %d", start, end, n, want)
				}
				return nil
			})
			if err != nil {
				errCh <- err
				cancel()
			}
		}(start, end)
	}
	wg.Wait()
	close(errCh)
	// Report the FIRST error; the rest are almost always just context.Canceled
	// from the fan-out shutting itself down.
	for err := range errCh {
		if err != nil {
			return err
		}
	}
	return nil
}

// rangesFor splits [0,size) into at most `parts` contiguous, non-overlapping
// inclusive byte ranges.
//
// Pure and separately tested because this is where a download silently CORRUPTS
// data: an off-by-one in an offset does not fail loudly, it writes the wrong
// bytes into the middle of a sandbox archive and the rename still succeeds. The
// invariants the test enforces are that the spans start at 0, are contiguous
// with no gap and no overlap, and end exactly at size-1.
func rangesFor(size int64, parts int64) [][2]int64 {
	if size <= 0 {
		return nil
	}
	if parts < 1 {
		parts = 1
	}
	chunk := (size + parts - 1) / parts
	out := make([][2]int64, 0, parts)
	for start := int64(0); start < size; start += chunk {
		end := start + chunk - 1 // inclusive, as HTTP Range requires
		if end > size-1 {
			end = size - 1
		}
		out = append(out, [2]int64{start, end})
	}
	return out
}

// sectionWriter adapts WriteAt into an io.Writer anchored at a fixed offset, so
// io.Copy can stream a range straight into the right place in the file.
type sectionWriter struct {
	f   *os.File
	off int64
}

func (w *sectionWriter) Write(p []byte) (int, error) {
	n, err := w.f.WriteAt(p, w.off)
	w.off += int64(n)
	return n, err
}

// Stat returns size + etag for a key. nil error + zero size if the object
// doesn't exist (404). Any other error is reported as-is.
func (c *Client) Stat(ctx context.Context, key string) (size int64, etag string, exists bool, err error) {
	sctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	var info minio.ObjectInfo
	err = Retry(sctx, RetryAttempts, func(ctx context.Context) (err error) {
		info, err = c.mc.StatObject(ctx, c.cfg.Bucket, key, minio.StatObjectOptions{})
		return err
	})
	if err != nil {
		errResp := minio.ToErrorResponse(err)
		if errResp.StatusCode == 404 || errResp.Code == "NoSuchKey" {
			return 0, "", false, nil
		}
		return 0, "", false, err
	}
	return info.Size, info.ETag, true, nil
}

// ProbeRead proves the configured credentials can actually READ this bucket,
// by doing the smallest version of what the materializer does all day: one
// bounded LIST over the chunk prefix.
//
// New() makes no network call — it parses config and constructs a client — so
// until something reads, "S3 is configured" means only that four environment
// variables were non-empty. A key that is set and refused is indistinguishable
// from a working one, and the host says "materializer + warmer ready" either
// way. It then registers, passes its self-test, joins as ready, and fails every
// warmer cycle forever, which looks like a host that simply has no templates.
//
// Verified on this fleet, 2026-08-08: the control plane's own key could not
// read one byte of the bucket, and /install.sh copies that key into every host
// it installs.
//
// It probes BOTH namespaces the materializer reads — chunks/ and the
// chunks-trash/ quarantine it falls back to — and it does not stop at LIST.
// ListBucket and GetObject are separate grants, and a prefix-scoped policy can
// allow one prefix and refuse its sibling, so a LIST that succeeds proves only
// that a LIST succeeds. Where a namespace has an object, this range-GETs one
// byte of it: the actual operation a materialize performs.
//
// An empty namespace is a PASS, and reported as such rather than as a verified
// read. The question is "may I read?", not "is there anything here" — a
// brand-new namespace is legitimately empty, and there is nothing to GET.
//
// Returns what was actually proven, so callers do not overclaim in logs.
type ProbeResult struct {
	ChunksListed bool
	ChunksRead   bool // a real object was fetched, not merely listed
	TrashListed  bool
	TrashRead    bool
	ChunksEmpty  bool
	TrashEmpty   bool
	TrashTested  bool // false when chunks/ failed and we never got this far
}

// Summary is one line an operator can act on, and never claims more than was
// tested.
func (p ProbeResult) Summary() string {
	part := func(listed, read, empty bool) string {
		switch {
		case read:
			return "read verified"
		case empty && listed:
			return "listable, empty (no object to read)"
		case listed:
			return "listable"
		}
		return "unreadable"
	}
	trash := "not tested"
	if p.TrashTested {
		trash = part(p.TrashListed, p.TrashRead, p.TrashEmpty)
	}
	return fmt.Sprintf("chunks/: %s; chunks-trash/: %s",
		part(p.ChunksListed, p.ChunksRead, p.ChunksEmpty), trash)
}

func (c *Client) ProbeRead(ctx context.Context) (ProbeResult, error) {
	pctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	var out ProbeResult
	// chunks/ is required: without it nothing can be materialized at all.
	listed, read, empty, err := c.probePrefix(pctx, c.Key("chunks")+"/")
	out.ChunksListed, out.ChunksRead, out.ChunksEmpty = listed, read, empty
	if err != nil {
		return out, err
	}
	// chunks-trash/ is required too, and is the one a prefix-scoped policy is
	// most likely to have missed: it is newer than every policy written before
	// the quarantine existed. A host that cannot read it loses the fallback
	// silently — it just fails the materialize instead of recovering.
	out.TrashTested = true
	listed, read, empty, err = c.probePrefix(pctx, c.Key(casTrashPrefix)+"/")
	out.TrashListed, out.TrashRead, out.TrashEmpty = listed, read, empty
	return out, err
}

// Duplicated from cas.TrashChunkKeyPrefix rather than imported: internal/cas
// already depends on this package for its client, so importing it back would
// be a cycle. Pinned against drift by TestTrashPrefixMatchesCas, which can see
// both packages because cmd/host-agent imports each of them.
const casTrashPrefix = "chunks-trash"

// TrashPrefixForProbe exposes the constant above so the drift test has
// something to compare against cas.TrashChunkKeyPrefix.
func TrashPrefixForProbe() string { return casTrashPrefix }

// probePrefix LISTs one key and, if there is one, range-GETs its first byte.
func (c *Client) probePrefix(ctx context.Context, prefix string) (listed, read, empty bool, err error) {
	var key string
	// RECURSIVE. Without it minio-go sends a delimiter and the first result is a
	// COMMON PREFIX, not an object — chunks are sharded, so that is
	// "<prefix>/chunks/00/", which range-GETs as "The specified key does not
	// exist". Caught against the real bucket; a fake that always answers with a
	// full key cannot see it, which is why the test below sends a common prefix
	// whenever a delimiter is present.
	for obj := range c.mc.ListObjects(ctx, c.cfg.Bucket, minio.ListObjectsOptions{
		Prefix: prefix, MaxKeys: 1, Recursive: true,
	}) {
		if obj.Err != nil {
			return false, false, false, fmt.Errorf("list %s/%s: %w", c.cfg.Bucket, prefix, obj.Err)
		}
		key = obj.Key
		break
	}
	if key == "" {
		return true, false, true, nil // listable, nothing to read
	}
	opts := minio.GetObjectOptions{}
	// One byte. Enough to prove GetObject; cheap enough to run on every host at
	// boot without thinking about it.
	if rerr := opts.SetRange(0, 0); rerr != nil {
		return true, false, false, fmt.Errorf("range %s/%s: %w", c.cfg.Bucket, key, rerr)
	}
	o, gerr := c.mc.GetObject(ctx, c.cfg.Bucket, key, opts)
	if gerr != nil {
		return true, false, false, fmt.Errorf("get %s/%s: %w", c.cfg.Bucket, key, gerr)
	}
	defer o.Close()
	// minio-go defers the request until first read, so the error surfaces HERE
	// and not from GetObject above. Reading is not optional to the probe.
	buf := make([]byte, 1)
	if _, rerr := o.Read(buf); rerr != nil && rerr != io.EOF {
		return true, false, false, fmt.Errorf("get %s/%s: %w", c.cfg.Bucket, key, rerr)
	}
	return true, true, false, nil
}

// Delete removes a key. Idempotent — deleting an absent key is not an error.
func (c *Client) Delete(ctx context.Context, key string) error {
	dctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return Retry(dctx, RetryAttempts, func(ctx context.Context) error {
		return c.mc.RemoveObject(ctx, c.cfg.Bucket, key, minio.RemoveObjectOptions{})
	})
}
