package main

import (
	"os"
	"strings"
	"testing"
)

// The forward base chain is the attachment point for every tenant egress
// policy. Guard/L2 self-healing must never leave it installer-owned only.
func TestGuardRepairOwnsForwardBaseChain(t *testing.T) {
	b, err := os.ReadFile("egress.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	guard := src[strings.Index(src, "func ensureEgressGuard() error"):]
	guard = guard[:strings.Index(guard, "func equalStrings")]
	if !strings.Contains(guard, "ensureEgressForwardChain()") {
		t.Fatal("ensureEgressGuard must repair the forward base chain")
	}
	if !strings.Contains(guard, `"add", "chain", "inet", "platinum_filter", "forward"`) {
		t.Fatal("forward repair must recreate inet platinum_filter forward")
	}
}
