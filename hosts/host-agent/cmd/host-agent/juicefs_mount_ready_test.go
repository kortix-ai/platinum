package main

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// stubMountReadyProbe scripts the health probe and restores the production one.
func stubMountReadyProbe(t *testing.T, healthyOnCall int) *int {
	t.Helper()
	prior := juicefsMountReadyProbe
	t.Cleanup(func() { juicefsMountReadyProbe = prior })
	calls := 0
	juicefsMountReadyProbe = func(juicefsConfig) bool {
		calls++
		return healthyOnCall > 0 && calls >= healthyOnCall
	}
	return &calls
}

// A mount that needs a moment to appear is the ordinary case, not a failure:
// `systemctl start` returns once the client is forked, well before the FUSE
// mount lands in /proc/mounts.
func TestJuiceFSAwaitMountReadyToleratesDelayedMount(t *testing.T) {
	calls := stubMountReadyProbe(t, 4)
	started := time.Now()
	if err := juicefsAwaitMountReady(juicefsConfig{}, 2*time.Second, 5*time.Millisecond); err != nil {
		t.Fatalf("a mount that became healthy on probe 4 must be accepted, got %v", err)
	}
	if *calls != 4 {
		t.Fatalf("expected exactly 4 probes, got %d", *calls)
	}
	if elapsed := time.Since(started); elapsed >= 2*time.Second {
		t.Fatalf("the wait returned at the deadline rather than on readiness (%s)", elapsed)
	}
}

// The wait is bounded, and a mount that never arrives still reports the real
// reason at the same post-effect boundary as before -- so the control plane
// keeps treating it as uncertain rather than terminalizing it.
func TestJuiceFSAwaitMountReadyBoundsANeverReadyMount(t *testing.T) {
	stubMountReadyProbe(t, 0)
	started := time.Now()
	err := juicefsAwaitMountReady(juicefsConfig{}, 100*time.Millisecond, 10*time.Millisecond)
	elapsed := time.Since(started)
	if err == nil {
		t.Fatal("a mount that never became healthy must not be reported as ready")
	}
	if !strings.Contains(err.Error(), "did not become healthy within") {
		t.Fatalf("the timeout must name itself, got %q", err.Error())
	}
	if elapsed < 100*time.Millisecond {
		t.Fatalf("the wait returned before its deadline (%s)", elapsed)
	}
	if elapsed > time.Second {
		t.Fatalf("the wait ran past its deadline (%s)", elapsed)
	}
	wrapped := juicefsPostEffectUncertain("bootstrap mount health", err)
	if !juicefsIsPostEffectUncertain(wrapped) {
		t.Fatal("the bounded timeout must stay inside the post-effect uncertain boundary")
	}
	if !errors.Is(errors.Unwrap(wrapped), err) {
		t.Fatal("the real cause must survive to the host journal")
	}
}

// A mount that is already healthy -- the adoption path onto a host whose
// client is up -- is accepted on the first probe without sleeping.
func TestJuiceFSAwaitMountReadyAcceptsAnAlreadyHealthyMount(t *testing.T) {
	calls := stubMountReadyProbe(t, 1)
	if err := juicefsAwaitMountReady(juicefsConfig{}, time.Second, time.Second); err != nil {
		t.Fatalf("an already-healthy mount must be accepted immediately, got %v", err)
	}
	if *calls != 1 {
		t.Fatalf("expected exactly 1 probe, got %d", *calls)
	}
}
