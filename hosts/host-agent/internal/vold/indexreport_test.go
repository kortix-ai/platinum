//go:build linux

package vold

import (
	"bytes"
	"context"
	"net/http"
	"os"
	"sync"
	"testing"
	"time"
)

// shedIndexCP answers CommitIndexed from scripted failures first (then for
// ever with always, when set), then as idxCP does.
type shedIndexCP struct {
	*idxCP
	mu     sync.Mutex
	errs   []error
	always error
	calls  int
	at     []time.Time
}

func (c *shedIndexCP) CommitIndexed(ctx context.Context, commitID string, r IndexReport) error {
	c.mu.Lock()
	c.calls++
	c.at = append(c.at, time.Now())
	var err error
	if len(c.errs) > 0 {
		err, c.errs = c.errs[0], c.errs[1:]
	} else if c.always != nil {
		err = c.always
	}
	c.mu.Unlock()
	if err != nil {
		return err
	}
	return c.idxCP.CommitIndexed(ctx, commitID, r)
}

func (c *shedIndexCP) count() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.calls
}

// newShedIndexMount is an async-index mount whose control plane sheds the
// index report as scripted, with alerts recorded and fast retry timings.
func newShedIndexMount(t *testing.T, budget time.Duration) (*Mount, *shedIndexCP, *lateIndex, func() []map[string]string) {
	t.Helper()
	m, cp, idx, _ := newAsyncMount(t)
	scp := &shedIndexCP{idxCP: cp}
	m.d.cfg.CP = scp
	var amu sync.Mutex
	var alerts []map[string]string
	m.d.cfg.Alert = func(err error, tags map[string]string) {
		amu.Lock()
		defer amu.Unlock()
		tags["err"] = err.Error()
		alerts = append(alerts, tags)
	}
	pf, pm, pb := cpRetryFirst, cpRetryMax, indexReportBudget
	cpRetryFirst, cpRetryMax, indexReportBudget = time.Millisecond, 200*time.Millisecond, budget
	t.Cleanup(func() { cpRetryFirst, cpRetryMax, indexReportBudget = pf, pm, pb })
	return m, scp, idx, func() []map[string]string {
		amu.Lock()
		defer amu.Unlock()
		return append([]map[string]string(nil), alerts...)
	}
}

func asyncCommit(t *testing.T, m *Mount) string {
	t.Helper()
	ctx := context.Background()
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'r'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	res, err := m.commitEpoch(ctx, takeEpoch(t, m))
	if err != nil {
		t.Fatal(err)
	}
	return res.CommitID
}

// The prod shape (vold.index_failed, 13 in 48 h): the index was built and
// stored, and only its report met a control plane whose database connection
// had just reset (503 unavailable). The report is sent again in place,
// honouring the wait the control plane asks for: it lands in the same job,
// the index is built once, and nothing alerts.
func TestAsyncIndexReportRetriesATransientRefusal(t *testing.T) {
	m, cp, idx, alerts := newShedIndexMount(t, time.Minute)
	cp.errs = []error{
		&cpAnswer{status: http.StatusServiceUnavailable, code: "unavailable"},
		&cpAnswer{status: http.StatusTooManyRequests, code: "overloaded", after: 60 * time.Millisecond},
		&cpAnswer{status: http.StatusBadGateway},
		&cpAnswer{status: http.StatusGatewayTimeout},
	}
	id := asyncCommit(t, m)
	drainIndex(t, m.d)
	if _, ok := cp.report(id); !ok {
		t.Fatal("the index report did not land past a transient refusal")
	}
	if n := cp.count(); n != 5 {
		t.Fatalf("CommitIndexed sent %d times, want 5", n)
	}
	if gap := cp.at[2].Sub(cp.at[1]); gap < 60*time.Millisecond {
		t.Fatalf("resent %s after a retry_after of 60ms", gap)
	}
	if a := alerts(); len(a) != 0 {
		t.Fatalf("a report that landed alerted: %v", a)
	}
	idx.mu.Lock()
	builds := len(idx.reqs)
	idx.mu.Unlock()
	if builds != 1 {
		t.Fatalf("the index was built %d times, want once", builds)
	}
	if n := m.d.IndexBacklog()["vol_fast"]; n != 0 {
		t.Fatalf("backlog %d after the report landed", n)
	}
}

// A control plane that stays away: the report is resent until the budget,
// then the job alerts once and is kept for its backoff, as before.
func TestAsyncIndexReportAlertsPastTheBudget(t *testing.T) {
	m, cp, _, alerts := newShedIndexMount(t, 80*time.Millisecond)
	cp.always = &cpAnswer{status: http.StatusServiceUnavailable, code: "unavailable"}
	id := asyncCommit(t, m)
	t0 := time.Now()
	drainIndex(t, m.d)
	if el := time.Since(t0); el > 2*time.Second {
		t.Fatalf("the report retried for %s past an 80ms budget", el)
	}
	if _, ok := cp.report(id); ok {
		t.Fatal("reported through a control plane that never answered")
	}
	if n := cp.count(); n < 2 {
		t.Fatalf("CommitIndexed sent %d times, want it resent", n)
	}
	a := alerts()
	if len(a) != 1 || a[0]["where"] != "vold.index_failed" || a[0]["commitId"] != id {
		t.Fatalf("alerts %v, want one vold.index_failed for %s", a, id)
	}
	if n := m.d.IndexBacklog()["vol_fast"]; n != 1 {
		t.Fatalf("backlog %d, want the job kept", n)
	}
}

// A final answer is not resent: a 500 fails the job at once (and alerts),
// a 409 index_settled drops it.
func TestAsyncIndexReportFinalAnswerIsNotResent(t *testing.T) {
	m, cp, _, alerts := newShedIndexMount(t, time.Minute)
	cp.errs = []error{&cpAnswer{status: http.StatusInternalServerError, code: "internal"}}
	asyncCommit(t, m)
	drainIndex(t, m.d)
	if n := cp.count(); n != 1 {
		t.Fatalf("a 500 was sent %d times", n)
	}
	if len(alerts()) != 1 {
		t.Fatalf("alerts %v, want the 500 alerted", alerts())
	}

	m2, cp2, _, alerts2 := newShedIndexMount(t, time.Minute)
	cp2.errs = []error{&cpAnswer{status: http.StatusConflict, code: "index_settled"}}
	asyncCommit(t, m2)
	drainIndex(t, m2.d)
	if n := cp2.count(); n != 1 {
		t.Fatalf("index_settled was sent %d times", n)
	}
	if len(alerts2()) != 0 || m2.d.IndexBacklog()["vol_fast"] != 0 {
		t.Fatalf("index_settled: alerts %v backlog %v", alerts2(), m2.d.IndexBacklog())
	}
}

// A daemon stopping (a rolling host-agent restart) while the report is
// resent ends the job without alerting: the job is kept on disk for the next
// start, not failed.
func TestAsyncIndexReportCutShortByShutdownDoesNotAlert(t *testing.T) {
	m, cp, _, alerts := newShedIndexMount(t, time.Minute)
	cp.always = &cpAnswer{status: http.StatusServiceUnavailable, code: "unavailable"}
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
		t.Fatalf("the report kept retrying %s past the daemon's stop", el)
	}
	if a := alerts(); len(a) != 0 {
		t.Fatalf("a job cut short by the daemon's stop alerted: %v", a)
	}
	if n := m.d.IndexBacklog()["vol_fast"]; n != 1 {
		t.Fatalf("backlog %d, want the job kept", n)
	}
	ents, _ := os.ReadDir(m.d.indexJobDir())
	if len(ents) != 1 {
		t.Fatalf("%d job files, want the job kept for the next start", len(ents))
	}
}
