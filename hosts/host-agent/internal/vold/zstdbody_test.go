package vold

import "testing"

// A control plane that refused a zstd body once is not sent another until a
// mount policy that advertises zstdBody is applied.
func TestZstdRefusalIsStickyUntilAPolicyAdvertisesIt(t *testing.T) {
	cpRefusesZstd.Store(false)
	t.Cleanup(func() { cpRefusesZstd.Store(false) })
	on, off := Policy{ZstdBody: true}, Policy{}
	if !on.sendZstd() || off.sendZstd() {
		t.Fatal("the policy alone must decide before any refusal")
	}
	if !SetCPRefusesZstd() || SetCPRefusesZstd() {
		t.Fatal("only the first refusal reports that it set the flag")
	}
	if on.sendZstd() {
		t.Fatal("commits still compressed after the control plane refused it")
	}
	policyApplied(off)
	if on.sendZstd() {
		t.Fatal("a policy without zstdBody cleared the refusal")
	}
	policyApplied(on)
	if !on.sendZstd() {
		t.Fatal("a policy that advertises zstdBody did not clear the refusal")
	}
}
