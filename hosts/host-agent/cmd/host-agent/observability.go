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
	"sort"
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
//
// IT ALSO LOGS LOCALLY, and that is not redundant. An alert with no trace on the
// host is an alert nobody can act on: Better Stack shows the message and the
// "where" tag, and the operator then has to reconstruct what the host was doing
// from a journal that never mentions the event. Every investigation on
// 2026-08-11 hit this — an alert reported a 107,082 ms reflink and the exact
// value appeared in NO journal on ANY host, because this function reported it
// and said nothing where it happened.
//
// Logged BEFORE the report, so a Sentry transport that blocks, drops, or is
// disabled still leaves the trace. When obs is disabled the log is the only
// record there will ever be, which is precisely when it matters most — so the
// obsEnabled check below deliberately does not gate it.
func captureErr(err error, where string, kv map[string]string) {
	if err == nil {
		return
	}
	log.Printf("[host-agent] ALERT where=%s err=%v%s", where, err, tagText(kv))
	if !obsEnabled {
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

// logWarn is captureErr's line without the report: a condition worth a
// line in the journal (and a metric elsewhere), not an operator's page.
func logWarn(err error, where string, kv map[string]string) {
	if err == nil {
		return
	}
	log.Printf("[host-agent] WARN where=%s err=%v%s", where, err, tagText(kv))
}

// tagText is kv as " k=v" pairs, sorted so the same event always prints its
// tags in the same order: greppable across hosts, and diffable between two
// occurrences.
func tagText(kv map[string]string) string {
	keys := make([]string, 0, len(kv))
	for k := range kv {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var tags strings.Builder
	for _, k := range keys {
		tags.WriteString(" ")
		tags.WriteString(k)
		tags.WriteString("=")
		tags.WriteString(kv[k])
	}
	return tags.String()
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

// ── RAID health ─────────────────────────────────────────────────────────────
//
// mdmonitor, the daemon whose entire job is to notice a failing disk, has been
// FAILED on every prod host since 2026-07-07:
//
//	mdadm: No mail address or alert command - not monitoring.
//
// It wants a MAILADDR or a PROGRAM in mdadm.conf and has neither, so it exits 1
// at boot. That left the fleet with NO disk-failure alerting at all: a dying
// drive would have announced itself as sandboxes failing, not as a disk alert —
// the same shape as the control plane being the only thing able to report that
// the control plane was down.
//
// Fixing mdadm's mail config would put the signal on a path nothing else uses.
// The agent already reports to the error backend, so it reads the array state
// itself and reports through the pipeline that is actually watched.
//
// Worth being precise about what this can and cannot save: /boot and / are
// RAID1 and genuinely recoverable, but the DATA array carrying every sandbox is
// RAID0 — one NVMe failure loses the host's disks outright and no monitor
// prevents that. Backups are the mitigation. What this buys is KNOWING, at the
// moment it happens, instead of inferring it from failing customer workloads.
const mdCheckInterval = 5 * time.Minute

var mdDegradedFired = map[string]bool{}

// parseMdstat returns array name → true when that array is DEGRADED.
//
// The status line looks like "      104791040 blocks super 1.2 [2/2] [UU]" and a
// failed member shows as an underscore: [U_]. Arrays with no [Ux] block at all
// (RAID0 has no redundancy to report) are reported as healthy here, because
// there is no degraded STATE for them — they either work or the host has lost
// its disks, which surfaces everywhere else at once.
//
// Pure and exported for test: the parsing is the part that must be right, and a
// monitor that silently reads nothing is indistinguishable from a healthy fleet.
func parseMdstat(contents string) map[string]bool {
	out := map[string]bool{}
	var current string
	for _, line := range strings.Split(contents, "\n") {
		if !strings.HasPrefix(line, " ") && strings.Contains(line, " : ") {
			current = strings.TrimSpace(strings.SplitN(line, " : ", 2)[0])
			continue
		}
		if current == "" {
			continue
		}
		// Trim FIRST, then index. Taking LastIndex on the raw line and slicing
		// the trimmed one offsets by the leading whitespace and reads the wrong
		// substring — which reported every healthy array as degraded.
		trimmed := strings.TrimSpace(line)
		if i := strings.LastIndex(trimmed, "["); i >= 0 && strings.HasSuffix(trimmed, "]") {
			state := trimmed[i:]
			if strings.ContainsAny(state, "U_") && strings.Contains(state, "_") {
				out[current] = true
			} else if strings.Contains(state, "U") {
				out[current] = false
			}
			current = ""
		}
	}
	return out
}

// startRaidWatch reports a degraded array once per degradation, re-arming when
// it recovers so a later failure is news again.
func startRaidWatch() {
	go func() {
		defer guard("raidwatch")
		for {
			b, err := os.ReadFile("/proc/mdstat")
			if err == nil {
				for name, degraded := range parseMdstat(string(b)) {
					if degraded && !mdDegradedFired[name] {
						mdDegradedFired[name] = true
						captureErr(fmt.Errorf("RAID array %s is DEGRADED on this host", name),
							"raid.degraded", map[string]string{
								"array": name,
								"detail": "a member disk has failed. mdmonitor does not run on these hosts " +
									"(no MAILADDR/PROGRAM in mdadm.conf), so this is the only disk-failure signal. " +
									"Check /proc/mdstat and mdadm --detail. If this is the RAID0 data array the " +
									"host's sandboxes are gone and recovery is from S3 backups.",
							})
						log.Printf("[raidwatch] ARRAY %s DEGRADED — see /proc/mdstat", name)
					} else if !degraded && mdDegradedFired[name] {
						mdDegradedFired[name] = false
						log.Printf("[raidwatch] array %s recovered", name)
					}
				}
			}
			time.Sleep(mdCheckInterval)
		}
	}()
}
