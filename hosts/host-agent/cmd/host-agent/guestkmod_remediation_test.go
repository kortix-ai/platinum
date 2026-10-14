package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The self-test's remediation must be one that heals. It used to promise that
// get-vmlinux.sh "re-stages from archive"; the script then kept the stale vmlinux
// and the host sat in 'verifying' forever (rig 2026-10-14, 7.0.0-15 vs 7.0.0-29).
func TestGuestKmodRemediationNamesTheReplacement(t *testing.T) {
	msg := guestKmodUnavailableErr("7.0.0-15-generic", "7.0.0-29-generic").Error()
	for _, want := range []string{
		"staged guest kernel 7.0.0-15-generic",
		"get-vmlinux.sh /var/platinum/data/templates/_kernel/vmlinux",
		"replaces it with this host's own kernel (7.0.0-29-generic)",
		"vmlinux.stale-7.0.0-15-generic-",
		"systemctl restart platinum-host-agent",
		"modules-7.0.0-15-generic.tar.zst",
	} {
		if !strings.Contains(msg, want) {
			t.Errorf("remediation lacks %q:\n%s", want, msg)
		}
	}
	if strings.Contains(msg, "re-stages from archive") {
		t.Errorf("remediation still promises an archive re-stage get-vmlinux.sh does not do:\n%s", msg)
	}
}

// When the host already runs the stale kernel, "replace it with the host's own
// kernel" would be the same kernel again — the text must point at a pin instead.
func TestGuestKmodRemediationWhenHostRunsTheStaleKernel(t *testing.T) {
	msg := guestKmodUnavailableErr("7.0.0-15-generic", "7.0.0-15-generic").Error()
	if !strings.Contains(msg, "PT_GUEST_KVER=<kver>") {
		t.Errorf("same-kernel remediation does not name the pin:\n%s", msg)
	}
	if strings.Contains(msg, "this host's own kernel (7.0.0-15-generic)") {
		t.Errorf("remediation offers the stale kernel as its own replacement:\n%s", msg)
	}
}

// ensureGuestModules returns that error when nothing can source the set.
func TestEnsureGuestModulesReportsTheRemediation(t *testing.T) {
	base := filepath.Join(t.TempDir(), "modules")
	if err := os.MkdirAll(base, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", t.TempDir()) // no apt-get, no apt-mark, no tar: nothing can heal
	_, err := ensureGuestModules("0.0.0-pt-test-nonexistent", base)
	if err == nil || !strings.Contains(err.Error(), "get-vmlinux.sh") || !strings.Contains(err.Error(), "vmlinux.stale-0.0.0-pt-test-nonexistent-") {
		t.Fatalf("err = %v, want the get-vmlinux.sh replacement remediation", err)
	}
}
