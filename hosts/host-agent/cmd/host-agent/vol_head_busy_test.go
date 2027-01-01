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

// volBusyHeadCP is a CP that sheds every head read with the given answer
// (status 0: it stalls until the read gives up).
func volBusyHeadCP(t *testing.T, status int, body string) *atomic.Int32 {
	t.Helper()
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if status == 0 {
			<-r.Context().Done()
			return
		}
		w.WriteHeader(status)
		fmt.Fprint(w, body)
	}))
	t.Cleanup(srv.Close)
	prevURL, prevID, prevSlack := cpURL, hostID, volHeadReadSlack
	cpURL, hostID, volHeadReadSlack = srv.URL, "host_t", 200*time.Millisecond
	t.Cleanup(func() { cpURL, hostID, volHeadReadSlack = prevURL, prevID, prevSlack })
	return &calls
}

// A CP whose database stalled (prod: CONNECT_TIMEOUT to the database for a
// minute) sheds the head read with a 503 that does not ask for a retry, or
// does not answer it inside its budget. Either failed the sync, which paged;
// it is a deferral the host retries, once the hold is let go.
func TestVolHeadBusyCPDefersTheSync(t *testing.T) {
	for name, c := range map[string]struct {
		status int
		body   string
	}{
		"db reset":     {503, `{"error":"database connection reset, retry","code":"unavailable"}`},
		"overloaded":   {503, `{"error":"overloaded, retry","code":"overloaded"}`},
		"auth db down": {503, `{"error":"could not verify your credentials right now","code":"auth_unavailable"}`},
		"stalled":      {0, ""},
	} {
		t.Run(name, func(t *testing.T) {
			calls := volBusyHeadCP(t, c.status, c.body)
			_, err := (volCP{}).AwaitSettledHead(context.Background(), "vm_1", "", 0)
			if !errors.Is(err, errVolHeadBusy) {
				t.Fatalf("err = %v, want errVolHeadBusy", err)
			}
			if n := calls.Load(); n != 1 {
				t.Fatalf("%d head reads, want 1: none is retried under the hold", n)
			}
			if d, again := volSyncDeferred(fmt.Errorf("sync: head: %w", err)); d != "cp_busy" || !again {
				t.Fatalf("deferred=%q again=%v, want cp_busy/true", d, again)
			}
		})
	}
	// The caller's own end (stop, delete, a yield) is not the CP's.
	volBusyHeadCP(t, 0, "")
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := (volCP{}).AwaitSettledHead(ctx, "vm_1", "", 0); errors.Is(err, errVolHeadBusy) || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v, want the caller's context.DeadlineExceeded", err)
	}
	// Any other 503 of the route still fails.
	volBusyHeadCP(t, 503, `{"error":"no such mount","code":"not_found"}`)
	if _, err := (volCP{}).AwaitSettledHead(context.Background(), "vm_1", "", 0); errors.Is(err, errVolHeadBusy) || err == nil {
		t.Fatalf("err = %v, want a plain failure", err)
	}
}

// The whole sync: a stalled head read ends it deferred, with the mount's
// commits released and a follow-up sync scheduled.
func TestVolSyncStalledHeadDefersAndRetries(t *testing.T) {
	prevRun, prevMin, prevSlack := volSyncRetryRun, volSyncRetryMin, volHeadReadSlack
	retried := make(chan string, 1)
	volSyncRetryRun = func(_, m string) { retried <- m }
	volSyncRetryMin, volHeadReadSlack = 20*time.Millisecond, 200*time.Millisecond
	t.Cleanup(func() { volSyncRetryRun, volSyncRetryMin, volHeadReadSlack = prevRun, prevMin, prevSlack })

	rig := newSettleRig(t, "sbx_busy", "vm_busy", false)
	rig.head = func(w http.ResponseWriter, r *http.Request, waitMs int) { <-r.Context().Done() }
	r, msg := rig.run()
	if msg != "" || r["deferred"] != "cp_busy" {
		t.Fatalf("result = %v (failure %q), want deferred=cp_busy", r, msg)
	}
	rig.mu.Lock()
	held := rig.held
	rig.mu.Unlock()
	if held {
		t.Fatal("the deferred sync left the mount's commits held")
	}
	select {
	case m := <-retried:
		if m != rig.mount {
			t.Fatalf("follow-up for %s, want %s", m, rig.mount)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no follow-up sync was scheduled")
	}
}
