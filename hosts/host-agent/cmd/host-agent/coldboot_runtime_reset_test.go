package main

import (
	"testing"
	"time"
)

func withVMEntry(t *testing.T, id string, e *vmEntry) {
	t.Helper()
	vmsMu.Lock()
	vms[id] = e
	vmsMu.Unlock()
	t.Cleanup(func() {
		vmsMu.Lock()
		delete(vms, id)
		vmsMu.Unlock()
	})
}

func bptr(b bool) *bool { return &b }

func TestColdBootRuntimeOverride_NilInsideWindowBecomesFalse(t *testing.T) {
	id := "sbx_coldboot_window"
	withVMEntry(t, id, &vmEntry{runtimeResetUntil: time.Now().Add(1 * time.Minute)})

	got, reason := applyColdBootRuntimeOverride(id, nil, "")
	if got == nil || *got != false {
		t.Fatalf("UNKNOWN inside window should report false, got %v", got)
	}
	if reason != "cold_boot_runtime_reinit" {
		t.Fatalf("reason = %q, want cold_boot_runtime_reinit", reason)
	}
}

func TestColdBootRuntimeOverride_RealVerdictPassesThroughAndClears(t *testing.T) {
	id := "sbx_coldboot_real"
	withVMEntry(t, id, &vmEntry{runtimeResetUntil: time.Now().Add(1 * time.Minute)})

	// A real TRUE verdict is passed through untouched...
	got, _ := applyColdBootRuntimeOverride(id, bptr(true), "")
	if got == nil || *got != true {
		t.Fatalf("real true should pass through, got %v", got)
	}
	// ...and clears the window, so a subsequent UNKNOWN beat is NOT force-falsed.
	vmsMu.Lock()
	cleared := vms[id].runtimeResetUntil.IsZero()
	vmsMu.Unlock()
	if !cleared {
		t.Fatal("window not cleared after a real verdict")
	}
	if got, _ := applyColdBootRuntimeOverride(id, nil, ""); got != nil {
		t.Fatalf("after clear, UNKNOWN must stay UNKNOWN, got %v", got)
	}
}

func TestColdBootRuntimeOverride_NotArmedStaysUnknown(t *testing.T) {
	id := "sbx_coldboot_unarmed"
	withVMEntry(t, id, &vmEntry{}) // zero window = not armed

	if got, reason := applyColdBootRuntimeOverride(id, nil, ""); got != nil || reason != "" {
		t.Fatalf("unarmed UNKNOWN must stay UNKNOWN, got %v/%q", got, reason)
	}
}

func TestColdBootRuntimeOverride_ExpiredWindowStaysUnknown(t *testing.T) {
	id := "sbx_coldboot_expired"
	withVMEntry(t, id, &vmEntry{runtimeResetUntil: time.Now().Add(-1 * time.Second)})

	if got, _ := applyColdBootRuntimeOverride(id, nil, ""); got != nil {
		t.Fatalf("expired window must stay UNKNOWN, got %v", got)
	}
}

func TestArmColdBootRuntimeReset(t *testing.T) {
	id := "sbx_coldboot_arm"
	withVMEntry(t, id, &vmEntry{})
	armColdBootRuntimeReset(id)
	vmsMu.Lock()
	until := vms[id].runtimeResetUntil
	vmsMu.Unlock()
	if until.IsZero() || !until.After(time.Now()) {
		t.Fatalf("arm did not open a future window: %v", until)
	}
	// Untracked sandbox: arming must be a no-op, never panic.
	armColdBootRuntimeReset("sbx_coldboot_absent")
}

func TestColdBootRuntimeResetWindowEnv(t *testing.T) {
	t.Setenv("PT_COLDBOOT_RUNTIME_RESET_S", "")
	if coldBootRuntimeResetWindow() != 120*time.Second {
		t.Fatalf("default window = %v, want 120s", coldBootRuntimeResetWindow())
	}
	t.Setenv("PT_COLDBOOT_RUNTIME_RESET_S", "45")
	if coldBootRuntimeResetWindow() != 45*time.Second {
		t.Fatalf("env window = %v, want 45s", coldBootRuntimeResetWindow())
	}
	t.Setenv("PT_COLDBOOT_RUNTIME_RESET_S", "nonsense")
	if coldBootRuntimeResetWindow() != 120*time.Second {
		t.Fatalf("bad env should fall back to 120s, got %v", coldBootRuntimeResetWindow())
	}
	// 0 is honoured (operator disables the override) because it is a valid, in-
	// range value; the window just never opens.
	t.Setenv("PT_COLDBOOT_RUNTIME_RESET_S", "0")
	if coldBootRuntimeResetWindow() != 0 {
		t.Fatalf("0 should disable the window, got %v", coldBootRuntimeResetWindow())
	}
}
