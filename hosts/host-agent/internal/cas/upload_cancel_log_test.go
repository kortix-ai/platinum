package cas

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// A stop-snapshot upload is cancelled when a newer stop supersedes it (pause.go
// supersedeInFlightSnapUpload). Every chunk PUT in flight at that moment returns
// `context canceled`; that is the upload being abandoned on purpose, not S3
// failing. Prod logged ~450 of them in 48 h as "[cas] PUT … attempt 1/3 failed",
// indistinguishable from a real endpoint failure. A cancelled attempt must not
// be logged as a failure and must not be retried.
func TestPutWithRetry_CancelledAttemptIsNotAFailure(t *testing.T) {
	var puts atomic.Int64
	started := make(chan struct{}, 64)
	up, _ := newCancelRig(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			_, _ = io.Copy(io.Discard, r.Body) // lets the server notice the client hang up
			puts.Add(1)
			started <- struct{}{}
			<-r.Context().Done() // hangs until the client aborts
			return
		}
		w.WriteHeader(http.StatusOK)
	}), 1)
	logs := captureLog(t)

	ctx, cancel := context.WithCancel(context.Background())
	errc := make(chan error, 1)
	go func() {
		errc <- putWithRetry(ctx, up, up.Bucket(), "test-prefix/chunks/ab/abc", []byte("x"), "application/octet-stream", time.Minute, 3)
	}()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("PUT never reached the endpoint")
	}
	cancel()
	var err error
	select {
	case err = <-errc:
	case <-time.After(5 * time.Second):
		t.Fatal("putWithRetry did not return after cancel")
	}
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	if n := puts.Load(); n != 1 {
		t.Fatalf("cancelled PUT was retried: %d attempts reached the endpoint", n)
	}
	if strings.Contains(logs.String(), "failed") {
		t.Fatalf("cancelled attempt was logged as a failure:\n%s", logs.String())
	}
}

// The other side of the line: a per-attempt timeout with the caller still
// waiting is a real failure, and it is still logged and retried.
func TestPutWithRetry_PerTryTimeoutIsStillLoggedAndRetried(t *testing.T) {
	var puts atomic.Int64
	up, _ := newCancelRig(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if r.Method == http.MethodPut && puts.Add(1) == 1 {
			<-r.Context().Done() // first attempt stalls past its per-try deadline
			return
		}
		w.Header().Set("ETag", `"x"`)
		w.WriteHeader(http.StatusOK)
	}), 1)
	logs := captureLog(t)

	err := putWithRetry(context.Background(), up, up.Bucket(), "test-prefix/chunks/ab/abc", []byte("x"), "application/octet-stream", 200*time.Millisecond, 3)
	if err != nil {
		t.Fatalf("retry after a stalled attempt should succeed: %v", err)
	}
	if n := puts.Load(); n != 2 {
		t.Fatalf("PUT attempts = %d, want 2", n)
	}
	if !strings.Contains(logs.String(), "attempt 1/3 failed") {
		t.Fatalf("stalled attempt was not logged:\n%s", logs.String())
	}
}

// End to end through ChunkAndUpload: cancelling an upload mid-flight produces
// no PUT-failure lines at all.
func TestChunkAndUpload_CancelLogsNoPutFailures(t *testing.T) {
	up, path := newCancelRig(t, &slowS3{delay: 200 * time.Millisecond}, 64)
	logs := captureLog(t)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := ChunkAndUpload(ctx, up, path, "sbx_cancel", UploadOptions{Parallelism: 16, ManifestKey: "m"})
		done <- err
	}()
	time.Sleep(300 * time.Millisecond) // HEADs answered 404, PUTs in flight
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("ChunkAndUpload did not return after cancel")
	}
	if strings.Contains(logs.String(), "[cas] PUT") {
		t.Fatalf("cancelled upload logged PUT failures:\n%s", logs.String())
	}
}

// A dedup hit on an old chunk refreshes it with a self-copy. If the upload is
// abandoned while that copy is in flight — the caller cancels, or the parent
// deadline expires — the copy fails for that reason alone. The chunk is not
// suspect: there must be no read-back GET, no re-upload and no "refresh failed"
// line, and the upload must return the context's error.
func TestChunkAndUpload_RefreshInterruptedByCallerIsNotSuspect(t *testing.T) {
	for _, tc := range []struct {
		name string
		ctx  func() (context.Context, context.CancelFunc)
		want error
	}{
		{"cancelled", func() (context.Context, context.CancelFunc) {
			return context.WithCancel(context.Background())
		}, context.Canceled},
		{"parent deadline", func() (context.Context, context.CancelFunc) {
			return context.WithTimeout(context.Background(), 500*time.Millisecond)
		}, context.DeadlineExceeded},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var gets, puts atomic.Int64
			copying := make(chan struct{}, 4)
			up, path := newCancelRig(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.Copy(io.Discard, r.Body)
				switch {
				case r.Method == http.MethodHead:
					w.Header().Set("Last-Modified", time.Now().Add(-72*time.Hour).UTC().Format(http.TimeFormat))
					w.Header().Set("ETag", `"x"`)
					w.Header().Set("Content-Length", "1")
					w.WriteHeader(http.StatusOK)
				case r.Method == http.MethodPut && r.Header.Get("X-Amz-Copy-Source") != "":
					copying <- struct{}{}
					<-r.Context().Done() // the refresh hangs until the client goes away
				case r.Method == http.MethodGet:
					gets.Add(1)
					w.WriteHeader(http.StatusOK)
				case r.Method == http.MethodPut:
					puts.Add(1)
					w.Header().Set("ETag", `"x"`)
					w.WriteHeader(http.StatusOK)
				default:
					w.WriteHeader(http.StatusOK)
				}
			}), 1)
			logs := captureLog(t)

			ctx, cancel := tc.ctx()
			defer cancel()
			done := make(chan error, 1)
			go func() {
				_, err := ChunkAndUpload(ctx, up, path, "sbx_refresh_cancel", UploadOptions{ManifestKey: "m"})
				done <- err
			}()
			select {
			case <-copying:
			case <-time.After(5 * time.Second):
				t.Fatal("refresh copy never reached the endpoint")
			}
			if tc.want == context.Canceled {
				cancel()
			}
			var err error
			select {
			case err = <-done:
			case <-time.After(15 * time.Second):
				t.Fatal("ChunkAndUpload did not return after the upload was abandoned")
			}
			if !errors.Is(err, tc.want) {
				t.Fatalf("err = %v, want %v", err, tc.want)
			}
			if n := gets.Load(); n != 0 {
				t.Fatalf("abandoned refresh read the chunk back: %d GETs", n)
			}
			if n := puts.Load(); n != 0 {
				t.Fatalf("abandoned refresh re-uploaded or published: %d PUTs", n)
			}
			if strings.Contains(logs.String(), "refresh failed") {
				t.Fatalf("abandoned refresh logged the chunk as suspect:\n%s", logs.String())
			}
		})
	}
}
