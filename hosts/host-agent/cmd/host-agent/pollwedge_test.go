package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// THE WEDGE. A keep-alive connection the far end half-closed: the agent writes a
// request and nothing ever comes back. The poll loop is SEQUENTIAL, so before this was
// bounded it froze ALL command pickup until the client timeout — measured live as a
// 27.7s queue delay on a spawn. The fix at the time was a 3s whole-request timeout.
//
// Long-polling would normally force that bound back up, because a held-open poll and a
// dead socket are both just silence. The design breaks the tie by having the CP flush
// response HEADERS immediately and stream the body: liveness is proven by headers, the
// result arrives in the body. That lets ResponseHeaderTimeout stay tight (3s) while the
// body waits up to pollWaitMs.
//
// These tests drive the REAL pollClient/pollTransport the agent uses.

// A server that accepts and never writes anything — the wedge.
func wedgedServer(t *testing.T) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-r.Context().Done() // never respond
	}))
}

// A server that behaves like the real CP: headers now, body after `delay`.
func longPollServer(t *testing.T, delay time.Duration, payload string) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush() // headers on the wire immediately
		time.Sleep(delay)
		fmt.Fprint(w, payload)
	}))
}

func TestWedgedConnectionDetectedFast(t *testing.T) {
	srv := wedgedServer(t)
	defer srv.Close()

	start := time.Now()
	req, _ := http.NewRequest("POST", srv.URL, nil)
	resp, err := pollClient.Do(req)
	if err == nil {
		resp.Body.Close()
		t.Fatal("expected the wedged connection to error, got a response")
	}
	elapsed := time.Since(start)

	// Must be bounded by the HEADER timeout, not the whole-request timeout. If this
	// regresses to pollTimeout the original 27.7s freeze is back in a new costume.
	if elapsed > pollHeaderTimeout+2*time.Second {
		t.Fatalf("wedge detected after %v; expected ~%v (ResponseHeaderTimeout)", elapsed, pollHeaderTimeout)
	}
	if elapsed >= pollTimeout {
		t.Fatalf("wedge took the FULL request timeout (%v) — header timeout is not in effect", elapsed)
	}
	t.Logf("wedge detected in %v (header timeout %v, request timeout %v)", elapsed, pollHeaderTimeout, pollTimeout)
}

func TestLongPollBodyIsNotCutOffByHeaderTimeout(t *testing.T) {
	// The other half of the contract: a legitimate wait far longer than the header
	// timeout must succeed. If ResponseHeaderTimeout were applied to the whole response
	// every long-poll would fail and the agent would fall back to its error backoff —
	// silently reverting to a slow poll while logging an error every cycle.
	delay := pollHeaderTimeout * 2
	srv := longPollServer(t, delay, `[{"id":"cmd_1"}]`)
	defer srv.Close()

	start := time.Now()
	var out []hostCommand
	if err := postJSONClient(pollClient, "", nil, &out); err == nil {
		t.Fatal("expected failure: empty path should not resolve against the CP URL")
	}

	// Drive the real transport directly against the test server.
	req, _ := http.NewRequest("POST", srv.URL, nil)
	resp, err := pollClient.Do(req)
	if err != nil {
		t.Fatalf("legitimate long-poll failed after %v: %v", time.Since(start), err)
	}
	defer resp.Body.Close()
	buf := make([]byte, 64)
	n, _ := resp.Body.Read(buf)
	elapsed := time.Since(start)

	if elapsed < delay {
		t.Fatalf("body arrived in %v, expected to wait ~%v", elapsed, delay)
	}
	if string(buf[:n]) != `[{"id":"cmd_1"}]` {
		t.Fatalf("body = %q", string(buf[:n]))
	}
	t.Logf("long-poll body waited %v with a %v header timeout — no false failure", elapsed, pollHeaderTimeout)
}

func TestPollTransportIsIsolated(t *testing.T) {
	// The tight header timeout must apply ONLY to the command poll. Applying it to
	// DefaultTransport would break every other call — snapshot uploads and build-log
	// posts legitimately take longer than 3s to produce headers.
	if pollTransport.ResponseHeaderTimeout != pollHeaderTimeout {
		t.Fatalf("pollTransport.ResponseHeaderTimeout = %v, want %v", pollTransport.ResponseHeaderTimeout, pollHeaderTimeout)
	}
	def, ok := http.DefaultTransport.(*http.Transport)
	if !ok {
		t.Skip("DefaultTransport is not *http.Transport")
	}
	if def.ResponseHeaderTimeout != 0 {
		t.Fatalf("DefaultTransport was mutated: ResponseHeaderTimeout = %v", def.ResponseHeaderTimeout)
	}
}

func TestWedgeBoundIsNoWorseThanBeforeLongPolling(t *testing.T) {
	// The 3s bound was chosen deliberately after a real incident. Long-polling must not
	// silently give it back.
	const preLongPollBound = 3 * time.Second
	if pollHeaderTimeout > preLongPollBound {
		t.Fatalf("wedge detection %v is worse than the %v bound established before long-polling",
			pollHeaderTimeout, preLongPollBound)
	}
}
