package main

import (
	"encoding/base64"
	"strings"
	"testing"
	"time"
)

// A ring overflow — the `gap` a tailing caller sees — must be NON-FATAL to the
// managed process. The ring is bounded precisely so a slow or absent reader
// costs BYTES, never the producer: overflow evicts the oldest bytes and records
// the drop, and the process keeps running and keeps producing. The bug this
// guards against is the opposite reflex — bounding memory by killing the
// producer — which turns "a caller fell behind a chatty build" into a dead
// build.
func TestProcRingOverflowIsNonFatalAndOutputContinues(t *testing.T) {
	resetProcRegistry(t)
	// A tiny ring so a modest burst is guaranteed to overflow it.
	t.Setenv("PT_PROC_BUF_BYTES", "4096")

	// Phase 1 writes ~64 KiB (>> the 4 KiB ring, so the oldest bytes MUST be
	// evicted). Phase 2 BLOCKS on stdin — a process the overflow had killed
	// could reach neither this read nor the write after it, so the round trip is
	// the liveness proof. Phase 3 writes AFTER the gap, which is what "output
	// continues" means.
	const lines = 2000
	const lineBytes = 32 // 31 payload chars + '\n'
	script := `i=0; while [ $i -lt 2000 ]; do printf '0123456789ABCDEF0123456789ABCDE\n'; i=$((i+1)); done
read line
echo "CONTINUED:$line"`
	r := doProcStart(req{Cmd: []string{"sh", "-c", script}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	p := procReg.get(r.Handle)
	if p == nil {
		t.Fatalf("record missing from the registry after a successful start")
	}

	// Wait until the whole burst has landed. Total is the absolute count ever
	// written, so it keeps climbing even as bytes are evicted.
	const burst = lines * lineBytes
	deadline := time.Now().Add(5 * time.Second)
	for p.stdout.Total() < int64(burst) {
		if time.Now().After(deadline) {
			t.Fatalf("burst never completed: total=%d want>=%d", p.stdout.Total(), burst)
		}
		time.Sleep(5 * time.Millisecond)
	}

	// (a) STILL RUNNING after the ring overflowed. It is parked in `read line`;
	// nothing about the full ring may have signalled it.
	if list := doProcList(); len(list.Procs) != 1 || !list.Procs[0].Running {
		t.Fatalf("overflow killed the process: %+v", list.Procs)
	}

	// (b) A read from offset 0 reports a non-zero DROP — the gap — and returns
	// only the retained tail, not the whole burst.
	logs := doProcLogs(req{Handle: r.Handle, Offset: 0})
	if !logs.OK {
		t.Fatalf("proc_logs: %s", logs.Error)
	}
	if logs.StdoutDropped <= 0 {
		t.Fatalf("expected a gap (stdout_dropped>0) after a %d-byte burst through a 4 KiB ring, got %d", burst, logs.StdoutDropped)
	}
	data, err := base64.StdEncoding.DecodeString(logs.Stdout)
	if err != nil {
		t.Fatalf("stdout not base64: %v", err)
	}
	if len(data) > 4096 {
		t.Fatalf("retained %d bytes but the ring is 4096 — eviction did not happen", len(data))
	}
	resumeOffset := logs.StdoutOffset

	// (c) Output CONTINUES past the gap. Unblock phase 3, then read from the
	// offset the gap read handed back: a clean resume with NO second drop, which
	// is also the proof the offset accounting stayed consistent across eviction.
	sr := doProcStdin(req{Handle: r.Handle, Data: base64.StdEncoding.EncodeToString([]byte("GOAHEAD\n"))})
	if !sr.OK {
		t.Fatalf("proc_stdin to the (supposedly live) process failed: %s", sr.Error)
	}
	w := waitForExit(t, r.Handle, 5*time.Second)
	if w.ExitCode != 0 {
		t.Fatalf("exit code %d, want 0", w.ExitCode)
	}
	tail := doProcLogs(req{Handle: r.Handle, Offset: resumeOffset})
	if !tail.OK {
		t.Fatalf("resume proc_logs: %s", tail.Error)
	}
	if tail.StdoutDropped != 0 {
		t.Fatalf("resume from offset %d reported a second drop %d — offset accounting broke across the eviction", resumeOffset, tail.StdoutDropped)
	}
	tailData, err := base64.StdEncoding.DecodeString(tail.Stdout)
	if err != nil {
		t.Fatalf("resume stdout not base64: %v", err)
	}
	if !strings.Contains(string(tailData), "CONTINUED:GOAHEAD") {
		t.Fatalf("output did not continue past the gap; resumed tail=%q", string(tailData))
	}
}

// A managed process is owned by the registry, not by whoever is reading its
// output. A client that connects, sees a gap, and goes away — or never reads at
// all — must not change the process's fate. This is the decoupling that makes a
// managed process different from `exec`/`pty`: no reader, no connection, and no
// stream cap may reach the process. Here NOTHING ever calls proc_logs while the
// process runs and far outproduces the ring; it must still finish on its own.
func TestManagedProcSurvivesAnAbsentLogReader(t *testing.T) {
	resetProcRegistry(t)
	t.Setenv("PT_PROC_BUF_BYTES", "4096")

	// ~128 KiB with nobody reading: the ring overflows many times over.
	script := `i=0; while [ $i -lt 4000 ]; do printf '0123456789ABCDEF0123456789ABCDE\n'; i=$((i+1)); done; echo END`
	r := doProcStart(req{Cmd: []string{"sh", "-c", script}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}

	// Never touch proc_logs while it runs; just wait for it to finish by itself.
	w := waitForExit(t, r.Handle, 10*time.Second)
	if w.ExitCode != 0 {
		t.Fatalf("a process with no log reader exited %d (killed by the overflow?), want 0", w.ExitCode)
	}

	// Even unread, the ring kept the honest tail and reported the drop.
	logs := doProcLogs(req{Handle: r.Handle, Offset: 0})
	if !logs.OK {
		t.Fatalf("proc_logs: %s", logs.Error)
	}
	if logs.StdoutDropped <= 0 {
		t.Fatalf("expected a gap after an unread burst, got stdout_dropped=%d", logs.StdoutDropped)
	}
	data, err := base64.StdEncoding.DecodeString(logs.Stdout)
	if err != nil {
		t.Fatalf("stdout not base64: %v", err)
	}
	if !strings.Contains(string(data), "END") {
		t.Fatalf("the final line is gone — the process did not complete normally with no reader present")
	}
}
