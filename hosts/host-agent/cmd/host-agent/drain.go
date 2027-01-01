package main

// ── IN-FLIGHT COMMANDS SURVIVE A RESTART ─────────────────────────────────────
//
// pollLoop returns the moment SIGTERM arrives and main returns with it, so
// every command goroutine still running died with the process. A stop picked
// up in the agent's last second never paused its VM; the control plane learned
// nothing until the command's ~5-minute visibility window expired, marked it
// failed ("host-agent crash?"), and re-enqueued it. Measured during the
// 2026-09-15 rolls: node-4 19:10:53 -> re-enqueued 19:16:14, node-3 19:20:03
// -> 19:25; both VMs then paused in under a second. A create in the same
// window on node-1 failed outright with "context canceled" because the
// handler ran on the shutdown context.
//
// Two changes. Handlers run on a context that SIGTERM does not cancel
// (context.WithoutCancel in pollLoop), and main waits here, bounded, for the
// handlers that are still running before it lets the process exit. Stops and
// creates take 1-3 s; the bound is well under systemd's 90 s stop timeout and
// under the deploy's own drain, which already waits up to 300 s for the long
// archive/backup children this cannot see. What is still running when the
// bound expires is abandoned exactly as before - named in the journal now.

import (
	"log"
	"sync"
	"sync/atomic"
	"time"
)

// inflightDrainTimeout is how long main waits for in-flight command handlers
// after the poll loop has stopped taking new ones.
const inflightDrainTimeout = 45 * time.Second

// drainSkipOps are not waited for at shutdown. Each runs for minutes (their
// visibility windows are 900-6000 s), so 45 s rarely sees one finish, and the
// next agent already marks one it finds orphaned as failed within seconds of
// starting, which the control plane retries. Waiting for them only stopped the
// host taking new commands: prod .125 2026-10-30 16:37:39-16:38:24, 45 s of
// "still waiting for 1: sandbox.backup (8m35s)" while starts queued behind it
// for 18-46 s. Lifecycle commands (create, start, stop, ...) finish in seconds
// and keep the wait. template.evict can wait up to 100 s for a materialization
// that is itself not waited for here, so waiting for the eviction only held the
// shutdown; the next agent's orphan pass fails it and the control plane retries.
var drainSkipOps = map[string]bool{
	"sandbox.backup": true, "sandbox.archive": true, "cas.gc": true,
	"template.build_from_context": true, "template.build_from_git": true,
	"template.build_from_image": true, "template.build_from_spec": true,
	"template.patch": true, "template.materialize": true, "template.evict": true,
	"volume.gateway.mkrootfs": true, "volume.gateway.subimage": true,
	"volume.gateway.merge": true, "volume.gateway.mkempty": true, "volume.prewarm": true,
	"volume.gateway.convert": true, "volume.gateway.redact": true,
}

// drainWaitCount is how many in-flight commands shutdown waits for.
func drainWaitCount() (n int64) {
	activeCmds.Range(func(_, op any) bool {
		if s, _ := op.(string); !drainSkipOps[s] {
			n++
		}
		return true
	})
	return n
}

var (
	activeCmds      sync.Map // command id -> op
	activeCmdCount  atomic.Int64
	activeCmdsSince sync.Map // command id -> time.Time
)

func trackCommandStart(c hostCommand) {
	activeCmds.Store(c.ID, c.Op)
	activeCmdsSince.Store(c.ID, time.Now())
	activeCmdCount.Add(1)
	noteBringUpStart(c.Op) // teardown_yield.go: a VM coming up
}

func trackCommandDone(c hostCommand) {
	if _, loaded := activeCmds.LoadAndDelete(c.ID); loaded {
		activeCmdsSince.Delete(c.ID)
		activeCmdCount.Add(-1)
		noteBringUpDone(c.Op)
	}
}

// inFlightCommandSummary names what is still running, oldest first is not
// needed: this is a journal line for an operator, not a queue.
func inFlightCommandSummary() string {
	var parts []string
	activeCmds.Range(func(k, v any) bool {
		age := ""
		if t, ok := activeCmdsSince.Load(k); ok {
			age = " " + time.Since(t.(time.Time)).Round(time.Second).String()
		}
		parts = append(parts, v.(string)+"("+k.(string)+age+")")
		return true
	})
	if len(parts) == 0 {
		return "none"
	}
	return joinLimited(parts, 8)
}

func joinLimited(parts []string, max int) string {
	if len(parts) <= max {
		return join(parts)
	}
	return join(parts[:max]) + " +" + itoa(len(parts)-max) + " more"
}

func join(parts []string) string {
	out := ""
	for i, p := range parts {
		if i > 0 {
			out += ", "
		}
		out += p
	}
	return out
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	if neg {
		b = append([]byte{'-'}, b...)
	}
	return string(b)
}

// drainInFlightCommands waits until no command handler is running, or until
// `timeout`, logging what is still running every few seconds so a slow drain
// is legible in the journal. Returns how many were abandoned.
func drainInFlightCommands(timeout time.Duration) int64 {
	if activeCmdCount.Load() == 0 {
		log.Printf("[host-agent] shutdown: no command in flight")
		return 0
	}
	n := drainWaitCount()
	if n == 0 {
		log.Printf("[host-agent] shutdown: only background command(s) in flight, not waited for (the next agent reports them failed and the control plane retries): %s", inFlightCommandSummary())
		return activeCmdCount.Load()
	}
	log.Printf("[host-agent] shutdown: waiting up to %s for %d in-flight command(s): %s", timeout, n, inFlightCommandSummary())
	deadline := time.Now().Add(timeout)
	lastLog := time.Now()
	for {
		n = drainWaitCount()
		if n == 0 {
			log.Printf("[host-agent] shutdown: every in-flight lifecycle command finished")
			return activeCmdCount.Load()
		}
		if time.Now().After(deadline) {
			log.Printf("[host-agent] shutdown: %d command(s) still running after %s - ABANDONED, the control plane "+
				"will re-enqueue them at its visibility timeout: %s", n, timeout, inFlightCommandSummary())
			return n
		}
		if time.Since(lastLog) >= 5*time.Second {
			lastLog = time.Now()
			log.Printf("[host-agent] shutdown: still waiting for %d: %s", n, inFlightCommandSummary())
		}
		time.Sleep(100 * time.Millisecond)
	}
}
