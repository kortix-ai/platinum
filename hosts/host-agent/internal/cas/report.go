package cas

import (
	"fmt"
	"strconv"
	"sync"
	"time"
)

// Report is how this package tells an operator something happened that a log
// line cannot carry far enough.
//
// The CAS layer runs on every host and writes to that host's journal. For most
// of what it does that is right: a slow chunk fetch or a retried PUT is
// per-host noise. Two events are not. Both mean the control-plane sweep took a
// chunk that was still referenced, which is the exact failure the quarantine
// namespace was introduced to make survivable — and the runbook for it says to
// go and grep every host for the words "served from quarantine". Evidence that
// requires an SSH session per host to find is evidence nobody collects.
//
// An injected function rather than a direct call: internal/cas is imported BY
// cmd/host-agent, so it cannot import captureErr back. Same shape the package
// already uses for the warmer's pause predicate and the uploader's I/O-priority
// hook. The default is a no-op so tests and any other importer stay silent
// without arranging anything; cmd/host-agent points it at captureErr at
// startup.
var Report = func(err error, where string, kv map[string]string) {}

// ── Quarantine-hit aggregation ───────────────────────────────────────────────
//
// A chunk served from quarantine means the sweep misjudged it AND the safety
// net caught it. That is the mechanism WORKING: the read succeeded, the caller
// got its bytes, nothing was lost. Reporting one Error per chunk turns a
// successful recovery into a pager storm.
//
// PROD 2026-08-17: 30 in one day (14 on node-1, 14 on node-4, 2 on ams-3),
// every one recovered. Better Stack showed them as Errors and reached a "100th
// occurrence" milestone, which is how a real signal gets learned as noise — and
// worse, it buries cas-quarantine-corrupt, the sibling event that means the
// quarantined copy is UNUSABLE and data is actually gone.
//
// This is the #604 lesson again: a guard that works is not an incident. The
// delete-deferral guard paged every time it succeeded until that was fixed.
//
// The signal still has to survive. The whole reason Report exists is that
// "grep every host for 'served from quarantine'" is evidence nobody collects,
// and this is the one thing that tells an operator a sweep is misclassifying
// BEFORE the trash is reclaimed and the mistake becomes permanent. So:
//
//   - the FIRST hit reports immediately — an operator learns within seconds,
//     not after a window elapses;
//   - subsequent hits accumulate and report at most once per window, carrying
//     the count, so "14 in the last half hour" arrives as ONE alert that is
//     strictly more informative than 14 identical ones;
//   - the per-host log line is untouched. The runbook's grep still works.
//
// cas-quarantine-corrupt is deliberately NOT aggregated. It is rare, it means
// the bytes are gone, and every instance names a different lost chunk.
const quarantineHitWindow = 30 * time.Minute

var (
	qHitMu     sync.Mutex
	qHitDue    int       // hits since the last report, INCLUDING the one being reported
	qHitLast   time.Time // zero value => first hit reports immediately
	qHitFirst  string    // sha of the first hit in the current window, for the message
)

func reportQuarantineHit(sha, trashKey string) {
	qHitMu.Lock()
	qHitDue++
	if qHitFirst == "" {
		qHitFirst = sha
	}
	if !qHitLast.IsZero() && time.Since(qHitLast) < quarantineHitWindow {
		qHitMu.Unlock()
		return
	}
	n, first := qHitDue, qHitFirst
	qHitDue, qHitFirst, qHitLast = 0, "", time.Now()
	qHitMu.Unlock()

	// Singular and plural read differently to an operator: one hit is a
	// mid-sweep dedup race, a burst is a sweep misclassifying at scale.
	if n == 1 {
		Report(fmt.Errorf("cas chunk %s served from quarantine — swept while still referenced (recovered)", sha),
			"cas-quarantine-hit", map[string]string{"sha": sha, "key": trashKey, "count": "1"})
		return
	}
	Report(fmt.Errorf("%d cas chunks served from quarantine in the last %s — swept while still referenced, all recovered (first %s)",
		n, quarantineHitWindow, first),
		"cas-quarantine-hit", map[string]string{"sha": first, "key": trashKey, "count": strconv.Itoa(n)})
}
