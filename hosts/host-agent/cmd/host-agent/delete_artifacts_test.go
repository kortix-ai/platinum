package main

import (
	"os"
	"path/filepath"
	"testing"
)

// TestDeleteRemovesLocalArchiveTarball is the fence for the prod archive/ pileup
// fix. A deleted sandbox must leave NO local on-disk footprint on its host — in
// particular the tier-3 offload copy archive/<id>.tar.zst, which the CP's
// soft-delete reaper never touches (it only reaps the S3 object). Before the fix
// the delete handler removed vms/<id> and snapshots/<id> but left the archive
// tarball orphaned forever → ~394 GB pileup on prod .119.
func TestDeleteRemovesLocalArchiveTarball(t *testing.T) {
	withAttachmentRoot(t, t.TempDir())
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()

	id := "sbx_delete_artifacts_test"

	// Lay down every on-disk home a real stopped-then-archived box could have.
	jail := filepath.Join(dataRoot, "vms", id)
	snaps := filepath.Join(dataRoot, "snapshots", id)
	archTar := filepath.Join(dataRoot, "archive", id+".tar.zst")
	backupTar := filepath.Join(dataRoot, "backups", id+".tar.zst")
	stopSnap := filepath.Join(jail, "stop-snap", "memory.bin")

	mustMkFile(t, stopSnap, "fake 7GB memory dump")
	mustMkFile(t, filepath.Join(snaps, "snap_1", "rootfs.ext4"), "snap")
	mustMkFile(t, archTar, "fake archive tarball")
	mustMkFile(t, backupTar, "fake backup tarball")

	if err := removeSandboxLocalArtifacts(id); err != nil {
		t.Fatal(err)
	}

	for _, p := range []string{jail, snaps, archTar, backupTar} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("expected %s to be gone after delete, but it still exists (err=%v)", p, err)
		}
	}
}

// TestDeleteArtifactsIdempotent proves a redelivered sandbox.delete (at-least-once
// queue semantics) on a box whose files are already gone is a clean no-op, not a
// panic or error.
func TestDeleteArtifactsIdempotent(t *testing.T) {
	withAttachmentRoot(t, t.TempDir())
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	// Nothing on disk — must not panic / must not error.
	if err := removeSandboxLocalArtifacts("sbx_never_existed"); err != nil {
		t.Fatal(err)
	}
}

// TestDeleteArtifactsIsIDScoped guards that removeSandboxLocalArtifacts refuses a
// path-traversal id and only ever deletes files under its own id — a sibling
// sandbox's archive tarball must survive.
func TestDeleteArtifactsIsIDScoped(t *testing.T) {
	withAttachmentRoot(t, t.TempDir())
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()

	victim := "sbx_victim"
	other := "sbx_bystander"
	victimTar := filepath.Join(dataRoot, "archive", victim+".tar.zst")
	otherTar := filepath.Join(dataRoot, "archive", other+".tar.zst")
	mustMkFile(t, victimTar, "v")
	mustMkFile(t, otherTar, "o")

	// Traversal ids must be rejected outright (no removal attempted).
	removeSandboxLocalArtifacts("../../etc")
	removeSandboxLocalArtifacts("a/b")

	if err := removeSandboxLocalArtifacts(victim); err != nil {
		t.Fatal(err)
	}

	if _, err := os.Stat(victimTar); !os.IsNotExist(err) {
		t.Fatalf("victim tarball should be gone")
	}
	if _, err := os.Stat(otherTar); err != nil {
		t.Fatalf("bystander tarball must survive, got err=%v", err)
	}
}

func mustMkFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}
