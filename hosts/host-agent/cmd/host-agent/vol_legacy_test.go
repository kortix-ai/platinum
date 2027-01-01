package main

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

func TestLegacyVolMode(t *testing.T) {
	for _, c := range []struct{ platform, mode, want string }{
		{"", "", "off"},
		{"1", "", "exec"},
		{"1", "off", "off"},
		{"", "swap", "swap"},
		{"1", "bogus", "off"},
	} {
		t.Setenv("PT_PLATFORM_AGENT", c.platform)
		t.Setenv("PT_LEGACY_VOLUMES", c.mode)
		if got := legacyVolMode(); got != c.want {
			t.Errorf("platform=%q mode=%q: got %q, want %q", c.platform, c.mode, got, c.want)
		}
	}
}

func TestWithExecCaps(t *testing.T) {
	in := []string{"upgrade", vold.GuestCap}
	out := withExecCaps(in)
	for _, c := range []string{vold.GuestCap, vold.GuestSyncCap, volExecCap, "upgrade"} {
		if !slices.Contains(out, c) {
			t.Errorf("missing %s in %v", c, out)
		}
	}
	if len(out) != 4 {
		t.Errorf("duplicates: %v", out)
	}
	if len(in) != 2 {
		t.Errorf("input changed: %v", in)
	}
}

// An exec freeze the host never saw thawed (its reply lost) must not block
// agent upgrades of that guest forever: the guest's watchdog has thawed it
// long before the count is forgotten.
func TestLegacyFrozenCountExpires(t *testing.T) {
	const sid = "sbx_frozen_test"
	defer forgetLegacyState(sid)
	legacyFrozenAdd(sid, 1)
	if n := legacyFrozenCount(sid); n != 1 {
		t.Fatalf("count %d, want 1", n)
	}
	legacyFrozenMu.Lock()
	f := legacyFrozen[sid]
	f.last = time.Now().Add(-(vold.PauseFreezeHold + 75*time.Second))
	legacyFrozen[sid] = f
	legacyFrozenMu.Unlock()
	if n := legacyFrozenCount(sid); n != 0 {
		t.Fatalf("stale count %d, want 0", n)
	}
	legacyFrozenAdd(sid, 1)
	legacyFrozenAdd(sid, -1)
	if n := legacyFrozenCount(sid); n != 0 {
		t.Fatalf("thawed count %d, want 0", n)
	}
}

// A mount asked of a busy guest whose upgrade is left for later mounts
// through exec when it can, and is refused as retryable only without it.
func TestEnsureGuestAgentBusy(t *testing.T) {
	probe, move := ensureGuestProbe, ensureGuestMove
	defer func() { ensureGuestProbe, ensureGuestMove = probe, move }()
	ensureGuestProbe = func(context.Context, string) (bool, []string, error) { return false, []string{"upgrade"}, nil }
	var gotOnlyIfIdle bool
	ensureGuestMove = func(_ context.Context, _ string, _ time.Duration, onlyIfIdle, _ bool) (bool, []string, error) {
		gotOnlyIfIdle = onlyIfIdle
		return false, []string{"upgrade"}, errGuestBusy
	}
	t.Setenv("PT_PLATFORM_AGENT", "1")

	t.Setenv("PT_LEGACY_VOLUMES", "exec")
	ok, caps, err := ensureGuestAgent(context.Background(), "sbx", time.Second, false, true, true)
	if err != nil || !ok || !slices.Contains(caps, volExecCap) {
		t.Fatalf("exec on: ok=%v caps=%v err=%v; want served through exec", ok, caps, err)
	}
	if !gotOnlyIfIdle {
		t.Fatal("exec on: the upgrade may cut open requests")
	}

	t.Setenv("PT_LEGACY_VOLUMES", "off")
	ok, _, err = ensureGuestAgent(context.Background(), "sbx", time.Second, false, true, true)
	if ok || !errors.Is(err, errGuestBusy) {
		t.Fatalf("exec off: ok=%v err=%v; want errGuestBusy", ok, err)
	}

	// The boot path (refuseIfBusy false) never fails on a busy guest.
	ok, _, err = ensureGuestAgent(context.Background(), "sbx", time.Second, false, false, true)
	if ok || err != nil {
		t.Fatalf("boot, exec off: ok=%v err=%v; want unsupported, no error", ok, err)
	}
}
