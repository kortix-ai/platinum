package main

import "testing"

func TestSafePathComponent(t *testing.T) {
	for _, value := range []string{"sbx_01ABC", "snap_123", "boottest-123"} {
		if !safePathComponent(value) {
			t.Fatalf("expected %q to be accepted", value)
		}
	}
	for _, value := range []string{"", ".", "..", "../escape", "a/b", `a\b`, "a b", "a\x00b"} {
		if safePathComponent(value) {
			t.Fatalf("expected %q to be rejected", value)
		}
	}
}
