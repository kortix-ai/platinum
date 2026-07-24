package main

// ── I2 heartbeat-into-reconciler stall-detection (2026-07-23) ───────────────
//
// Proves the fix in buildio.go/templates.go end-to-end:
//   1. The log streamer POSTs a heartbeat (nil/empty chunk) on a fixed cadence
//      even when the build produces ZERO new output — closing the gap where
//      build_last_output_at (schema.ts) never advanced during a genuinely
//      quiet-but-alive build.
//   2. That heartbeat keeps firing EVEN WHILE the build's process group is
//      genuinely SIGSTOPped (pauseBuildsForBoot's co-resident-guest-boot
//      freeze, buildio.go) — this is the load-bearing false-positive
//      safeguard the CP reconciler's stall-detector
//      (reconcileStalledTemplateBuilds, reconciler.ts) depends on. Without
//      it, a build paused by design would go stale exactly like a truly
//      wedged one and get killed.
//   3. buildLogSink tags a heartbeat that lands mid-freeze with
//      phase="paused-for-boot" and an empty chunk, matching what
//      /internal/hosts/:id/build-logs expects.
//
// buildLogPollInterval and buildHeartbeatInterval are package `var`s (not
// consts) purely so these tests can shrink them and run in milliseconds;
// production values (1.5s / 30s) are untouched by any other test (each test
// here saves + restores both via t.Cleanup, and package tests run
// sequentially — no other test in this package mutates these vars).

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func withFastBuildTimers(t *testing.T, poll, heartbeat time.Duration) {
	t.Helper()
	origPoll, origBeat := buildLogPollInterval, buildHeartbeatInterval
	buildLogPollInterval = poll
	buildHeartbeatInterval = heartbeat
	t.Cleanup(func() {
		buildLogPollInterval = origPoll
		buildHeartbeatInterval = origBeat
	})
}

// waitForRegisteredPGID polls the (mutex-guarded) buildTplPGs/buildPGs index —
// NOT cmd.Process — for the pgid runLowPrioBuildTemplate registered for
// templateID, once its registerBuildPG call has run in the OTHER goroutine
// (cmd.Start() happens-before registerBuildPG in the same call). Reading
// cmd.Process.Pid directly from a second goroutine would race with
// exec.Cmd.Start()'s unsynchronized write to that field (caught live by `go
// test -race` in review) — going through buildPGMu instead is both race-free
// and gives us the exact value production code itself relies on. Returns 0 on
// timeout.
func waitForRegisteredPGID(templateID string) int {
	for i := 0; i < 200; i++ {
		buildPGMu.Lock()
		for pgid := range buildTplPGs[templateID] {
			buildPGMu.Unlock()
			return pgid
		}
		buildPGMu.Unlock()
		time.Sleep(2 * time.Millisecond)
	}
	return 0
}

// TestBuildPaused proves the pause-lookup buildLogSink uses to tag the
// "paused-for-boot" phase reflects the SAME bookkeeping the freeze/thaw
// watcher (runBuildPauseWatcher) maintains. Mirrors TestBuildTemplatePGIndex's
// style (buildcancel_test.go) — a definitely-dead pgid so this is pure
// bookkeeping, no real process involved.
func TestBuildPaused(t *testing.T) {
	const pgid = 2_000_000_001
	const tpl = "tpl_buildpaused_test"

	if buildPaused(tpl) {
		t.Fatal("unregistered template must report not-paused")
	}
	if buildPaused("") {
		t.Fatal("empty templateId must always report not-paused")
	}

	registerBuildPG(pgid, tpl)
	if buildPaused(tpl) {
		t.Fatal("freshly registered (running, not stopped) pgroup must report not-paused")
	}

	buildPGMu.Lock()
	buildPGs[pgid].stopped = true
	buildPGMu.Unlock()
	if !buildPaused(tpl) {
		t.Fatal("a stopped pgroup must report paused")
	}

	buildPGMu.Lock()
	buildPGs[pgid].stopped = false
	buildPGMu.Unlock()
	if buildPaused(tpl) {
		t.Fatal("thawed pgroup must report not-paused again")
	}

	unregisterBuildPG(pgid, tpl)
	if buildPaused(tpl) {
		t.Fatal("unregistered template must report not-paused")
	}
}

// TestHeartbeatFiresOnSilentBuild is the core I2 proof: a build producing
// ZERO stdout/stderr for its whole run must still hand the sink repeated
// empty-chunk heartbeats at ~buildHeartbeatInterval cadence — not just a
// single call at the very end. Before the fix, sink was only ever invoked
// when flush() had a real (non-empty) line to ship, so a silent build never
// called it at all until the terminal flush (itself a no-op when nothing was
// ever written).
func TestHeartbeatFiresOnSilentBuild(t *testing.T) {
	withFastBuildTimers(t, 20*time.Millisecond, 60*time.Millisecond)

	// `sleep` prints nothing — a silent-but-alive build stand-in.
	cmd := exec.Command("sleep", "0.5")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	var mu sync.Mutex
	var beats int
	var sawNonEmpty bool
	sink := func(b []byte) {
		mu.Lock()
		defer mu.Unlock()
		if len(b) == 0 {
			beats++
		} else {
			sawNonEmpty = true
		}
	}

	if _, err := runLowPrioBuildTemplate("tpl_silent_test", sink, cmd); err != nil {
		t.Fatalf("run: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if sawNonEmpty {
		t.Fatal("a silent build must never produce a non-empty chunk")
	}
	// ~0.5s / 60ms ≈ 8 heartbeats; require a handful with slack for CI jitter.
	if beats < 3 {
		t.Fatalf("expected several heartbeats on a silent build, got %d", beats)
	}
}

// TestHeartbeatFiresDuringRealSigstopPause is the load-bearing false-positive
// proof (the red-team caveat this whole fix exists to satisfy): the build's
// own process group is genuinely SIGSTOPped for a stretch — standing in for
// pauseBuildsForBoot's co-resident-guest-boot freeze — and heartbeats must
// keep firing throughout, not just before/after. This is what lets the CP
// reconciler's stall-detector treat a paused build as alive: the freeze only
// ever targets the CHILD's process group (Setpgid); the streamer goroutine
// lives in THIS (host-agent) process and is never a signal target, so it
// keeps ticking regardless of the child's frozen state.
func TestHeartbeatFiresDuringRealSigstopPause(t *testing.T) {
	withFastBuildTimers(t, 15*time.Millisecond, 40*time.Millisecond)

	cmd := exec.Command("sleep", "0.3")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	var mu sync.Mutex
	var beatsWhileFrozen, beatsTotal int
	var frozen int32
	sink := func(b []byte) {
		mu.Lock()
		defer mu.Unlock()
		if len(b) == 0 {
			beatsTotal++
			if atomic.LoadInt32(&frozen) == 1 {
				beatsWhileFrozen++
			}
		}
	}

	const tpl = "tpl_pause_test"
	done := make(chan struct{})
	go func() {
		defer close(done)
		pgid := waitForRegisteredPGID(tpl)
		if pgid == 0 {
			return
		}
		atomic.StoreInt32(&frozen, 1)
		_ = syscall.Kill(-pgid, syscall.SIGSTOP) // freeze the WHOLE build tree
		time.Sleep(200 * time.Millisecond)       // frozen window: several heartbeat ticks
		atomic.StoreInt32(&frozen, 0)
		_ = syscall.Kill(-pgid, syscall.SIGCONT) // thaw so cmd.Wait() can return
	}()

	if _, err := runLowPrioBuildTemplate(tpl, sink, cmd); err != nil {
		t.Fatalf("run: %v", err)
	}
	<-done

	mu.Lock()
	defer mu.Unlock()
	if beatsWhileFrozen < 2 {
		t.Fatalf("expected multiple heartbeats WHILE the build was SIGSTOPped, got %d (total %d) — "+
			"a paused-for-boot build must never look silent to the CP", beatsWhileFrozen, beatsTotal)
	}
}

// TestBuildLogSinkHeartbeatPostsPausedPhase is the full end-to-end path
// (real HTTP POST, not just the raw sink callback): while genuinely
// SIGSTOPped, buildLogSink must keep POSTing to /internal/hosts/:id/build-logs
// with an empty chunk tagged phase="paused-for-boot" — the exact shape the CP
// reads build_last_output_at from (hosts.ts POST /:id/build-logs). cpURL and
// hostID are mutable package vars (see main.go) so tests can point them at a
// local httptest.Server instead of a real control plane.
func TestBuildLogSinkHeartbeatPostsPausedPhase(t *testing.T) {
	withFastBuildTimers(t, 15*time.Millisecond, 40*time.Millisecond)

	type posted struct {
		TemplateID string `json:"templateId"`
		Chunk      string `json:"chunk"`
		Phase      string `json:"phase"`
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
	hostID = "host_test_stall"
	defer func() { cpURL = origURL; hostID = origHost }()

	const tpl = "tpl_sink_pause_test"
	cmd := exec.Command("sleep", "0.3")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	done := make(chan struct{})
	go func() {
		defer close(done)
		pgid := waitForRegisteredPGID(tpl)
		if pgid == 0 {
			return
		}
		// Production pairs the real SIGSTOP with the buildPGs bookkeeping flip
		// atomically in ONE place: runBuildPauseWatcher (buildio.go), which is a
		// separate long-running goroutine this test doesn't start. Do both here
		// exactly as that watcher would, so buildPaused() (what buildLogSink
		// actually consults) reflects a real freeze the same way it would in prod.
		_ = syscall.Kill(-pgid, syscall.SIGSTOP)
		buildPGMu.Lock()
		if bp := buildPGs[pgid]; bp != nil {
			bp.stopped = true
			bp.pausedSince = time.Now()
		}
		buildPGMu.Unlock()
		time.Sleep(150 * time.Millisecond)
		buildPGMu.Lock()
		if bp := buildPGs[pgid]; bp != nil {
			bp.stopped = false
			bp.pausedSince = time.Time{}
		}
		buildPGMu.Unlock()
		_ = syscall.Kill(-pgid, syscall.SIGCONT)
	}()

	if _, err := runLowPrioBuildTemplate(tpl, buildLogSink(tpl), cmd); err != nil {
		t.Fatalf("run: %v", err)
	}
	<-done
	// Best-effort POSTs fire from the streamer goroutine; give the last one a
	// beat to land on the httptest server before we inspect the captured bodies.
	time.Sleep(100 * time.Millisecond)

	mu.Lock()
	defer mu.Unlock()
	var sawPaused bool
	for _, b := range bodies {
		if b.TemplateID != tpl {
			t.Fatalf("unexpected templateId in POST body: %q", b.TemplateID)
		}
		if b.Phase == "paused-for-boot" {
			sawPaused = true
			if b.Chunk != "" {
				t.Errorf("a paused-for-boot heartbeat should carry an empty chunk, got %q", b.Chunk)
			}
		}
	}
	if !sawPaused {
		t.Fatalf("expected at least one heartbeat POST tagged phase=paused-for-boot while frozen; got %d POST(s): %+v", len(bodies), bodies)
	}
}
