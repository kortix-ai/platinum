package main

// Phase-5 host-memory + defensible-progress fences (2026-07-23):
//   1. syncBuffer is MEMORY-BOUNDED — a tenant Dockerfile with unbounded stdout
//      must not grow the root host-agent's heap without limit and OOM it.
//   2. streaming stays byte-correct when nothing is dropped (the common case),
//      and the monotonic cursor stays coherent after bytes ARE dropped.
//   3. buildMadeProgress classifies a heartbeat as PROGRESS only on real cpu/io
//      movement of the build tree — the signal that stops a chatty log goroutine
//      from masking a wedged child. Linux-only (/proc); this whole package is.

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// TestSyncBufferBoundsMemory: writing far more than the cap must keep the
// retained buffer bounded (~2*cap), while `total` still counts every byte and
// Bytes() returns the last <=cap-byte tail (the least-useful earliest bytes are
// the ones dropped).
func TestSyncBufferBoundsMemory(t *testing.T) {
	const cap = 1024
	b := &syncBuffer{cap: cap}
	// Write 1 MiB in 4 KiB chunks — 256x the cap.
	chunk := make([]byte, 4096)
	for i := range chunk {
		chunk[i] = byte('a' + (i % 26))
	}
	const writes = 256
	for i := 0; i < writes; i++ {
		if _, err := b.Write(chunk); err != nil {
			t.Fatalf("write: %v", err)
		}
		b.mu.Lock()
		got := len(b.buf)
		b.mu.Unlock()
		if got > 2*cap {
			t.Fatalf("retained buffer %d exceeded 2*cap=%d — memory is not bounded", got, 2*cap)
		}
	}
	total := writes * len(chunk)
	b.mu.Lock()
	if b.total != total {
		t.Fatalf("total=%d, want %d (monotonic byte count must survive drops)", b.total, total)
	}
	b.mu.Unlock()
	out := b.Bytes()
	if len(out) > cap {
		t.Fatalf("Bytes() returned %d bytes, want <= cap=%d", len(out), cap)
	}
	// The retained tail must be the LAST bytes written, byte-for-byte.
	full := make([]byte, 0, total)
	for i := 0; i < writes; i++ {
		full = append(full, chunk...)
	}
	if !strings.HasSuffix(string(full), string(out)) {
		t.Fatal("retained tail is not the suffix of the full stream")
	}
}

// TestSnapshotFromCursorCoherentAfterDrop: after the buffer overflows, a
// snapshot from a now-dropped cursor must return the oldest RETAINED byte
// onward and the correct absolute end offset, so the streamer's cursor stays
// coherent (no negative/duplicated indices).
func TestSnapshotFromCursorCoherentAfterDrop(t *testing.T) {
	const cap = 100
	b := &syncBuffer{cap: cap}
	b.Write([]byte(strings.Repeat("x", 50)))
	chunk, n := b.snapshotFrom(0)
	if n != 50 || len(chunk) != 50 {
		t.Fatalf("pre-overflow: n=%d len=%d, want 50/50", n, len(chunk))
	}
	// Overflow well past 2*cap so a compaction drops the front.
	b.Write([]byte(strings.Repeat("y", 500)))
	// Ask from the stale cursor 0 (long since dropped): must clamp to the oldest
	// retained byte, return the retained tail, and report total=550.
	chunk2, n2 := b.snapshotFrom(0)
	if n2 != 550 {
		t.Fatalf("post-overflow total n=%d, want 550", n2)
	}
	if len(chunk2) > cap {
		t.Fatalf("returned %d bytes, want <= cap=%d", len(chunk2), cap)
	}
	if strings.Contains(string(chunk2), "x") {
		t.Fatal("dropped 'x' bytes leaked back into a snapshot")
	}
	// A snapshot from the very end returns nothing but the coherent total.
	c3, n3 := b.snapshotFrom(550)
	if len(c3) != 0 || n3 != 550 {
		t.Fatalf("end snapshot: len=%d n=%d, want 0/550", len(c3), n3)
	}
}

// TestHugeStdoutStreamsAndBoundsFinal: an end-to-end build whose child floods
// stdout must (a) still stream output incrementally and (b) return a BOUNDED
// final buffer — never the whole flood held in memory.
func TestHugeStdoutStreamsAndBoundsFinal(t *testing.T) {
	withFastBuildTimers(t, 5*time.Millisecond, 50*time.Millisecond)
	// ~2 MiB of newline-terminated output, far past buildOutputRingBytes(1 MiB).
	// `yes` prints "y\n" forever; head bounds it deterministically.
	cmd := exec.Command("sh", "-c", "yes ABCDEFGH | head -n 262144")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	var mu sync.Mutex
	var streamed int
	sink := func(b []byte) { mu.Lock(); streamed += len(b); mu.Unlock() }

	out, err := runLowPrioBuildTemplate("tpl_flood", sink, cmd)
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	produced := 262144 * len("ABCDEFGH\n") // 9 bytes/line
	mu.Lock()
	gotStreamed := streamed
	mu.Unlock()
	// Streaming must have shipped roughly the whole flood (incremental delivery).
	if gotStreamed < produced/2 {
		t.Fatalf("streamed only %d of ~%d bytes — not streaming incrementally", gotStreamed, produced)
	}
	// The FINAL in-memory buffer must be bounded, not the whole flood.
	if len(out) > 2*buildOutputRingBytes {
		t.Fatalf("final buffer %d exceeded 2*ring=%d — a flood was held whole in memory", len(out), 2*buildOutputRingBytes)
	}
	if produced <= buildOutputRingBytes {
		t.Fatal("test misconfigured: produce more than the ring to exercise the bound")
	}
}

// TestBuildMadeProgressClassifier exercises the defensible-progress delta logic
// deterministically by driving the baseline map directly (no reliance on a real
// build's jiffy timing). Registers THIS test process as the build tree so
// sampleBuildTreeResources reads real, non-zero /proc data.
func TestBuildMadeProgressClassifier(t *testing.T) {
	const tpl = "tpl_progress_classifier"
	// Register self as the build pgroup (a definitely-live pid so /proc reads ok).
	registerBuildPG(os.Getpid(), tpl)
	defer unregisterBuildPG(os.Getpid(), tpl)

	// First look establishes a baseline → progress (a just-started build hasn't
	// had a chance to wedge, and we must not report a stall we can't yet measure).
	if !buildMadeProgress(tpl) {
		t.Fatal("first sample must report progress (baseline established)")
	}

	// Force the stored baseline ABOVE the current reading → next sample shows a
	// non-positive delta → NO progress (this is the wedged-child verdict).
	buildResMu.Lock()
	cur := buildResBaseline[tpl]
	buildResBaseline[tpl] = buildResSample{cpuJiffies: cur.cpuJiffies + 1_000_000, ioBytes: cur.ioBytes + 1_000_000, ok: true}
	buildResMu.Unlock()
	if buildMadeProgress(tpl) {
		t.Fatal("a non-positive cpu/io delta must report NO progress (wedged child)")
	}

	// Force the baseline BELOW current → positive delta → progress.
	buildResMu.Lock()
	cur = buildResBaseline[tpl]
	lo := buildResSample{ok: true}
	if cur.cpuJiffies > 0 {
		lo.cpuJiffies = cur.cpuJiffies - 1
	}
	if cur.ioBytes > 0 {
		lo.ioBytes = cur.ioBytes - 1
	}
	// Ensure a strict decrease in at least one dimension so the next real sample
	// is guaranteed greater-or-equal; add tiny CPU work to guarantee a delta.
	buildResBaseline[tpl] = lo
	buildResMu.Unlock()
	busyCPU()
	if !buildMadeProgress(tpl) {
		t.Fatal("a positive cpu/io delta must report progress")
	}
}

// TestBuildMadeProgressFailsOpen: with no live pids to sample, the classifier
// must fail OPEN (report progress) — never fabricate a stall from a measurement
// gap. A definitely-dead pgid samples nothing.
func TestBuildMadeProgressFailsOpen(t *testing.T) {
	const tpl = "tpl_progress_failopen"
	const deadPGID = 2_000_000_003
	registerBuildPG(deadPGID, tpl)
	defer unregisterBuildPG(deadPGID, tpl)
	if !buildMadeProgress(tpl) {
		t.Fatal("unsamplable tree must fail OPEN (report progress), never fabricate a stall")
	}
	// An entirely unknown template samples nothing too → fail open.
	if !buildMadeProgress("tpl_never_registered") {
		t.Fatal("unknown template must fail open")
	}
}

// TestReadCPUAndIOSelf sanity-checks the /proc readers against this live process.
func TestReadCPUAndIOSelf(t *testing.T) {
	busyCPU()
	if cpu, ok := readCPUJiffies(os.Getpid()); !ok || cpu == 0 {
		t.Fatalf("readCPUJiffies(self) ok=%v cpu=%d — expected a positive reading", ok, cpu)
	}
	// /proc/self/io is root-readable in the CI golang container; tolerate its
	// absence on a locked-down box by only asserting when the read succeeds.
	if io, ok := readIOBytes(os.Getpid()); ok && io == 0 {
		t.Log("readIOBytes(self) returned 0 — acceptable if the process has done no disk IO yet")
	}
}

// TestPhaseHeartbeatSpansSlowUpload: the outer-supervisor phase heartbeat must
// keep POSTing /build-logs (progress=true + the phase) across a long post-
// subprocess phase like the CAS upload, then stop cleanly. This is what closes
// the "log goroutine ends before a legit long upload → false stall" gap.
func TestPhaseHeartbeatSpansSlowUpload(t *testing.T) {
	withFastBuildTimers(t, 5*time.Millisecond, 20*time.Millisecond)

	type posted struct {
		TemplateID string `json:"templateId"`
		Chunk      string `json:"chunk"`
		Phase      string `json:"phase"`
		Progress   bool   `json:"progress"`
	}
	var mu sync.Mutex
	var bodies []posted
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var p posted
		_ = json.NewDecoder(r.Body).Decode(&p)
		mu.Lock()
		bodies = append(bodies, p)
		mu.Unlock()
	}))
	defer srv.Close()

	origURL, origHost := cpURL, hostID
	cpURL = srv.URL
	hostID = "host_test_phasehb"
	defer func() { cpURL = origURL; hostID = origHost }()

	const tpl = "tpl_slow_upload"
	stop := startPhaseHeartbeat(tpl, "Uploading image")
	// Stand in for a slow upload: several heartbeat intervals of work.
	time.Sleep(120 * time.Millisecond)
	stop()
	// Give any final in-flight POST a beat to land.
	time.Sleep(30 * time.Millisecond)

	mu.Lock()
	defer mu.Unlock()
	var beats int
	for _, b := range bodies {
		if b.TemplateID != tpl {
			t.Fatalf("unexpected templateId: %q", b.TemplateID)
		}
		if b.Phase != "Uploading image" {
			t.Errorf("phase = %q, want 'Uploading image'", b.Phase)
		}
		if !b.Progress {
			t.Error("a CAS-upload phase heartbeat must be tagged progress=true (bounded active work)")
		}
		if b.Chunk != "" {
			t.Errorf("a phase heartbeat carries no output chunk, got %q", b.Chunk)
		}
		beats++
	}
	// Immediate stamp + several ticks over 120ms at a 20ms interval.
	if beats < 3 {
		t.Fatalf("expected several phase heartbeats spanning the slow upload, got %d", beats)
	}
}

// busyCPU burns a little CPU so the next /proc/<pid>/stat read shows advanced
// utime/stime jiffies.
func busyCPU() {
	x := 0
	for i := 0; i < 5_000_000; i++ {
		x += i % 7
	}
	_ = x
}
