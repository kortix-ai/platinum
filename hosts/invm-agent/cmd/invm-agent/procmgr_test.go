package main

import (
	"encoding/base64"
	"fmt"
	"math/rand"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// ───────────────────── ring buffer ─────────────────────
//
// The ring is the load-bearing piece of proc_logs, and its contract is not
// "some recent output" — it is:
//
//	give me byte 4096 onwards, and tell me exactly how many bytes I lost
//
// A reconnecting caller stitches log streams together from those two numbers.
// Get the offset arithmetic wrong by one and a build log silently gains or
// loses a byte at every reconnect, which nothing downstream can detect. So the
// tests below check the arithmetic against a reference model rather than
// against a re-implementation of itself.

// refRing is the obvious, slow, obviously-correct model: keep everything, and
// pretend to evict. It exists so the fuzz test compares the real ring against
// semantics rather than against a copy of its own bugs.
type refRing struct {
	all  []byte
	size int
}

func (r *refRing) Write(p []byte) { r.all = append(r.all, p...) }

func (r *refRing) read(offset int64, limit int) (data []byte, next int64, dropped int64) {
	total := int64(len(r.all))
	filled := total
	if filled > int64(r.size) {
		filled = int64(r.size)
	}
	earliest := total - filled
	if offset < 0 {
		offset = 0
	}
	if offset < earliest {
		dropped = earliest - offset
		offset = earliest
	}
	if offset >= total {
		return nil, offset, dropped
	}
	avail := total - offset
	if limit > 0 && int64(limit) < avail {
		avail = int64(limit)
	}
	return r.all[offset : offset+avail], offset + avail, dropped
}

func TestProcRingBasicOffsets(t *testing.T) {
	r := newProcRing(16)
	if _, err := r.Write([]byte("hello")); err != nil {
		t.Fatalf("write: %v", err)
	}
	data, next, dropped := r.ReadFrom(0, 0)
	if string(data) != "hello" || next != 5 || dropped != 0 {
		t.Fatalf("got %q next=%d dropped=%d", data, next, dropped)
	}
	// Continuing from the previous reply's offset is the whole reconnect
	// protocol: it must return exactly the bytes written since.
	r.Write([]byte(" world"))
	data, next, dropped = r.ReadFrom(next, 0)
	if string(data) != " world" || next != 11 || dropped != 0 {
		t.Fatalf("continuation: got %q next=%d dropped=%d", data, next, dropped)
	}
	// Caught up exactly at the end: no data, offset unchanged.
	data, next, dropped = r.ReadFrom(next, 0)
	if len(data) != 0 || next != 11 || dropped != 0 {
		t.Fatalf("at-end: got %q next=%d dropped=%d", data, next, dropped)
	}
	if r.Total() != 11 {
		t.Fatalf("total = %d, want 11", r.Total())
	}
}

func TestProcRingZeroLength(t *testing.T) {
	r := newProcRing(8)
	if n, err := r.Write(nil); n != 0 || err != nil {
		t.Fatalf("empty write: n=%d err=%v", n, err)
	}
	if r.Total() != 0 {
		t.Fatalf("empty write moved total to %d", r.Total())
	}
	// A read of a ring nothing has been written to must not report a hole.
	data, next, dropped := r.ReadFrom(0, 0)
	if len(data) != 0 || next != 0 || dropped != 0 {
		t.Fatalf("empty read: %q next=%d dropped=%d", data, next, dropped)
	}
	r.Write([]byte("abcd"))
	// Zero-limit means "everything"; an explicitly tiny limit still returns
	// something, never an empty reply that would spin a polling caller.
	if data, _, _ := r.ReadFrom(0, 1); string(data) != "a" {
		t.Fatalf("limit=1 returned %q", data)
	}
}

func TestProcRingWrapAround(t *testing.T) {
	r := newProcRing(8)
	r.Write([]byte("abcdefgh")) // exactly full, no wrap yet
	if data, _, dropped := r.ReadFrom(0, 0); string(data) != "abcdefgh" || dropped != 0 {
		t.Fatalf("full: %q dropped=%d", data, dropped)
	}
	r.Write([]byte("ijk")) // wraps; "abc" is evicted
	data, next, dropped := r.ReadFrom(0, 0)
	if string(data) != "defghijk" || next != 11 || dropped != 3 {
		t.Fatalf("wrapped: %q next=%d dropped=%d", data, next, dropped)
	}
	// Reading from exactly the earliest retained offset is the boundary case
	// between "clean read" and "hole": it must NOT report a drop.
	if data, _, dropped := r.ReadFrom(3, 0); string(data) != "defghijk" || dropped != 0 {
		t.Fatalf("earliest boundary: %q dropped=%d", data, dropped)
	}
	// One byte earlier is a hole of exactly one byte.
	if data, _, dropped := r.ReadFrom(2, 0); string(data) != "defghijk" || dropped != 1 {
		t.Fatalf("earliest-1: %q dropped=%d", data, dropped)
	}
}

func TestProcRingWriteLargerThanBuffer(t *testing.T) {
	r := newProcRing(4)
	r.Write([]byte("abcdefghij")) // 10 bytes into a 4-byte ring
	data, next, dropped := r.ReadFrom(0, 0)
	if string(data) != "ghij" || next != 10 || dropped != 6 {
		t.Fatalf("oversized write: %q next=%d dropped=%d", data, next, dropped)
	}
	// And the ring is still usable afterwards — the oversized path rewrites
	// start/filled from scratch, so a following small write must not corrupt it.
	r.Write([]byte("kl"))
	if data, _, _ := r.ReadFrom(10, 0); string(data) != "kl" {
		t.Fatalf("after oversized: %q", data)
	}
	if data, _, dropped := r.ReadFrom(0, 0); string(data) != "ijkl" || dropped != 8 {
		t.Fatalf("after oversized, full read: %q dropped=%d", data, dropped)
	}
}

func TestProcRingReaderFarBehind(t *testing.T) {
	r := newProcRing(64)
	for i := 0; i < 100; i++ {
		r.Write([]byte("0123456789")) // 1000 bytes through a 64-byte ring
	}
	data, next, dropped := r.ReadFrom(0, 0)
	if dropped != 1000-64 {
		t.Fatalf("dropped = %d, want %d", dropped, 1000-64)
	}
	if len(data) != 64 || next != 1000 {
		t.Fatalf("len(data)=%d next=%d", len(data), next)
	}
	// The contract says the returned data starts at offset+dropped. Verify
	// against the actual byte at that position in the (known) stream.
	if got, want := data[0], byte("0123456789"[(0+dropped)%10]); got != want {
		t.Fatalf("first byte %q, want %q — data does not start at offset+dropped", got, want)
	}
}

func TestProcRingReaderAheadOfWriter(t *testing.T) {
	r := newProcRing(16)
	r.Write([]byte("abc"))
	// Stale client state, or a caller that mixed up two handles. Rewinding it
	// to total would re-deliver bytes it has already seen and shown a user, so
	// the offset must come back untouched.
	data, next, dropped := r.ReadFrom(99, 0)
	if len(data) != 0 || next != 99 || dropped != 0 {
		t.Fatalf("ahead: %q next=%d dropped=%d", data, next, dropped)
	}
	// Negative offsets are clamped rather than rejected: proc_logs has no way
	// to report a bad offset separately from a bad handle.
	if data, _, _ := r.ReadFrom(-5, 0); string(data) != "abc" {
		t.Fatalf("negative offset: %q", data)
	}
}

func TestProcRingLimitContinuation(t *testing.T) {
	r := newProcRing(32)
	r.Write([]byte("abcdefghij"))
	var got []byte
	off := int64(0)
	for i := 0; i < 20; i++ {
		data, next, dropped := r.ReadFrom(off, 3)
		if dropped != 0 {
			t.Fatalf("unexpected drop at off=%d", off)
		}
		if len(data) == 0 {
			break
		}
		if len(data) > 3 {
			t.Fatalf("limit ignored: got %d bytes", len(data))
		}
		got = append(got, data...)
		off = next
	}
	if string(got) != "abcdefghij" {
		t.Fatalf("limited reads reassembled to %q", got)
	}
}

// TestProcRingFuzzMatchesModel drives random write/read interleavings through
// both the real ring and the reference model. Wrap-around bugs are
// state-dependent — they need a specific fill level, a specific split write and
// a specific read offset to show up — which is exactly what a randomized
// comparison finds and hand-written cases miss.
func TestProcRingFuzzMatchesModel(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	for iter := 0; iter < 200; iter++ {
		size := 1 + rng.Intn(64)
		real := newProcRing(size)
		model := &refRing{size: size}
		off := int64(0)
		for step := 0; step < 60; step++ {
			if rng.Intn(3) != 0 {
				n := rng.Intn(size*2 + 3)
				chunk := make([]byte, n)
				for i := range chunk {
					chunk[i] = byte('a' + rng.Intn(26))
				}
				real.Write(chunk)
				model.Write(chunk)
				continue
			}
			// Sometimes read from where we left off, sometimes from a
			// deliberately stale or absurd offset.
			readAt := off
			switch rng.Intn(4) {
			case 1:
				readAt = off / 2
			case 2:
				readAt = off + int64(rng.Intn(8))
			case 3:
				readAt = 0
			}
			limit := 0
			if rng.Intn(2) == 0 {
				limit = 1 + rng.Intn(size+2)
			}
			gotData, gotNext, gotDrop := real.ReadFrom(readAt, limit)
			wantData, wantNext, wantDrop := model.read(readAt, limit)
			if string(gotData) != string(wantData) || gotNext != wantNext || gotDrop != wantDrop {
				t.Fatalf("iter %d step %d size %d readAt %d limit %d:\n got %q next=%d drop=%d\nwant %q next=%d drop=%d",
					iter, step, size, readAt, limit, gotData, gotNext, gotDrop, wantData, wantNext, wantDrop)
			}
			off = gotNext
		}
		if real.Total() != int64(len(model.all)) {
			t.Fatalf("iter %d: total %d, want %d", iter, real.Total(), len(model.all))
		}
	}
}

func TestProcRingSnapshotRestore(t *testing.T) {
	r := newProcRing(8)
	r.Write([]byte("abcdefghijk")) // wrapped: retains "defghijk", total 11
	total, data := r.snapshot()
	if total != 11 || string(data) != "defghijk" {
		t.Fatalf("snapshot: total=%d data=%q", total, data)
	}
	// The restored ring must answer the SAME offsets: a caller holding
	// offset 7 from before an agent_upgrade gets byte 7 after it, not byte 0.
	back := restoreProcRing(8, total, data)
	got, next, dropped := back.ReadFrom(7, 0)
	want, wantNext, wantDropped := r.ReadFrom(7, 0)
	if string(got) != string(want) || next != wantNext || dropped != wantDropped {
		t.Fatalf("restored: %q/%d/%d vs original %q/%d/%d", got, next, dropped, want, wantNext, wantDropped)
	}
	// Restoring into a SMALLER ring keeps the newest bytes and reports the rest
	// as dropped, rather than mis-numbering what it kept.
	small := restoreProcRing(4, total, data)
	got, _, dropped = small.ReadFrom(0, 0)
	if string(got) != "hijk" || dropped != 7 {
		t.Fatalf("shrunk restore: %q dropped=%d", got, dropped)
	}
}

// ───────────────────── registry / verbs ─────────────────────

// resetProcRegistry gives a test a clean registry, killing anything the
// previous test left running. The registry is a package singleton by design
// (it IS the agent's ownership of those processes), so tests share it.
func resetProcRegistry(t *testing.T) {
	t.Helper()
	for _, p := range procReg.all() {
		p.mu.Lock()
		running, pid := p.running, p.pid
		p.mu.Unlock()
		if running && pid > 0 {
			_ = syscall.Kill(-pid, syscall.SIGKILL)
		}
		p.releaseFDs()
	}
	procReg.mu.Lock()
	procReg.procs = map[string]*managedProc{}
	// Reservations too, or one test that left a start in flight silently lowers
	// the effective cap for every test after it.
	procReg.starting = 0
	procReg.mu.Unlock()
}

// wireBool reads one of the tri-state reply bools and FAILS if it is absent.
//
// The distinction matters more than it looks: `running` and `timed_out` are
// pointers precisely because false is an answer, and a test that quietly read
// nil as false would pass against the exact bug the pointers exist to fix (a
// bool+omitempty erasing "this process has exited" from the JSON). So every
// assertion on a proc_* reply goes through here, and absence is a failure.
func wireBool(t *testing.T, p *bool, field string) bool {
	t.Helper()
	if p == nil {
		t.Fatalf("%q missing from the reply — false must be transmitted, not omitted", field)
	}
	return *p
}

// isTrue is the LEGACY reading, for the verbs where absent genuinely means
// false (exec's timed_out, which has never appeared on a command that
// finished). Never use it on a proc_* reply — that is what wireBool is for.
func isTrue(p *bool) bool { return p != nil && *p }

// waitForExit blocks on a handle with a watchdog. Every process test is
// time-bounded because the failure mode under test is "never finishes", and an
// assertion that never runs proves nothing.
func waitForExit(t *testing.T, handle string, d time.Duration) resp {
	t.Helper()
	ch := make(chan resp, 1)
	go func() { ch <- doProcWait(req{Handle: handle, TimeoutMs: int(d / time.Millisecond)}) }()
	select {
	case r := <-ch:
		if wireBool(t, r.Running, "running") {
			t.Fatalf("proc_wait timed out after %v: process still running", d)
		}
		return r
	case <-time.After(d + 2*time.Second):
		t.Fatalf("proc_wait itself did not return within %v", d+2*time.Second)
		return resp{}
	}
}

func logsOf(t *testing.T, handle string) (stdout, stderr string) {
	t.Helper()
	r := doProcLogs(req{Handle: handle})
	if !r.OK {
		t.Fatalf("proc_logs: %s", r.Error)
	}
	so, err := base64.StdEncoding.DecodeString(r.Stdout)
	if err != nil {
		t.Fatalf("stdout not base64: %v", err)
	}
	se, err := base64.StdEncoding.DecodeString(r.Stderr)
	if err != nil {
		t.Fatalf("stderr not base64: %v", err)
	}
	return string(so), string(se)
}

// A managed process must OUTLIVE the call that started it. This is the whole
// reason the verb exists: doExec SIGKILLs its process group on return, so a
// server started through it is dead before the reply lands.
func TestProcStartOutlivesTheRPC(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sh", "-c", "sleep 0.4; echo alive; echo oops 1>&2"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	// The "RPC" has returned. Nothing may have killed the process.
	list := doProcList()
	if len(list.Procs) != 1 || !list.Procs[0].Running {
		t.Fatalf("process not running after proc_start returned: %+v", list.Procs)
	}
	if list.Procs[0].Handle != r.Handle || list.Procs[0].Pid != r.Pid {
		t.Fatalf("list row does not match start reply: %+v vs %s/%d", list.Procs[0], r.Handle, r.Pid)
	}
	w := waitForExit(t, r.Handle, 5*time.Second)
	if w.ExitCode != 0 {
		t.Fatalf("exit code %d, want 0", w.ExitCode)
	}
	so, se := logsOf(t, r.Handle)
	if strings.TrimSpace(so) != "alive" {
		t.Fatalf("stdout %q", so)
	}
	if strings.TrimSpace(se) != "oops" {
		t.Fatalf("stderr %q — streams must stay separate for a non-PTY process", se)
	}
	// The record survives the exit so a caller that missed it can still collect.
	if list := doProcList(); len(list.Procs) != 1 || list.Procs[0].Running {
		t.Fatalf("exited record not retained: %+v", list.Procs)
	}
}

func TestProcLeaderExitKillsSameGroupChildAndDrains(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sh", "-c", "sleep 30 & echo $!"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	waitForExit(t, r.Handle, 5*time.Second)
	stdout, _ := logsOf(t, r.Handle)
	child, err := strconv.Atoi(strings.TrimSpace(stdout))
	if err != nil || child <= 0 {
		t.Fatalf("background child pid %q: %v", stdout, err)
	}
	if err := syscall.Kill(child, 0); err == nil {
		stat, readErr := os.ReadFile(fmt.Sprintf("/proc/%d/stat", child))
		// A zombie is already dead and only awaits its real parent's reaper. Any
		// other state proves the handle abandoned a live same-group descendant.
		if readErr == nil {
			closeParen := strings.LastIndexByte(string(stat), ')')
			if closeParen < 0 || closeParen+2 >= len(stat) || stat[closeParen+2] != 'Z' {
				t.Fatalf("same-group background child %d survived leader exit: %s", child, stat)
			}
		}
	}
	logs := doProcLogs(req{Handle: r.Handle})
	if logs.Drained == nil || !*logs.Drained {
		t.Fatalf("leader exit did not reach a drained terminal state: %+v", logs)
	}
}

func TestProcStartRejectsBadInput(t *testing.T) {
	resetProcRegistry(t)
	if r := doProcStart(req{}); r.OK || r.Error != "empty cmd" {
		t.Fatalf("empty cmd: %+v", r)
	}
	if r := doProcStart(req{Cmd: []string{"sh"}, Cwd: "/definitely/not/here"}); r.OK {
		t.Fatalf("nonexistent cwd accepted")
	}
	// A missing binary is 127, the shell convention doExec already follows —
	// callers that check exit_code instead of ok must not read it as success.
	if r := doProcStart(req{Cmd: []string{"/nonexistent-binary-xyz"}}); r.OK || r.ExitCode != 127 {
		t.Fatalf("missing binary: %+v", r)
	}
	if r := doProcLogs(req{Handle: "p_nope"}); r.OK || r.Error != "unknown handle" {
		t.Fatalf("unknown handle: %+v", r)
	}
}

func TestProcCwdAndEnv(t *testing.T) {
	resetProcRegistry(t)
	dir := t.TempDir()
	r := doProcStart(req{Cmd: []string{"sh", "-c", "pwd; echo $PT_TEST_MARKER"}, Cwd: dir, Env: []string{"PT_TEST_MARKER=marker-value"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	waitForExit(t, r.Handle, 5*time.Second)
	so, _ := logsOf(t, r.Handle)
	if !strings.Contains(so, "marker-value") {
		t.Fatalf("env not applied: %q", so)
	}
	// TempDir can be a symlink (/var → /private/var); compare the base name.
	if !strings.Contains(so, dir) && !strings.Contains(so, strings.TrimPrefix(dir, "/private")) {
		t.Fatalf("cwd not applied: %q (want %s)", so, dir)
	}
}

// Signals must reach the whole process group. A shell forwards nothing, so
// signalling only the direct child leaves the actual workload running and
// reparented to this agent — which, in a guest where the agent is PID 1, means
// it never gets cleaned up at all.
func TestProcSignalReachesTheGroup(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sh", "-c", "sleep 300 & echo $! ; wait"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	// Read the grandchild's pid off stdout.
	var childPid int
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		so, _ := logsOf(t, r.Handle)
		if s := strings.TrimSpace(so); s != "" {
			fmt.Sscanf(s, "%d", &childPid)
			if childPid > 0 {
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	if childPid == 0 {
		t.Fatal("never saw the grandchild pid on stdout")
	}
	if sr := doProcSignal(req{Handle: r.Handle, Signal: int(syscall.SIGKILL)}); !sr.OK {
		t.Fatalf("proc_signal: %s", sr.Error)
	}
	waitForExit(t, r.Handle, 5*time.Second)
	// The grandchild must be gone too. kill(pid, 0) is the liveness probe.
	gone := false
	for i := 0; i < 100; i++ {
		if err := syscall.Kill(childPid, 0); err != nil {
			gone = true
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !gone {
		_ = syscall.Kill(childPid, syscall.SIGKILL)
		t.Fatalf("grandchild %d survived a group signal", childPid)
	}
	// Signalling an exited process is an explicit, documented error string.
	if sr := doProcSignal(req{Handle: r.Handle, Signal: 15}); sr.OK || sr.Error != "process not running" {
		t.Fatalf("signal after exit: %+v", sr)
	}
	// proc_kill stays idempotent — "make sure this is dead" has succeeded.
	if kr := doProcKill(req{Handle: r.Handle}); !kr.OK {
		t.Fatalf("proc_kill after exit: %+v", kr)
	}
}

func TestProcSignalRejectsGarbage(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sleep", "30"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	defer doProcKill(req{Handle: r.Handle})
	for _, sig := range []int{0, -1, 999} {
		if sr := doProcSignal(req{Handle: r.Handle, Signal: sig}); sr.OK {
			t.Fatalf("signal %d accepted", sig)
		}
	}
}

// stdin + close_stdin is how an EOF-terminated reader is made to finish.
func TestProcStdinWriteAndClose(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"cat"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	payload := "line one\nline two\n"
	sr := doProcStdin(req{Handle: r.Handle, Data: base64.StdEncoding.EncodeToString([]byte(payload))})
	if !sr.OK || sr.Written != len(payload) {
		t.Fatalf("proc_stdin: %+v", sr)
	}
	// cat is still running: it has no EOF yet.
	if l := doProcList(); !l.Procs[0].Running {
		t.Fatal("cat exited before stdin was closed")
	}
	if sr := doProcStdin(req{Handle: r.Handle, CloseStdin: true}); !sr.OK {
		t.Fatalf("close_stdin: %+v", sr)
	}
	w := waitForExit(t, r.Handle, 5*time.Second)
	if w.ExitCode != 0 {
		t.Fatalf("cat exit %d", w.ExitCode)
	}
	if so, _ := logsOf(t, r.Handle); so != payload {
		t.Fatalf("cat echoed %q, want %q", so, payload)
	}
	// Writing after close is an error, not a silent discard.
	if sr := doProcStdin(req{Handle: r.Handle, Data: base64.StdEncoding.EncodeToString([]byte("x"))}); sr.OK {
		t.Fatal("write after close_stdin succeeded")
	}
	// Non-base64 data is rejected rather than written through mangled.
	if sr := doProcStdin(req{Handle: r.Handle, Data: "not base64!!"}); sr.OK {
		t.Fatal("raw (non-base64) data accepted")
	}
}

func TestProcStdinWriteCannotBlockAHandlerForever(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sh", "-c", "sleep 30"}})
	if !r.OK {
		t.Fatalf("start: %+v", r)
	}
	defer doProcKill(req{Handle: r.Handle})
	payload := base64.StdEncoding.EncodeToString(make([]byte, 1024*1024))
	started := time.Now()
	got := doProcStdin(req{Handle: r.Handle, Data: payload})
	if got.OK || !strings.Contains(strings.ToLower(got.Error), "timeout") {
		t.Fatalf("blocked stdin write = %+v, want bounded timeout", got)
	}
	if elapsed := time.Since(started); elapsed > procStdinWriteTimeout+2*time.Second {
		t.Fatalf("stdin deadline took %v", elapsed)
	}
}

// Process output is arbitrary bytes. The legacy exec verb puts them in a JSON
// string, which replaces every invalid UTF-8 sequence with U+FFFD; proc_logs
// must round-trip them exactly.
func TestProcLogsPreserveBinaryBytes(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sh", "-c", "printf '\\377\\376\\000\\001'"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	waitForExit(t, r.Handle, 5*time.Second)
	so, _ := logsOf(t, r.Handle)
	if so != "\xff\xfe\x00\x01" {
		t.Fatalf("binary output mangled: % x", so)
	}
}

func TestProcLogsOffsetsAndLimit(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sh", "-c", "printf abcdefghij"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	waitForExit(t, r.Handle, 5*time.Second)
	first := doProcLogs(req{Handle: r.Handle, Limit: 4})
	if first.StdoutOffset != 4 {
		t.Fatalf("stdout_offset %d, want 4", first.StdoutOffset)
	}
	got, _ := base64.StdEncoding.DecodeString(first.Stdout)
	if string(got) != "abcd" {
		t.Fatalf("first page %q", got)
	}
	second := doProcLogs(req{Handle: r.Handle, Offset: first.StdoutOffset})
	got, _ = base64.StdEncoding.DecodeString(second.Stdout)
	if string(got) != "efghij" {
		t.Fatalf("second page %q", got)
	}
	if wireBool(t, second.Running, "running") {
		t.Fatal("running reported true for an exited process")
	}
	// …and it is reported at all. `running:false` used to serialize as nothing,
	// leaving a caller unable to tell "it exited" from "this agent does not
	// report liveness", i.e. unable to trust the exit_code sitting next to it.
	if second.TimedOut == nil {
		t.Fatal("timed_out missing from a proc_logs reply")
	}
	if second.Drained == nil || !*second.Drained {
		t.Fatalf("proc_logs did not state that final output was drained: %+v", second)
	}
}

// Wait for the real log reader at a controlled ring lock, rather than hoping a
// sleep schedules it between the child's final write and EOF. The stack probe
// is only a test barrier; neither process output nor EOF is synthesized.
func waitForProcLogRead(t *testing.T, ring *procRing) {
	t.Helper()
	needle := fmt.Sprintf("(*procRing).ReadFrom(%p,", ring)
	buf := make([]byte, 64*1024)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		n := runtime.Stack(buf, true)
		for _, stack := range strings.Split(string(buf[:n]), "\n\n") {
			if strings.Contains(stack, needle) && strings.Contains(stack, ".doProcLogs(") {
				return
			}
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("proc_logs did not reach the controlled ring read")
}

func TestProcLogsDoesNotCertifyUnreadFinalOutput(t *testing.T) {
	for _, mode := range []string{"normal", "signal", "timeout"} {
		t.Run(mode, func(t *testing.T) {
			resetProcRegistry(t)
			cmd := "read token; printf '\\377\\000final-stdout'; exit 7"
			timeout := 0
			wantCode, wantSignal := 7, 0
			if mode != "normal" {
				cmd = "read token; printf '\\377\\000final-stdout'; exec sleep 30"
				wantCode, wantSignal = 137, int(syscall.SIGKILL)
			}
			if mode == "timeout" {
				timeout = 1500
			}
			start := doProcStart(req{Cmd: []string{"sh", "-c", cmd}, TimeoutMs: timeout})
			if !start.OK {
				t.Fatalf("proc_start: %s", start.Error)
			}
			p := procReg.get(start.Handle)
			t.Cleanup(func() {
				_ = p.signal(syscall.SIGKILL, true)
				select {
				case <-p.done:
				case <-time.After(5 * time.Second):
					t.Error("managed child cleanup did not finish")
				}
				p.releaseFDs()
			})

			// Pause a poll after its empty stdout read. The child remains alive
			// until stdin is released; its pumps still append real final bytes.
			p.stderr.mu.Lock()
			locked := true
			defer func() {
				if locked {
					p.stderr.mu.Unlock()
				}
			}()
			first := make(chan resp, 1)
			go func() { first <- doProcLogs(req{Handle: start.Handle, Limit: 3}) }()
			waitForProcLogRead(t, p.stderr)
			waits := make(chan resp, 1)
			go func() { waits <- doProcWait(req{Handle: start.Handle, TimeoutMs: 5000}) }()
			if r := doProcStdin(req{Handle: start.Handle, Data: base64.StdEncoding.EncodeToString([]byte("go\n"))}); !r.OK {
				t.Fatalf("release child stdin: %+v", r)
			}
			const payload = "\xff\x00final-stdout"
			if mode == "signal" {
				deadline := time.Now().Add(5 * time.Second)
				for p.stdout.Total() != int64(len(payload)) && time.Now().Before(deadline) {
					time.Sleep(time.Millisecond)
				}
				if p.stdout.Total() != int64(len(payload)) {
					t.Fatal("child did not write its final output")
				}
				if r := doProcSignal(req{Handle: start.Handle, Signal: wantSignal}); !r.OK {
					t.Fatalf("terminate child: %+v", r)
				}
			}
			w := <-waits
			if !w.OK || wireBool(t, w.Running, "running") || wireBool(t, w.TimedOut, "timed_out") ||
				w.ExitCode != wantCode || w.Signal != wantSignal {
				t.Fatalf("proc_wait: %+v", w)
			}
			p.stderr.mu.Unlock()
			locked = false

			page := <-first
			var output []byte
			for polls := 0; ; polls++ {
				if !page.OK || page.StdoutDropped != 0 || page.StderrDropped != 0 || page.Stderr != "" {
					t.Fatalf("proc_logs: %+v", page)
				}
				data, err := base64.StdEncoding.DecodeString(page.Stdout)
				if err != nil || len(data) > 3 {
					t.Fatalf("log page: data=%x error=%v", data, err)
				}
				output = append(output, data...)
				if page.StdoutOffset != int64(len(output)) {
					t.Fatalf("offset=%d collected=%d", page.StdoutOffset, len(output))
				}
				if !wireBool(t, page.Running, "running") && wireBool(t, page.Drained, "drained") && len(data) == 0 {
					break
				}
				if polls > len(payload) {
					t.Fatal("tail never reached an empty terminal page")
				}
				page = doProcLogs(req{Handle: start.Handle, Offset: page.StdoutOffset, Limit: 3})
			}
			if string(output) != payload {
				t.Fatalf("terminal tail collected %x, want %x", output, payload)
			}
			if page.ExitCode != wantCode || page.Signal != wantSignal {
				t.Fatalf("terminal logs disagree with wait: %+v", page)
			}
			if err := syscall.Kill(start.Pid, 0); err != syscall.ESRCH {
				t.Fatalf("child %d was not reaped: %v", start.Pid, err)
			}
			var ws syscall.WaitStatus
			if _, err := syscall.Wait4(start.Pid, &ws, syscall.WNOHANG, nil); err != syscall.ECHILD {
				t.Fatalf("child %d wait status was not consumed: %v", start.Pid, err)
			}
		})
	}
}

func TestProcTimeoutKillsAndMarks(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sleep", "30"}, TimeoutMs: 300})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	waitForExit(t, r.Handle, 5*time.Second)
	l := doProcList()
	if len(l.Procs) != 1 || !l.Procs[0].TimedOut {
		t.Fatalf("timed_out not recorded: %+v", l.Procs)
	}
	// proc_wait's timed_out means the WAIT timed out, never the process — a
	// caller that sees running:false must be able to trust exit_code.
	w := doProcWait(req{Handle: r.Handle, TimeoutMs: 1000})
	if wireBool(t, w.TimedOut, "timed_out") || wireBool(t, w.Running, "running") {
		t.Fatalf("proc_wait on an exited process: %+v", w)
	}
	// A process killed by its own timeout was SIGKILLed, and that is now said
	// plainly: 128+9, with the signal alongside it, instead of the -1 that meant
	// both "signalled" and "status unknown".
	if w.ExitCode != 128+int(syscall.SIGKILL) || w.Signal != int(syscall.SIGKILL) {
		t.Fatalf("timed-out process reported exit_code=%d signal=%d, want %d/%d",
			w.ExitCode, w.Signal, 128+int(syscall.SIGKILL), int(syscall.SIGKILL))
	}
}

// A signal-terminated process reports 128+N, never -1.
//
// Observed live: SIGTERM a managed process and proc_logs/proc_list came back
// with exit_code -1. That answer is wrong twice over — it discards WHICH signal
// killed the process, and it collides with the "status unknown" sentinel the
// ECHILD path uses — so a caller could not distinguish an orderly shutdown from
// an agent that lost track of the process. 128+N is what every shell and every
// vendor SDK already encodes, so a client that does nothing special still
// prints something true.
func TestSignalledProcReports128PlusSignal(t *testing.T) {
	for _, sig := range []syscall.Signal{syscall.SIGTERM, syscall.SIGKILL, syscall.SIGINT} {
		resetProcRegistry(t)
		r := doProcStart(req{Cmd: []string{"sleep", "30"}})
		if !r.OK {
			t.Fatalf("proc_start: %s", r.Error)
		}
		if sr := doProcSignal(req{Handle: r.Handle, Signal: int(sig)}); !sr.OK {
			t.Fatalf("proc_signal %v: %s", sig, sr.Error)
		}
		w := waitForExit(t, r.Handle, 5*time.Second)
		if w.ExitCode != 128+int(sig) {
			t.Fatalf("%v: exit_code %d, want %d", sig, w.ExitCode, 128+int(sig))
		}
		// …and the signal itself, so a caller does not have to reverse the
		// arithmetic (and can tell a real `exit 143` from a SIGTERM).
		if w.Signal != int(sig) {
			t.Fatalf("%v: signal %d, want %d", sig, w.Signal, int(sig))
		}
		// Every verb that reports a status must report the SAME one.
		l := doProcList()
		if len(l.Procs) != 1 || l.Procs[0].ExitCode != 128+int(sig) || l.Procs[0].Signal != int(sig) {
			t.Fatalf("%v: proc_list disagrees with proc_wait: %+v", sig, l.Procs)
		}
		lg := doProcLogs(req{Handle: r.Handle})
		if lg.ExitCode != 128+int(sig) || lg.Signal != int(sig) {
			t.Fatalf("%v: proc_logs disagrees: exit_code=%d signal=%d", sig, lg.ExitCode, lg.Signal)
		}
	}
}

// An ordinary exit must NOT grow a signal, and must keep its own code. The
// 128+N encoding is only for deaths by signal — a program that exits 143 on its
// own is not a SIGTERM, and conflating them would be the same information loss
// in the other direction.
func TestNormalExitCarriesNoSignal(t *testing.T) {
	resetProcRegistry(t)
	for _, code := range []int{0, 3, 137, 143} {
		r := doProcStart(req{Cmd: []string{"sh", "-c", "exit " + strconv.Itoa(code)}})
		if !r.OK {
			t.Fatalf("proc_start: %s", r.Error)
		}
		w := waitForExit(t, r.Handle, 5*time.Second)
		if w.ExitCode != code {
			t.Fatalf("exit %d reported as %d", code, w.ExitCode)
		}
		if w.Signal != 0 {
			t.Fatalf("exit %d reported signal %d", code, w.Signal)
		}
	}
}

func TestProcWaitTimesOutWithoutKilling(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sleep", "30"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	defer doProcKill(req{Handle: r.Handle})
	start := time.Now()
	w := doProcWait(req{Handle: r.Handle, TimeoutMs: 200})
	if !w.OK || !wireBool(t, w.TimedOut, "timed_out") || !wireBool(t, w.Running, "running") {
		t.Fatalf("expected a wait timeout, got %+v", w)
	}
	if time.Since(start) > 3*time.Second {
		t.Fatalf("proc_wait overshot its timeout by %v", time.Since(start))
	}
	// The process is explicitly LEFT RUNNING: a wait timeout is not a kill.
	if l := doProcList(); !l.Procs[0].Running {
		t.Fatal("proc_wait killed the process on timeout")
	}
}

func TestProcRetentionGC(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"true"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	waitForExit(t, r.Handle, 5*time.Second)
	// Inside the retention window the record — and its logs — must still be
	// there: that is what makes a reconnect after the process finished useful.
	if n := procReg.gcExited(time.Now()); n != 0 {
		t.Fatalf("GC'd %d records inside the retention window", n)
	}
	if !doProcLogs(req{Handle: r.Handle}).OK {
		t.Fatal("logs unavailable inside the retention window")
	}
	// Past it, the record goes.
	if n := procReg.gcExited(time.Now().Add(procRetention() + time.Second)); n != 1 {
		t.Fatalf("GC'd %d records past the retention window, want 1", n)
	}
	if doProcLogs(req{Handle: r.Handle}).OK {
		t.Fatal("logs still available after GC")
	}
}

func TestProcRetentionNeverGCsRunning(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sleep", "30"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	defer doProcKill(req{Handle: r.Handle})
	// A day later, still running, still there.
	if n := procReg.gcExited(time.Now().Add(24 * time.Hour)); n != 0 {
		t.Fatalf("GC'd %d RUNNING records", n)
	}
}

// The cap counts RUNNING processes. Exited records are sacrificed first, even
// inside their retention window, because the protocol promises that a rejected
// proc_start means the guest genuinely has max_procs live processes.
func TestProcMaxCap(t *testing.T) {
	resetProcRegistry(t)
	t.Setenv("PT_PROC_MAX", "2")
	a := doProcStart(req{Cmd: []string{"sleep", "30"}})
	b := doProcStart(req{Cmd: []string{"sleep", "30"}})
	if !a.OK || !b.OK {
		t.Fatalf("first two starts: %+v %+v", a, b)
	}
	defer doProcKill(req{Handle: a.Handle})
	defer doProcKill(req{Handle: b.Handle})
	c := doProcStart(req{Cmd: []string{"sleep", "30"}})
	if c.OK {
		doProcKill(req{Handle: c.Handle})
		t.Fatal("third start accepted over the cap")
	}
	if !strings.Contains(c.Error, "full") {
		t.Fatalf("unhelpful cap error: %q", c.Error)
	}
	// Free one and the slot comes back.
	doProcKill(req{Handle: b.Handle})
	waitForExit(t, b.Handle, 5*time.Second)
	d := doProcStart(req{Cmd: []string{"sleep", "30"}})
	if !d.OK {
		t.Fatalf("start after a slot freed: %+v", d)
	}
	doProcKill(req{Handle: d.Handle})
	// …and the exited record was the one evicted, not a running one.
	for _, p := range doProcList().Procs {
		if p.Handle == a.Handle && !p.Running {
			t.Fatal("reclaim evicted a RUNNING process")
		}
	}
}

// The cap has to hold under exactly the concurrency that would breach it. A
// check-then-act cap does not: every simultaneous caller reads the same
// under-the-limit count and every one of them proceeds. Measured against the
// first version of this code, 24 simultaneous starts with a cap of 4 produced
// 24 running processes — which is the guest forked to death by a caller that
// merely used the API in parallel.
func TestProcMaxCapHoldsUnderConcurrentStarts(t *testing.T) {
	resetProcRegistry(t)
	const cap = 4
	t.Setenv("PT_PROC_MAX", strconv.Itoa(cap))
	var wg sync.WaitGroup
	var mu sync.Mutex
	var started []string
	for i := 0; i < 24; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if r := doProcStart(req{Cmd: []string{"sleep", "10"}}); r.OK {
				mu.Lock()
				started = append(started, r.Handle)
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	for _, h := range started {
		doProcKill(req{Handle: h})
	}
	if len(started) > cap {
		t.Fatalf("cap %d but %d processes started concurrently", cap, len(started))
	}
	if len(started) == 0 {
		t.Fatal("no process started at all — the reservation is not being released")
	}
	// A start that fails after admission must give its slot back. Fill the
	// registry with failures and check the cap is still reachable afterwards.
	resetProcRegistry(t)
	for i := 0; i < cap*3; i++ {
		if r := doProcStart(req{Cmd: []string{"/definitely/not/a/binary"}}); r.OK {
			t.Fatal("started a nonexistent binary")
		}
	}
	ok := doProcStart(req{Cmd: []string{"sleep", "10"}})
	if !ok.OK {
		t.Fatalf("capacity leaked by failed starts: %s", ok.Error)
	}
	doProcKill(req{Handle: ok.Handle})
}

// timeout_ms used to be written onto the record AFTER procReg.add() published
// it, which is a race against anything walking the registry — proc_list, the
// janitor, and above all captureHandoffState, which reads the field under
// p.mu while deciding what to carry across an agent_upgrade. Run under -race.
func TestProcStartPublishesAFullyBuiltRecord(t *testing.T) {
	resetProcRegistry(t)
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
			}
			captureHandoffState(-1)
			doProcList()
		}
	}()
	for i := 0; i < 50; i++ {
		r := doProcStart(req{Cmd: []string{"sleep", "5"}, TimeoutMs: 60000})
		if !r.OK {
			t.Fatalf("proc_start: %s", r.Error)
		}
		doProcKill(req{Handle: r.Handle})
	}
	close(stop)
	wg.Wait()
	// The value must actually be there, not merely written without a race:
	// dropping it would silently grant every timed process an unlimited life
	// across the next handover.
	for _, hp := range captureHandoffState(-1).Procs {
		if hp.TimeoutMs != 60000 {
			t.Fatalf("timeout_ms lost from the handover record: %+v", hp)
		}
	}
}

func TestProcPTYMergesOutputAndResizes(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sh"}, PTY: true, Cols: 100, Rows: 30})
	if !r.OK {
		t.Fatalf("proc_start pty: %s", r.Error)
	}
	defer doProcKill(req{Handle: r.Handle})
	// stty reads the terminal size from the PTY, so this proves both that a
	// real terminal was allocated and that the requested size was applied.
	cmdline := "stty size; echo to-stderr 1>&2; exit\n"
	if sr := doProcStdin(req{Handle: r.Handle, Data: base64.StdEncoding.EncodeToString([]byte(cmdline))}); !sr.OK {
		t.Fatalf("pty stdin: %s", sr.Error)
	}
	waitForExit(t, r.Handle, 5*time.Second)
	so, se := logsOf(t, r.Handle)
	if se != "" {
		t.Fatalf("stderr must stay empty in PTY mode, got %q", se)
	}
	if !strings.Contains(so, "to-stderr") {
		t.Fatalf("stderr not merged onto stdout: %q", so)
	}
	if !strings.Contains(so, "30 100") {
		t.Logf("stty size output: %q", so)
		if !strings.Contains(so, "stty") { // stty may be absent on a slim image
			t.Fatalf("requested PTY size not applied: %q", so)
		}
	}
}

func TestProcResizeOnlyForPTY(t *testing.T) {
	resetProcRegistry(t)
	plain := doProcStart(req{Cmd: []string{"sleep", "30"}})
	if !plain.OK {
		t.Fatalf("proc_start: %s", plain.Error)
	}
	defer doProcKill(req{Handle: plain.Handle})
	if rr := doProcResize(req{Handle: plain.Handle, Cols: 120, Rows: 40}); rr.OK || rr.Error != "not a pty" {
		t.Fatalf("resize on a non-PTY: %+v", rr)
	}
	term := doProcStart(req{Cmd: []string{"sh"}, PTY: true})
	if !term.OK {
		t.Fatalf("proc_start pty: %s", term.Error)
	}
	defer doProcKill(req{Handle: term.Handle})
	if rr := doProcResize(req{Handle: term.Handle, Cols: 120, Rows: 40}); !rr.OK {
		t.Fatalf("resize: %s", rr.Error)
	}
	if rr := doProcResize(req{Handle: term.Handle, Cols: 0, Rows: 40}); rr.OK {
		t.Fatal("zero columns accepted")
	}
}

func TestAgentInfoIsTheCapabilityProbe(t *testing.T) {
	resetProcRegistry(t)
	r := doAgentInfo()
	if !r.OK || r.AgentVersion == "" || len(r.ImageSHA256) != 64 {
		t.Fatalf("agent_info: %+v", r)
	}
	if want := sha256Of(t, "/proc/self/exe"); r.ImageSHA256 != want {
		t.Fatalf("agent_info image digest %s, want running image %s", r.ImageSHA256, want)
	}
	if r.Pid != os.Getpid() {
		t.Fatalf("pid %d, want %d", r.Pid, os.Getpid())
	}
	want := map[string]bool{"proc": false, "upgrade": false, "resize": false}
	for _, c := range r.Caps {
		want[c] = true
	}
	for c, ok := range want {
		if !ok {
			t.Fatalf("cap %q missing from %v — callers gate on membership", c, r.Caps)
		}
	}
}

func TestProcHandlesAreUnique(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 500; i++ {
		h, err := newProcHandle()
		if err != nil {
			t.Fatalf("newProcHandle: %v", err)
		}
		if len(h) != 18 || !strings.HasPrefix(h, "p_") {
			t.Fatalf("handle %q is not p_<16 hex>", h)
		}
		if seen[h] {
			t.Fatalf("duplicate handle %q", h)
		}
		seen[h] = true
	}
}

// A managed process must not steal exit statuses from the legacy verbs. This is
// why there is no global wait4(-1) reaper: exec/pty use exec.Cmd.Wait (itself a
// targeted wait4), and whichever reaper got there first would leave the other
// with ECHILD and a bogus failure for a command that actually succeeded.
func TestManagedProcsDoNotStealExecExitStatus(t *testing.T) {
	resetProcRegistry(t)
	// Churn managed processes in the background while exec runs.
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-stop:
				return
			default:
			}
			r := doProcStart(req{Cmd: []string{"sh", "-c", "exit 3"}})
			if r.OK {
				doProcWait(req{Handle: r.Handle, TimeoutMs: 2000})
			}
			time.Sleep(5 * time.Millisecond)
		}
	}()
	for i := 0; i < 15; i++ {
		out := doExec([]string{"sh", "-c", "exit 5"}, 5000)
		if out.ExitCode != 5 {
			close(stop)
			<-done
			t.Fatalf("exec exit code %d (err %q) — a reaper stole the status", out.ExitCode, out.Error)
		}
	}
	close(stop)
	<-done
}

// Sanity: the underlying child really is the group leader, which is what makes
// kill(-pid) reach the whole tree.
func TestManagedProcIsItsOwnGroupLeader(t *testing.T) {
	resetProcRegistry(t)
	r := doProcStart(req{Cmd: []string{"sleep", "30"}})
	if !r.OK {
		t.Fatalf("proc_start: %s", r.Error)
	}
	defer doProcKill(req{Handle: r.Handle})
	pgid, err := syscall.Getpgid(r.Pid)
	if err != nil {
		t.Fatalf("getpgid: %v", err)
	}
	if pgid != r.Pid {
		t.Fatalf("pgid %d != pid %d — group signalling would hit the agent's own group", pgid, r.Pid)
	}
	if pgid == os.Getpid() {
		t.Fatal("child shares the agent's process group")
	}
}
