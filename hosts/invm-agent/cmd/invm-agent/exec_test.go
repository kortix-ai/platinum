package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// doExec must return when the COMMAND finishes — not when the last process
// holding its stdout pipe finishes.
//
// THE PROD HANG (2026-07-30, sbx_01KYS7ERCGSJK6K6SCP2VJ3VSG):
//
//	sandbox.exec: read unix @->/var/platinum/data/vms/…/vsock.sock: i/o timeout
//
// The customer ran, on a healthy running box:
//
//	cd /root/f/verse-node && setsid nohup env PATH=… sh -c "cargo test … > /tmp/T.log 2>&1"
//
// doExec gives the child a pipe, closes its own write ends, and waits for the
// read ends to EOF — which happens only once every fd-holder is gone. It reaps
// backgrounded children with `kill(-pgid)` to guarantee that. But `setsid` puts
// the process in a NEW SESSION AND PROCESS GROUP, so kill(-pgid) never reaches
// it, it keeps the write end open, EOF never comes, and cw.Wait() blocks
// forever. The exec never replies; 30s later the host's read deadline fires and
// the customer sees an i/o timeout on a box that is perfectly healthy.
//
// Both paths go through finish(), so a TIMED-OUT exec wedged the same way.
//
// Every test here is time-bounded, because the failure mode under test is a
// hang: an assertion that never runs proves nothing.

// run doExec on a watchdog. Returns ok=false if it did not return in time,
// which is the actual regression being guarded.
func execWithin(t *testing.T, d time.Duration, args []string, timeoutMs int) (resp, bool) {
	t.Helper()
	type result struct{ r resp }
	ch := make(chan result, 1)
	go func() { ch <- result{doExec(args, timeoutMs)} }()
	select {
	case res := <-ch:
		return res.r, true
	case <-time.After(d):
		return resp{}, false
	}
}

// THE PROD CASE, reduced: a detached (setsid) process inherits stdout and
// outlives the command. Before the fix this blocked for the full 60s of the
// detached sleep; the customer's cargo-test run would have blocked for hours.
func TestExec_DetachedProcessHoldingStdoutDoesNotHang(t *testing.T) {
	start := time.Now()
	// The `sleep 1` matters: it gives the backgrounded child time to actually
	// CALL setsid(2) before the foreground command exits. Without it the test
	// passes for the wrong reason — kill(-pgid) fires microseconds later and
	// catches the child while it is still in the original process group, so
	// nothing is left holding the pipe and the bug hides.
	r, ok := execWithin(t, 15*time.Second,
		[]string{"sh", "-c", "setsid sleep 60 & sleep 1; echo started"}, 30000)
	if !ok {
		t.Fatal("doExec HUNG — a detached process holding stdout must not block the reply")
	}
	if !r.OK {
		t.Fatalf("want ok, got %+v", r)
	}
	// The foreground command's own output must still be captured.
	if !strings.Contains(r.Stdout, "started") {
		t.Fatalf("lost the command's stdout: %q", r.Stdout)
	}
	if r.ExitCode != 0 {
		t.Fatalf("exit=%d, want 0", r.ExitCode)
	}
	// It must return promptly, not merely eventually.
	if el := time.Since(start); el > 8*time.Second {
		t.Fatalf("took %v — should return shortly after the command exits", el)
	}
}

// The same wedge on the TIMEOUT path: finish() is shared, so a command that
// times out AND left a detached fd-holder behind hung identically.
func TestExec_TimeoutWithDetachedHolderStillReturns(t *testing.T) {
	r, ok := execWithin(t, 20*time.Second,
		[]string{"sh", "-c", "setsid sleep 60 & sleep 30"}, 2000)
	if !ok {
		t.Fatal("doExec HUNG on the timeout path")
	}
	// isTrue, not wireBool: exec's timed_out is absent-when-false by contract —
	// it has never appeared on a command that finished, and adding it would
	// change a reply shape that host agents and CP builds older than this binary
	// parse.
	if !isTrue(r.TimedOut) {
		t.Fatalf("want timed_out, got %+v", r)
	}
	if r.ExitCode != -1 {
		t.Fatalf("exit=%d, want -1 on timeout", r.ExitCode)
	}
}

// A detached server that logs to its inherited stdout must outlive the reply.
// The first fix for the hang above closed the pipe's read end after the drain
// grace, so the server's first write after the reply raised SIGPIPE and killed
// it: a banner, then a silent death 10–60 s later (prod, 2026-10-18).
func TestExec_DetachedProcessSurvivesWritingAfterTheReply(t *testing.T) {
	dir := t.TempDir()
	alive := filepath.Join(dir, "alive")
	r, ok := execWithin(t, 15*time.Second, []string{"sh", "-c",
		"setsid sh -c 'sleep 4; echo late; echo late >&2; touch " + alive + "' & sleep 1; echo started"}, 30000)
	if !ok {
		t.Fatal("doExec HUNG")
	}
	if !r.OK || !strings.Contains(r.Stdout, "started") {
		t.Fatalf("want ok with the command's stdout, got %+v", r)
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		if _, err := os.Stat(alive); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the detached process died writing to its inherited stdout after the reply (SIGPIPE)")
		}
		time.Sleep(50 * time.Millisecond)
	}
	if strings.Contains(r.Stdout, "late") || strings.Contains(r.Stderr, "late") {
		t.Fatalf("output written after the reply leaked into it: %+v", r)
	}
}

// ── The fix must not weaken ordinary exec ────────────────────────────────────

func TestExec_CapturesStdoutAndStderr(t *testing.T) {
	r, ok := execWithin(t, 10*time.Second,
		[]string{"sh", "-c", "echo out; echo err 1>&2"}, 5000)
	if !ok {
		t.Fatal("hung")
	}
	if !strings.Contains(r.Stdout, "out") || !strings.Contains(r.Stderr, "err") {
		t.Fatalf("stdout=%q stderr=%q", r.Stdout, r.Stderr)
	}
}

// A command that writes a lot and exits must still be captured IN FULL — the
// drain grace must not truncate legitimate output that is still in flight.
func TestExec_LargeOutputIsNotTruncated(t *testing.T) {
	// 200k of 'x' — comfortably past the 64KB pipe buffer, so this only passes
	// if the copy goroutines actually drained rather than being cut short.
	r, ok := execWithin(t, 20*time.Second,
		[]string{"sh", "-c", "yes x | head -c 200000"}, 15000)
	if !ok {
		t.Fatal("hung")
	}
	if len(r.Stdout) != 200000 {
		t.Fatalf("stdout was %d bytes, want 200000 — output truncated", len(r.Stdout))
	}
}

func TestExec_NonZeroExitIsReported(t *testing.T) {
	r, ok := execWithin(t, 10*time.Second, []string{"sh", "-c", "exit 3"}, 5000)
	if !ok {
		t.Fatal("hung")
	}
	if r.ExitCode != 3 {
		t.Fatalf("exit=%d, want 3", r.ExitCode)
	}
}

// exec's exit_code semantics are frozen, including for a signalled command.
// Managed processes now report 128+N there; exec does NOT, because its replies
// are parsed by host agents and CP builds that predate this binary (a guest is
// upgraded independently of everything that talks to it) and -1 is the value
// they have always seen. The divergence is deliberate and documented, so it is
// pinned here rather than left to be "fixed" by a later reader.
func TestExec_SignalledCommandKeepsTheLegacyMinusOne(t *testing.T) {
	r, ok := execWithin(t, 10*time.Second, []string{"sh", "-c", "kill -TERM $$"}, 5000)
	if !ok {
		t.Fatal("hung")
	}
	if r.ExitCode != -1 {
		t.Fatalf("exec exit=%d for a signalled command, want the legacy -1", r.ExitCode)
	}
	if r.Signal != 0 {
		t.Fatalf("exec grew a signal field (%d) — that is a proc_* field only", r.Signal)
	}
}

func TestExec_PlainTimeoutStillTimesOut(t *testing.T) {
	r, ok := execWithin(t, 10*time.Second, []string{"sleep", "30"}, 1000)
	if !ok {
		t.Fatal("hung")
	}
	if !isTrue(r.TimedOut) || r.OK {
		t.Fatalf("want a clean timeout, got %+v", r)
	}
}

// An ordinary (non-setsid) background child is still reaped by kill(-pgid) —
// the existing behaviour, which the fix must leave intact.
func TestExec_SameGroupBackgroundChildIsReaped(t *testing.T) {
	start := time.Now()
	r, ok := execWithin(t, 15*time.Second, []string{"sh", "-c", "sleep 30 & echo bg"}, 30000)
	if !ok {
		t.Fatal("hung")
	}
	if !strings.Contains(r.Stdout, "bg") {
		t.Fatalf("stdout=%q", r.Stdout)
	}
	if el := time.Since(start); el > 5*time.Second {
		t.Fatalf("took %v — same-group children should be killed immediately", el)
	}
}

func TestExec_EmptyCommandIsRejected(t *testing.T) {
	if r := doExec(nil, 1000); r.OK {
		t.Fatalf("empty cmd must fail, got %+v", r)
	}
}

func TestExec_MissingBinaryReports127(t *testing.T) {
	r, ok := execWithin(t, 10*time.Second, []string{"definitely-not-a-real-binary-xyz"}, 5000)
	if !ok {
		t.Fatal("hung")
	}
	if r.OK || r.ExitCode != 127 {
		t.Fatalf("want ok=false exit=127, got %+v", r)
	}
}
