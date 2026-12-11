package main

import (
	"strings"
	"testing"
)

// Off by default: no flag, an empty one or any value but "1" leaves the
// command line exactly as it was.
func TestGuestSRSOMicrocodeOffByDefault(t *testing.T) {
	t.Setenv("PT_GUEST_CMDLINE_EXTRA", "")
	for _, v := range []string{"", "0", "true", "yes", "microcode", " 2 "} {
		t.Setenv(envGuestSRSOMicrocode, v)
		line := guestKernelCmdline("pt_ip=10.42.0.9 pt_gw=10.42.0.1 pt_mask=16", vmRateLimitsFromEnv())
		if strings.Contains(line, "spec_rstack_overflow") {
			t.Fatalf("%s=%q must leave the guest's SRSO mitigation to its kernel: %q", envGuestSRSOMicrocode, v, line)
		}
	}
}

// With the flag the cold boot's command line asks the guest kernel for the
// microcode-only SRSO mitigation, once, before init= (a kernel parameter, not
// an argument for pt-init), and an operator's PT_GUEST_CMDLINE_EXTRA still
// comes after it, so the operator's own spec_rstack_overflow= wins.
func TestGuestSRSOMicrocodeOnAddsTheKernelParameter(t *testing.T) {
	t.Setenv("PT_GUEST_CMDLINE_EXTRA", "")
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
