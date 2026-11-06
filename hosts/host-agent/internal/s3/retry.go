package s3

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"syscall"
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

// RetryAttempts is Retry's default number of rounds for a transient error
// that is not a ServerFailure (a request cut by its deadline); a
// ServerFailure gets ServerRounds.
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
//
// A ServerFailure gets at least ServerRounds rounds with ServerWait between
// them: the patience minio's 10 sends used to give these calls.
func Retry(ctx context.Context, attempts int, op func(context.Context) error) error {
	var err error
	for a := 0; ; a++ {
		if a > 0 {
			d := Backoff(a)
			if ServerFailure(err) {
				d = ServerWait(err, a)
			}
			if SleepCtx(ctx, d) != nil {
				return err
			}
		}
		if err = op(ctx); err == nil || ctx.Err() != nil || !Transient(err) || a+1 >= Rounds(err, attempts) {
			return err
		}
	}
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
	return !tlsFailure(err)
}

// tlsFailure reports a refused certificate or a TLS handshake that cannot
// succeed: sending again cannot change the answer, so it fails fast.
func tlsFailure(err error) bool {
	var ua x509.UnknownAuthorityError
	var ci x509.CertificateInvalidError
	var hn x509.HostnameError
	var cv *tls.CertificateVerificationError
	var rh tls.RecordHeaderError
	return errors.As(err, &ua) || errors.As(err, &ci) || errors.As(err, &hn) || errors.As(err, &cv) || errors.As(err, &rh)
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

// ServerRounds is how many rounds a retry loop gives a request the bucket
// itself failed (ServerFailure), however few it allows for other errors.
//
// The loops in this agent were sized on top of minio's 10 sends, which gave
// each round ~3-4 s of patience for a 5xx or SlowDown. With ClientAttempts
// that patience has to come from the loop: six rounds with ServerWait between
// them wait 5.75-11.5 s in all (9-18 s while throttled) and send at most 12
// requests, where three rounds of ten sends could send 30.
const ServerRounds = 6

// ServerFailure reports a request the bucket or the network refused: a 408,
// 429, 499 or 5xx, a retryable error code, or a network error. A stall cut
// by the caller's deadline, a canceled request, a missing key and a local
// error (bad bytes, a failed write) are not, and neither is a TLS failure
// (a refused certificate fails the same way every time).
func ServerFailure(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || tlsFailure(err) {
		return false
	}
	if r, ok := errorResponse(err); ok && (r.StatusCode != 0 || r.Code != "") {
		return Transient(err)
	}
	var ne net.Error
	return errors.As(err, &ne) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.EOF) ||
		errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.ECONNREFUSED)
}

// Rounds is how many rounds err gets in a loop that allows base rounds for
// other errors.
func Rounds(err error, base int) int {
	if ServerFailure(err) {
		return max(base, ServerRounds)
	}
	return base
}

// ServerWait is the pause before round attempt (>= 1) after a ServerFailure:
// 0.25-0.5 s, 0.5-1 s, 1-2 s, then 2-4 s; a throttled request starts at
// 1-2 s, since the bucket asked for fewer requests.
func ServerWait(err error, attempt int) time.Duration {
	if Throttled(err) {
		return Backoff(attempt + 3)
	}
	return Backoff(attempt + 1)
}

// SleepCtx waits d, or until ctx ends.
func SleepCtx(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
