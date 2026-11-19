package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// A deploy-hosts roll restarts the agent. Prod, 2026-10-17 00:17:24 on 51.158.248.122:
// a create claimed in the agent's last poll was acked and then never run, so it sat
// in_progress while the client's wait ran out on a box that never booted. These tests
// pin the three things that close it: shutdown aborts the long poll (the CP then claims
// nothing), a dispatched command is counted before its goroutine runs (the drain waits
// for it), and a new agent asks the CP to give back what its predecessor held.

// The drain must see a command the instant it is dispatched. With one P the spawned
// goroutine cannot run until this one blocks, which is exactly the window prod hit: a
// count taken inside the goroutine is still 0 when main calls the drain.
func TestDispatchIsCountedBeforeItsGoroutineRuns(t *testing.T) {
	defer runtime.GOMAXPROCS(runtime.GOMAXPROCS(1))
	var finished atomic.Bool
	c := hostCommand{ID: "cmd_dispatch_count", Op: "sandbox.create"}
	dispatchHostCommand(context.Background(), c, func(_ context.Context, _ hostCommand) {
		time.Sleep(150 * time.Millisecond)
		finished.Store(true)
	})
	if left := drainInFlightCommands(5 * time.Second); left != 0 {
		t.Fatalf("drain abandoned %d command(s)", left)
	}
	if !finished.Load() {
		t.Fatal("drain returned before the dispatched command finished: it counted 0, and the process would have exited with the command claimed and never run")
	}
}

// A shutdown during a long poll must abort the request, so the CP - which claims nothing
// for a client that has gone - leaves the command pending for the next agent.
func TestShutdownDuringALongPollClaimsNothing(t *testing.T) {
	var polled = make(chan struct{}, 1)
	var claimed, sawGone atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/commands/poll"):
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			fmt.Fprint(w, " ")
			w.(http.Flusher).Flush()
			select {
			case polled <- struct{}{}:
			default:
			}
			select {
			case <-r.Context().Done():
				sawGone.Store(true) // the CP's guard: no claim for a client that left
				return
			case <-time.After(600 * time.Millisecond):
			}
			claimed.Store(true)
			fmt.Fprint(w, `[{"id":"cmd_poll_shutdown","op":"sandbox.create"}]`)
		default:
			w.WriteHeader(http.StatusOK)
			fmt.Fprint(w, `{}`)
		}
	}))
	defer srv.Close()
	prevURL, prevHost, prevRunner := cpURL, hostID, hostCommandRunner
	defer func() { cpURL, hostID, hostCommandRunner = prevURL, prevHost, prevRunner }()
	cpURL, hostID = srv.URL, "host_poll_shutdown"
	var ran atomic.Int32
	hostCommandRunner = func(_ context.Context, _ hostCommand) { ran.Add(1) }

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { pollLoop(ctx); close(done) }()
	select {
	case <-polled:
	case <-time.After(5 * time.Second):
		t.Fatal("the poll never reached the server")
	}
	cancel() // SIGTERM
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("pollLoop did not return after shutdown")
	}
	time.Sleep(800 * time.Millisecond) // past the point the server would have claimed
	if claimed.Load() || ran.Load() != 0 {
		t.Fatalf("a poll in flight at shutdown still claimed (%v) / ran (%d) a command: an exiting agent took work it will not do", claimed.Load(), ran.Load())
	}
	if !sawGone.Load() {
		t.Fatal("the server never saw the client go away: shutdown did not abort the long poll")
	}
}

// A new agent tells the CP to give back its predecessor's claims, at the documented path.
func TestNewAgentReleasesItsPredecessorsClaims(t *testing.T) {
	var path atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path.Store(r.Method + " " + r.URL.Path)
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"retried":0,"failed":1,"ops":["sandbox.create"]}`)
	}))
	defer srv.Close()
	prevURL, prevHost := cpURL, hostID
	defer func() { cpURL, hostID = prevURL, prevHost }()
	cpURL, hostID = srv.URL, "host_release_claims"
	releasePreviousAgentClaims()
	if got, _ := path.Load().(string); got != "POST /internal/hosts/host_release_claims/commands/release-claims" {
		t.Fatalf("release went to %q", got)
	}
}

// An older CP has no such route: startup must go on.
func TestReleaseClaimsToleratesAnOlderControlPlane(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()
	prevURL, prevHost := cpURL, hostID
	defer func() { cpURL, hostID = prevURL, prevHost }()
	cpURL, hostID = srv.URL, "host_release_404"
	releasePreviousAgentClaims() // must not panic or block
}

// Source guard: main releases the predecessor's claims after the marker reconcile and
// before it starts polling.
func TestReleaseClaimsRunsBeforeThePollLoop(t *testing.T) {
	src, err := osReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	rec := strings.Index(s, "\treconcileOrphanedCommands()\n")
	rel := strings.Index(s, "\treleasePreviousAgentClaims()\n")
	poll := strings.Index(s, "\tpollLoop(ctx)\n")
	if rec < 0 || rel < 0 || poll < 0 || !(rec < rel && rel < poll) {
		t.Fatal("main must call releasePreviousAgentClaims after reconcileOrphanedCommands and before pollLoop")
	}
}
