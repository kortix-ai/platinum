package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBackupFsckRejectsStructuralRepairBeforePackaging(t *testing.T) {
	calls := 0
	first, err := repairBackupRootfsWith("backup.ext4", func(string) (fsckOutcome, error) {
		calls++
		return fsckOutcome{Repaired: true, Structural: []string{"Unattached inode 393742"}}, nil
	})
	if err == nil || !strings.Contains(err.Error(), "refusing to upload") {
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
	if err == nil || !strings.Contains(err.Error(), "still repaired") {
		t.Fatalf("second repair was accepted: %v", err)
	}
	if calls != 2 {
		t.Fatalf("wanted exactly two passes, got %d", calls)
	}
}

func TestBackupFsckUsesIdleCPUAndIOPriority(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "argv")
	writeTool := func(name, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	writeTool("nice", "echo nice:$@ >> \"$FSCK_ARGV_LOG\"; shift 2; exec \"$@\"")
	writeTool("ionice", "echo ionice:$@ >> \"$FSCK_ARGV_LOG\"; shift 2; exec \"$@\"")
	writeTool("e2fsck", "echo e2fsck:$@ >> \"$FSCK_ARGV_LOG\"; exit 0")
	t.Setenv("PATH", dir)
	t.Setenv("FSCK_ARGV_LOG", logPath)
	if _, err := fsckExt4Idle("/tmp/backup.ext4"); err != nil {
		t.Fatalf("idle backup fsck failed: %v", err)
	}
	b, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	got := string(b)
	for _, want := range []string{"nice:-n 19", "ionice:-c 3", "e2fsck:-fy -E no_optimize_extents /tmp/backup.ext4"} {
		if !strings.Contains(got, want) {
			t.Fatalf("idle fsck argv missing %q: %s", want, got)
		}
	}
}

// fsckArgvLog runs one fsck entry point against fake nice/ionice/e2fsck on PATH
// and returns everything they were invoked with. Same rig as
// TestBackupFsckUsesIdleCPUAndIOPriority above, factored out so the restore path
// (fsckExt4) can be checked with the same evidence as the backup path.
func fsckArgvLog(t *testing.T, run func(string) (fsckOutcome, error)) string {
	t.Helper()
	dir := t.TempDir()
	logPath := filepath.Join(dir, "argv")
	writeTool := func(name, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	writeTool("nice", "echo nice:$@ >> \"$FSCK_ARGV_LOG\"; shift 2; exec \"$@\"")
	writeTool("ionice", "echo ionice:$@ >> \"$FSCK_ARGV_LOG\"; shift 2; exec \"$@\"")
	writeTool("e2fsck", "echo e2fsck:$@ >> \"$FSCK_ARGV_LOG\"; exit 0")
	t.Setenv("PATH", dir)
	t.Setenv("FSCK_ARGV_LOG", logPath)
	if _, err := run("/tmp/backup.ext4"); err != nil {
		t.Fatalf("fsck failed: %v", err)
	}
	b, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// THE PRIMARY FIX for the 1428-page storm of 2026-08-29/30 (prod node-1,
// sbx_01M12R2XWZNZSJHTTF09Y279D1: 475 failed backup commands / 1425 attempts in
// 9.4h). e2fsck's pass 1E offers to rebalance a structurally VALID extent tree;
// -fy answers yes, exits 1, and the line reaches a deny-by-default classifier.
// Suppressing the offer at the source is what stops the line existing at all —
// on the backup path, on the restore path (identical false positive, would page
// restore-fsck-repaired), and on template.patch.
func TestFsckSuppressesExtentTreeOptimizationOnEveryPath(t *testing.T) {
	// e2fsprogs >= 1.43 for -E no_optimize_extents; the fleet runs 1.47.0. An
	// older e2fsck would exit 16 (usage) and fail every backup AND restore.
	for _, tc := range []struct {
		name string
		run  func(string) (fsckOutcome, error)
	}{
		{"restore/template.patch (fsckExt4)", fsckExt4},
		{"backup (fsckExt4Idle)", fsckExt4Idle},
	} {
		got := fsckArgvLog(t, tc.run)
		if !strings.Contains(got, "-E no_optimize_extents") {
			t.Fatalf("%s runs e2fsck WITHOUT -E no_optimize_extents — pass 1E will keep offering to "+
				"optimize sound extent trees and the gate keeps refusing healthy images: %s", tc.name, got)
		}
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
		if !benignFsckFix.MatchString(line) {
			t.Fatalf("benignFsckFix does not cover %q — this is the line that paged 1428 times in 9.4h", line)
		}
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
