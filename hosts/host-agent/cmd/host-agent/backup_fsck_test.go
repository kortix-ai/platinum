package main

import (
	"strings"
	"testing"
)

func TestBackupFsckRejectsStructuralRepairBeforePackaging(t *testing.T) {
	calls := 0
	first, err := repairBackupRootfsWith("backup.ext4", func(string) (fsckOutcome, error) {
		calls++
		return fsckOutcome{Repaired: true, Structural: []string{"Unattached inode 393742"}}, nil
	})
	if err == nil {
		t.Fatalf("structurally repaired image was accepted for upload: %v", err)
	}
	if calls != 1 {
		t.Fatalf("structural image made %d fsck passes; it must be rejected before a second repair/upload", calls)
	}
	if len(first.Structural) != 1 {
		t.Fatalf("structural finding was lost: %#v", first.Structural)
	}
}

func TestBackupFsckRequiresCleanSecondPassForBenignRepair(t *testing.T) {
	calls := 0
	first, err := repairBackupRootfsWith("backup.ext4", func(string) (fsckOutcome, error) {
		calls++
		if calls == 1 {
			return fsckOutcome{Repaired: true}, nil
		}
		return fsckOutcome{}, nil
	})
	if err != nil {
		t.Fatalf("benign repair with clean proof was rejected: %v", err)
	}
	if !first.Repaired || calls != 2 {
		t.Fatalf("wanted repair plus clean second pass; repaired=%v calls=%d", first.Repaired, calls)
	}
}

func TestBackupFsckRefusesASecondRepair(t *testing.T) {
	calls := 0
	_, err := repairBackupRootfsWith("backup.ext4", func(string) (fsckOutcome, error) {
		calls++
		return fsckOutcome{Repaired: true, Output: "still modified"}, nil
	})
	if err == nil {
		t.Fatalf("second repair was accepted: %v", err)
	}
	if calls != 2 {
		t.Fatalf("wanted exactly two passes, got %d", calls)
	}
}

// The verbatim line from the incident, echoed answer and double space included.
const prodExtentOptimizeLine = "Inode 1247352 extent tree (at level 1) could be shorter.  Optimize? yes"

// Belt to the flag's braces: even if the flag is ever dropped in a refactor, or
// a tool build stops honouring it, an extent-tree OPTIMIZATION must not be read
// as structural damage. It carries no damage signal — e2fsck offers it only on a
// tree it has already found valid — and it can never self-heal, because the
// optimization is applied to a throwaway reflink clone and discarded with it.
func TestExtentTreeOptimizationIsNotStructuralDamage(t *testing.T) {
	for _, line := range []string{
		prodExtentOptimizeLine,
		// The same class as older e2fsprogs word it.
		"Inode 1247352 extent tree (at level 1) could be narrower.  Optimize? yes",
		"Inode 9 extent tree (at level 2) could be shorter.  Optimize? yes",
	} {
		if got := structuralFsckFindings(line); len(got) != 0 {
			t.Fatalf("an extent-tree optimization was classified structural (%#v) — the backup gate refuses a "+
				"healthy image for ever, because the correction lands on a throwaway clone and can never stick", got)
		}
	}
}

// A whole e2fsck run in the incident's shape: the optimization alongside the
// live-capture counter fixups, and nothing else. It must come back completely
// clean, or repairBackupRootfsWith refuses the upload exactly as it did in prod.
func TestExtentOptimizationRunIsAdmittedWholesale(t *testing.T) {
	run := "e2fsck 1.47.0 (5-Feb-2023)\n" +
		"Pass 1: Checking inodes, blocks, and sizes\n" +
		prodExtentOptimizeLine + "\n" +
		"Pass 5: Checking group summary information\n" +
		"Free blocks count wrong (124687, counted=123392).\nFix? yes\n\n" +
		"backup.ext4: ***** FILE SYSTEM WAS MODIFIED *****\n" +
		"backup.ext4: 34/32768 files (5.9% non-contiguous), 7680/131072 blocks\n"
	if got := structuralFsckFindings(run); len(got) != 0 {
		t.Fatalf("a run whose only findings are an extent optimization plus counter fixups was refused: %#v", got)
	}
}

// THE REGRESSION PIN. The 2026-08-15 corruption signature — a directory entry
// pointing at a dead inode, which no live capture and no optimization explains —
// stays structural. Widening the allowlist for the optimization must not widen
// it for damage.
func TestDanglingDirentStaysStructural(t *testing.T) {
	run := "e2fsck 1.47.0 (5-Feb-2023)\n" +
		"Pass 1: Checking inodes, blocks, and sizes\n" +
		prodExtentOptimizeLine + "\n" +
		"Pass 2: Checking directory structure\n" +
		"Entry 'f5' in /dir1 (12) has deleted/unused inode 393742.  Clear? yes\n" +
		"Free blocks count wrong (124687, counted=123392).\nFix? yes\n"
	got := structuralFsckFindings(run)
	if len(got) != 1 || !strings.Contains(got[0], "has deleted/unused inode") {
		t.Fatalf("the 2026-08-15 scribbled-inode signature no longer refuses the upload: %#v", got)
	}
}

// Dev 2026-12-06: every hourly frozen backup of two boxes was refused on a
// superblock timestamp ahead of the host's clock. The output below is e2fsck
// 1.47.0's own, reproduced on a real ext4 image (mount time set an hour ahead,
// free-block count damaged so the run exits 1 as the incident's did).
func TestSuperblockTimeInTheFutureIsNotStructuralDamage(t *testing.T) {
	for _, run := range []string{
		"e2fsck 1.47.0 (5-Feb-2023)\n" +
			"Superblock last write time is in the future.\n" +
			"\t(by less than a day, probably due to the hardware clock being incorrectly set)\n" +
			"Pass 1: Checking inodes, blocks, and sizes\n" +
			"Pass 5: Checking group summary information\n" +
			"Free blocks count wrong (100, counted=14319).\nFix? yes\n\n" +
			"a.ext4: ***** FILE SYSTEM WAS MODIFIED *****\n" +
			"a.ext4: 11/16384 files (9.1% non-contiguous), 2065/16384 blocks\n",
		"Superblock last mount time is in the future.\n" +
			"\t(by less than a day, probably due to the hardware clock being incorrectly set)\n",
		// Beyond a day e2fsck prints both times, split over two lines.
		"Superblock last mount time (Thu Dec 10 19:05:19 2026,\n" +
			"\tnow = Sun Dec  6 13:20:47 2026) is in the future.\n" +
			"Fix? yes\n",
	} {
		if got := structuralFsckFindings(run); len(got) != 0 {
			t.Fatalf("a superblock clock skew was classified structural (%#v): the backup gate refuses a healthy image every hour", got)
		}
	}
}

// Widening the allowlist for the clock must not widen it for damage beside it.
func TestSuperblockTimeDoesNotHideDamage(t *testing.T) {
	run := "Superblock last write time is in the future.\n" +
		"\t(by less than a day, probably due to the hardware clock being incorrectly set)\n" +
		"Entry 'f5' in /dir1 (12) has deleted/unused inode 393742.  Clear? yes\n" +
		"Superblock has an invalid journal (inode 8).\n"
	got := structuralFsckFindings(run)
	if len(got) != 2 {
		t.Fatalf("damage next to a clock skew was not refused: %#v", got)
	}
}
