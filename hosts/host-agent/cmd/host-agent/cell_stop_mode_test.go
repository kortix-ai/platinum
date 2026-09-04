package main

import (
	"path/filepath"
	"testing"
)

// A cell is recognised by the storage identity this host minted for it, so a
// stop can skip the memory image (pauseAndSave → stopDiskOnly) and a start
// cold-boots celld, which then reads deploy/current.json — the activated
// Worker version. A microVM without an identity keeps its memory snapshot.
func TestCellIsRecognisedByItsStorageIdentity(t *testing.T) {
	prev := cellS3HostSecretPath
	cellS3HostSecretPath = filepath.Join(t.TempDir(), "cell-s3-host-secret")
	t.Cleanup(func() { cellS3HostSecretPath = prev })
	if isCellSandbox("sbx_NOT_A_CELL") {
		t.Fatal("a sandbox with no cell identity must not be treated as a cell")
	}
	id, err := mintCellS3Identity("sbx_CELL_STOP", "org_test", "10.42.9.9")
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	if id == nil || !isCellSandbox("sbx_CELL_STOP") {
		t.Fatal("a sandbox this host minted a cell identity for IS a cell")
	}
	releaseCellS3Identity("sbx_CELL_STOP")
	if isCellSandbox("sbx_CELL_STOP") {
		t.Fatal("after release it is no longer a cell on this host")
	}
}
