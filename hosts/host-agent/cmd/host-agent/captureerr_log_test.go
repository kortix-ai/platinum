package main

// An alert must leave a trace where it happened.
//
// 2026-08-11: Better Stack reported "backup reflink took 107082ms (VM was NOT
// paused)". The exact value appeared in NO journal on ANY host — because
// captureErr reported it to Sentry and said nothing locally. Correlating an
// alert with what the host was actually doing (which sandbox, what else was
// running, what the disk was doing) was impossible; every investigation that
// day hit this and had to reconstruct the event from surrounding lines.
//
// The log is deliberately NOT gated on obsEnabled. When reporting is disabled
// or the transport drops the event, the log is the only record that will ever
// exist — which is exactly when it matters most.

import (
	"bytes"
	"errors"
	"log"
	"strings"
	"testing"
)

// captureAlertLog runs fn with the standard logger redirected, and returns output.
func captureAlertLog(t *testing.T, fn func()) string {
	t.Helper()
	var buf bytes.Buffer
	oldOut, oldFlags := log.Writer(), log.Flags()
	log.SetOutput(&buf)
	log.SetFlags(0)
	t.Cleanup(func() { log.SetOutput(oldOut); log.SetFlags(oldFlags) })
	fn()
	return buf.String()
}

func TestCaptureErrLeavesALocalTrace(t *testing.T) {
	// THE INCIDENT: this exact alert produced no host-side evidence.
	out := captureAlertLog(t, func() {
		captureErr(errors.New("backup reflink took 107082ms (VM was NOT paused)"),
			"backup.reflink.slow", map[string]string{
				"sandboxId": "sbx_01KZTEST",
				"cloneMs":   "107082",
			})
	})
	for _, want := range []string{
		"backup.reflink.slow", // the where-label, so it is greppable by alert
		"107082",              // the value the alert carried
		"sbx_01KZTEST",        // which sandbox — the first question always asked
		"cloneMs=107082",      // tags, not just the message
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("alert trace is missing %q — the alert cannot be correlated on the host:\n%s", want, out)
		}
	}
}

func TestCaptureErrLogsEvenWhenReportingIsDisabled(t *testing.T) {
	// obsEnabled is false in tests, which is the point: with no DSN configured,
	// the local log is the ONLY record. Gating it on obsEnabled would mean a
	// host with reporting off records nothing at all.
	if obsEnabled {
		t.Skip("obs enabled in this environment; the disabled path is what needs guarding")
	}
	out := captureAlertLog(t, func() {
		captureErr(errors.New("boom"), "somewhere", nil)
	})
	if !strings.Contains(out, "somewhere") || !strings.Contains(out, "boom") {
		t.Fatalf("nothing logged with reporting disabled — the event is lost entirely:\n%s", out)
	}
}

func TestCaptureErrStaysSilentOnNilError(t *testing.T) {
	// Call sites pass err straight through; a nil must stay a no-op or the
	// journal fills with empty ALERT lines and the real ones stop being visible.
	out := captureAlertLog(t, func() { captureErr(nil, "nowhere", map[string]string{"a": "b"}) })
	if strings.TrimSpace(out) != "" {
		t.Fatalf("logged on a nil error:\n%s", out)
	}
}

func TestCaptureErrTagOrderIsStable(t *testing.T) {
	// Go map iteration is randomised. Unsorted tags mean the same event prints
	// differently each time: not greppable across hosts, not diffable between
	// two occurrences of the same alert.
	mk := func() string {
		return captureAlertLog(t, func() {
			captureErr(errors.New("e"), "w", map[string]string{
				"zulu": "1", "alpha": "2", "mike": "3", "bravo": "4",
			})
		})
	}
	first := mk()
	for i := 0; i < 20; i++ {
		if got := mk(); got != first {
			t.Fatalf("tag order varies between calls:\n  %s  %s", first, got)
		}
	}
	if !strings.Contains(first, "alpha=2 bravo=4 mike=3 zulu=1") {
		t.Fatalf("tags are not sorted:\n%s", first)
	}
}
