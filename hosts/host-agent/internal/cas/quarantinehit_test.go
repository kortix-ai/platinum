package cas

// A guard that works is not an incident — but it still has to be visible.
//
// A chunk served from quarantine means the control-plane sweep misjudged it AND
// the safety net caught it: the read succeeded, the caller got its bytes,
// nothing was lost. The cause is understood and designed for — the live set is
// computed before the delete phase, so a build or stop-snapshot that dedups
// onto a chunk mid-sweep publishes a manifest referencing something already on
// the way out.
//
// PROD 2026-08-17: 30 hits in one day (14 node-1, 14 node-4, 2 ams-3), every
// one recovered. Every one raised its own Error in Better Stack, which reached
// a "100th occurrence" milestone. That is how a real signal gets learned as
// noise — and worse, it buries cas-quarantine-corrupt, the sibling event that
// means the quarantined copy is UNUSABLE and the bytes really are gone.
//
// Same lesson as #604, where the delete-deferral guard paged every time it
// SUCCEEDED until that was fixed.
//
// The signal must survive the fix. Report exists precisely because "grep every
// host for 'served from quarantine'" is evidence nobody collects, and this is
// the one thing that tells an operator a sweep is misclassifying BEFORE the
// trash is reclaimed and the mistake becomes permanent.
//
// Run this file on its own (CI: go test -run).

import (
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// captureReports swaps the injected Report hook for the duration of a test and
// resets the aggregation state, so tests cannot leak into each other through
// the package-level counters.
func captureReports(t *testing.T) *[]map[string]string {
	t.Helper()
	var mu sync.Mutex
	got := []map[string]string{}
	prev := Report
	Report = func(err error, where string, kv map[string]string) {
		mu.Lock()
		defer mu.Unlock()
		m := map[string]string{"where": where, "err": err.Error()}
		for k, v := range kv {
			m[k] = v
		}
		got = append(got, m)
	}
	qHitMu.Lock()
	qHitDue, qHitFirst, qHitLast = 0, "", time.Time{}
	qHitMu.Unlock()
	t.Cleanup(func() {
		Report = prev
		qHitMu.Lock()
		qHitDue, qHitFirst, qHitLast = 0, "", time.Time{}
		qHitMu.Unlock()
	})
	return &got
}

func TestTheFirstHitReportsIMMEDIATELY(t *testing.T) {
	// Aggregation must not delay the first signal. An operator learns a sweep is
	// misclassifying within seconds, not after a window elapses — the trash can
	// be reclaimed in the meantime, which makes the mistake permanent.
	got := captureReports(t)
	reportQuarantineHit("aaaa1111", "prod/chunks-trash/aa/aaaa1111")
	if len(*got) != 1 {
		t.Fatalf("first hit produced %d reports, want exactly 1 — the signal is delayed or lost", len(*got))
	}
	r := (*got)[0]
	if r["where"] != "cas-quarantine-hit" {
		t.Fatalf("wrong event key %q", r["where"])
	}
	if r["count"] != "1" {
		t.Fatalf("count=%q, want 1", r["count"])
	}
	if !strings.Contains(r["err"], "aaaa1111") {
		t.Fatal("the first report no longer names the chunk")
	}
}

func TestABurstCollapsesToONEReportCarryingTheCount(t *testing.T) {
	// The actual 2026-08-17 shape: 14 hits on one host inside half an hour. One
	// alert saying "14" is strictly more informative than 14 identical alerts,
	// and it is the difference between a signal and a pager storm.
	got := captureReports(t)
	for i := 0; i < 14; i++ {
		reportQuarantineHit("bbbb2222", "prod/chunks-trash/bb/bbbb2222")
	}
	if len(*got) != 1 {
		t.Fatalf("14 hits produced %d reports, want 1 — this is the pager storm the fix exists to stop", len(*got))
	}
}

func TestTheNEXTWindowReportsTheACCUMULATEDCount(t *testing.T) {
	// Suppressed hits must not be swallowed. If 13 are held back and the window
	// rolls, the next report has to say 13 — otherwise the aggregation quietly
	// discards evidence, which is worse than the noise it replaced.
	got := captureReports(t)
	reportQuarantineHit("cccc3333", "k") // reports immediately, count=1
	for i := 0; i < 13; i++ {
		reportQuarantineHit("dddd4444", "k") // suppressed
	}
	// Roll the window without sleeping 30 minutes.
	qHitMu.Lock()
	qHitLast = time.Now().Add(-quarantineHitWindow - time.Second)
	qHitMu.Unlock()

	reportQuarantineHit("eeee5555", "k")
	if len(*got) != 2 {
		t.Fatalf("got %d reports, want 2 (first hit + window roll)", len(*got))
	}
	second := (*got)[1]
	if second["count"] != "14" {
		t.Fatalf("second report count=%q, want 14 — suppressed hits were discarded instead of accumulated", second["count"])
	}
	if !strings.Contains(second["err"], "14 cas chunks") {
		t.Fatalf("the aggregated message does not state the count: %q", second["err"])
	}
}

func TestTheAggregatedMessageStillSaysRECOVERED(t *testing.T) {
	// The single most important word for whoever reads the page at 3am. These
	// chunks were served; nothing was lost. Without it the alert reads like data
	// loss and gets escalated as one.
	got := captureReports(t)
	reportQuarantineHit("ffff6666", "k")
	if !strings.Contains((*got)[0]["err"], "recovered") {
		t.Fatal("the report no longer says the chunk was RECOVERED — it reads as data loss")
	}
}

func TestQuarantineCORRUPTIsNotAggregated(t *testing.T) {
	// The sibling event means the quarantined copy failed verification: the
	// bytes are gone. It is rare, every instance names a DIFFERENT lost chunk,
	// and collapsing those into a count would hide which ones. Assert the
	// materialize path still calls Report directly for it.
	src := readSource(t, "materialize.go")
	if !strings.Contains(src, `"cas-quarantine-corrupt"`) {
		t.Fatal("the corrupt-quarantine report is gone — real data loss would now be silent")
	}
	if strings.Contains(src, "reportQuarantineCorrupt(") {
		t.Fatal("cas-quarantine-corrupt was routed through aggregation — every instance is a DIFFERENT " +
			"lost chunk and collapsing them to a count hides which")
	}
}

func TestTheHitPathGoesThroughAggregationNotReportDirectly(t *testing.T) {
	// The behavioural tests above call reportQuarantineHit directly, so they all
	// pass even if materialize.go still calls Report itself. Assert the wiring.
	src := readSource(t, "materialize.go")
	if strings.Contains(src, `"cas-quarantine-hit"`) {
		t.Fatal("materialize.go raises cas-quarantine-hit directly again — one Error per recovered chunk, " +
			"which is the 2026-08-17 pager storm")
	}
	if !strings.Contains(src, "reportQuarantineHit(sha, trashKey)") {
		t.Fatal("the quarantine-hit path no longer reports at all — a misclassifying sweep would be invisible")
	}
}

func TestThePerHostLogLineIsUntouched(t *testing.T) {
	// The runbook says to grep hosts for these words. Aggregating the ALERT must
	// not remove the per-host evidence it points at.
	src := readSource(t, "materialize.go")
	if !strings.Contains(src, "served from quarantine") {
		t.Fatal("the per-host log line is gone — the runbook's grep finds nothing")
	}
}

// readSource returns a package file with comments stripped, so a source-contract
// assertion cannot be satisfied by prose describing the thing it forbids.
func readSource(t *testing.T, name string) string {
	t.Helper()
	raw, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		b.WriteString(line)
		b.WriteByte('\n')
	}
	return b.String()
}
