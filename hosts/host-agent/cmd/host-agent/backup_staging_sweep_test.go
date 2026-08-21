package main

import (
	"errors"
	"testing"
)

// The backup-staging reclaim rule. PROD 2026-08-21: a 27 GB staging clone from
// a host-agent roll EIGHT DAYS earlier was still sitting in dataRoot/backups —
// the roll's SIGKILL skipped the cleanup defer and nothing swept after it.
// The rule mirrors archiveStagingSweep's safety argument: delete only what is
// provably redundant, keep-and-log everything else, fail closed on S3 errors.

func TestBackupStagingReclaim_JaildirIntactIsAlwaysSafe(t *testing.T) {
	// The source rootfs is still on this host — the staging files are
	// by-products whatever S3 says, even mid-S3-outage.
	if r := backupStagingReclaimReason(true, false, errors.New("s3 down")); r == "" {
		t.Fatal("a staging clone whose source jaildir is intact was kept — the 27 GB leak survives every sweep on a live sandbox")
	}
}

func TestBackupStagingReclaim_S3CopyMakesTheCloneRedundant(t *testing.T) {
	if r := backupStagingReclaimReason(false, true, nil); r == "" {
		t.Fatal("jaildir gone but the backup object exists in S3 — the clone is redundant and must be reclaimed")
	}
}

func TestBackupStagingReclaim_PossiblyLastCopyIsKept(t *testing.T) {
	// Jaildir gone, no S3 backup: the clone may be the only surviving copy of
	// that sandbox's data. Disk is cheaper than a customer's data.
	if r := backupStagingReclaimReason(false, false, nil); r != "" {
		t.Fatalf("a possibly-last-copy staging clone was reclaimed (%q) — this is the archive sweep's 16-sandboxes lesson repeated", r)
	}
}

func TestBackupStagingReclaim_S3ErrorFailsClosed(t *testing.T) {
	// Could not ask the object store and the local source is gone: an S3 blip
	// must never cost the only copy.
	if r := backupStagingReclaimReason(false, false, errors.New("timeout")); r != "" {
		t.Fatalf("an S3 error was treated as absence (%q) — a blip would delete a possibly-last copy", r)
	}
	if r := backupStagingReclaimReason(false, true, errors.New("timeout")); r != "" {
		t.Fatalf("an S3 answer arriving WITH an error was trusted (%q)", r)
	}
}
