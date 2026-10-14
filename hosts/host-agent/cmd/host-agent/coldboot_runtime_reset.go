package main

// Cold-boot runtime-readiness reset for warm-fork resumes.
//
// THE BUG. A warm fork (restore_clone-origin) is forced DISK-ONLY on stop —
// CH v52 cannot reliably re-snapshot a UFFD-ondemand-restored VM (see
// stopSnapMeta.DiskOnly / pauseAndSave). So its /start cold-boots the kept
// rootfs, and the in-VM runtime (the Kortix opencode daemon) restarts from
// scratch (~30s to runtimeReady). During that restart its HTTP health endpoint
// is DOWN, so the guest's probeRuntimeReady returns nil ("UNKNOWN"). The CP's
// heartbeat ingest COALESCEs a nil onto the PRIOR stored verdict (hosts.ts:
// `COALESCE(v.runtime_ready, metadata->agent->>runtimeReady)`), and that prior
// verdict was `true` — captured before the stop, when the runtime WAS ready. So
// for the whole cold-boot window the CP reports the box runtime-ready while its
// runtime is still starting: a brief but real stale-true cross-signal (Kortix
// polls runtimeReady before using the session).
//
// THE FIX. For a bounded window after a warm-fork cold-boot resume, report an
// UNKNOWN probe to the CP as false (reason "cold_boot_runtime_reinit") instead
// of nil. false is a real verdict: the CP stores it with a fresh runtimeReadyAt,
// so deriveRuntimeReadiness returns not-ready (overriding the stale true), and
// freshenReadinessIfPending then live-probes on reads and flips it to true the
// moment the runtime answers ready. The window is a MAX bound; it is cleared the
// instant the probe returns ANY real verdict (true or false), so a healthy box
// clears it on its first post-runtime-up heartbeat.
//
// SCOPE. Armed ONLY on warm-fork disk-only resumes (the box whose runtime was
// ready before the stop and cold-booted on resume). A plain non-Kortix image has
// no runtime endpoint and legitimately probes nil forever; it is never armed, so
// it is never mislabeled. Even if armed, the override is bounded and self-
// clearing, so the worst case for any box is a transient not-ready — never a
// stuck state and never a stale ready.

import (
	"os"
	"strconv"
	"time"
)

// coldBootRuntimeResetWindow bounds how long after a warm-fork cold boot an
// unknown runtime probe is reported as false. Long enough to cover a Kortix
// runtime cold start (~30s observed; seedBaker notes ~30s to runtimeReady), with
// headroom for a loaded host. Tunable for operational safety.
func coldBootRuntimeResetWindow() time.Duration {
	if v := os.Getenv("PT_COLDBOOT_RUNTIME_RESET_S"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 && n < 600 {
			return time.Duration(n) * time.Second
		}
	}
	return 120 * time.Second
}

// armColdBootRuntimeReset opens the reset window for a sandbox that just
// cold-booted on resume. No-op if the VM is not tracked (a resume that is about
// to publish its vms[] entry arms after the entry exists).
func armColdBootRuntimeReset(sandboxID string) {
	until := time.Now().Add(coldBootRuntimeResetWindow())
	vmsMu.Lock()
	if v, ok := vms[sandboxID]; ok {
		v.runtimeResetUntil = until
	}
	vmsMu.Unlock()
}

// applyColdBootRuntimeOverride adjusts a live runtime-readiness probe for the
// cold-boot window. Given the probe's verdict (probed may be nil = UNKNOWN), it
// returns the verdict to REPORT plus its reason:
//
//   - probe returned a real verdict (true/false): pass it through unchanged and
//     CLEAR the window — the guest is answering for real now.
//   - probe is nil AND inside the window: report &false with the cold-boot
//     reason, overriding the CP's stale-true latch.
//   - probe is nil AND outside/without a window: pass nil through (UNKNOWN), the
//     unchanged default.
//
// Pure except for clearing the window on a real verdict; safe to call for every
// sandbox on every heartbeat.
func applyColdBootRuntimeOverride(sandboxID string, probed *bool, reason string) (*bool, string) {
	if probed != nil {
		// Real verdict — the window has done its job; drop it so a later,
		// unrelated UNKNOWN beat is never force-falsed.
		vmsMu.Lock()
		if v, ok := vms[sandboxID]; ok {
			v.runtimeResetUntil = time.Time{}
		}
		vmsMu.Unlock()
		return probed, reason
	}
	vmsMu.Lock()
	var until time.Time
	if v, ok := vms[sandboxID]; ok {
		until = v.runtimeResetUntil
	}
	vmsMu.Unlock()
	if !until.IsZero() && time.Now().Before(until) {
		f := false
		return &f, "cold_boot_runtime_reinit"
	}
	return nil, ""
}
