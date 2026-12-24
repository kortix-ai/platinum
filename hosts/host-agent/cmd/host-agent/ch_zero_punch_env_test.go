package main

import (
	"slices"
	"testing"
)

// Cloud Hypervisor gets PT_CH_ZERO_PUNCH (patches/0015) when the host sets it, and still none of the
// agent's credentials.
func TestCHChildEnvCarriesZeroPunchAndNoSecrets(t *testing.T) {
	t.Setenv("PT_CH_ZERO_PUNCH", "1")
	t.Setenv("PT_CP_TOKEN", "do-not-pass")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "do-not-pass")
	env := sandboxChildProcessEnv()
	if !slices.Contains(env, "PT_CH_ZERO_PUNCH=1") {
		t.Fatalf("PT_CH_ZERO_PUNCH=1 missing from %q", env)
	}
	for _, e := range env {
		if e == "PT_CP_TOKEN=do-not-pass" || e == "AWS_SECRET_ACCESS_KEY=do-not-pass" {
			t.Fatalf("a credential reached CH: %q", e)
		}
	}
}

// Unset on the host, CH gets no PT_CH_ZERO_PUNCH at all: the patched binary then writes zeroes as before.
func TestCHChildEnvOmitsZeroPunchWhenUnset(t *testing.T) {
	t.Setenv("PT_CH_ZERO_PUNCH", "")
	for _, e := range sandboxChildProcessEnv() {
		if e == "PT_CH_ZERO_PUNCH=1" {
			t.Fatalf("PT_CH_ZERO_PUNCH=1 passed although the host does not set it")
		}
	}
}
