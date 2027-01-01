package main

import (
	"testing"
	"time"
)

// Prod node-4, 2026-09-23: a restore still logging steps at 9.7 s was killed at
// 14.5 s. A restore that keeps making progress must be waited for; a silent one
// still fails at the old 10 s, and nothing waits past the cap.
func TestCHAPIReadyWaitsForAProgressingRestore(t *testing.T) {
	for _, tc := range []struct {
		name                   string
		elapsed, sinceProgress time.Duration
		giveUp                 bool
	}{
		{"slow restore still logging", 14500 * time.Millisecond, 1500 * time.Millisecond, false},
		{"stuck restore", 10 * time.Second, 10 * time.Second, true},
		{"logging but past the cap", chAPIReadyMax, time.Second, true},
	} {
		if got := chAPIReadyGiveUp(tc.elapsed, tc.sinceProgress) != ""; got != tc.giveUp {
			t.Errorf("%s: giveUp=%t, want %t", tc.name, got, tc.giveUp)
		}
	}
}
