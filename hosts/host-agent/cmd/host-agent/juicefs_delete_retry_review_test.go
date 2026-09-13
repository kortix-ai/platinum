package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReviewSandboxDeleteRetainsUnfinishedMarkerCleanup(t *testing.T) {
	withAttachmentRoot(t, t.TempDir())
	juicefsUnconfigured(t)
	meta := juicefsAttachmentMeta{AttachmentID: "att_review_delete", VolumeID: "vol_review_delete", OrganizationID: "org_review", SandboxID: "sbx_review", MountPath: "/data", Mode: "rw", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "1", AttachEpoch: 1}
	m := &juicefsVolumeMount{meta: meta, export: filepath.Join(juicefsAttachmentRoot, meta.AttachmentID, "export"), done: make(chan struct{})}
	if err := os.MkdirAll(m.export, 0700); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSAttachmentState(m, "replay_required", ""); err != nil {
		t.Fatal(err)
	}
	if err := removeJuiceFSVolumeMetadataForSandbox(meta.SandboxID); err == nil {
		t.Fatal("first cleanup must fail without its marker carrier")
	}
	if err := removeJuiceFSVolumeMetadataForSandbox(meta.SandboxID); err == nil {
		t.Fatal("retry silently succeeded despite never retracting the shared RW marker")
	}
}

func TestReviewUnrelatedCorruptStateDoesNotBlockSandboxDelete(t *testing.T) {
	withAttachmentRoot(t, t.TempDir())
	juicefsUnconfigured(t)
	if err := os.WriteFile(filepath.Join(juicefsAttachmentRoot, "att_other.json"), []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := removeJuiceFSVolumeMetadataForSandbox("sbx_without_volumes"); err != nil {
		t.Fatalf("unrelated corrupt record blocked volume-free sandbox deletion: %v", err)
	}
}

func TestReviewDetachAfterRestartStillRequiresTransportProof(t *testing.T) {
	withAttachmentRoot(t, t.TempDir())
	meta := juicefsAttachmentMeta{AttachmentID: "att_review_restart", VolumeID: "vol_review", OrganizationID: "org_review", SandboxID: "sbx_review_restart", MountPath: "/data", Mode: "rw", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "1", AttachEpoch: 1}
	m := &juicefsVolumeMount{meta: meta, export: filepath.Join(juicefsAttachmentRoot, meta.AttachmentID, "export")}
	if err := writeJuiceFSAttachmentState(m, "replay_required", ""); err != nil {
		t.Fatal(err)
	}
	if err := juicefsResumeInterruptedDetach(juicefsResumeDetachTestRequest(meta)); err == nil {
		t.Fatal("lost in-memory state skipped the durable detach tail instead of requiring the guest/device proof")
	}
}

func TestReviewInheritedJuiceFSScopeCanBeCleaned(t *testing.T) {
	oldState, oldEmpty := sharedVolumeScopeStateForStop, sharedVolumeScopeCgroupEmptyForStop
	t.Cleanup(func() { sharedVolumeScopeStateForStop, sharedVolumeScopeCgroupEmptyForStop = oldState, oldEmpty })
	scope := sharedVolumeProcessScope("jfs", "att_review")
	checked := false
	sharedVolumeScopeStateForStop = func(got string) (sharedVolumeSystemdScopeState, error) {
		if got != scope {
			t.Fatalf("inspected unrelated scope: %s", got)
		}
		checked = true
		return sharedVolumeSystemdScopeState{LoadState: "not-found"}, nil
	}
	sharedVolumeScopeCgroupEmptyForStop = func(string, string) (bool, error) { return true, nil }
	if err := stopRecordedSharedVolumeScope(scope); err != nil {
		t.Fatal(err)
	}
	if !checked {
		t.Fatal("scope absence was never inspected")
	}
}

func TestReviewScopeAbsenceChecksExistingGeneration(t *testing.T) {
	withAttachmentRoot(t, t.TempDir())
	oldScopes, oldGone := juicefsAttachmentScopes, juicefsAttachmentScopeGone
	t.Cleanup(func() { juicefsAttachmentScopes, juicefsAttachmentScopeGone = oldScopes, oldGone })
	scope := sharedVolumeProcessScope("jfs", "att_review_scope")
	juicefsAttachmentScopes = func(id string) ([]string, error) {
		if id != "att_review_scope" {
			t.Fatal("wrong attachment inventory")
		}
		return []string{scope}, nil
	}
	checked := false
	juicefsAttachmentScopeGone = func(got string) (bool, sharedVolumeSystemdScopeState, error) {
		if got != scope {
			t.Fatal("generated a new scope instead of inspecting the live generation")
		}
		checked = true
		return false, sharedVolumeSystemdScopeState{}, nil
	}
	if err := juicefsProveAttachmentScopeAbsent("att_review_scope"); err == nil || !checked {
		t.Fatal("live scope was accepted as absent")
	}
}

func TestJuiceFSStartedDetachOwnsOnlyItsExactAttachmentEpoch(t *testing.T) {
	oldRoot := juicefsOperationStateRoot
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot = oldRoot })
	meta := juicefsAttachmentMeta{AttachmentID: "att_pending", VolumeID: "vol_pending", OrganizationID: "org_pending", SandboxID: "sbx_pending", MountPath: "/data", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "1", AttachEpoch: 2}
	r := juicefsOperationReceipt{State: "started", CommandOp: "volume.juicefs_detach", AttachmentID: meta.AttachmentID, VolumeID: meta.VolumeID, OrganizationID: meta.OrganizationID, SandboxID: meta.SandboxID, MountPath: meta.MountPath, NamespaceFingerprint: meta.NamespaceFingerprint, VolumeGeneration: meta.VolumeGeneration, AttachEpoch: meta.AttachEpoch}
	path := filepath.Join(juicefsOperationStateRoot, "op_pending.json")
	for _, tc := range []struct {
		name  string
		epoch int64
		state string
		want  bool
	}{
		{"same epoch", 2, "started", true},
		{"manual recovery", 2, "manual_required", true},
		{"old epoch", 1, "started", false},
		{"completed", 2, "succeeded", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r.AttachEpoch, r.State = tc.epoch, tc.state
			if err := writeJuiceFSJSON(path, r); err != nil {
				t.Fatal(err)
			}
			got, err := juicefsAttachmentHasStartedDetach(juicefsAttachmentState{Meta: meta})
			if err != nil || got != tc.want {
				t.Fatalf("got %v, %v; want %v", got, err, tc.want)
			}
		})
	}
}

func TestJuiceFSSupervisorReadsStopIntentAfterWait(t *testing.T) {
	body := funcBody(t, srcOf(t, "juicefs_volumes.go"), "func juicefsSuperviseVirtiofs(")
	wait := strings.Index(body, "<-process.done")
	stop := strings.Index(body, "stopping := m.stopping")
	if wait < 0 || stop <= wait {
		t.Fatal("supervisor must re-read intentional stop after child exit")
	}
}

func TestJuiceFSDetachCrashBeforeRetryMarkerStillRequiresTransportProof(t *testing.T) {
	withAttachmentRoot(t, t.TempDir())
	oldRoot := juicefsOperationStateRoot
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot = oldRoot })
	meta := juicefsAttachmentMeta{AttachmentID: "att_crash_before_marker", VolumeID: "vol_review", OrganizationID: "org_review", SandboxID: "sbx_crash_before_marker", MountPath: "/data", Mode: "rw", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "1", AttachEpoch: 1}
	m := &juicefsVolumeMount{meta: meta, export: filepath.Join(juicefsAttachmentRoot, meta.AttachmentID, "export")}
	if err := writeJuiceFSAttachmentState(m, "active", ""); err != nil {
		t.Fatal(err)
	}
	p := juicefsResumeDetachTestRequest(meta)
	p.OperationID = "op_crash_before_marker"
	r := juicefsOperationReceipt{OperationID: p.OperationID, State: "started", CommandOp: "volume.juicefs_detach", AttachmentID: meta.AttachmentID, VolumeID: meta.VolumeID, OrganizationID: meta.OrganizationID, SandboxID: meta.SandboxID, MountPath: meta.MountPath, NamespaceFingerprint: meta.NamespaceFingerprint, VolumeGeneration: meta.VolumeGeneration, AttachEpoch: meta.AttachEpoch}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(p.OperationID), r); err != nil {
		t.Fatal(err)
	}
	if err := juicefsResumeInterruptedDetach(p); err == nil {
		t.Fatal("started detach was silently skipped because crash preceded replay_required persistence")
	}
}
