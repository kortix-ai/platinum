package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// The CP answers a sub_path mount's head with a retryable 503 while it
// derives the folder image of a new head (prod: a volume.sync failed on its
// first attempt and paged, and the file arrived ~45 s later).
const volDerivingBody = `{"error":"the sub_path image of the head is still being derived","code":"unavailable","retryable":true,"retry_after":2}`

func volFakeHeadCP(t *testing.T, deriving int) *atomic.Int32 {
	t.Helper()
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if n := calls.Add(1); deriving < 0 || int(n) <= deriving {
			w.WriteHeader(http.StatusServiceUnavailable)
			fmt.Fprint(w, volDerivingBody)
			return
		}
		fmt.Fprint(w, `{"head":{"commitId":"c_2","imageSha":"img","indexSha":"idx"}}`)
	}))
	t.Cleanup(srv.Close)
	prevURL, prevID := cpURL, hostID
	prevB, prevD, prevM := volHeadDeriveBudget, volHeadDeriveDelay, volHeadDeriveMax
	cpURL, hostID = srv.URL, "host_t"
	volHeadDeriveBudget, volHeadDeriveDelay, volHeadDeriveMax = 300*time.Millisecond, 10*time.Millisecond, 20*time.Millisecond
	t.Cleanup(func() {
		cpURL, hostID = prevURL, prevID
		volHeadDeriveBudget, volHeadDeriveDelay, volHeadDeriveMax = prevB, prevD, prevM
	})
	return &calls
}

func TestVolHeadWaitsOutTheSubPathDerive(t *testing.T) {
	calls := volFakeHeadCP(t, 2)
	hr, err := (volCP{}).AwaitSettledHead(context.Background(), "vm_1", "", 0)
	if err != nil {
		t.Fatalf("head read failed on a derive the CP finishes: %v", err)
	}
	if hr.Head.CommitID != "c_2" || calls.Load() != 3 {
		t.Fatalf("head=%+v calls=%d, want c_2 after 3 calls", hr.Head, calls.Load())
	}
}

func TestVolHeadDeriveTimeoutDefersTheSync(t *testing.T) {
	volFakeHeadCP(t, -1)
	_, err := (volCP{}).AwaitSettledHead(context.Background(), "vm_1", "", 0)
	if !errors.Is(err, errVolHeadDeriving) {
		t.Fatalf("err = %v, want errVolHeadDeriving", err)
	}
	// As volSync wraps it: a deferral the host retries, not a failed command.
	if d, again := volSyncDeferred(fmt.Errorf("sync: head: %w", err)); d != "deriving" || !again {
		t.Fatalf("deferred=%q again=%v, want deriving/true", d, again)
	}
	// A cancel (stop, delete) ends the wait at once.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := (volCP{}).AwaitSettledHead(ctx, "vm_1", "", 0); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
}
