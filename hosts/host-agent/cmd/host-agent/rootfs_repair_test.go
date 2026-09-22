package main

import (
	"errors"
	"os"
	"strings"
	"testing"
)

func TestRootfsDamageMarkerRoundTrip(t *testing.T) {
	jail := t.TempDir()
	if _, pending := rootfsRepairPending(jail); pending {
		t.Fatal("a fresh jail owes no repair")
	}
	noteRootfsDamage(jail, "e2fsck corrected structural damage: Entry 'models.json' in /home/kortix/.cache/opencode (6575) has deleted/unused inode 91444.  Clear? yes")
	findings, pending := rootfsRepairPending(jail)
	if !pending || !strings.Contains(findings, "deleted/unused inode 91444") {
		t.Fatalf("marker not readable: pending=%v findings=%q", pending, findings)
	}
	// Bounded on disk and bounded in the log line.
	noteRootfsDamage(jail, strings.Repeat("x", 10_000))
	b, _ := os.ReadFile(rootfsRepairMarkerPath(jail))
	if len(b) != rootfsRepairFindingsMax {
		t.Fatalf("marker holds %d bytes, want %d", len(b), rootfsRepairFindingsMax)
	}
	if f, _ := rootfsRepairPending(jail); len(f) > 245 {
		t.Fatalf("log-line findings not bounded: %d", len(f))
	}
}

func TestColdBootRepairVerdicts(t *testing.T) {
	// e2fsck could not: exit >= 4. The marker stays so the failure is not
	// laundered into "repaired" by the next stop/start.
	keep, line := coldBootRepairVerdict(fsckOutcome{}, errors.New("e2fsck exit=8 (uncorrected corruption / operational error) on /x"))
	if !keep || !strings.Contains(line, "could not repair") {
		t.Fatalf("failure verdict: keep=%v line=%q", keep, line)
	}
	// Clean: the cold boot's journal replay already resolved it.
	keep, line = coldBootRepairVerdict(fsckOutcome{Repaired: false}, nil)
	if keep || !strings.Contains(line, "clean") {
		t.Fatalf("clean verdict: keep=%v line=%q", keep, line)
	}
	// Repaired, and the findings are named in the line.
	keep, line = coldBootRepairVerdict(fsckOutcome{Repaired: true, Structural: []string{"Unconnected directory inode 1835259"}}, nil)
	if keep || !strings.Contains(line, "REPAIRED") || !strings.Contains(line, "1835259") {
		t.Fatalf("repaired verdict: keep=%v line=%q", keep, line)
	}
	keep, _ = coldBootRepairVerdict(fsckOutcome{Repaired: true, Output: "Free blocks count wrong"}, nil)
	if keep {
		t.Fatal("bookkeeping-only corrections clear the marker")
	}
}
