package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type juicefsSnapshotDeleteFixture struct {
	c                                                        juicefsConfig
	p                                                        juicefsVolumeRequest
	snapshotID, target, stage                                string
	quotas                                                   map[string]bool
	deletes, removes                                         int
	fenced, rootChanged, failRemove, failCompletion          bool
	lostQuotaResponse, lostRemoveResponse, quotaProofUnknown bool
}

func newJuiceFSSnapshotDeleteFixture(t *testing.T) *juicefsSnapshotDeleteFixture {
	t.Helper()
	oldRuntime, oldPaths, oldOperations := juicefsSnapshotDeleteRuntimeOperations, juicefsSnapshotDeletePathRuntime, juicefsOperationStateRoot
	t.Cleanup(func() {
		juicefsSnapshotDeleteRuntimeOperations, juicefsSnapshotDeletePathRuntime, juicefsOperationStateRoot = oldRuntime, oldPaths, oldOperations
	})
	juicefsOperationStateRoot = t.TempDir()
	f := &juicefsSnapshotDeleteFixture{
		c: juicefsConfig{MountRoot: t.TempDir()}, snapshotID: "snap_delete_retry", quotas: make(map[string]bool),
		p: juicefsVolumeRequest{OperationID: "op_snapshot_delete", VolumeID: "vol_snapshot_delete", OrganizationID: "org_snapshot_delete", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "5", QuotaBytes: 1 << 30, InodeQuota: 1000, CheckpointLeaseID: "lease_snapshot_delete"},
	}
	f.target = juicefsVersionDir(f.c, f.p.OrganizationID, f.p.VolumeID, f.snapshotID)
	f.stage = filepath.Join(filepath.Dir(f.target), ".staging-"+f.snapshotID+"-op_old_clone")
	for _, target := range []string{f.target, f.stage} {
		if err := os.MkdirAll(target, 0700); err != nil {
			t.Fatal(err)
		}
		f.quotas[f.internal(target)] = true
	}
	initial := juicefsSnapshotState{VolumeID: f.p.VolumeID, OrganizationID: f.p.OrganizationID, SnapshotID: f.snapshotID, OperationID: "op_initial_snapshot", NamespaceFingerprint: f.p.NamespaceFingerprint, CheckpointLeaseID: "lease_initial_snapshot", QuotaBytes: f.p.QuotaBytes, InodeQuota: f.p.InodeQuota, SourceGeneration: 5, State: "ready"}
	if err := writeJuiceFSJSON(juicefsSnapshotEvidencePath(f.c, f.p.OrganizationID, f.p.VolumeID, f.snapshotID), initial); err != nil {
		t.Fatal(err)
	}
	ops := oldRuntime
	ops.namespace = func(_ juicefsVolumeRequest, replay bool) (juicefsConfig, error) {
		if f.fenced && !replay {
			return juicefsConfig{}, errors.New("new snapshot delete is fenced")
		}
		return f.c, nil
	}
	rootReads := 0
	ops.rootGeneration = func(juicefsConfig) (string, error) {
		rootReads++
		if f.rootChanged && rootReads > 1 {
			return "root_replaced", nil
		}
		return "root_initial", nil
	}
	ops.hydrate = func(_ juicefsConfig, _ juicefsVolumeRequest, replay bool) error {
		if f.fenced && !replay {
			return errors.New("new canonical admission is fenced")
		}
		return nil
	}
	ops.save = func(c juicefsConfig, state juicefsSnapshotState) error {
		if f.failCompletion && state.State == "deleted" {
			return errors.New("agent died before canonical completion fsync")
		}
		return writeJuiceFSJSON(juicefsSnapshotEvidencePath(c, state.OrganizationID, state.VolumeID, state.SnapshotID), state)
	}
	pathOps := oldPaths
	pathOps.quotaRemoved = func(_ juicefsConfig, internal string) error {
		if f.quotaProofUnknown || f.quotas[internal] {
			return errors.New("quota absence is not proven")
		}
		return nil
	}
	pathOps.quotaDelete = func(_ juicefsConfig, internal string) error {
		state, err := readJuiceFSSnapshotState(f.c, f.p.OrganizationID, f.p.VolumeID, f.snapshotID)
		if err != nil || state.State != "deleting" || !juicefsSnapshotDeleteLeaseMatches(state, f.p, f.snapshotID) {
			t.Fatal("snapshot quota mutation ran without its exact durable deletion lease")
		}
		if !f.quotas[internal] {
			t.Fatal("recovery retried quota deletion after quota was already removed")
		}
		f.deletes++
		f.quotas[internal] = false
		if f.lostQuotaResponse {
			return errors.New("quota response lost after effect")
		}
		return nil
	}
	pathOps.remove = func(_ juicefsConfig, target string) error {
		if f.quotas[f.internal(target)] {
			t.Fatal("snapshot directory removed before its quota")
		}
		f.removes++
		if f.failRemove {
			return errors.New("agent lost after quota removal")
		}
		if err := os.Remove(target); err != nil && !os.IsNotExist(err) {
			return err
		}
		if f.lostRemoveResponse {
			return errors.New("rmr response lost after effect")
		}
		return nil
	}
	ops.quotaRemoved = pathOps.quotaRemoved
	juicefsSnapshotDeletePathRuntime, juicefsSnapshotDeleteRuntimeOperations = pathOps, ops
	return f
}

func (f *juicefsSnapshotDeleteFixture) internal(target string) string {
	rel, _ := filepath.Rel(f.c.MountRoot, target)
	return "/" + filepath.ToSlash(rel)
}

func (f *juicefsSnapshotDeleteFixture) receipt() juicefsOperationReceipt {
	p := f.p
	return juicefsOperationReceipt{OperationID: p.OperationID, Kind: "snapshot_delete", CommandOp: "volume.juicefs_snapshot_delete", State: "started", VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, VolumeGeneration: p.VolumeGeneration, NamespaceFingerprint: p.NamespaceFingerprint, ProjectQuotaBytes: p.QuotaBytes, ProjectInodeQuota: p.InodeQuota, CheckpointLeaseID: p.CheckpointLeaseID, SnapshotID: f.snapshotID}
}

func TestJuiceFSSnapshotDeleteResumesQuotaCrashBehindRecoveryFence(t *testing.T) {
	f := newJuiceFSSnapshotDeleteFixture(t)
	f.failRemove = true
	if err := deleteJuiceFSSnapshot(f.p, f.snapshotID); err == nil || !juicefsIsPostEffectUncertain(err) {
		t.Fatalf("quota crash did not retain uncertain snapshot: %v", err)
	}
	f.failRemove, f.fenced = false, true
	result, err := juicefsReconstructStartedOperation(f.receipt())
	if err != nil || result["deleted"] != true || f.deletes != 2 || f.removes != 3 {
		t.Fatalf("snapshot quota crash did not resume exact target and stage: %v %v deletes=%d removes=%d", result, err, f.deletes, f.removes)
	}
	state, err := readJuiceFSSnapshotState(f.c, f.p.OrganizationID, f.p.VolumeID, f.snapshotID)
	if err != nil || state.State != "deleted" || !juicefsSnapshotDeleteLeaseMatches(state, f.p, f.snapshotID) {
		t.Fatalf("same-op snapshot completion was not durable: %+v %v", state, err)
	}
	if _, err := juicefsReconstructStartedOperation(f.receipt()); err != nil || f.removes != 3 {
		t.Fatalf("terminal tombstone replay repeated cleanup: %v", err)
	}
}

func TestJuiceFSSnapshotDeleteLostResponsesAndCompletionCrashConverge(t *testing.T) {
	f := newJuiceFSSnapshotDeleteFixture(t)
	f.lostQuotaResponse, f.lostRemoveResponse, f.failCompletion = true, true, true
	if err := deleteJuiceFSSnapshot(f.p, f.snapshotID); err == nil || !juicefsIsPostEffectUncertain(err) || f.removes != 2 {
		t.Fatalf("lost responses did not reach durable completion boundary: %v", err)
	}
	f.failCompletion, f.fenced = false, true
	if result, err := juicefsReconstructStartedOperation(f.receipt()); err != nil || result["deleted"] != true || f.deletes != 2 || f.removes != 2 {
		t.Fatalf("completion fsync crash re-ran physical effects: %v %v", result, err)
	}
}

func TestJuiceFSSnapshotDeleteRefusesForeignLeaseAndBareReceipt(t *testing.T) {
	f := newJuiceFSSnapshotDeleteFixture(t)
	if _, err := juicefsReconstructStartedOperation(f.receipt()); err == nil || f.deletes != 0 {
		t.Fatal("started receipt replaced a snapshot creation record with deletion authority")
	}
	f.failRemove = true
	_ = deleteJuiceFSSnapshot(f.p, f.snapshotID)
	f.failRemove = false
	r := f.receipt()
	r.CheckpointLeaseID = "lease_other"
	if _, err := juicefsReconstructStartedOperation(r); err == nil || f.removes != 1 {
		t.Fatal("snapshot replay adopted another checkpoint lease")
	}
	r = f.receipt()
	r.VolumeGeneration = "6"
	if _, err := juicefsReconstructStartedOperation(r); err == nil || f.removes != 1 {
		t.Fatal("snapshot replay adopted another volume generation")
	}
	p := f.p
	p.OperationID = "op_other_delete"
	if err := deleteJuiceFSSnapshot(p, f.snapshotID); err == nil || f.removes != 1 {
		t.Fatal("new deletion stole an unfinished snapshot operation")
	}
}

func TestJuiceFSSnapshotDeleteUnknownQuotaDoesNotRemoveDirectory(t *testing.T) {
	f := newJuiceFSSnapshotDeleteFixture(t)
	f.quotaProofUnknown = true
	if err := deleteJuiceFSSnapshot(f.p, f.snapshotID); err == nil || !juicefsIsPostEffectUncertain(err) || f.removes != 0 {
		t.Fatalf("uncertain quota effect crossed the snapshot directory boundary: %v", err)
	}
	f.quotaProofUnknown = false
	if result, err := juicefsReconstructStartedOperation(f.receipt()); err != nil || result["deleted"] != true || f.deletes != 2 {
		t.Fatalf("quota proof recovery could not finish same snapshot: %v %v", result, err)
	}
}

func TestJuiceFSSnapshotDeleteRefusesFreshWorkAndChangedRoot(t *testing.T) {
	f := newJuiceFSSnapshotDeleteFixture(t)
	f.fenced = true
	if err := deleteJuiceFSSnapshot(f.p, f.snapshotID); err == nil || f.deletes != 0 {
		t.Fatal("root recovery admitted new snapshot deletion")
	}
	f.fenced, f.rootChanged = false, true
	if err := deleteJuiceFSSnapshot(f.p, f.snapshotID); err == nil || !juicefsIsPostEffectUncertain(err) {
		t.Fatalf("root replacement was accepted as snapshot completion: %v", err)
	}
	state, err := readJuiceFSSnapshotState(f.c, f.p.OrganizationID, f.p.VolumeID, f.snapshotID)
	if err != nil || state.State != "deleting" {
		t.Fatal("changed root produced a canonical deleted tombstone")
	}
}

func TestJuiceFSSnapshotDeletedTombstoneStillRequiresPhysicalAbsence(t *testing.T) {
	f := newJuiceFSSnapshotDeleteFixture(t)
	if err := deleteJuiceFSSnapshot(f.p, f.snapshotID); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(f.stage, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsReconstructStartedOperation(f.receipt()); err == nil || f.removes != 2 {
		t.Fatal("completed tombstone erased or ignored an unexpected clone stage")
	}
}

func TestJuiceFSSnapshotDeleteUnknownStageInventoryIsNotEmpty(t *testing.T) {
	f := newJuiceFSSnapshotDeleteFixture(t)
	if err := os.Symlink(t.TempDir(), f.stage+"_symlink"); err != nil {
		t.Fatal(err)
	}
	if err := deleteJuiceFSSnapshot(f.p, f.snapshotID); err == nil || f.deletes != 0 {
		t.Fatal("ambiguous stage inventory was treated as safe for deletion")
	}
}

func TestJuiceFSManualSnapshotDeleteUsesExactCanonicalIntent(t *testing.T) {
	f := newJuiceFSSnapshotDeleteFixture(t)
	f.failRemove = true
	_ = deleteJuiceFSSnapshot(f.p, f.snapshotID)
	f.failRemove, f.fenced = false, true
	r := f.receipt()
	r.State = "manual_required"
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
		t.Fatal(err)
	}
	p := juicefsOperationStatusRequest{OperationID: r.OperationID, ResumeManual: true, Kind: r.Kind, OrganizationID: r.OrganizationID, VolumeID: r.VolumeID, VolumeGeneration: json.RawMessage(`5`), NamespaceFingerprint: r.NamespaceFingerprint, CheckpointLeaseID: r.CheckpointLeaseID, SnapshotID: r.SnapshotID}
	if status, err := juicefsOperationStatusWithResume(p); err != nil || status["state"] != "succeeded" || status["operationId"] != r.OperationID {
		t.Fatalf("same-op manual snapshot cleanup did not converge: %v %v", status, err)
	}
}
