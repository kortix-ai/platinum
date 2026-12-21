package s3

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"time"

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
//
// A fallback that cannot answer never hands back the old store's own response
// (its region header or <Region> would reach minio's region cache for the
// primary bucket when PT_S3_REGION is empty; its wording could read as
// "absent"). Instead a synthetic ReadFallbackFailed: 503 for what may pass (a
// 5xx, a 429, a transport error or a timeout: minio and pts3.Transient retry
// it), 424 for what will not (403, a redirect) and while the breaker is open.
// Five failures in a row open a 15 s breaker. Not covered: the cell storage
// gateway (cell_s3_forward.go) signs its own requests; US runs no cells.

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

// fallbackHits counts reads the fallback answered, process-wide;
// fallbackFails the reads it could not answer.
var (
	fallbackHits    atomic.Uint64
	fallbackFails   atomic.Uint64
	breakerRefusals atomic.Uint64
)

// FallbackHits is how many object reads the fallback store has answered since
// the process started. While it still moves, the copy is not complete.
func FallbackHits() uint64 { return fallbackHits.Load() }

// FallbackFailures is how many reads the fallback could not answer.
func FallbackFailures() uint64 { return fallbackFails.Load() }

// fallbackSummaryEvery is how often a summary line is logged while the counts
// move: the per-hit line goes quiet after fallbackLogFirst, so "no hits for
// 72 h" is read from these lines (they stop when nothing moves).
const fallbackSummaryEvery = 10 * time.Minute

// breakerAfter consecutive failures open the breaker for breakerOpen. While
// it is open a miss is answered without asking; the first miss after the
// window asks again (a failure reopens it, an answer closes it).
//
// fallbackHeaderTimeout bounds one fallback attempt until its response
// headers: a store that drops packets must count as failing (and open the
// breaker) rather than spend each caller's whole deadline (30 s dial
// timeout, dial.go) without a trace.
var (
	breakerAfter          int32 = 5
	breakerOpen                 = 15 * time.Second
	fallbackHeaderTimeout       = 3 * time.Second
)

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

	consecFails atomic.Int32
	openUntil   atomic.Int64 // unix nanos; the breaker answers 424 until then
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
	return &fallbackTransport{base: base, bucket: cfg.Bucket, primaryHost: stripDefaultPort(primaryHost), fbHost: fbHost, fbScheme: scheme, fb: fb}, nil
}

// stripDefaultPort drops :443 and :80: minio leaves them out of the request's
// host, so "s3.example:443" in PT_S3_ENDPOINT must still match it.
func stripDefaultPort(h string) string {
	return strings.TrimSuffix(strings.TrimSuffix(h, ":443"), ":80")
}

// startFallbackSummary logs the counts every fallbackSummaryEvery while they move.
func startFallbackSummary() {
	go func() {
		var lastH, lastF uint64
		for range time.Tick(fallbackSummaryEvery) {
			h, f := FallbackHits(), FallbackFailures()
			if h != lastH || f != lastF {
				log.Printf("[s3] fallback summary: hits=%d (+%d) failures=%d (+%d) in the last %s", h, h-lastH, f, f-lastF, fallbackSummaryEvery)
				lastH, lastF = h, f
			}
		}
	}()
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
	host := stripDefaultPort(req.URL.Host)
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
	switch status {
	case http.StatusOK, http.StatusPartialContent, http.StatusNotModified,
		http.StatusPreconditionFailed, http.StatusRequestedRangeNotSatisfiable:
		return true
	}
	return false
}

// failedResponse is the synthetic answer for a read the fallback could not
// settle: no region header, no body of the old store's, no "absent" wording
// (hosts.ts PERMANENT_SNAPSHOT_FETCH_FAILURE).
func failedResponse(req *http.Request, status int, why string) *http.Response {
	body := []byte("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Error><Code>ReadFallbackFailed</Code><Message>the object is absent from the primary store and the read fallback store could not answer: " + why + "</Message></Error>")
	if req.Method == http.MethodHead {
		body = nil
	}
	return &http.Response{
		Status: fmt.Sprintf("%d %s", status, http.StatusText(status)), StatusCode: status,
		Proto: "HTTP/1.1", ProtoMajor: 1, ProtoMinor: 1,
		Header:        http.Header{"Content-Type": {"application/xml"}},
		Body:          io.NopCloser(bytes.NewReader(body)),
		ContentLength: int64(len(body)),
		Request:       req,
	}
}

// fallbackFailed counts one failed attempt (it may open the breaker) and
// answers it: 503 when retrying may help, 424 when it will not.
func (t *fallbackTransport) fallbackFailed(req *http.Request, path, why string, retryable bool) *http.Response {
	status := http.StatusFailedDependency
	if retryable {
		status = http.StatusServiceUnavailable
	}
	n := fallbackFails.Add(1)
	if n <= fallbackLogFirst || n%fallbackLogEvery == 0 {
		log.Printf("[s3] fallback failure #%d: %s %s on %s: %s (answered %d, not as absent)", n, req.Method, path, t.fbHost, why, status)
	}
	if t.consecFails.Add(1) >= breakerAfter {
		t.openUntil.Store(time.Now().Add(breakerOpen).UnixNano())
	}
	return failedResponse(req, status, why)
}

// cancelOnClose cancels the fallback attempt's context once its body is done.
type cancelOnClose struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (c cancelOnClose) Close() error { err := c.ReadCloser.Close(); c.cancel(); return err }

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

	if time.Now().UnixNano() < t.openUntil.Load() {
		// Not an attempt: neither counted nor extending the window, or a host
		// that misses every few seconds would keep the breaker open for good.
		if n := breakerRefusals.Add(1); n <= fallbackLogFirst || n%fallbackLogEvery == 0 {
			log.Printf("[s3] fallback breaker open: %s %s answered 424 without asking %s (#%d)", req.Method, path, t.fbHost, n)
		}
		return failedResponse(req, http.StatusFailedDependency, "breaker open after repeated failures"), nil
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

	actx, acancel := context.WithCancel(req.Context())
	timedOut := atomic.Bool{}
	timer := time.AfterFunc(fallbackHeaderTimeout, func() { timedOut.Store(true); acancel() })
	fresp, ferr := t.base.RoundTrip(signed.WithContext(actx))
	if !timer.Stop() && ferr == nil {
		// The headers came in just as the deadline fired: actx is already
		// cancelled, and reading this body would fail with context.Canceled,
		// which nothing retries. Treat it as the timeout it nearly was.
		fresp.Body.Close()
		acancel()
		return t.fallbackFailed(req, path, fmt.Sprintf("no answer within %s", fallbackHeaderTimeout), true), nil
	}
	if ferr != nil {
		acancel()
		// The fallback could not be asked. That is not "absent": a 404 here
		// would become a permanent snapshot failure for an object the old
		// store may well hold.
		if req.Context().Err() != nil && !timedOut.Load() {
			return nil, ferr // the caller gave up; not the fallback's failure
		}
		why := "transport error"
		if timedOut.Load() {
			why = fmt.Sprintf("no answer within %s", fallbackHeaderTimeout)
		}
		return t.fallbackFailed(req, path, why, true), nil
	}
	fresp.Body = cancelOnClose{fresp.Body, acancel}
	if fresp.StatusCode == http.StatusNotFound {
		// Absent from both: the primary's answer, exactly as without a fallback.
		io.Copy(io.Discard, io.LimitReader(fresp.Body, maxErrorBody))
		fresp.Body.Close()
		t.consecFails.Store(0)
		return primary404(), nil
	}
	if !fallbackFound(fresp.StatusCode) {
		// 403, 5xx, 3xx…: never handed back as is (its region header or body
		// would reach minio's region cache and the callers' error matching).
		io.Copy(io.Discard, io.LimitReader(fresp.Body, maxErrorBody))
		fresp.Body.Close()
		retryable := fresp.StatusCode >= 500 || fresp.StatusCode == http.StatusTooManyRequests
		return t.fallbackFailed(req, path, fmt.Sprintf("status %d", fresp.StatusCode), retryable), nil
	}
	t.consecFails.Store(0)
	n := fallbackHits.Add(1)
	if n <= fallbackLogFirst || n%fallbackLogEvery == 0 {
		log.Printf("[s3] fallback hit #%d: %s %s answered %d by %s", n, req.Method, path, fresp.StatusCode, t.fbHost)
	}
	// The caller sent req; it gets the answer back as if for req.
	fresp.Request = req
	return fresp, nil
}
