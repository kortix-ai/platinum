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
	id, err := mintCellS3Identity("sbx_CELL_STOP", "org_test", testCellWorker, "10.42.9.9")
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

// After a host-agent restart the identity map is empty but the cells still run;
// the runtime named in the control plane's stop command is what keeps their
// stop disk-only.
func TestStopRuntimeHintKeepsACellDiskOnlyWithoutAnIdentity(t *testing.T) {
	if stopsDiskOnly("sbx_HINT_NONE") {
		t.Fatal("no identity, no hint: not a cell")
	}
	noteStopRuntime("sbx_HINT_CELL", "cell")
	if !stopsDiskOnly("sbx_HINT_CELL") {
		t.Fatal("the control plane said runtime=cell: the stop must be disk-only even with no identity on this host")
	}
	noteStopRuntime("sbx_HINT_VM", "microvm")
	if stopsDiskOnly("sbx_HINT_VM") {
		t.Fatal("a microVM keeps its memory snapshot")
	}
	noteStopRuntime("sbx_HINT_CELL", "")
	if stopsDiskOnly("sbx_HINT_CELL") {
		t.Fatal("a stop without a runtime clears the hint")
	}
}
