//go:build linux

package vold

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// stallLookupCP sends LookupCommit over real HTTP, as the host agent's volCP
// does (a client timeout of the attempt's deadline), to a control plane whose
// lookup handler stalls past it for the scripted calls (stall[n], 1-based),
// or for every call with stallAll. Any other call answers the commit with no
// index recorded.
type stallLookupCP struct {
	*idxCP
	srv      *httptest.Server
	mu       sync.Mutex
	calls    int
	stall    map[int]bool
	stallAll bool
}

func newStallLookupCP(t *testing.T, cp *idxCP) *stallLookupCP {
	t.Helper()
	s := &stallLookupCP{idxCP: cp, stall: map[int]bool{}}
	s.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// The body read, the server notices the client hang up (r.Context()).
		_, _ = io.Copy(io.Discard, r.Body)
		s.mu.Lock()
		s.calls++
		stall := s.stallAll || s.stall[s.calls]
		s.mu.Unlock()
		if stall {
			// Past the client's timeout: no headers until it gave up.
			select {
			case <-r.Context().Done():
			case <-time.After(time.Minute):
			}
			return
		}
		p := strings.TrimSuffix(r.URL.Path, "/lookup")
		id := p[strings.LastIndex(p, "/")+1:]
		_ = json.NewEncoder(w).Encode(map[string]any{"commit": CommitRef{CommitID: id}})
	}))
	t.Cleanup(s.srv.Close)
	return s
}

func (s *stallLookupCP) LookupCommit(ctx context.Context, volumeID, mountID, commitID string, verify bool) (*CommitRef, error) {
	timeout := 30 * time.Second
	if dl, ok := ctx.Deadline(); ok {
		timeout = min(timeout, time.Until(dl))
	}
	body, _ := json.Marshal(map[string]any{"volumeId": volumeID, "mountId": mountID, "verify": verify})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, fmt.Sprintf("%s/internal/hosts/host_test/vol/commits/%s/lookup", s.srv.URL, commitID), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	resp, err := (&http.Client{Timeout: timeout}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var out struct {
		Commit *CommitRef `json:"commit"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, err
	}
	return out.Commit, nil
}

func (s *stallLookupCP) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.calls
}

// newStallLookupMount is an async-index mount whose control plane's commit
// lookup stalls as scripted, with alerts recorded and fast retry timings.
func newStallLookupMount(t *testing.T, budget time.Duration) (*Mount, *stallLookupCP, *lateIndex, func() []map[string]string) {
	t.Helper()
	m, cp, idx, _ := newAsyncMount(t)
	scp := newStallLookupCP(t, cp)
	m.d.cfg.CP = scp
	var amu sync.Mutex
	var alerts []map[string]string
	m.d.cfg.Alert = func(err error, tags map[string]string) {
		amu.Lock()
		defer amu.Unlock()
		tags["err"] = err.Error()
		alerts = append(alerts, tags)
	}
	pf, pm, pb, pt := cpRetryFirst, cpRetryMax, indexCPBudget, indexLookupTimeout
	cpRetryFirst, cpRetryMax, indexCPBudget, indexLookupTimeout = time.Millisecond, 50*time.Millisecond, budget, 150*time.Millisecond
	t.Cleanup(func() { cpRetryFirst, cpRetryMax, indexCPBudget, indexLookupTimeout = pf, pm, pb, pt })
	return m, scp, idx, func() []map[string]string {
		amu.Lock()
		defer amu.Unlock()
		return append([]map[string]string(nil), alerts...)
	}
}

// The prod shape (vold.index_failed: "look up commit: ... Client.Timeout
// exceeded while awaiting headers"): the control plane's commit lookup
// stalls past the client's timeout, before the build and again right before
// the index is stored. Each lookup is sent again in place: the index is
// built once, its report lands in the same job, and nothing alerts.
func TestAsyncIndexLookupStallIsRetried(t *testing.T) {
	m, cp, idx, alerts := newStallLookupMount(t, time.Minute)
	// 1: the lookup before the build; 2: its retry answers; 3: the lookup
	// after the build, before index.bin is stored; 4, its retry, answers.
	cp.stall[1], cp.stall[3] = true, true
	id := asyncCommit(t, m)
	drainIndex(t, m.d)
	if _, ok := cp.report(id); !ok {
		t.Fatalf("the index report did not land past a stalled lookup; alerts %v", alerts())
	}
	if n := cp.count(); n != 4 {
		t.Fatalf("lookup sent %d times, want 4 (two stalls, each resent once)", n)
	}
	if a := alerts(); len(a) != 0 {
		t.Fatalf("an index that landed alerted: %v", a)
	}
	idx.mu.Lock()
	builds := len(idx.reqs)
	idx.mu.Unlock()
	if builds != 1 {
		t.Fatalf("the index was built %d times, want once", builds)
	}
	if n := m.d.IndexBacklog()["vol_fast"]; n != 0 {
		t.Fatalf("backlog %d after the index landed", n)
	}
}

// A lookup that stalls for good: resent until the budget, then the job
// alerts once, with the timeout as its cause, and is kept for its backoff.
func TestAsyncIndexLookupStallAlertsPastTheBudget(t *testing.T) {
	m, cp, _, alerts := newStallLookupMount(t, 500*time.Millisecond)
	cp.stallAll = true
	id := asyncCommit(t, m)
	t0 := time.Now()
	drainIndex(t, m.d)
	if el := time.Since(t0); el > 5*time.Second {
		t.Fatalf("the lookup retried for %s past a 500ms budget", el)
	}
	if n := cp.count(); n < 2 {
		t.Fatalf("lookup sent %d times, want it resent", n)
	}
	if _, ok := cp.report(id); ok {
		t.Fatal("reported an index whose lookup never answered")
	}
	a := alerts()
	if len(a) != 1 || a[0]["where"] != "vold.index_failed" || a[0]["commitId"] != id ||
		!strings.Contains(a[0]["err"], "look up commit") || !lookupTimedOut(a[0]["err"]) {
		t.Fatalf("alerts %v, want one vold.index_failed for %s on the lookup's timeout", a, id)
	}
	if n := m.d.IndexBacklog()["vol_fast"]; n != 1 {
		t.Fatalf("backlog %d, want the job kept", n)
	}
}

// lookupTimedOut: the client's timeout or the attempt's deadline, whichever
// fired first (the two are the same instant, as in volPost).
func lookupTimedOut(msg string) bool {
	return strings.Contains(msg, "Client.Timeout exceeded while awaiting headers") || strings.Contains(msg, "context deadline exceeded")
}

// The daemon stopping while a stalled lookup is resent ends the job without
// alerting: it is kept for the next start.
func TestAsyncIndexLookupStallCutShortByShutdownDoesNotAlert(t *testing.T) {
	m, cp, _, alerts := newStallLookupMount(t, time.Minute)
	cp.stallAll = true
	asyncCommit(t, m)
	go func() {
		for cp.count() < 2 {
			time.Sleep(time.Millisecond)
		}
		m.d.cancel()
	}()
	t0 := time.Now()
	drainIndex(t, m.d)
	if el := time.Since(t0); el > 5*time.Second {
		t.Fatalf("the lookup kept retrying %s past the daemon's stop", el)
	}
	if a := alerts(); len(a) != 0 {
		t.Fatalf("a job cut short by the daemon's stop alerted: %v", a)
	}
	if n := m.d.IndexBacklog()["vol_fast"]; n != 1 {
		t.Fatalf("backlog %d, want the job kept", n)
	}
}
