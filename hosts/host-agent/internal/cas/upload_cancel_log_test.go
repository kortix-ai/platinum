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
