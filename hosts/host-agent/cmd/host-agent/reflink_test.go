package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// resetReflinkState zeroes the reflink probe globals and installs test-safe
// injectables (a stable data-root device so debounce isn't spuriously reset), then
// restores everything on cleanup. It also drains any in-flight probe goroutine so a
// probe never reads ficloneFn/dataRoot while cleanup restores them (a data race).
func resetReflinkState(t *testing.T) {
	t.Helper()
	origFic := ficloneFn
	origDev := reflinkDevFn
	zero := func() {
		reflinkMu.Lock()
		reflinkLatched = reflinkUnknown
		reflinkProbeErrText = ""
		reflinkInFlight = false
		reflinkPendingVerdict = reflinkUnknown
		reflinkPendingCount = 0
		reflinkDataRootDev = 0
		reflinkDevKnown = false
		reflinkMu.Unlock()
	}
	zero()
	reflinkDevFn = func() (uint64, bool) { return 42, true } // stable device
	t.Cleanup(func() {
		drainReflinkInFlight(t)
		ficloneFn = origFic
		reflinkDevFn = origDev
		zero()
	})
}

func drainReflinkInFlight(t *testing.T) {
	t.Helper()
	for i := 0; i < 500; i++ {
		reflinkMu.Lock()
		inflight := reflinkInFlight
		reflinkMu.Unlock()
		if !inflight {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("reflink probe stayed in-flight (single-flight never released)")
}

// copyFd emulates a real FICLONE by replicating src bytes into dst (positioned
// reads/writes leave the fds' offsets untouched). Used by fakes that must yield a
// verifiable SUPPORTED result.
func copyFd(dstFd, srcFd int) {
	buf := make([]byte, 1<<20)
	n, err := unix.Pread(srcFd, buf, 0)
	if err != nil || n <= 0 {
		return
	}
	_, _ = unix.Pwrite(dstFd, buf[:n], 0)
}

func countReflinkchkDirs(t *testing.T, root string) int {
	t.Helper()
	n := 0
	for _, sub := range []string{"templates", "vms"} {
		ents, err := os.ReadDir(filepath.Join(root, sub))
		if err != nil {
			continue
		}
		for _, e := range ents {
			if e.IsDir() && strings.HasPrefix(e.Name(), reflinkchkPrefix) {
				n++
			}
		}
	}
	return n
}

// TestReflinkClassifyErrnoQuadState locks the errno → quad-state classification for
// EVERY errno the contract enumerates. This is the pure, FS-free core.
func TestReflinkClassifyErrnoQuadState(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want reflinkVerdict
	}{
		{"nil-success", nil, reflinkSupported},
		// Definitive UNSUPPORTED.
		{"EOPNOTSUPP", unix.EOPNOTSUPP, reflinkUnsupported},
		{"ENOTTY", unix.ENOTTY, reflinkUnsupported},
		{"EXDEV", unix.EXDEV, reflinkUnsupported},
		{"EINVAL", unix.EINVAL, reflinkUnsupported},
		{"ENOSYS", unix.ENOSYS, reflinkUnsupported},
		// Operational ERROR (says nothing about support).
		{"EIO", unix.EIO, reflinkErrorState},
		{"ENOSPC", unix.ENOSPC, reflinkErrorState},
		{"EROFS", unix.EROFS, reflinkErrorState},
		{"EACCES", unix.EACCES, reflinkErrorState},
		// Unknown errno + non-errno error must both be operational, NEVER unsupported.
		{"EBUSY-unknown", unix.EBUSY, reflinkErrorState},
		{"non-errno", os.ErrClosed, reflinkErrorState},
	}
	for _, c := range cases {
		got := classifyFICLONEError(c.err)
		if got.verdict != c.want {
			t.Errorf("%s: verdict = %s; want %s", c.name, got.verdict, c.want)
		}
		// A definitive result must never be silently blank in the wrong direction:
		// UNSUPPORTED/ERROR carry a detail; SUPPORTED does not.
		if c.want == reflinkSupported && got.errText != "" {
			t.Errorf("%s: SUPPORTED must have empty errText, got %q", c.name, got.errText)
		}
		if c.want != reflinkSupported && got.errText == "" {
			t.Errorf("%s: non-SUPPORTED must carry a detail", c.name)
		}
	}
}

// TestReflinkProbeSupportedAndCleanup runs the full functional probe with a fake
// ioctl that performs a real byte copy → SUPPORTED, and asserts BOTH probe dirs are
// cleaned up.
func TestReflinkProbeSupportedAndCleanup(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("probe uses linux O_NOFOLLOW/FICLONE fds")
	}
	resetReflinkState(t)
	root := t.TempDir()
	ficloneFn = func(dstFd, srcFd int) error { copyFd(dstFd, srcFd); return nil }

	res := probeReflinkOnce(root)
	if res.verdict != reflinkSupported {
		t.Fatalf("verdict = %s (%s); want SUPPORTED", res.verdict, res.errText)
	}
	if n := countReflinkchkDirs(t, root); n != 0 {
		t.Fatalf("%d probe dirs left after SUPPORTED; want 0 (cleanup on every path)", n)
	}
}

// TestReflinkProbeVerifyMismatchIsError proves the readback canary: a successful
// ioctl whose bytes differ is a DISTINCT verify-mismatch (ERROR), never SUPPORTED.
func TestReflinkProbeVerifyMismatchIsError(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("linux-only probe")
	}
	resetReflinkState(t)
	root := t.TempDir()
	// ioctl "succeeds" but writes wrong content.
	ficloneFn = func(dstFd, srcFd int) error { _, _ = unix.Pwrite(dstFd, []byte("WRONG"), 0); return nil }

	res := probeReflinkOnce(root)
	if res.verdict != reflinkErrorState {
		t.Fatalf("verdict = %s; want ERROR (verify-mismatch canary)", res.verdict)
	}
	if !strings.Contains(res.errText, "verify-mismatch") {
		t.Fatalf("errText = %q; want a verify-mismatch detail", res.errText)
	}
	if n := countReflinkchkDirs(t, root); n != 0 {
		t.Fatalf("%d probe dirs left after verify-mismatch; want 0", n)
	}
}

// TestReflinkProbeCleanupAfterEveryResult fires the probe with fakes covering each
// verdict and asserts NO probe dirs are left behind after any of them.
func TestReflinkProbeCleanupAfterEveryResult(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("linux-only probe")
	}
	resetReflinkState(t)
	root := t.TempDir()
	fakes := map[string]func(int, int) error{
		"supported":   func(d, s int) error { copyFd(d, s); return nil },
		"unsupported": func(d, s int) error { return unix.EOPNOTSUPP },
		"error":       func(d, s int) error { return unix.EIO },
		"mismatch":    func(d, s int) error { _, _ = unix.Pwrite(d, []byte("x"), 0); return nil },
	}
	for name, f := range fakes {
		ficloneFn = f
		_ = probeReflinkOnce(root)
		if n := countReflinkchkDirs(t, root); n != 0 {
			t.Fatalf("%s: %d probe dirs left; want 0", name, n)
		}
	}
}

// TestReflinkProbePreSweepStaleDirs proves the probe pre-sweeps stale
// `.pt-reflinkchk-*` dirs from a crashed/timed-out prior probe.
func TestReflinkProbePreSweepStaleDirs(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("linux-only probe")
	}
	resetReflinkState(t)
	root := t.TempDir()
	for _, sub := range []string{"templates", "vms"} {
		stale := filepath.Join(root, sub, reflinkchkPrefix+"stale")
		if err := os.MkdirAll(stale, 0700); err != nil {
			t.Fatal(err)
		}
	}
	ficloneFn = func(d, s int) error { copyFd(d, s); return nil }
	_ = probeReflinkOnce(root)
	// Both the stale dirs AND the probe's own dirs must be gone.
	if n := countReflinkchkDirs(t, root); n != 0 {
		t.Fatalf("%d probe dirs remain; stale pre-sweep + own cleanup must leave 0", n)
	}
}

// TestReflinkDebounceLatchesAfterTwoDefinitive proves a transition needs 2
// consecutive identical DEFINITIVE results before it latches (~one extra tick).
func TestReflinkDebounceLatchesAfterTwoDefinitive(t *testing.T) {
	resetReflinkState(t)
	// One SUPPORTED — not enough to latch (heartbeat still omits).
	applyReflinkResult(reflinkProbeResult{verdict: reflinkSupported})
	if sup, _ := reflinkHeartbeatFields(); sup != nil {
		t.Fatal("one SUPPORTED latched; a transition must need 2 consecutive definitives")
	}
	// Second SUPPORTED — now it latches.
	applyReflinkResult(reflinkProbeResult{verdict: reflinkSupported})
	if sup, _ := reflinkHeartbeatFields(); sup == nil || !*sup {
		t.Fatal("two consecutive SUPPORTED did not latch reflinkSupported=true")
	}
	// A single UNSUPPORTED must NOT flip it (debounce); a second one does.
	applyReflinkResult(reflinkProbeResult{verdict: reflinkUnsupported, errText: "x"})
	if sup, _ := reflinkHeartbeatFields(); sup == nil || !*sup {
		t.Fatal("one UNSUPPORTED flipped a latched SUPPORTED; must need 2 to transition")
	}
	applyReflinkResult(reflinkProbeResult{verdict: reflinkUnsupported, errText: "x"})
	if sup, _ := reflinkHeartbeatFields(); sup == nil || *sup {
		t.Fatal("two consecutive UNSUPPORTED did not transition to false")
	}
}

// TestReflinkStickyLastDefinitiveOnError proves an operational ERROR never
// overwrites the last definitive verdict, but does surface as reflinkProbeError.
func TestReflinkStickyLastDefinitiveOnError(t *testing.T) {
	resetReflinkState(t)
	applyReflinkResult(reflinkProbeResult{verdict: reflinkSupported})
	applyReflinkResult(reflinkProbeResult{verdict: reflinkSupported})
	// Latched SUPPORTED. Now an operational error.
	applyReflinkResult(reflinkProbeResult{verdict: reflinkErrorState, errText: "FICLONE operational error (input/output error)"})
	sup, perr := reflinkHeartbeatFields()
	if sup == nil || !*sup {
		t.Fatal("an operational ERROR clobbered the sticky SUPPORTED verdict")
	}
	if perr == "" {
		t.Fatal("operational ERROR must surface as reflinkProbeError")
	}
}

// TestReflinkExplicitFalseOnlyOnDefinitiveUnsupported locks the wire rule:
// reflinkSupported is OMITTED until a definitive verdict, an explicit false ONLY on
// definitive UNSUPPORTED — never on UNKNOWN or ERROR.
func TestReflinkExplicitFalseOnlyOnDefinitiveUnsupported(t *testing.T) {
	resetReflinkState(t)
	// UNKNOWN → omitted.
	if sup, _ := reflinkHeartbeatFields(); sup != nil {
		t.Fatal("UNKNOWN must OMIT reflinkSupported (nil), never a default-false")
	}
	// Only operational errors → still omitted (never a speculative false).
	applyReflinkResult(reflinkProbeResult{verdict: reflinkErrorState, errText: "e"})
	applyReflinkResult(reflinkProbeResult{verdict: reflinkErrorState, errText: "e"})
	if sup, _ := reflinkHeartbeatFields(); sup != nil {
		t.Fatal("repeated ERROR must never latch a false")
	}
	// Two definitive UNSUPPORTED → explicit false.
	applyReflinkResult(reflinkProbeResult{verdict: reflinkUnsupported, errText: "e"})
	applyReflinkResult(reflinkProbeResult{verdict: reflinkUnsupported, errText: "e"})
	if sup, _ := reflinkHeartbeatFields(); sup == nil || *sup {
		t.Fatal("two definitive UNSUPPORTED must set explicit reflinkSupported=false")
	}
}

// TestReflinkMountRaceResetsDebounce proves a data-root st_dev change resets the
// debounce streak (a swapped mount invalidates a streak measured on the old fs).
func TestReflinkMountRaceResetsDebounce(t *testing.T) {
	resetReflinkState(t)
	dev := uint64(1)
	reflinkDevFn = func() (uint64, bool) { return dev, true }

	applyReflinkResult(reflinkProbeResult{verdict: reflinkSupported}) // count=1 on dev 1
	dev = 2                                                           // mount swapped under us
	applyReflinkResult(reflinkProbeResult{verdict: reflinkSupported}) // reset → count=1 on dev 2
	if sup, _ := reflinkHeartbeatFields(); sup != nil {
		t.Fatal("debounce did not reset on st_dev change — a cross-mount streak latched")
	}
	applyReflinkResult(reflinkProbeResult{verdict: reflinkSupported}) // count=2 on dev 2
	if sup, _ := reflinkHeartbeatFields(); sup == nil || !*sup {
		t.Fatal("two consecutive SUPPORTED on the same device should latch after the reset")
	}
}

// TestReflinkSingleFlightNoPileupNoStall fires many concurrent kicks and asserts
// (a) probes never run concurrently (single-flight, no pileup) and (b) kicks return
// promptly (never stall the caller). Must pass -race.
func TestReflinkSingleFlightNoPileupNoStall(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("linux-only probe")
	}
	resetReflinkState(t)
	origRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = origRoot })

	var cur, maxSeen int32
	ficloneFn = func(dstFd, srcFd int) error {
		n := atomic.AddInt32(&cur, 1)
		for {
			m := atomic.LoadInt32(&maxSeen)
			if n <= m || atomic.CompareAndSwapInt32(&maxSeen, m, n) {
				break
			}
		}
		time.Sleep(15 * time.Millisecond) // widen the concurrency window
		copyFd(dstFd, srcFd)
		atomic.AddInt32(&cur, -1)
		return nil
	}

	const kicks = 50
	start := time.Now()
	var wg sync.WaitGroup
	for i := 0; i < kicks; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); kickReflinkProbe() }()
	}
	wg.Wait()
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("kicks stalled: %s for %d fire-and-forget kicks (must return immediately)", elapsed, kicks)
	}
	drainReflinkInFlight(t)
	if m := atomic.LoadInt32(&maxSeen); m > 1 {
		t.Fatalf("max concurrent probes = %d; single-flight must cap at 1 (no pileup)", m)
	}
}

// TestReflinkReportOnlyGuardSourceFence proves the report-only guarantee: the
// boot-critical readiness authority verifyRuntimeCapabilities must NOT consult the
// reflink verdict — so a forced UNSUPPORTED/ERROR can never fail readiness or mass-
// quarantine the fleet. (A live verifyRuntimeCapabilities needs root + real devices,
// so this invariant is fenced at the source, matching the other capability tests.)
func TestReflinkReportOnlyGuardSourceFence(t *testing.T) {
	b, err := os.ReadFile("capabilities.go")
	if err != nil {
		t.Fatalf("read capabilities.go: %v", err)
	}
	src := string(b)
	start := strings.Index(src, "func verifyRuntimeCapabilities() error {")
	if start < 0 {
		t.Fatal("verifyRuntimeCapabilities not found")
	}
	// Bound the scan to the function body (up to the next top-level func).
	rest := src[start+1:]
	end := strings.Index(rest, "\nfunc ")
	if end < 0 {
		end = len(rest)
	}
	body := rest[:end]
	// Ban the probe's IDENTIFIERS (not the word "reflink", which legitimately
	// appears in unrelated prose comments like "rootfs reflinks land here"). Their
	// absence proves the readiness authority never consults the probe verdict.
	for _, banned := range []string{
		"kickReflinkProbe", "probeReflinkOnce", "reflinkStartupProbe",
		"reflinkLatched", "reflinkHeartbeatFields", "reflinkPendingVerdict",
		"reflinkSupported", "reflinkUnsupported", "reflinkErrorState",
		"ficloneFn", "classifyFICLONEError", "applyReflinkResult",
	} {
		if strings.Contains(body, banned) {
			t.Fatalf("verifyRuntimeCapabilities references %q — the reflink probe MUST be report-only and never gate readiness", banned)
		}
	}
	// And the probe kick must be wired NON-GATING into the watcher (bare statement,
	// never `if err := kickReflinkProbe()` / a return on its result).
	if !strings.Contains(src, "kickReflinkProbe()") {
		t.Fatal("capabilityWatcher must kick the reflink probe (non-gating)")
	}
	if strings.Contains(src, "if err := kickReflinkProbe()") || strings.Contains(src, "return kickReflinkProbe") {
		t.Fatal("kickReflinkProbe must be non-gating — never used to fail/return")
	}
}

// TestReflinkSweeperImmunity proves a fresh `.pt-reflinkchk-*` dir survives the
// template sweep (it is not a template and must never be reaped), while the probe's
// own pre-sweep removes a stale one.
func TestReflinkSweeperImmunity(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("linux-only")
	}
	resetReflinkState(t)
	origRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = origRoot })

	// A fresh probe dir under templates/ must survive the template sweep.
	fresh := filepath.Join(dataRoot, "templates", reflinkchkPrefix+"fresh")
	if err := os.MkdirAll(fresh, 0700); err != nil {
		t.Fatal(err)
	}
	sweepUnusedTemplateRootfs()
	if _, err := os.Stat(fresh); err != nil {
		t.Fatalf("template sweep deleted a fresh reflink-probe dir: %v", err)
	}

	// The probe's pre-sweep removes a STALE one (and its own).
	ficloneFn = func(d, s int) error { copyFd(d, s); return nil }
	_ = probeReflinkOnce(dataRoot)
	// probeReflinkOnce pre-sweeps ALL `.pt-reflinkchk-*` including our "fresh" one
	// (single-flight guarantees no other real probe is mid-run), then cleans its own.
	if n := countReflinkchkDirs(t, dataRoot); n != 0 {
		t.Fatalf("%d probe dirs remain after probe pre-sweep+cleanup; want 0", n)
	}
}
