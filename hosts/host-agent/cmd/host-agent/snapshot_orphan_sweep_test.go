package main

// The snapshot sweep must never reuse the JAILDIR reap verdict.
//
// PROD DATA LOSS 2026-08-11. This sweep deleted snapshots/<id> based on
// reapDisk, which deliberately does NOT keep an archived sandbox:
//
//   hosts.ts:  AND NOT (state = 'archived' AND archive_s3_key IS NOT NULL)
//
// justified there by "a later /start re-fetches from S3" — true of vms/<id>,
// which archive uploads, and VACUOUS for snapshots/<id>, which archive never
// uploads and which exists nowhere else. Archiving is the DEFAULT (7 idle days,
// escalated under disk pressure), so every explicit snapshot of an archived
// sandbox became eligible for os.RemoveAll. On prod .121 all three archived
// sandboxes carrying snapshot rows had their dirs already GONE while the rows
// survived, so the API still listed them as restorable.
//
// This file has no behavioural counterpart because the sweep's decision is one
// HTTP round-trip against the control plane; the CP half is covered by
// apps/api/src/reapSnapshots.int.test.ts, which asserts the keep-set itself.
// These guards exist so the wiring cannot silently regress to reapDisk.

import (
	"os"
	"strings"
	"testing"
)

func sweepSrc(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile("snapshot_orphan_sweep.go")
	if err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	for _, line := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue // the fix's own comment names what it replaced
		}
		out.WriteString(line)
		out.WriteByte('\n')
	}
	return out.String()
}

func TestSweepReapsOnTheSnapshotVerdictNotTheJaildirOne(t *testing.T) {
	src := sweepSrc(t)
	if strings.Contains(src, "range resp.ReapDisk") {
		t.Fatal("the sweep deletes snapshot dirs from reapDisk again — that verdict does not keep " +
			"archived sandboxes, and an archived sandbox's snapshots exist ONLY on this disk")
	}
	if !strings.Contains(src, "range resp.ReapSnapshots") {
		t.Fatal("the sweep no longer reaps from reapSnapshots")
	}
}

func TestSweepFailsClosedWhenTheCPDoesNotSendTheField(t *testing.T) {
	// An older CP omits reapSnapshots entirely. nil must mean "reap nothing",
	// NOT "reap everything offered". During a rollout the CP leads the hosts,
	// but the cost of assuming that held is a customer's only copy.
	src := sweepSrc(t)
	if !strings.Contains(src, "resp.ReapSnapshots == nil") {
		t.Fatal("no nil check on reapSnapshots — a CP that does not send it would be read as an empty " +
			"or absent keep-set instead of 'no answer'")
	}
	nilIdx := strings.Index(src, "resp.ReapSnapshots == nil")
	loopIdx := strings.Index(src, "range resp.ReapSnapshots")
	if nilIdx < 0 || loopIdx < 0 || nilIdx > loopIdx {
		t.Fatal("the nil check does not precede the delete loop")
	}
}

func TestSweepStillIntersectsWithItsOwnCandidates(t *testing.T) {
	// Pre-existing defence, kept: a malformed or hostile response must not be
	// able to name a directory this sweep never offered.
	src := sweepSrc(t)
	if !strings.Contains(src, "cand[") && !strings.Contains(src, "cand ") {
		t.Fatal("the candidate-set intersection is gone — the CP response could name any directory")
	}
}
