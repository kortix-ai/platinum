//go:build linux

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func juicefsFixtureRemoveGuest(f *juicefsDetachFixture) {
	f.guest, f.device = false, false
	vmsMu.Lock()
	delete(vms, f.mount.meta.SandboxID)
	vmsMu.Unlock()
}

func TestJuiceFSDetachCleansInheritedDaemonAfterGuestExit(t *testing.T) {
	f := newJuiceFSDetachFixture(t)
	juicefsFixtureRemoveGuest(f)
	process := juicefsOwnedTestChild(t, f.mount)
	if err := writeJuiceFSAttachmentState(f.mount, "replay_required", ""); err != nil {
		t.Fatal(err)
	}
	p := juicefsDetachRequestForMeta(f.mount.meta)
	if _, err := detachJuiceFSVolume(p); err != nil {
		t.Fatalf("exact detach required a gone guest to restart: %v", err)
	}
	if sharedVolumeRecordedProcessAlive(process.pid, process.start) || f.exported || f.flushes != 1 || f.markers != 1 {
		t.Fatal("gone-guest detach skipped daemon, flush, export, or marker cleanup")
	}
	if _, err := os.Stat(juicefsAttachmentStatePath(p.AttachmentID)); !os.IsNotExist(err) {
		t.Fatalf("gone-guest detach retained finished attachment metadata: %v", err)
	}
}

func TestJuiceFSDeletedGuestDetachRetriesScopeFailureWithoutMarkerLoss(t *testing.T) {
	f := newJuiceFSDetachFixture(t)
	juicefsFixtureRemoveGuest(f)
	f.scopeFailure = true
	p := juicefsDetachRequestForMeta(f.mount.meta)
	if err := juicefsResumeInterruptedDetach(p); err == nil || !f.exported || f.markers != 0 {
		t.Fatal("uncertain inherited scope removed an export or writer marker")
	}
	f.scopeFailure = false
	if err := juicefsResumeInterruptedDetach(p); err != nil || f.exported || f.markers != 1 {
		t.Fatalf("gone-guest retry did not finish after scope proof recovered: %v", err)
	}
}

func TestJuiceFSDetachDoesNotTreatMissingAPISocketAsGuestDeath(t *testing.T) {
	f := newJuiceFSDetachFixture(t)
	vmsMu.Lock()
	vms[f.mount.meta.SandboxID].apiSock = ""
	vmsMu.Unlock()
	if _, err := detachJuiceFSVolume(juicefsDetachRequestForMeta(f.mount.meta)); err == nil || !f.exported || f.flushes != 0 || f.markers != 0 {
		t.Fatal("a tracked VM with no API socket was treated as a dead guest")
	}
}

func TestJuiceFSDeletedGuestDetachPreservesCheckpointCancellationProof(t *testing.T) {
	f := newJuiceFSDetachFixture(t)
	juicefsFixtureRemoveGuest(f)
	oldCheckpoints := juicefsCheckpointQuiesceStateRoot
	juicefsCheckpointQuiesceStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsCheckpointQuiesceStateRoot = oldCheckpoints })
	p := juicefsDetachRequestForMeta(f.mount.meta)
	checkpoint := juicefsCheckpointQuiesceRequest{juicefsDetachRequest: p, Mode: f.mount.meta.Mode, Subpath: f.mount.meta.Subpath}
	checkpoint.OperationID, checkpoint.CheckpointLeaseID = "op_gone_guest_quiesce", "lease_gone_guest"
	barrier := juicefsCheckpointQuiesceStateFor(checkpoint, "quiesced")
	if err := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(p.AttachmentID), barrier); err != nil {
		t.Fatal(err)
	}
	if _, err := detachJuiceFSVolume(p); err != nil {
		t.Fatal(err)
	}
	barrier, err := readJuiceFSCheckpointQuiesceState(p.AttachmentID)
	if err != nil || !barrier.GuestDeleted || barrier.CheckpointLeaseID != checkpoint.CheckpointLeaseID || barrier.OperationID != checkpoint.OperationID {
		t.Fatalf("detach removed cancellation authority before recording physical absence: %+v %v", barrier, err)
	}
}

func TestJuiceFSCompletedDetachRecoversCheckpointProofWithoutAttachmentJSON(t *testing.T) {
	f := newJuiceFSDetachFixture(t)
	juicefsFixtureRemoveGuest(f)
	oldCheckpoints := juicefsCheckpointQuiesceStateRoot
	juicefsCheckpointQuiesceStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsCheckpointQuiesceStateRoot = oldCheckpoints })
	p := juicefsDetachRequestForMeta(f.mount.meta)
	checkpoint := juicefsCheckpointQuiesceRequest{juicefsDetachRequest: p, Mode: f.mount.meta.Mode, Subpath: f.mount.meta.Subpath}
	checkpoint.OperationID, checkpoint.CheckpointLeaseID = "op_old_gone_quiesce", "lease_old_gone_guest"
	barrier := juicefsCheckpointQuiesceStateFor(checkpoint, "quiesced")
	if err := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(p.AttachmentID), barrier); err != nil {
		t.Fatal(err)
	}
	f.exported = false
	if err := juicefsRemoveAttachmentBase(filepath.Dir(f.mount.export), f.mount.export); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRemoveAttachmentState(p.AttachmentID); err != nil {
		t.Fatal(err)
	}
	if _, err := detachJuiceFSVolume(p); err != nil {
		t.Fatalf("old fully-cleaned detach could not retain checkpoint absence: %v", err)
	}
	barrier, err := readJuiceFSCheckpointQuiesceState(p.AttachmentID)
	if err != nil || !barrier.GuestDeleted {
		t.Fatalf("missing attachment JSON prevented exact checkpoint absence proof: %+v %v", barrier, err)
	}
}
