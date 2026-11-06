package s3

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
)

func TestTransientAndThrottled(t *testing.T) {
	slow := minio.ErrorResponse{StatusCode: http.StatusServiceUnavailable, Code: "SlowDown"}
	for _, c := range []struct {
		name                 string
		err                  error
		transient, throttled bool
	}{
		{"slowdown", slow, true, true},
		{"wrapped slowdown", fmt.Errorf("put: %w", slow), true, true},
		{"429", minio.ErrorResponse{StatusCode: http.StatusTooManyRequests}, true, true},
		{"500", minio.ErrorResponse{StatusCode: 500, Code: "InternalError"}, true, false},
		{"404", minio.ErrorResponse{StatusCode: 404, Code: "NoSuchKey"}, false, false},
		{"403", minio.ErrorResponse{StatusCode: 403, Code: "AccessDenied"}, false, false},
		{"network", io.ErrUnexpectedEOF, true, false},
		{"deadline", context.DeadlineExceeded, true, false},
		{"canceled", context.Canceled, false, false},
	} {
		if got := Transient(c.err); got != c.transient {
			t.Errorf("%s: Transient = %v, want %v", c.name, got, c.transient)
		}
		if got := Throttled(c.err); got != c.throttled {
			t.Errorf("%s: Throttled = %v, want %v", c.name, got, c.throttled)
		}
	}
}

func TestRetry(t *testing.T) {
	retryBase, retryCap = time.Millisecond, 4*time.Millisecond
	t.Cleanup(func() { retryBase, retryCap = 250*time.Millisecond, 4*time.Second })
	ctx := context.Background()
	slow := minio.ErrorResponse{StatusCode: http.StatusServiceUnavailable, Code: "SlowDown"}

	n := 0
	err := Retry(ctx, 5, func(context.Context) error {
		if n++; n < 3 {
			return slow
		}
		return nil
	})
	if err != nil || n != 3 {
		t.Fatalf("recovering op: err=%v calls=%d, want nil and 3", err, n)
	}

	n = 0
	err = Retry(ctx, 5, func(context.Context) error { n++; return slow })
	if !Throttled(err) || n != 5 {
		t.Fatalf("throttled op: err=%v calls=%d, want SlowDown after 5", err, n)
	}

	n = 0
	missing := minio.ErrorResponse{StatusCode: 404, Code: "NoSuchKey"}
	err = Retry(ctx, 5, func(context.Context) error { n++; return missing })
	if n != 1 || minio.ToErrorResponse(err).Code != "NoSuchKey" {
		t.Fatalf("missing key: err=%v calls=%d, want one call", err, n)
	}

	cctx, cancel := context.WithCancel(ctx)
	n = 0
	err = Retry(cctx, 5, func(context.Context) error { n++; cancel(); return slow })
	if n != 1 || err == nil {
		t.Fatalf("canceled ctx: err=%v calls=%d, want one call", err, n)
	}
}

func TestBackoffBounds(t *testing.T) {
	for a := 1; a <= 8; a++ {
		want := min(retryBase<<(a-1), retryCap)
		for range 50 {
			if d := Backoff(a); d < want/2 || d > want {
				t.Fatalf("Backoff(%d) = %s, want in [%s, %s]", a, d, want/2, want)
			}
		}
	}
	if Backoff(0) != 0 {
		t.Fatal("Backoff(0) != 0")
	}
}
