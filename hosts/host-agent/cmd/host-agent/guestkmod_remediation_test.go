package main

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// unpinnedRun matches a get-vmlinux.sh invocation offered WITHOUT a
// PT_GUEST_KVER pin. Unpinned, the script stages the host's own kernel, which
// splits the host off from the fleet guest kernel.
var unpinnedRun = regexp.MustCompile("`sudo bash [^`]*get-vmlinux\\.sh")

// The self-test's remediation must be one that heals. It used to promise that
// get-vmlinux.sh "re-stages from archive"; the script then kept the stale vmlinux
// and the host sat in 'verifying' forever (rig 2026-10-14, 7.0.0-15 vs 7.0.0-29).
func TestGuestKmodRemediationNamesTheReplacement(t *testing.T) {
	msg := guestKmodUnavailableErr("7.0.0-15-generic", "7.0.0-29-generic", "6.8.0-88-generic").Error()
	for _, want := range []string{
		"staged guest kernel 7.0.0-15-generic",
		"`sudo PT_GUEST_KVER=6.8.0-88-generic bash /opt/platinum/infra/scripts/get-vmlinux.sh /var/platinum/data/templates/_kernel/vmlinux`",
		"replaces it with the fleet guest kernel 6.8.0-88-generic",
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
	if unpinnedRun.MatchString(msg) {
		t.Errorf("remediation offers an unpinned get-vmlinux.sh run:\n%s", msg)
	}
}

// Review of #1557: the remediation told operators to run get-vmlinux.sh with no
// pin, which replaces the FLEET kernel with the host's own. With the fleet
// kernel unknown it must still demand a pin, never offer the host's kernel.
func TestGuestKmodRemediationAlwaysPins(t *testing.T) {
	for _, c := range []struct{ guest, host, fleet string }{
		{"7.0.0-15-generic", "7.0.0-29-generic", ""},
		{"7.0.0-15-generic", "7.0.0-15-generic", ""},
		{"7.0.0-15-generic", "7.0.0-29-generic", "6.8.0-88-generic"},
		{"6.8.0-88-generic", "7.0.0-29-generic", "6.8.0-88-generic"},
	} {
		msg := guestKmodUnavailableErr(c.guest, c.host, c.fleet).Error()
		if !strings.Contains(msg, "`sudo PT_GUEST_KVER=") {
			t.Errorf("%+v: remediation does not pin PT_GUEST_KVER:\n%s", c, msg)
		}
		if unpinnedRun.MatchString(msg) {
			t.Errorf("%+v: remediation offers an unpinned get-vmlinux.sh run:\n%s", c, msg)
		}
		if strings.Contains(msg, "replaces it with this host's own kernel") {
			t.Errorf("%+v: remediation offers the host's own kernel as the replacement:\n%s", c, msg)
		}
	}
	msg := guestKmodUnavailableErr("7.0.0-15-generic", "7.0.0-29-generic", "").Error()
	if !strings.Contains(msg, "PT_GUEST_KVER=<fleet guest kernel") {
		t.Errorf("unknown fleet kernel: remediation does not ask for it:\n%s", msg)
	}
}

// When the staged kernel IS the fleet kernel, replacing it is the wrong fix:
// ship its modules and re-run pinned to the same kernel.
func TestGuestKmodRemediationKeepsTheFleetKernel(t *testing.T) {
	msg := guestKmodUnavailableErr("6.8.0-88-generic", "7.0.0-29-generic", "6.8.0-88-generic").Error()
	for _, want := range []string{
		"6.8.0-88-generic is the fleet guest kernel",
		"modules-6.8.0-88-generic.tar.zst",
		"`sudo PT_GUEST_KVER=6.8.0-88-generic bash /opt/platinum/infra/scripts/get-vmlinux.sh",
	} {
		if !strings.Contains(msg, want) {
			t.Errorf("remediation lacks %q:\n%s", want, msg)
		}
	}
	if strings.Contains(msg, "vmlinux.stale-") {
		t.Errorf("remediation proposes replacing the fleet kernel:\n%s", msg)
	}
}

// ensureGuestModules returns that error when nothing can source the set, with
// the fleet kernel from PT_GUEST_KVER (host.env) in the command.
func TestEnsureGuestModulesReportsTheRemediation(t *testing.T) {
	base := filepath.Join(t.TempDir(), "modules")
	if err := os.MkdirAll(base, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", t.TempDir()) // no apt-get, no apt-mark, no tar: nothing can heal
	t.Setenv("PT_GUEST_KVER", "6.8.0-88-generic")
	_, err := ensureGuestModules("0.0.0-pt-test-nonexistent", base)
	if err == nil || !strings.Contains(err.Error(), "`sudo PT_GUEST_KVER=6.8.0-88-generic bash /opt/platinum/infra/scripts/get-vmlinux.sh") ||
		!strings.Contains(err.Error(), "vmlinux.stale-0.0.0-pt-test-nonexistent-") {
		t.Fatalf("err = %v, want the pinned get-vmlinux.sh replacement remediation", err)
	}
}

// The missing-kernel self-test remediation is pinned too.
func TestMissingKernelRemediationIsPinned(t *testing.T) {
	src, err := os.ReadFile("capabilities.go")
	if err != nil {
		t.Fatal(err)
	}
	if unpinnedRun.Match(src) || strings.Contains(string(src), "run `bash /opt/platinum/infra/scripts/get-vmlinux.sh") {
		t.Errorf("capabilities.go still offers an unpinned get-vmlinux.sh run")
	}
	if !strings.Contains(string(src), "`sudo PT_GUEST_KVER=%s bash /opt/platinum/infra/scripts/get-vmlinux.sh %s`") {
		t.Errorf("capabilities.go missing-kernel remediation does not pin PT_GUEST_KVER")
	}
}
