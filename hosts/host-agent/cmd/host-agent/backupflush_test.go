package main

// A consistency point whose failure is invisible is not a consistency point.
//
// The backup calls prep_snapshot inside the guest to flush dirty pages, then
// reflink-clones the rootfs. The comment above it calls this THE CONSISTENCY
// POINT — it is the single thing that makes a no-pause backup crash-consistent
// rather than arbitrary. It was written `_ = guestSendRaw(...)`.
//
// PROD 2026-08-15. A restored rootfs booted with ext4 metadata corruption: 173
// errors, first in ext4_lookup on inode 393672, a directory entry left with
// link count 0, and rename(2) returning EUCLEAN in the tenant's runtime. The
// incident report's own "what is not proven" section reads:
//
//	"The investigation does not prove that the guest prep_snapshot call
//	 succeeded. The backup handler intentionally ignores that call's error."
//
// It could not be proven because the code made it unprovable. A 5s deadline
// against a busy guest fails silently, the backup proceeds, and the image
// degrades from crash-consistent to arbitrary with nothing in any log or column
// to say so. Every backup looks identical either way.
//
// THE CLASS, and it is the fourth this week: a mechanism whose failure mode is
// indistinguishable from its success. #667's e2fsck sat behind `if diskGb > 0`
// so it could never run on restores; #668's orphan-sweep probe retracted a
// capability by omitting a field; #673's sweep died on a limit its own
// stand-down was set above. In all of them the logs looked healthy.
//
// TestGuestIsFlushedBeforeTheClone already pins the ORDER of this call. Order
// was never the risk. This file pins that a FAILURE is recorded — in the log
// for a human, and in the result for a query.
//
// Deliberately NOT fatal. A backup taken without a flush is worth far more than
// no backup; the fleet loses a host to a hard reset every 7-10 days. The point
// is to know which images those are, which is exactly the question the incident
// asked and could not answer.
//
// Run this file on its own (CI: go test -run).

import (
	"os"
	"strings"
	"testing"
)

func backupFlushSrc(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	var code strings.Builder
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		code.WriteString(line)
		code.WriteByte('\n')
	}
	src := code.String()
	i := strings.Index(src, `"op": "prep_snapshot"`)
	if i < 0 {
		t.Fatal("the guest flush is gone from main.go — the backup is no longer crash-consistent")
	}
	// Bound the window to the backup case so a prep_snapshot elsewhere (the
	// snapshot path has its own) cannot satisfy these assertions by accident.
	start := strings.LastIndex(src[:i], `case "sandbox.backup"`)
	if start < 0 {
		t.Fatal("could not find the sandbox.backup case around the guest flush")
	}
	end := strings.Index(src[i:], `case "sandbox.restore_from_backup"`)
	if end < 0 {
		t.Fatal("could not bound the sandbox.backup case")
	}
	return src[start : i+end]
}

func TestTheGuestFlushErrorIsNotDISCARDED(t *testing.T) {
	// The exact line from the incident. `_ =` is what made the failure
	// unprovable, so the guard is written against that spelling.
	src := backupFlushSrc(t)
	if strings.Contains(src, `_ = guestSendRaw(p.SandboxID, map[string]any{"op": "prep_snapshot"}`) {
		t.Fatal("the guest flush error is discarded again — a failed flush produces an image that is NOT " +
			"crash-consistent, and nothing anywhere records it. This is the 2026-08-15 unprovable-cause bug.")
	}
	if !strings.Contains(src, `if perr := guestSendRaw(p.SandboxID, map[string]any{"op": "prep_snapshot"}`) {
		t.Fatal("the guest flush result is no longer inspected")
	}
}

func TestAFailedFlushIsLoggedForAHuman(t *testing.T) {
	// The operator-facing half. Without a log line the only trace is a boolean
	// in a JSON column nobody thinks to query until after an incident.
	src := backupFlushSrc(t)
	if !strings.Contains(src, "prep_snapshot FAILED") {
		t.Fatal("a failed guest flush no longer logs — the degradation is invisible in the journal")
	}
	if !strings.Contains(src, "NOT crash-consistent") {
		t.Fatal("the log line no longer says what the failure MEANS; 'prep_snapshot failed' alone does not " +
			"tell an operator the image is unsafe to trust")
	}
}

func TestAFailedFlushIsQueryableFromTheControlPlane(t *testing.T) {
	// The machine-facing half, and the one the incident actually needed: given a
	// suspect restored image, WAS its backup taken without a consistency point?
	// That question is only answerable if the flag rides the result into
	// host_commands.
	src := backupFlushSrc(t)
	if !strings.Contains(src, `"noFlush": noFlush`) {
		t.Fatal("the backup result no longer carries noFlush — the control plane cannot identify which " +
			"images were taken without a consistency point, which is the query the 2026-08-15 incident needed")
	}
}

func TestTheFlagIsALWAYSPresentNeverOmittedOnSuccess(t *testing.T) {
	// A field that appears only on failure cannot be queried for absence, and
	// "no row said false" reads as "every backup was clean" — the same
	// absence-means-something trap as #668's casTrashV.
	src := backupFlushSrc(t)
	i := strings.Index(src, `"noFlush": noFlush`)
	if i < 0 {
		t.Fatal("noFlush missing from the result")
	}
	// It must be a plain map entry, not wrapped in a conditional append.
	lo := i - 400
	if lo < 0 {
		lo = 0
	}
	window := src[lo:i]
	if strings.Contains(window, "if noFlush {") {
		t.Fatal("noFlush is only set when true — an operator cannot distinguish 'flush was fine' from " +
			"'this agent predates the field'")
	}
}

func TestAFailedFlushDoesNotFAILTheBackup(t *testing.T) {
	// Deliberate: a backup without a flush still beats no backup, and the fleet
	// loses a host every 7-10 days. If someone later makes this fatal, hourly
	// backups start failing whenever a guest is briefly busy — trading a real
	// recovery point for a theoretical one.
	src := backupFlushSrc(t)
	i := strings.Index(src, "if perr := guestSendRaw")
	if i < 0 {
		t.Fatal("the guest-flush guard is gone")
	}
	// Bound to the if-block BODY, not a fixed byte window. A crude window runs
	// past the closing brace into the reflink error handling below, whose own
	// legitimate `errMsg =` reads as an abort that isn't there — the test would
	// fail on correct code, which is its own bug.
	rest := src[i:]
	end := strings.Index(rest, "\n\t\t}\n")
	if end < 0 {
		t.Fatal("could not find the end of the guest-flush guard block")
	}
	block := rest[:end]
	for _, fatal := range []string{"errMsg =", "break", "return"} {
		if strings.Contains(block, fatal) {
			t.Fatalf("a failed guest flush now aborts the backup (%q follows the log) — that trades a real "+
				"recovery point for a theoretical one", fatal)
		}
	}
}
