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
	Endpoint  string // e.g. "https://s3.fr-par.scw.cloud" or "s3.fr-par.scw.cloud"
	Region    string // e.g. "fr-par"
	Bucket    string // e.g. "platinum"
	AccessKey string
	SecretKey string
	Prefix    string // optional path prefix inside the bucket, e.g. "prod/"
	UseSSL    bool   // default true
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
	}
}

func (c Config) Enabled() bool { return c.Endpoint != "" && c.Bucket != "" && c.AccessKey != "" }

// Client is a thin wrapper around the minio client with our config baked in.
// Safe for concurrent use.
type Client struct {
	cfg Config
	mc  *minio.Client
}

func New(cfg Config) (*Client, error) {
	if !cfg.Enabled() {
		return nil, errors.New("s3: not configured (PT_S3_ENDPOINT/BUCKET/ACCESS_KEY required)")
	}
	endpoint, secure, err := normalizeEndpoint(cfg.Endpoint, cfg.UseSSL)
	if err != nil {
		return nil, fmt.Errorf("s3: endpoint: %w", err)
	}
	cfg.Endpoint = endpoint
	cfg.UseSSL = secure
	mc, err := minio.New(cfg.Endpoint, &minio.Options{
		Creds:  credentials.NewStaticV4(cfg.AccessKey, cfg.SecretKey, ""),
		Secure: secure,
		Region: cfg.Region,
	})
	if err != nil {
		return nil, fmt.Errorf("s3: minio client: %w", err)
	}
	return &Client{cfg: cfg, mc: mc}, nil
}

// normalizeEndpoint reconciles the repository's documented PT_S3_ENDPOINT
// contract (an HTTP(S) URL) with minio.New, which accepts only host[:port].
// Bare endpoints remain supported for existing hosts; an explicit URL scheme
// is authoritative for TLS. Paths are refused because silently dropping one
// could redirect a lane to a different object namespace.
func normalizeEndpoint(raw string, defaultSecure bool) (string, bool, error) {
	raw = strings.TrimSpace(raw)
	if !strings.Contains(raw, "://") {
		if raw == "" || strings.ContainsAny(raw, "/?#") {
			return "", false, fmt.Errorf("must be host[:port] or an http(s) URL")
		}
		return raw, defaultSecure, nil
	}

	u, err := url.Parse(raw)
	if err != nil {
		return "", false, fmt.Errorf("invalid URL: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", false, fmt.Errorf("unsupported scheme %q", u.Scheme)
	}
	if u.Host == "" || u.User != nil {
		return "", false, fmt.Errorf("URL must contain a host and no userinfo")
	}
	if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return "", false, fmt.Errorf("URL must not contain a path, query, or fragment")
	}
	return u.Host, u.Scheme == "https", nil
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

// Upload streams a local file to s3://<bucket>/<key>. Returns the etag and
// size. We pass the file size up-front so minio uses a single PUT (cheap)
// instead of multipart for small archives.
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

	// Timeout scales with size — 10 min was an arbitrary cap that bricked
	// any 13 GB-class archive (Kortix Suna) over a slow link, leaving an
	// orphan multipart upload in the bucket forever (S3 / minio do not
	// auto-clean failed multiparts; storage costs accumulate). Allow up to
	// 1 GiB/min throughput as a floor + a 10-min minimum for small files.
	timeout := time.Duration(st.Size()/(1024*1024*1024)*60) * time.Second
	if timeout < 10*time.Minute {
		timeout = 10 * time.Minute
	}
	uctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	info, err := c.mc.PutObject(uctx, c.cfg.Bucket, key, f, st.Size(), minio.PutObjectOptions{
		ContentType: "application/zstd",
		// Multipart kicks in on files larger than this. 64 MiB is a sweet spot
		// for our archive sizes (256 MiB rootfs ext4 → ~30-90 MiB compressed).
		PartSize: 64 * 1024 * 1024,
	})
	if err != nil {
		// Best-effort: abort any in-flight multipart upload for this key so we
		// don't accumulate orphan parts. minio's PutObject doesn't expose the
		// upload ID, so we list+abort all incomplete uploads under this key.
		// Hidden behind a 30s ceiling so a stuck list call can't pile cancels.
		actx, acancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer acancel()
		for in := range c.mc.ListIncompleteUploads(actx, c.cfg.Bucket, key, false) {
			if in.Err != nil {
				continue
			}
			_ = c.mc.RemoveIncompleteUpload(actx, c.cfg.Bucket, key)
			break // RemoveIncompleteUpload is exact-key; the loop is just to consume the channel
		}
		return "", 0, fmt.Errorf("s3.upload PUT: %w", err)
	}
	return info.ETag, info.Size, nil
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

	obj, err := c.mc.GetObject(dctx, c.cfg.Bucket, key, minio.GetObjectOptions{})
	if err != nil {
		return 0, fmt.Errorf("s3.download GET: %w", err)
	}
	defer obj.Close()

	n, err := io.Copy(f, obj)
	if err != nil {
		return n, fmt.Errorf("s3.download stream: %w", err)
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
			obj, err := c.mc.GetObject(ctx, c.cfg.Bucket, key, opts)
			if err != nil {
				errCh <- fmt.Errorf("range %d-%d GET: %w", start, end, err)
				cancel()
				return
			}
			defer obj.Close()
			// Copy straight into this part's offset. Each goroutine owns a
			// disjoint span, so concurrent WriteAt needs no coordination.
			n, err := io.Copy(&sectionWriter{f: f, off: start}, obj)
			if err != nil {
				errCh <- fmt.Errorf("range %d-%d stream: %w", start, end, err)
				cancel()
				return
			}
			if want := end - start + 1; n != want {
				errCh <- fmt.Errorf("range %d-%d short read: got %d want %d", start, end, n, want)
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
	info, err := c.mc.StatObject(sctx, c.cfg.Bucket, key, minio.StatObjectOptions{})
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
	return c.mc.RemoveObject(dctx, c.cfg.Bucket, key, minio.RemoveObjectOptions{})
}
