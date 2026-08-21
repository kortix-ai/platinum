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
	for _, want := range []string{"nice:-n 19", "ionice:-c 3", "e2fsck:-fy /tmp/backup.ext4"} {
		if !strings.Contains(got, want) {
			t.Fatalf("idle fsck argv missing %q: %s", want, got)
		}
	}
}
