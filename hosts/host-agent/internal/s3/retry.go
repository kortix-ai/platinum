package s3

import (
	"context"
	"crypto/x509"
	"errors"
	"math/rand/v2"
	"net/http"
	"time"

	"github.com/minio/minio-go/v7"
)

// ClientAttempts is how many times the minio client sends one request before
// it returns the error: the first send and one retry, which absorbs a pooled
// connection the server already closed.
//
// minio's own default is 10 sends with up to 1 s between them, and it sat
// under every retry loop in this agent. The volume store's PUT is 4 rounds of
// up to 3 hedged requests, so while the bucket answered 503 SlowDown one small
// PUT could send 50-90 requests, which is the load the bucket was asking us to
// shed. The loops that call S3 own the retry policy (how many rounds, how long
// between them, whether to hedge); calls that had no loop of their own retry
// through Retry below.
//
// minio reads this from a package variable, so it applies to every client in
// the process. Set at init, before any request can read it.
const ClientAttempts = 2

func init() { minio.MaxRetry = ClientAttempts }

// RetryAttempts is Retry's default number of rounds. With the backoff below
// the last round starts 2-4 s after the first, the span minio's 10 sends used
// to cover for the calls that relied on them.
const RetryAttempts = 5

var (
	retryBase = 250 * time.Millisecond
	retryCap  = 4 * time.Second
)

// Backoff is the wait before round attempt (1 for the first retry): it
// doubles from retryBase up to retryCap, and the upper half is random so
// requests that failed together do not retry together.
func Backoff(attempt int) time.Duration {
	if attempt < 1 {
		return 0
	}
	d := retryBase << min(attempt-1, 16)
	if d > retryCap || d <= 0 {
		d = retryCap
	}
	return d/2 + rand.N(d/2+1)
}

// SleepBackoff waits Backoff(attempt), or until ctx ends.
func SleepBackoff(ctx context.Context, attempt int) error {
	t := time.NewTimer(Backoff(attempt))
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Retry runs op until it succeeds, fails with an error Transient rejects, ctx
// ends, or attempts rounds are spent, backing off between rounds. It returns
// op's last error.
func Retry(ctx context.Context, attempts int, op func(context.Context) error) error {
	var err error
	for a := 0; a < attempts; a++ {
		if a > 0 {
			if SleepBackoff(ctx, a) != nil {
				return err
			}
		}
		if err = op(ctx); err == nil || ctx.Err() != nil || !Transient(err) {
			return err
		}
	}
	return err
}

// errorResponse finds minio's response error in err's chain. minio's own
// ToErrorResponse only looks at err itself.
func errorResponse(err error) (minio.ErrorResponse, bool) {
	var r minio.ErrorResponse
	if errors.As(err, &r) {
		return r, true
	}
	return minio.ErrorResponse{}, false
}

// retryableCodes are the S3 error codes minio retries.
var retryableCodes = map[string]bool{
	"RequestError": true, "RequestTimeout": true, "Throttling": true, "ThrottlingException": true,
	"RequestLimitExceeded": true, "RequestThrottled": true, "InternalError": true,
	"ExpiredToken": true, "ExpiredTokenException": true, "SlowDown": true,
}

// Transient reports whether a failed S3 request is worth sending again: the
// cases minio retries (a 408, 429, 499 or 5xx, a retryable error code, a
// network error) and a per-request deadline. A 4xx such as a missing key or
// a refused credential, and a canceled context, are not.
func Transient(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) {
		return false
	}
	if r, ok := errorResponse(err); ok && (r.StatusCode != 0 || r.Code != "") {
		switch s := r.StatusCode; {
		case s == http.StatusRequestTimeout, s == http.StatusTooManyRequests, s == 499, s >= 500:
			return true
		}
		return retryableCodes[r.Code]
	}
	var ua x509.UnknownAuthorityError
	return !errors.As(err, &ua)
}

// Throttled reports a request the bucket refused to slow us down: a 503, a
// 429, or a throttling error code. More requests are the wrong answer to it.
func Throttled(err error) bool {
	r, ok := errorResponse(err)
	if !ok {
		return false
	}
	switch r.Code {
	case "SlowDown", "Throttling", "ThrottlingException", "RequestLimitExceeded", "RequestThrottled":
		return true
	}
	return r.StatusCode == http.StatusServiceUnavailable || r.StatusCode == http.StatusTooManyRequests
}
