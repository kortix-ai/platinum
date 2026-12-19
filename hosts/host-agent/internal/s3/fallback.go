package s3

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"sync/atomic"

	"github.com/minio/minio-go/v7/pkg/signer"
)

// Read-fallback, for moving a bucket from one provider to another.
//
// A move keeps the bucket name and every key, copies the objects, then flips
// PT_S3_ENDPOINT. Whatever reached the old store in the last minutes before the
// flip, or was not copied yet, is absent from the new one, and some readers take
// a 404 as final: a stopped sandbox whose resume descriptor 404s goes to
// failed-start for good (the control plane's PERMANENT_SNAPSHOT_FETCH_FAILURE),
// and a volume daemon that takes over after the host roll reads the index of a
// commit its predecessor wrote to the old store.
//
// With PT_S3_FALLBACK_{ENDPOINT,REGION,ACCESS_KEY,SECRET_KEY} set, an object
// GET or HEAD that the primary answers 404 is signed again for the fallback
// store (same bucket, same key, same headers, Range and conditionals included)
// and sent there. Its answer replaces the 404 when it found the object, and a
// 404 from it too leaves the primary's 404, so "absent from both" reads exactly
// as it does without a fallback. Any other failure of the fallback (a
// transport error, 403, 5xx) is returned as that failure, never as a 404: a
// reader that takes NoSuchKey as final must not get it for an object the old
// store may hold. So the env must be removed before the old store goes away.
//
// Reads only. LIST, PUT, DELETE, COPY, multipart and every request with a
// query string (a subresource) go to the primary alone: writes must land in
// one place, and a merged listing would make a sweep act on keys the primary
// does not hold.
//
// A HEAD answered by the fallback tells the caller the object exists, and a
// caller that dedupes on it (a chunk upload) then skips writing it to the
// primary. That is safe only while every key on the fallback is being copied
// to the primary: the migration's post-flip copy passes copy every key the
// fallback holds and the primary lacks, and the fallback stays configured
// until FallbackHits stops moving. Remove the env then (one more host roll);
// this is migration scaffolding, not a replication feature.

// FallbackConfig is the store a 404 read retries against. The bucket is the
// primary's: a move keeps the name.
type FallbackConfig struct {
	Endpoint  string
	Region    string
	AccessKey string
	SecretKey string
}

// Enabled reports whether a fallback is configured.
func (f FallbackConfig) Enabled() bool { return f.Endpoint != "" && f.AccessKey != "" }

func fallbackFromEnv() FallbackConfig {
	return FallbackConfig{
		Endpoint:  os.Getenv("PT_S3_FALLBACK_ENDPOINT"),
		Region:    os.Getenv("PT_S3_FALLBACK_REGION"),
		AccessKey: os.Getenv("PT_S3_FALLBACK_ACCESS_KEY"),
		SecretKey: os.Getenv("PT_S3_FALLBACK_SECRET_KEY"),
	}
}

// fallbackHits counts reads the fallback answered, process-wide.
var fallbackHits atomic.Uint64

// FallbackHits is how many object reads the fallback store has answered since
// the process started. While it still moves, the copy is not complete.
func FallbackHits() uint64 { return fallbackHits.Load() }

// fallbackLogFirst / fallbackLogEvery rate-limit the per-hit log line: a miss
// storm (a prefix that was never copied) must not flood the journal.
const (
	fallbackLogFirst = 50
	fallbackLogEvery = 1000
)

// maxErrorBody bounds what is kept of the primary's 404 body (an XML error of
// a few hundred bytes) so it can be handed back when the fallback misses too.
const maxErrorBody = 64 << 10

type fallbackTransport struct {
	base http.RoundTripper
	// bucket and primaryHost identify an object request: path-style
	// /<bucket>/<key> on primaryHost, or virtual-host <bucket>.<primaryHost>.
	bucket      string
	primaryHost string
	fbHost      string
	fbScheme    string
	fb          FallbackConfig
}

func newFallbackTransport(base http.RoundTripper, cfg Config, primaryHost string) (*fallbackTransport, error) {
	fbHost, fbSecure, err := splitEndpoint(cfg.Fallback.Endpoint, true)
	if err != nil {
		return nil, fmt.Errorf("s3: PT_S3_FALLBACK_ENDPOINT: %w", err)
	}
	if fbHost == "" || cfg.Fallback.SecretKey == "" {
		return nil, errors.New("s3: fallback needs PT_S3_FALLBACK_ENDPOINT, _ACCESS_KEY and _SECRET_KEY")
	}
	if strings.EqualFold(fbHost, primaryHost) {
		return nil, fmt.Errorf("s3: PT_S3_FALLBACK_ENDPOINT %q is the primary endpoint", cfg.Fallback.Endpoint)
	}
	scheme := "http"
	if fbSecure {
		scheme = "https"
	}
	region := cfg.Fallback.Region
	if region == "" {
		region = "us-east-1"
	}
	fb := cfg.Fallback
	fb.Region = region
	return &fallbackTransport{base: base, bucket: cfg.Bucket, primaryHost: primaryHost, fbHost: fbHost, fbScheme: scheme, fb: fb}, nil
}

// objectPath returns the request's path in path-style form (/<bucket>/<key>)
// when it reads one object of our bucket, and false for anything else.
func (t *fallbackTransport) objectPath(req *http.Request) (path, rawPath string, ok bool) {
	if req.Method != http.MethodGet && req.Method != http.MethodHead {
		return "", "", false
	}
	if req.URL.RawQuery != "" {
		return "", "", false
	}
	host := req.URL.Host
	switch {
	case strings.EqualFold(host, t.primaryHost):
		pre := "/" + t.bucket + "/"
		if len(req.URL.Path) > len(pre) && strings.HasPrefix(req.URL.Path, pre) {
			return req.URL.Path, req.URL.RawPath, true
		}
	case strings.EqualFold(host, t.bucket+"."+t.primaryHost):
		if len(req.URL.Path) > 1 {
			raw := req.URL.RawPath
			if raw != "" {
				raw = "/" + t.bucket + raw
			}
			return "/" + t.bucket + req.URL.Path, raw, true
		}
	}
	return "", "", false
}

// fallbackFound reports whether the fallback's answer says the object exists
// there (or is a definite answer about an existing object: a failed
// precondition, a range past its end).
func fallbackFound(status int) bool {
	return (status >= 200 && status < 400) || status == http.StatusPreconditionFailed || status == http.StatusRequestedRangeNotSatisfiable
}

func (t *fallbackTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	path, rawPath, ok := t.objectPath(req)
	resp, err := t.base.RoundTrip(req)
	if err != nil || !ok || resp.StatusCode != http.StatusNotFound {
		return resp, err
	}
	// Keep the primary's 404 to hand back if the fallback misses too.
	body, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBody))
	resp.Body.Close()
	primary404 := func() *http.Response {
		resp.Body = io.NopCloser(bytes.NewReader(body))
		resp.ContentLength = int64(len(body))
		return resp
	}

	freq := req.Clone(req.Context())
	freq.URL.Scheme = t.fbScheme
	freq.URL.Host = t.fbHost
	freq.URL.Path = path
	freq.URL.RawPath = rawPath
	freq.Host = t.fbHost
	freq.Header.Del("Authorization")
	freq.Header.Del("X-Amz-Date")
	freq.Header.Del("X-Amz-Security-Token")
	if freq.Header.Get("X-Amz-Content-Sha256") == "" {
		freq.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	}
	freq.Body = nil
	freq.GetBody = nil
	freq.ContentLength = 0
	signed := signer.SignV4(*freq, t.fb.AccessKey, t.fb.SecretKey, "", t.fb.Region)

	fresp, ferr := t.base.RoundTrip(signed)
	if ferr != nil {
		// The fallback could not be asked. That is not "absent": a 404 here
		// would become a permanent snapshot failure for an object the old
		// store may well hold. Surface the transport error (minio retries it).
		log.Printf("[s3] fallback %s %s: %v (returned as an error, not as the primary's 404)", req.Method, path, ferr)
		return nil, fmt.Errorf("s3 read-fallback to %s: %w", t.fbHost, ferr)
	}
	if fresp.StatusCode == http.StatusNotFound {
		// Absent from both: the primary's answer, exactly as without a fallback.
		io.Copy(io.Discard, io.LimitReader(fresp.Body, maxErrorBody))
		fresp.Body.Close()
		return primary404(), nil
	}
	if !fallbackFound(fresp.StatusCode) {
		// 403, 5xx…: the fallback's own error, for the same reason as above
		// (a 503 is retried by minio; nothing reads it as NoSuchKey).
		log.Printf("[s3] fallback %s %s: status %d (returned as is)", req.Method, path, fresp.StatusCode)
		fresp.Request = req
		return fresp, nil
	}
	n := fallbackHits.Add(1)
	if n <= fallbackLogFirst || n%fallbackLogEvery == 0 {
		log.Printf("[s3] fallback hit #%d: %s %s answered %d by %s", n, req.Method, path, fresp.StatusCode, t.fbHost)
	}
	// The caller sent req; it gets the answer back as if for req.
	fresp.Request = req
	return fresp, nil
}
