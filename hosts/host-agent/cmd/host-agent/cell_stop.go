package main

// A cell's graceful stop: celld's own handoff, run in the guest before the host
// takes the VM down.
//
// Without it every stop of a cell is a crash from celld's side. The VM dies with
// no sealed node log and no final snapshot, so the next owner replays the cell's
// whole history and first waits out the dead node's lease. SIGTERM is celld's
// graceful path (the same as POST /shutdown): readiness closes, accepted
// requests finish, writes are proven durable, a final snapshot is published and
// each ownership record is released — within CELLD_SHUTDOWN_TOTAL_MS (40 s by
// default). infra/celld/celld-stop.sh in the template does the signalling and
// the bounded wait; this only runs it.

import (
	"fmt"
	"log"
	"strings"
	"time"
)

// cellStopGrace is how long celld-stop lets the nodes hand off. It sits above
// celld's 40 s CELLD_SHUTDOWN_TOTAL_MS so a handoff that uses its whole budget
// is not cut short, and far below the stop's CP visibility timeout
// (hostCommandPolicy.ts), which a disk-only stop otherwise barely touches.
const cellStopGrace = 45 * time.Second

// cellStopScript is the template's stop path. A template that predates it has
// none, and the stop proceeds as the crash it always was.
const cellStopScript = "/usr/local/bin/celld-stop"

var cellStopExec = guestExec // a test hook; production execs over vsock

// cellStopMode picks celld's exit. A cell this host has PAIRED with another
// (the CP's peer groups, which the agent already holds for the allowlist) hands
// its cells to that peer; a cell alone keeps ownership for its own restart,
// because a handoff with nobody to take it sits out celld's no-progress window
// — 15 s on every stop, measured — and buys nothing. See celld-stop.sh.
func cellStopMode(sandboxID string) string {
	l2Mu.Lock()
	defer l2Mu.Unlock()
	for _, g := range peerGroups {
		if len(g.Sandboxes) < 2 {
			continue
		}
		for _, id := range g.Sandboxes {
			if id == sandboxID {
				return "handoff"
			}
		}
	}
	return "preserve"
}

// stopCellGracefully never fails the stop: a guest that cannot be reached, or
// that does not finish in time, is stopped anyway — the bucket is the source of
// truth, and that is exactly the case celld recovers from on its own.
func stopCellGracefully(sandboxID string) {
	start := time.Now()
	secs := int(cellStopGrace / time.Second)
	mode := cellStopMode(sandboxID)
	cmd := []string{"sh", "-c", fmt.Sprintf("[ -x %s ] || exit 127; exec %s %d %s", cellStopScript, cellStopScript, secs, mode)}
	res, err := cellStopExec(sandboxID, cmd, cellStopGrace+5*time.Second)
	took := time.Since(start).Round(time.Millisecond)
	if err != nil {
		log.Printf("[cell-stop] %s: guest unreachable after %s (%v) — stopping without a handoff", sandboxID, took, err)
		return
	}
	m, _ := res.(map[string]any)
	code, _ := m["exit_code"].(int)
	out := strings.TrimSpace(fmt.Sprint(m["stdout"]))
	if i := strings.LastIndex(out, "\n"); i >= 0 {
		out = out[i+1:]
	}
	switch code {
	case 0:
		log.Printf("[cell-stop] %s: celld %s stop finished in %s: %s", sandboxID, mode, took, out)
	case 127:
		log.Printf("[cell-stop] %s: template has no %s — stopping without a handoff", sandboxID, cellStopScript)
	default:
		log.Printf("[cell-stop] %s: celld-stop exited %d after %s: %s — stopping anyway", sandboxID, code, took, out)
	}
}
