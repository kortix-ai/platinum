package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type juicefsDeleteFixture struct {
	request                                           juicefsVolumeRequest
	exists, quota                                     bool
	writer, rootChanged, recoveryFenced               bool
	preconditions, deletes, removals, flushes         int
	failRemove, lostQuotaResponse, lostRemoveResponse bool
}

func newJuiceFSDeleteFixture(t *testing.T) *juicefsDeleteFixture {
	t.Helper()
	oldRuntime, oldOperations, oldVolumes := juicefsDeleteRuntimeOperations, juicefsOperationStateRoot, juicefsVolumeStateRoot
	juicefsOperationStateRoot, juicefsVolumeStateRoot = t.TempDir(), t.TempDir()
	t.Cleanup(func() {
		juicefsDeleteRuntimeOperations, juicefsOperationStateRoot, juicefsVolumeStateRoot = oldRuntime, oldOperations, oldVolumes
	})
	f := &juicefsDeleteFixture{
		request: juicefsVolumeRequest{OperationID: "op_delete_stages", DeleteLeaseID: "op_delete_stages", VolumeID: "vol_delete_stages", OrganizationID: "org_delete_stages", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "3", QuotaBytes: 1 << 30, InodeQuota: 1000},
		exists:  true, quota: true,
	}
	rootReads := 0
	juicefsDeleteRuntimeOperations = juicefsDeleteRuntime{
		namespace: func(_ juicefsVolumeRequest, recovery bool) (juicefsConfig, error) {
			if f.recoveryFenced && !recovery {
				return juicefsConfig{}, errors.New("new operation is recovery fenced")
			}
			return juicefsConfig{}, nil
		},
		rootGeneration: func(juicefsConfig) (string, error) {
			rootReads++
			if f.rootChanged && rootReads > 1 {
				return "root_changed", nil
			}
			return "root_original", nil
		},
		precondition: func(_ juicefsConfig, _ juicefsVolumeRequest, recovery bool) error {
			f.preconditions++
			if f.recoveryFenced && !recovery {
				return errors.New("new precondition is recovery fenced")
			}
			if !f.quota {
				return errors.New("original quota no longer exists")
			}
			return nil
		},
		fences: func(juicefsConfig, juicefsVolumeRequest) error {
			if f.writer {
				return errors.New("live writer fence")
			}
			return nil
		},
		absent: func(juicefsConfig, juicefsVolumeRequest) (bool, error) { return !f.exists, nil },
		quotaDelete: func(_ juicefsConfig, p juicefsVolumeRequest) error {
			var state juicefsDeleteProgress
			if err := readJuiceFSJSON(juicefsDeleteProgressPath(p.OperationID), &state); err != nil || !juicefsDeleteProgressMatches(state, p) || state.Stage != "prepared" {
				t.Fatal("quota deletion ran without its exact durable authority")
			}
			f.deletes++
			f.quota = false
			if f.lostQuotaResponse {
				return errors.New("quota response lost after effect")
			}
			return nil
		},
		quotaRemoved: func(juicefsConfig, juicefsVolumeRequest) error {
			if f.quota {
				return errors.New("quota remains")
			}
			return nil
		},
		flush: func(juicefsConfig, juicefsVolumeRequest) error { f.flushes++; return nil },
		remove: func(_ juicefsConfig, p juicefsVolumeRequest) error {
			var state juicefsDeleteProgress
			if err := readJuiceFSJSON(juicefsDeleteProgressPath(p.OperationID), &state); err != nil || state.Stage != "quota_removed" || f.quota {
				t.Fatal("directory deletion ran before durable quota removal proof")
			}
			f.removals++
			if f.failRemove {
				return errors.New("agent lost before rmr effect")
			}
			f.exists = false
			if f.lostRemoveResponse {
				return errors.New("rmr response lost after effect")
			}
			return nil
		},
	}
	return f
}

func (f *juicefsDeleteFixture) receipt() juicefsOperationReceipt {
	p := f.request
	return juicefsOperationReceipt{OperationID: p.OperationID, Kind: "delete", CommandOp: "volume.juicefs_delete", State: "started", VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, VolumeGeneration: p.VolumeGeneration, NamespaceFingerprint: p.NamespaceFingerprint, ProjectQuotaBytes: p.QuotaBytes, ProjectInodeQuota: p.InodeQuota}
}

func TestJuiceFSDeleteResumesCrashAfterQuotaBeforeDirectoryRemoval(t *testing.T) {
	f := newJuiceFSDeleteFixture(t)
	f.failRemove = true
	if err := deleteJuiceFSVolume(f.request); err == nil || !juicefsIsPostEffectUncertain(err) {
		t.Fatalf("injected crash did not preserve uncertain delete: %v", err)
	}
	var progress juicefsDeleteProgress
	if err := readJuiceFSJSON(juicefsDeleteProgressPath(f.request.OperationID), &progress); err != nil || progress.Stage != "quota_removed" || f.quota || !f.exists {
		t.Fatalf("crash window was not durable: %+v %v", progress, err)
	}
	f.failRemove = false
	f.recoveryFenced = true // root recovery is waiting for this prior delete
	result, err := juicefsReconstructStartedOperation(f.receipt())
	if err != nil || result["deleted"] != true || f.exists || f.quota {
		t.Fatalf("restart could not finish exact delete: %+v %v", result, err)
	}
	if f.preconditions != 1 || f.deletes != 1 || f.removals != 2 {
		t.Fatalf("replay required the old quota or repeated quota deletion: %+v", f)
	}
	if _, err := juicefsReconstructStartedOperation(f.receipt()); err != nil || f.removals != 2 {
		t.Fatalf("completion replay repeated rmr: %v", err)
	}
}

func TestJuiceFSDeleteRecoveryFenceDoesNotAdmitFreshDeletion(t *testing.T) {
	f := newJuiceFSDeleteFixture(t)
	f.recoveryFenced = true
	if err := deleteJuiceFSVolume(f.request); err == nil || f.deletes != 0 || f.removals != 0 {
		t.Fatal("a recovery-fenced host admitted a new deletion")
	}
	if _, err := os.Stat(juicefsDeleteProgressPath(f.request.OperationID)); !os.IsNotExist(err) {
		t.Fatal("refused new delete persisted replay authority")
	}
}

func TestJuiceFSDeleteRootProofRefusesPhysicalRestart(t *testing.T) {
	juicefsRootMountState.Lock()
	oldRecovering := juicefsRootMountState.recovering
	juicefsRootMountState.recovering = true
	juicefsRootMountState.Unlock()
	t.Cleanup(func() {
		juicefsRootMountState.Lock()
		juicefsRootMountState.recovering = oldRecovering
		juicefsRootMountState.Unlock()
	})
	if _, err := juicefsDeleteRootGeneration(juicefsConfig{}); err == nil {
		t.Fatal("cleanup admitted a root client during its physical restart")
	}
}

func TestJuiceFSDeleteLostResponsesUsePhysicalProof(t *testing.T) {
	f := newJuiceFSDeleteFixture(t)
	f.lostQuotaResponse, f.lostRemoveResponse = true, true
	if err := deleteJuiceFSVolume(f.request); err != nil {
		t.Fatalf("proven post-state was hidden by lost responses: %v", err)
	}
	var progress juicefsDeleteProgress
	if err := readJuiceFSJSON(juicefsDeleteProgressPath(f.request.OperationID), &progress); err != nil || progress.Stage != "complete" {
		t.Fatalf("completion proof was not durable: %+v %v", progress, err)
	}
}

func TestJuiceFSDeleteResumeRechecksWriterAndExactProgressIdentity(t *testing.T) {
	f := newJuiceFSDeleteFixture(t)
	f.failRemove = true
	_ = deleteJuiceFSVolume(f.request)
	f.failRemove, f.writer = false, true
	if _, err := juicefsReconstructStartedOperation(f.receipt()); err == nil || f.removals != 1 {
		t.Fatal("replay deleted beneath a newly observed writer")
	}
	f.writer = false
	r := f.receipt()
	r.VolumeGeneration = "4"
	if _, err := juicefsReconstructStartedOperation(r); err == nil || f.removals != 1 {
		t.Fatal("replay consumed progress from another volume generation")
	}
}

func TestJuiceFSLegacyDeleteNeedsExplicitLeaseToResumeMutation(t *testing.T) {
	f := newJuiceFSDeleteFixture(t)
	f.recoveryFenced = true
	f.quota = false // old agent died after quota deletion without a progress file
	r := f.receipt()
	r.State = "manual_required"
	if _, err := juicefsReconstructStartedOperation(r); err == nil || f.removals != 0 {
		t.Fatal("bare legacy receipt invented missing mutation authority")
	}
	if _, err := juicefsResumeManualVolumeDelete(r, "op_other"); err == nil || f.removals != 0 {
		t.Fatal("legacy cleanup accepted an unrelated delete lease")
	}
	if result, err := juicefsResumeManualVolumeDelete(r, r.OperationID); err != nil || result["deleted"] != true || f.exists {
		t.Fatalf("authorized same-op legacy cleanup did not converge: %+v %v", result, err)
	}
}

func TestJuiceFSHistoricalTombstoneDeleteProofNeverMutates(t *testing.T) {
	f := newJuiceFSDeleteFixture(t)
	f.exists, f.quota, f.recoveryFenced = false, false, true
	r := f.receipt()
	r.State, r.Resolution = "started", ""
	result, err := juicefsProveHistoricalTombstonedVolumeDelete(r)
	if err != nil || result["deleted"] != true || f.preconditions != 0 || f.deletes != 0 || f.flushes != 0 || f.removals != 0 {
		t.Fatalf("historical proof ran a delete effect: result=%+v err=%v fixture=%+v", result, err, f)
	}
	for name, mutate := range map[string]func(*juicefsDeleteFixture){
		"directory_present": func(f *juicefsDeleteFixture) { f.exists = true },
		"quota_present":     func(f *juicefsDeleteFixture) { f.quota = true },
		"writer_present":    func(f *juicefsDeleteFixture) { f.writer = true },
		"root_changed":      func(f *juicefsDeleteFixture) { f.rootChanged = true },
	} {
		t.Run(name, func(t *testing.T) {
			f := newJuiceFSDeleteFixture(t)
			f.exists, f.quota, f.recoveryFenced = false, false, true
			mutate(f)
			if _, err := juicefsProveHistoricalTombstonedVolumeDelete(r); err == nil || f.deletes != 0 || f.flushes != 0 || f.removals != 0 {
				t.Fatal("historical proof accepted missing evidence or ran a delete effect")
			}
		})
	}
}

func TestJuiceFSHistoricalTombstoneDeleteProofAcceptsNamespaceMutationFence(t *testing.T) {
	f := newJuiceFSDeleteFixture(t)
	f.exists, f.quota, f.recoveryFenced = false, false, true
	r := f.receipt()
	r.State, r.Resolution = "manual_required", "namespace_mutation"
	result, err := juicefsProveHistoricalTombstonedVolumeDelete(r)
	if err != nil || result["deleted"] != true || f.preconditions != 0 || f.deletes != 0 || f.flushes != 0 || f.removals != 0 {
		t.Fatalf("namespace-mutation historical proof ran a delete effect: result=%+v err=%v fixture=%+v", result, err, f)
	}
	r.Resolution = "other_mutation"
	if _, err := juicefsProveHistoricalTombstonedVolumeDelete(r); err == nil {
		t.Fatal("unrecognized historical delete fence was accepted")
	}
}

func TestJuiceFSDeleteNeverCompletesAcrossRootGenerationChange(t *testing.T) {
	f := newJuiceFSDeleteFixture(t)
	f.rootChanged = true
	if err := deleteJuiceFSVolume(f.request); err == nil || !juicefsIsPostEffectUncertain(err) {
		t.Fatalf("mount replacement was accepted as stable absence: %v", err)
	}
	var progress juicefsDeleteProgress
	if err := readJuiceFSJSON(juicefsDeleteProgressPath(f.request.OperationID), &progress); err != nil || progress.Stage == "complete" {
		t.Fatal("root replacement wrote a successful delete tombstone")
	}
}

func TestJuiceFSDeleteRejectsCorruptProgressAndNoLease(t *testing.T) {
	f := newJuiceFSDeleteFixture(t)
	p := f.request
	p.DeleteLeaseID = ""
	if err := deleteJuiceFSVolume(p); err == nil || f.preconditions != 0 || f.deletes != 0 {
		t.Fatal("missing lease crossed delete admission")
	}
	path := juicefsDeleteProgressPath(f.request.OperationID)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := deleteJuiceFSVolume(f.request); err == nil || f.preconditions != 0 || f.deletes != 0 {
		t.Fatal("corrupt progress was overwritten by a fresh delete")
	}
}

func TestJuiceFSManualDeleteStatusUsesOriginalLeaseAndReceipt(t *testing.T) {
	f := newJuiceFSDeleteFixture(t)
	f.quota = false
	r := f.receipt()
	r.State = "manual_required"
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
		t.Fatal(err)
	}
	p := juicefsOperationStatusRequest{OperationID: r.OperationID, ResumeManual: true, Kind: r.Kind, OrganizationID: r.OrganizationID, VolumeID: r.VolumeID, VolumeGeneration: json.RawMessage(`3`), NamespaceFingerprint: r.NamespaceFingerprint, DeleteLeaseID: r.OperationID}
	status, err := juicefsOperationStatusWithResume(p)
	if err != nil || status["state"] != "succeeded" || status["operationId"] != r.OperationID || f.removals != 1 {
		t.Fatalf("manual status did not finish its original delete: %+v %v", status, err)
	}
}
