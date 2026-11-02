package main

// Orphaned-command recovery on host-agent restart.
//
// THE BUG this closes (isolated live 2026-07-22): a host-agent restart (a deploy
// host-roll) SIGKILLs the agent, and every long-running host_command it was
// executing dies WITH it — a template build, a sandbox archive, a sandbox backup.
// But nothing marks that command terminal. It sits status='in_progress' on the CP
// until its per-op visibility_timeout expires (6000 s = 100 min for builds,
// 900-1800 s for archive/backup, hostCommandPolicy.ts), and BOTH the CP-side
// recovery paths that would otherwise converge the orphaned row are GATED on the
// command being terminal, so they can't fire while it's stuck in_progress:
//
//   - templates.state='building' → the reconciler WEDGE GUARD (reconciler.ts §3.15)
//     terminalizes it only when there is NO live (pending/in_progress) build command.
//     The stuck in_progress command keeps that guard blocked → the template shows a
//     FAKE "building" to the user for ~100 min, then finally fails. Verified live:
//     3 templates zombied in state='building' after the 15:32/15:34 roll.
//   - sandboxes.state='archiving' → reconcileStuckArchive (reconciler.ts) converges
//     it to 'archived'/'stopped' only once the sandbox.archive command is terminal.
//     Same block → the sandbox is stuck 'archiving' until the visibility timeout.
//
// WHY THE OP DIES on restart (proven live 2026-07-22, NOT just the SIGKILL): each
// build/archive subprocess runs in a `systemd-run --scope` cgroup that SURVIVES the
// agent's exit (the scope reparents to PID 1, same as a session VM's CH). But its
// stdout+stderr are wired to a PIPE the agent reads (syncBuffer / CombinedOutput).
// When the agent dies the pipe's READ end closes, and the subprocess's very next
// write gets SIGPIPE → the whole build tree dies. Redirecting build output to a FILE
// instead makes the process genuinely outlive the restart (measured: file-sink build
// keeps ticking after the launcher is SIGKILLed; pipe-sink build dies immediately) —
// that is the prerequisite for the future "builds SURVIVE + re-adopt" work (see the
// FOLLOW-UP note at the bottom). Until that lands, an in-flight op is ALWAYS dead
// after a restart, so an orphaned marker unambiguously means "mark it failed".
//
// THE FIX (this file): on startup, before we start pulling new work, find the
// commands that were in-flight when the previous agent died and terminalize them
// FAST — mark each 'failed' via the idempotent /commands/complete, so the CP flips
// the template to 'failed' / the sandbox back to 'stopped' within SECONDS and the
// caller (Kortix / the SDK) can retry, instead of polling a phantom for 100 min.
//
// HOW we know which commands were in-flight: a per-command MARKER file on disk.
// handle() writes a marker at the start of any reconcilable op and removes it on
// completion (success or failure). A marker still present at startup therefore means
// the agent died mid-op without completing it — precisely the orphans to reap. This
// mirrors recoverRunningVMs()'s disk-based recovery: self-contained, needs no new CP
// endpoint and no dependency on the CP's (lagging) in_progress view, and the marker
// carries the exact commandId + identity needed to post the completion.
//
// SAFETY: the host-agent is a single systemd unit rolled stop→start (no two agents
// run at once), so no live agent's marker is ever visible to a starting one. The
// completion is idempotent (first-write-wins on the CP) → a marker whose command the
// CP already reaped (or that a racing completion already finished) is a harmless
// no-op. Best-effort throughout: a marker we can't parse or a completion that fails
// to POST is logged + captured, never fatal — the CP visibility-timeout remains the
// ultimate backstop.

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// reconcilableOps is the set of long-running host_command ops whose in-flight death
// on a restart would otherwise strand a template/sandbox in a non-terminal state
// until the CP visibility-timeout. Interactive/short ops (exec, files, create,
// start, stop) are NOT here: they either complete in <60 s (so their own visibility
// timeout is already fast) or the CP reconciler converges their sandbox row directly
// from a terminal marker. This is exactly the "no live process after restart →
// zombie" class the coordinator flagged: build*, archive, backup.
var reconcilableOps = map[string]bool{
	"template.build_from_spec":    true,
	"template.build_from_context": true,
	"template.build_from_git":     true,
	"template.build_from_image":   true,
	"sandbox.archive":             true,
	"sandbox.backup":              true,
}

// inflightMarker is the on-disk record of a reconcilable command the agent has begun
// executing. Written under dataRoot/inflight-cmds/<commandId>.json at op start,
// removed on op completion. TemplateID/SandboxID are carried so the startup
// reconcile can post a completion whose result/sandboxStateUpdate terminalizes the
// right row (the CP's /commands/complete needs them to cascade the template/sandbox
// state, same as a normal failed completion would).
type inflightMarker struct {
	CommandID  string `json:"commandId"`
	Op         string `json:"op"`
	TemplateID string `json:"templateId,omitempty"`
	SandboxID  string `json:"sandboxId,omitempty"`
	StartedAt  string `json:"startedAt"`
}

func inflightMarkerDir() string { return filepath.Join(dataRoot, "inflight-cmds") }

// markerPath maps a commandId to its marker file. commandIds are opaque tokens
// (cmd_01K…) with no path separators, but sanitize defensively so a crafted id can
// never escape the marker dir.
func markerPath(commandID string) string {
	safe := strings.ReplaceAll(commandID, "/", "_")
	safe = strings.ReplaceAll(safe, string(filepath.Separator), "_")
	return filepath.Join(inflightMarkerDir(), safe+".json")
}

// writeInflightMarker records that this agent has begun a reconcilable command, so
// that if the agent dies before removeInflightMarker runs, startup recovery finds
// the marker and terminalizes the command. No-op for non-reconcilable ops. Called
// from handle() at the top of a reconcilable op's execution (after the payload is
// parsed so TemplateID/SandboxID are known). Best-effort: a write failure only means
// this one op falls back to the CP visibility-timeout — never blocks the build.
func writeInflightMarker(c hostCommand, templateID string) {
	if !reconcilableOps[c.Op] {
		return
	}
	if err := os.MkdirAll(inflightMarkerDir(), 0o755); err != nil {
		log.Printf("[host-agent] inflight-marker: mkdir failed (op=%s cmd=%s): %v", c.Op, c.ID, err)
		return
	}
	sbx := ""
	if c.SandboxID != nil {
		sbx = *c.SandboxID
	}
	m := inflightMarker{
		CommandID:  c.ID,
		Op:         c.Op,
		TemplateID: templateID,
		SandboxID:  sbx,
		StartedAt:  time.Now().UTC().Format(time.RFC3339),
	}
	b, err := json.Marshal(m)
	if err != nil {
		return
	}
	// Write-then-rename so a crash mid-write never leaves a half-written marker the
	// startup parser would choke on.
	tmp := markerPath(c.ID) + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		log.Printf("[host-agent] inflight-marker: write failed (op=%s cmd=%s): %v", c.Op, c.ID, err)
		return
	}
	if err := os.Rename(tmp, markerPath(c.ID)); err != nil {
		_ = os.Remove(tmp)
	}
}

// removeInflightMarker drops a command's marker once it has completed (success OR
// failure — either way it's terminal and no longer needs recovery). No-op for
// non-reconcilable ops / a missing marker. Called (deferred) from handle().
func removeInflightMarker(c hostCommand) {
	if !reconcilableOps[c.Op] {
		return
	}
	_ = os.Remove(markerPath(c.ID))
}

// reconcileOrphanedCommands runs ONCE at startup, after recoverRunningVMs, before
// the poll loop starts pulling new work. Every marker still on disk is a reconcilable
// command that was in-flight when the previous agent died — its process is gone (see
// the SIGPIPE proof in the file header), so we mark it 'failed' via /commands/complete
// so the CP terminalizes the template/sandbox immediately instead of after the ~100
// min visibility timeout, and the caller can retry. Idempotent + best-effort.
func reconcileOrphanedCommands() {
	entries, err := os.ReadDir(inflightMarkerDir())
	if err != nil {
		return // dir absent on a fresh host / no orphans — nothing to do
	}
	reaped := 0
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".json") {
			// Skip stray .tmp files from a crash mid-write; a follow-up run or the
			// build-store GC leaves them, they're inert. Remove obvious debris.
			if strings.HasSuffix(name, ".tmp") {
				_ = os.Remove(filepath.Join(inflightMarkerDir(), name))
			}
			continue
		}
		p := filepath.Join(inflightMarkerDir(), name)
		b, rerr := os.ReadFile(p)
		if rerr != nil {
			_ = os.Remove(p)
			continue
		}
		var m inflightMarker
		if json.Unmarshal(b, &m) != nil || m.CommandID == "" {
			_ = os.Remove(p) // unparseable / legacy — drop it, nothing else can be done
			continue
		}
		if failOrphanedCommand(m) {
			reaped++
		}
		// Remove the marker regardless of POST outcome: on success the command is
		// terminal; on POST failure the CP visibility-timeout is the backstop and a
		// second attempt would re-fail the same way — leaving the marker would just
		// re-fire every restart. Losing the marker only forfeits the fast path, never
		// correctness.
		_ = os.Remove(p)
	}
	if reaped > 0 {
		log.Printf("[host-agent] reconciled %d orphaned in-flight command(s) from a prior restart → marked failed", reaped)
	}
}

// failOrphanedCommand posts a 'failed' completion for one orphaned command so the CP
// terminalizes the associated template/sandbox. Returns true if the POST succeeded.
// The result/sandboxStateUpdate mirror what the op's own failed completion would
// carry so the CP's /commands/complete cascade (template→failed, or sandbox→its
// pre-op state via reconcileStuckArchive) fires exactly as if the op had failed
// normally.
func failOrphanedCommand(m inflightMarker) bool {
	const reason = "host-agent restarted mid-op — the build/archive/backup process was killed by the roll; marked failed on startup so it terminalizes immediately (retryable) instead of zombying until the visibility timeout"
	body := map[string]any{
		"commandId":    m.CommandID,
		"status":       "failed",
		"errorMessage": reason,
	}
	// Template builds: the CP's /commands/complete flips templates.state to 'failed'
	// off the result.templateId (matched via the original command's op). Carry it +
	// the reason as buildLogs so the failure surfaces in the build panel.
	if strings.HasPrefix(m.Op, "template.build_") && m.TemplateID != "" {
		body["result"] = map[string]any{
			"templateId": m.TemplateID,
			"buildLogs":  "[host-agent] " + reason,
		}
	}
	// archive/backup: DON'T send a sandboxStateUpdate. On a failed archive the sandbox
	// must revert from 'archiving' to its pre-op state ('stopped'), which the CP's
	// reconcileStuckArchive does off the now-terminal command status — a stateUpdate
	// here would need to re-derive that and risks clobbering a row that moved. Marking
	// the command terminal is the ONLY thing blocking that CP reconcile; unblocking it
	// is sufficient and safe.

	// A couple of retries: a completion lost in transit would re-strand the command,
	// and we're the only actor that will ever mark THIS orphan failed fast.
	var perr error
	for attempt, backoff := 0, 500*time.Millisecond; attempt < 4; attempt, backoff = attempt+1, backoff*2 {
		if perr = postJSON(fmt.Sprintf("/internal/hosts/%s/commands/complete", hostID), body, nil); perr == nil {
			log.Printf("[host-agent] orphaned command %s (op=%s tpl=%s sbx=%s) → marked failed", m.CommandID, m.Op, m.TemplateID, m.SandboxID)
			return true
		}
		time.Sleep(backoff)
	}
	log.Printf("[host-agent] orphaned command %s (op=%s): complete POST failed after retries: %v (CP visibility-timeout is the backstop)", m.CommandID, m.Op, perr)
	captureErr(fmt.Errorf("reconcile orphaned command %s (op=%s) failed to POST completion: %w", m.CommandID, m.Op, perr),
		"command-recover", map[string]string{"op": m.Op, "commandId": m.CommandID})
	return false
}

// FOLLOW-UP (approach #2 — builds SURVIVE the restart + re-adopt; NOT shipped here):
// The scope survives; only the SIGPIPE from the agent-owned stdout pipe kills the
// build (proven live 2026-07-22). To make a build genuinely outlive a restart:
//   1. Redirect the build subprocess's stdout+stderr to a FILE under the build-tmp
//      dir instead of the in-memory syncBuffer pipe, and have runLowPrioBuildTemplate
//      tail that file for both the live log stream AND the final buildLogs. (This is
//      the load-bearing change — it removes the broken-pipe death.)
//   2. Persist {commandId, templateId, pgid, unitName, logFile} alongside the marker
//      so startup can RE-ADOPT: re-register the pgid in buildPGs+buildTplPGs (restores
//      cancel + pause-for-boot), re-attach the deadline monitor, re-tail the log file,
//      and PID-poll the scope for completion → then post /commands/complete for real.
// This was deliberately NOT shipped now because re-adoption re-wires the three
// safety-critical paths that buildio.go warns are load-bearing (template.build_cancel
// pgroup-kill, pauseBuildsForBoot SIGSTOP, and the pt-builds.slice CPU cap), and
// proving all three still hold after re-adoption is a larger, separately-validated
// change than the visibility-timeout zombie warrants. #3 (this file) fully closes the
// user-facing bug (zombie → terminal in seconds, retryable) with none of that risk.

// releasePreviousAgentClaims asks the CP to give back the commands the previous agent
// process claimed and never finished. Without it they stay in_progress until their
// visibility timeout - 40 min for a create (hostCommandPolicy.ts) - while the caller
// waits on a box nothing is building. Only the CP can do this: a command that died
// before its handler wrote anything (every short op, and a long one in its first
// instant) leaves no marker on this host for reconcileOrphanedCommands to find.
//
// The CP applies the visibility-timeout reaper's own rule to them now: re-queue while
// attempts remain, fail otherwise. It touches only acked claims older than this call;
// the poll's redelivery already covers unacked ones. An older CP answers 404 and the
// timeout stays the backstop. Best-effort: a failure is logged and startup goes on.
func releasePreviousAgentClaims() {
	var out struct {
		Retried int      `json:"retried"`
		Failed  int      `json:"failed"`
		Ops     []string `json:"ops"`
	}
	err := postJSONTimeout(fmt.Sprintf("/internal/hosts/%s/commands/release-claims", hostID), map[string]any{}, &out, 15*time.Second)
	switch {
	case isHTTPStatus(err, 404):
		log.Printf("[host-agent] release-claims: control plane does not offer it; the predecessor's claims wait out their visibility timeout")
	case err != nil:
		log.Printf("[host-agent] release-claims: %v (the visibility timeout stays the backstop)", err)
	case out.Retried+out.Failed > 0:
		log.Printf("[host-agent] released %d command(s) the previous agent held: %d re-queued, %d failed (%s)",
			out.Retried+out.Failed, out.Retried, out.Failed, joinLimited(out.Ops, 8))
	}
}
