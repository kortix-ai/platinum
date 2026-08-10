package main

// Error tracking for the host-agent.
//
// Ships panics and hand-picked error paths — with the agent version, host id,
// and region attached — to a Sentry-compatible backend (Better Stack, hosted
// Sentry, or GlitchTip; the DSN is vendor-neutral). Shares the PT_SENTRY_DSN
// convention with the control plane, distinguished by service/release tags.
//
// Design mirrors the control-plane layer, adapted to Go/host realities:
//
//   - Panic capture that PRESERVES today's crash behavior. A panic in a
//     background goroutine currently takes the process down (Go has no
//     ambient recovery). guard() reports the panic, flushes, then re-panics —
//     so we gain an alert without silently swallowing a crash that used to be
//     loud. It is NOT a resilience shim; the process still dies as before.
//
//   - A BeforeSend noise filter, because the host-agent's whole job is talking
//     to flaky things: it polls the CP over the network and drives per-guest
//     vsock sockets that come and go as VMs boot/die. context-cancel, EOF,
//     connection-refused and i/o-timeout are the weather, not bugs — dropping
//     them keeps the real panics visible.
//
//   - No-op until PT_SENTRY_DSN is set, so it ships dark and lights up when an
//     operator drops the DSN into host.env.

import (
	"fmt"
	"log"
	"os"
	"strings"
	"sync"
	"time"

	sentry "github.com/getsentry/sentry-go"
)

var obsEnabled bool

// Transient transport/lifecycle churn that is expected and self-healing —
// filtered so it never becomes a Sentry "issue". Matched as a substring against
// each exception value and the event message.
var obsNoiseSubstrings = []string{
	"context canceled",
	"context deadline exceeded",
	"connection refused",
	"connection reset",
	"broken pipe",
	"i/o timeout",
	"EOF",
	"no such host",
	"use of closed network connection",
	"TLS handshake timeout",
}

// initObservability wires up error tracking. Safe to call once early in main();
// a no-op (with a one-line log) when PT_SENTRY_DSN is unset. version/hostID/
// region become the release + identifying tags so an error can be traced to a
// specific host running a specific build.
func initObservability(version, hostID, region string) {
	dsn := os.Getenv("PT_SENTRY_DSN")
	if dsn == "" {
		log.Printf("[observability] disabled (PT_SENTRY_DSN not set)")
		return
	}
	env := os.Getenv("PT_SENTRY_ENV")
	if env == "" {
		env = os.Getenv("PT_ENV")
	}
	if env == "" {
		env = "dev"
	}

	if err := sentry.Init(sentry.ClientOptions{
		Dsn:         dsn,
		Environment: env,
		Release:     "host-agent@" + version,
		ServerName:  hostID,
		// Errors/panics only — no perf tracing on a polling agent.
		EnableTracing: false,
		BeforeSend:    obsFilterNoise,
		// PT_SENTRY_DEBUG=1 makes the SDK log every envelope + the ingest
		// response to stderr — the one-liner to prove events actually reach the
		// backend when validating a rollout. Off by default (noisy).
		Debug: os.Getenv("PT_SENTRY_DEBUG") == "1",
	}); err != nil {
		log.Printf("[observability] init failed: %v", err)
		return
	}

	sentry.ConfigureScope(func(scope *sentry.Scope) {
		scope.SetTag("service", "host-agent")
		if region != "" {
			scope.SetTag("region", region)
		}
	})
	obsEnabled = true
	log.Printf("[observability] error tracking on (env=%s, release=host-agent@%s)", env, version)
}

// obsFilterNoise drops expected transport/lifecycle errors before they leave
// the process. Exported behavior is covered by observability_test.go.
func obsFilterNoise(event *sentry.Event, _ *sentry.EventHint) *sentry.Event {
	for _, ex := range event.Exception {
		if obsIsNoise(ex.Value) {
			return nil
		}
	}
	if obsIsNoise(event.Message) {
		return nil
	}
	return event
}

func obsIsNoise(s string) bool {
	if s == "" {
		return false
	}
	for _, needle := range obsNoiseSubstrings {
		if strings.Contains(s, needle) {
			return true
		}
	}
	return false
}

// captureErr reports a non-fatal error with a "where" label and optional tags.
// No-op when disabled or err is nil, so call sites stay clean.
func captureErr(err error, where string, kv map[string]string) {
	if !obsEnabled || err == nil {
		return
	}
	hub := sentry.CurrentHub().Clone()
	hub.ConfigureScope(func(scope *sentry.Scope) {
		scope.SetTag("where", where)
		for k, v := range kv {
			scope.SetTag(k, v)
		}
	})
	hub.CaptureException(err)
}

// guard is a deferred panic reporter. Use it as the FIRST statement of every
// background goroutine:  go func() { defer guard("heartbeat"); loop() }()
//
// It reports the panic (tagged with the goroutine name, at fatal level),
// flushes, and then RE-PANICS so the process still crashes exactly as it did
// before this instrumentation existed. It does not make the agent more
// crash-tolerant — only more observable.
func guard(where string) {
	r := recover()
	if r == nil {
		return
	}
	if obsEnabled {
		hub := sentry.CurrentHub().Clone()
		hub.ConfigureScope(func(scope *sentry.Scope) {
			scope.SetTag("goroutine", where)
			scope.SetLevel(sentry.LevelFatal)
		})
		hub.Recover(r)
		sentry.Flush(2 * time.Second)
	}
	log.Printf("[host-agent] panic in %s: %v", where, r)
	panic(r) // re-raise: preserve the original crash semantics
}

// flushObservability drains buffered events. Call on shutdown (deferred in main)
// so an SIGTERM/SIGINT doesn't drop the tail.
func flushObservability() {
	if !obsEnabled {
		return
	}
	sentry.Flush(2 * time.Second)
}

// ── The CP is dead and the CP cannot say so ─────────────────────────────────
//
// Every alerting path Platinum has runs ON the control-plane node: alert-cron
// is a timer there, and #584's cp_sampler_stale reads a table the CP writes. So
// a WEDGED CP is now covered — but a node that is gone entirely takes its own
// alarm with it. On 2026-08-08 the CP was unreachable for thirteen minutes and
// the first report came from a customer.
//
// A host is a different machine that already discovers this every few seconds:
// its command poll fails. Reporting from here is genuinely off-box — the alert
// originates on hardware that is still alive. It needs only the vendor-neutral
// ingest DSN the agent already supports (PT_SENTRY_DSN), NOT an API token.
//
// Three hosts observe independently, so a single host's own network fault
// produces one report rather than a fleet-wide claim; the operator can tell
// "one host is isolated" from "the CP is gone" by how many arrive.
const cpUnreachableAlertAfter = 3 * time.Minute

var (
	cpDownMu    sync.Mutex
	cpDownSince time.Time
	cpDownFired bool
)

// noteCPUnreachable records a failed poll and alerts once the CP has been
// unreachable for longer than a deploy could explain.
//
// The threshold is deliberately well past a blue-green swap (seconds) and past
// the ~33s a host roll takes, because an alert that fires on every deploy is
// how a channel gets muted — and this one carries the outage nobody else can
// see. Fires ONCE per outage; the flag resets on recovery so a recurrence is
// news again.
func noteCPUnreachable(err error) {
	cpDownMu.Lock()
	defer cpDownMu.Unlock()
	if cpDownSince.IsZero() {
		cpDownSince = time.Now()
		return
	}
	down := time.Since(cpDownSince)
	if cpDownFired || down < cpUnreachableAlertAfter {
		return
	}
	cpDownFired = true
	// SYNTHESIZE the reported error; do NOT pass the raw poll error through.
	//
	// obsFilterNoise drops any exception whose value contains "connection
	// refused" or "context deadline exceeded" — which is EXACTLY what a poll
	// against a dead control plane returns. Reporting the raw error would have
	// been filtered out silently: an alert that looks wired up, ships, and never
	// fires, for the one outage nothing else can see. The cause is preserved as
	// a tag, where the filter does not reach.
	captureErr(fmt.Errorf("control plane unreachable from this host for %.0fs", down.Seconds()),
		"cp.unreachable.from.host", map[string]string{
			"downSeconds": fmt.Sprintf("%.0f", down.Seconds()),
			"cause":       err.Error(),
			"detail": "this HOST cannot reach the control plane. Reported from the host because a CP that is " +
				"down cannot report itself — alert-cron and cp_sampler_stale both live on the CP node. If reports " +
				"arrive from EVERY host the control plane is gone; from ONE, that host is isolated.",
		})
}

// noteCPReachable clears the outage so the next one alerts again.
func noteCPReachable() {
	cpDownMu.Lock()
	defer cpDownMu.Unlock()
	if !cpDownSince.IsZero() && cpDownFired {
		log.Printf("[host-agent] control plane reachable again after %s", time.Since(cpDownSince).Round(time.Second))
	}
	cpDownSince = time.Time{}
	cpDownFired = false
}
