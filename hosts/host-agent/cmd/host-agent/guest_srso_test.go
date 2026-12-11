package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// hostSRSO points the host's SRSO state at a file holding state ("" = no file).
func hostSRSO(t *testing.T, state string) {
	t.Helper()
	p := filepath.Join(t.TempDir(), "spec_rstack_overflow")
	if state != "" {
		if err := os.WriteFile(p, []byte(state+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	old := hostSRSOStatePath
	hostSRSOStatePath = p
	t.Cleanup(func() { hostSRSOStatePath = old })
}

// Off by default: no flag, an empty one or any value but "1" leaves the
// command line exactly as it was, on an affected host too.
func TestGuestSRSOMicrocodeOffByDefault(t *testing.T) {
	t.Setenv("PT_GUEST_CMDLINE_EXTRA", "")
	hostSRSO(t, "Mitigation: Safe RET")
	for _, v := range []string{"", "0", "true", "yes", "microcode", " 2 "} {
		t.Setenv(envGuestSRSOMicrocode, v)
		line := guestKernelCmdline("pt_ip=10.42.0.9 pt_gw=10.42.0.1 pt_mask=16", vmRateLimitsFromEnv())
		if strings.Contains(line, "spec_rstack_overflow") {
			t.Fatalf("%s=%q must leave the guest's SRSO mitigation to its kernel: %q", envGuestSRSOMicrocode, v, line)
		}
	}
}

// With the flag, on a host that is affected and has the IBPB-extending
// microcode, the cold boot's command line asks the guest kernel for the
// microcode-only SRSO mitigation, once, before init= (a kernel parameter, not
// an argument for pt-init), and an operator's PT_GUEST_CMDLINE_EXTRA still
// comes after it, so the operator's own spec_rstack_overflow= wins.
func TestGuestSRSOMicrocodeOnAddsTheKernelParameter(t *testing.T) {
	t.Setenv("PT_GUEST_CMDLINE_EXTRA", "")
	hostSRSO(t, "Mitigation: Safe RET")
	for _, v := range []string{"1", " 1 "} {
		t.Setenv(envGuestSRSOMicrocode, v)
		line := guestKernelCmdline("pt_ip=10.42.0.9 pt_gw=10.42.0.1 pt_mask=16", vmRateLimitsFromEnv())
		at := strings.Index(line, " spec_rstack_overflow=microcode ")
		if at < 0 || strings.Count(line, "spec_rstack_overflow=") != 1 || at > strings.Index(line, " init=") {
			t.Fatalf("%s=%q: want spec_rstack_overflow=microcode once, before init=: %q", envGuestSRSOMicrocode, v, line)
		}
		if strings.Contains(line, "  ") {
			t.Fatalf("double space in cmdline: %q", line)
		}
	}
	t.Setenv("PT_GUEST_CMDLINE_EXTRA", "spec_rstack_overflow=safe-ret")
	line := guestKernelCmdline("pt_ip=10.42.0.9", vmRateLimitsFromEnv())
	if strings.LastIndex(line, "spec_rstack_overflow=safe-ret") < strings.Index(line, "spec_rstack_overflow=microcode") {
		t.Fatalf("an operator's PT_GUEST_CMDLINE_EXTRA must come after the flag's token: %q", line)
	}
}

// The flag never leaves a guest with no SRSO defence: a host without the
// microcode ("Vulnerable: Safe RET, no microcode"), one with its own
// mitigation off, one that is not affected, or one whose state cannot be read
// gets no token.
func TestGuestSRSOMicrocodeNeedsAMitigatedHost(t *testing.T) {
	t.Setenv("PT_GUEST_CMDLINE_EXTRA", "")
	t.Setenv(envGuestSRSOMicrocode, "1")
	for _, state := range []string{"Vulnerable: Safe RET, no microcode", "Vulnerable: No microcode", "Vulnerable", "Not affected", ""} {
		hostSRSO(t, state)
		if line := guestKernelCmdline("pt_ip=10.42.0.9", vmRateLimitsFromEnv()); strings.Contains(line, "spec_rstack_overflow") {
			t.Fatalf("host SRSO state %q: the token must not be added: %q", state, line)
		}
	}
	hostSRSO(t, "Mitigation: IBPB on VMEXIT only")
	if line := guestKernelCmdline("pt_ip=10.42.0.9", vmRateLimitsFromEnv()); !strings.Contains(line, " spec_rstack_overflow=microcode ") {
		t.Fatalf("a mitigated host with the microcode must add the token: %q", line)
	}
}
