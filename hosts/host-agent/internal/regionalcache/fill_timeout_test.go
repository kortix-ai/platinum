package regionalcache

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

// A fill that misses its own write budget means the node is BUSY, not broken.
//
// PROD 2026-09-19: every transport-class failure — including the
// context.DeadlineExceeded raised by FillTimeout itself — accumulated toward
// defaultOpenAfter and then stood the endpoint down for defaultFillOpenFor. So
// three slow writes bought a 30 s blackout on every subsequent fill. A stop
// snapshot publishes its memory dump as 1,700-4,000 chunks over 20-60 s, so one
// window swallowed a contiguous slice of a single sandbox's dump and those
// chunks never entered the region at all. Measured across the fleet: ~111k
// chunks/day lost this way, with ~30% of uploads losing 5-50% of their chunks —
// while the node itself recorded zero refusals, because the writes were never
// sent. The node has a name for the same condition (503 + Retry-After: 1) and
// that path already opens only the 1 s window; a client-side timeout is the same
// event noticed one hop earlier.

// noJitter pins the suppression window to its nominal duration so these tests
// assert the policy, not the +/-30% spread.
func noJitter(d time.Duration) time.Duration { return d }

func TestASlowFillIsBlamedAsBusyNotBroken(t *testing.T) {
	class, blame := classifyFillRequestErr(context.Background(), fmt.Errorf("Put: %w", context.DeadlineExceeded))
	if !blame {
		t.Fatal("a timeout told us nothing? it is the endpoint's slowness, so it must be blamed on the endpoint")
	}
	if class != fillFailureSlow {
		t.Fatalf("class=%v, want fillFailureSlow — charging a slow node to the transport class "+
			"is what bought a 30 s blackout for three slow writes", class)
	}
}

func TestAnUnreachableEndpointIsStillTransport(t *testing.T) {
	class, blame := classifyFillRequestErr(context.Background(), errors.New("dial tcp: connection refused"))
	if !blame || class != fillFailureTransport {
		t.Fatalf("class=%v blame=%v — a node we cannot reach must still earn the long stand-down", class, blame)
	}
}

func TestACallerThatWalkedAwayDoesNotBlameTheEndpoint(t *testing.T) {
	parent, cancel := context.WithCancel(context.Background())
	cancel()
	if _, blame := classifyFillRequestErr(parent, context.Canceled); blame {
		t.Fatal("a cancelled caller was charged to the endpoint — a shutdown would open a window on a healthy node")
	}
}

func TestOneSlowFillDoesNotOpenAnyWindow(t *testing.T) {
	now := time.Now()
	e := &endpointState{}
	e.fillFailure(now, fillFailureSlow, 3, noJitter)
	if !e.availableForFill(now.Add(time.Millisecond)) {
		t.Fatal("a single slow chunk stood the endpoint down — every chunk behind it in the same " +
			"burst pays for one unlucky write")
	}
}

// The window-duration guards. These are what actually regress if someone
// re-routes timeouts back through the transport class.

func TestThreeSlowFillsDoNotBlackOutTheEndpoint(t *testing.T) {
	now := time.Now()
	e := &endpointState{}
	for i := 0; i < 3; i++ {
		e.fillFailure(now, fillFailureSlow, 3, noJitter)
	}
	if !e.availableForFill(now.Add(2 * time.Second)) {
		t.Fatal("still suppressed 2 s after three slow writes — this is the 30 s blackout that cost " +
			"~111k chunks/day, and a producer burst spans tens of seconds inside it")
	}
}

func TestThreeUnreachableFillsStillBlackOutTheEndpoint(t *testing.T) {
	now := time.Now()
	e := &endpointState{}
	for i := 0; i < 3; i++ {
		e.fillFailure(now, fillFailureTransport, 3, noJitter)
	}
	if e.availableForFill(now.Add(2 * time.Second)) {
		t.Fatal("a node we cannot reach is being hammered — the long window must survive this change")
	}
}

// End to end: a slow node must cost the chunks it was actually slow for, and
// then the burst must continue.
func TestASlowNodeCostsItsOwnChunksNotTheRestOfTheSnapshot(t *testing.T) {
	var seen atomic.Int64
	var slow atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if slow.Add(1) <= 3 {
			time.Sleep(300 * time.Millisecond)
			return
		}
		seen.Add(1)
		w.WriteHeader(http.StatusCreated)
	}))
	defer srv.Close()

	c := newTestClient(t, Config{
		Endpoints:   []Endpoint{{URL: srv.URL}},
		BearerToken: "secret",
		FillTimeout: 50 * time.Millisecond,
	})

	for i := 0; i < 3; i++ {
		if err := c.PutProducer(context.Background(), testSHA, []byte("chunk")); err == nil {
			t.Fatalf("fill %d should have timed out against a deliberately slow node", i)
		}
	}
	if m := c.Snapshot(); m.FillTimeouts != 3 {
		t.Fatalf("FillTimeouts=%d, want 3 — a slow node must be distinguishable from an unreachable one", m.FillTimeouts)
	}

	// The endpoint is standing down. The whole point is HOW LONG for.
	ep := c.endpoints[0]
	ep.mu.Lock()
	openFor := time.Until(ep.fillOpenUntil)
	ep.mu.Unlock()
	if openFor > 2*time.Second {
		t.Fatalf("endpoint stood down for %s after three slow writes — anything near defaultFillOpenFor (%s) "+
			"loses the rest of the snapshot that is still being published", openFor, defaultFillOpenFor)
	}

	// ...and the burst resumes on its own, without an agent restart.
	deadline := time.Now().Add(5 * time.Second)
	var lastErr error
	for time.Now().Before(deadline) {
		if lastErr = c.PutProducer(context.Background(), testSHA, []byte("chunk")); lastErr == nil {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if lastErr != nil {
		t.Fatalf("the producer never recovered: %v", lastErr)
	}
	if seen.Load() == 0 {
		t.Fatal("no chunk reached the node after it got fast again")
	}
}
