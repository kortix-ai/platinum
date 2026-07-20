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
	"os"
	"path/filepath"
	"strings"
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
	mc, err := minio.New(cfg.Endpoint, &minio.Options{
		Creds:  credentials.NewStaticV4(cfg.AccessKey, cfg.SecretKey, ""),
		Secure: cfg.UseSSL,
		Region: cfg.Region,
	})
	if err != nil {
		return nil, fmt.Errorf("s3: minio client: %w", err)
	}
	return &Client{cfg: cfg, mc: mc}, nil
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

// Delete removes a key. Idempotent — deleting an absent key is not an error.
func (c *Client) Delete(ctx context.Context, key string) error {
	dctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return c.mc.RemoveObject(dctx, c.cfg.Bucket, key, minio.RemoveObjectOptions{})
}
