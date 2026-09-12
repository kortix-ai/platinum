package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func runtimeCheckpointSnapshot(f *runtimeCheckpointFixture) juicefsSnapshotRequest {
	p := juicefsSnapshotRequest{juicefsVolumeRequest: f.p.juicefsVolumeRequest, SnapshotID: "snap_runtime", SourceGeneration: 1}
	p.OperationID, p.VolumeGeneration = "op_snapshot", "1"
	return p
}

func runtimeCheckpointClone(p juicefsSnapshotRequest) juicefsRuntimeCheckpointClone {
	return juicefsRuntimeCheckpointClone{SnapshotID: p.SnapshotID, OperationID: p.OperationID, SourceGeneration: p.SourceGeneration,
		Result: juicefsRuntimeCloneResult{Completed: true, SourcePath: "orgs/org_runtime/volumes/vol_runtime/live", DestinationPath: "orgs/org_runtime/volumes/vol_runtime/versions/.staging-lease_runtime",
			SourceInode: 11, DestinationInode: 12, SourceSummary: juicefsRuntimeCloneSummary{Bytes: 8192, Directories: 2, Files: 3}, DestinationSummary: juicefsRuntimeCloneSummary{Bytes: 8192, Directories: 2, Files: 3}}}
}

func runtimePublishResponse(t *testing.T, f *runtimeCheckpointFixture, req juicefsRuntimeControlRequest, result juicefsRuntimePublishResult) juicefsRuntimeControlResponse {
	t.Helper()
	body, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	r := f.probe
	r.Nonce, r.CheckpointLeaseID, r.State, r.Sealed, r.Drained, r.Publish = req.Nonce, req.CheckpointLeaseID, "sealed", true, true, body
	return r
}

func runtimePublishResult(p juicefsSnapshotRequest, clone juicefsRuntimeCheckpointClone) juicefsRuntimePublishResult {
	return juicefsRuntimePublishResult{Completed: true, SnapshotID: p.SnapshotID, OperationID: p.OperationID, SourceGeneration: p.SourceGeneration,
		LogicalBytes: 4096, Inodes: 4, FinalInode: clone.Result.DestinationInode, FinalSummary: clone.Result.DestinationSummary, QuotaBytes: p.QuotaBytes, InodeQuota: p.InodeQuota}
}

func runtimeCheckpointPublicationState(f *runtimeCheckpointFixture, p juicefsSnapshotRequest, phase string) juicefsRuntimeCheckpointState {
	s := juicefsRuntimeCheckpointStateFor(p.juicefsVolumeRequest, "root_generation", f.probe, strings.Repeat("a", 64))
	s.Phase, s.Clone = phase, ptrRuntimeCheckpointClone(runtimeCheckpointClone(p))
	return s
}

func ptrRuntimeCheckpointClone(v juicefsRuntimeCheckpointClone) *juicefsRuntimeCheckpointClone {
	return &v
}

type runtimeCheckpointFixture struct {
	p        juicefsCheckpointQuiesceRequest
	config   juicefsConfig
	probe    juicefsRuntimeControlResponse
	frozen   bool
	events   []string
	failSeal bool
}

func newRuntimeCheckpointFixture(t *testing.T) (*runtimeCheckpointFixture, juicefsRuntimeCheckpointOps) {
	t.Helper()
	oldAttachment, oldBarrier, oldRuntime := juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsRuntimeCheckpointStateRoot
	root := t.TempDir()
	juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsRuntimeCheckpointStateRoot = filepath.Join(root, "attachments"), filepath.Join(root, "barriers"), filepath.Join(root, "runtime")
	t.Cleanup(func() {
		juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsRuntimeCheckpointStateRoot = oldAttachment, oldBarrier, oldRuntime
	})
	p := juicefsCheckpointQuiesceRequest{juicefsDetachRequest: juicefsDetachRequest{juicefsVolumeRequest: juicefsVolumeRequest{
		CheckpointProtocolVersion: 2, VolumeID: "vol_runtime", OrganizationID: "org_runtime", NamespaceFingerprint: strings.Repeat("a", 64),
		OperationID: "op_quiesce", VolumeGeneration: "1", QuotaBytes: 1 << 30, InodeQuota: 100, CheckpointLeaseID: "lease_runtime",
	}, AttachmentID: "att_runtime", SandboxID: "sbx_runtime", MountPath: "/mnt/runtime", AttachEpoch: 1}, Mode: "rw"}
	meta := juicefsAttachmentMeta{AttachmentID: p.AttachmentID, VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, SandboxID: p.SandboxID,
		MountPath: p.MountPath, Mode: p.Mode, NamespaceFingerprint: p.NamespaceFingerprint, VolumeGeneration: p.VolumeGeneration, AttachEpoch: p.AttachEpoch}
	if err := writeJuiceFSJSON(juicefsAttachmentStatePath(p.AttachmentID), juicefsAttachmentState{Meta: meta, RootMountGeneration: "root_generation", RecoveryState: "active"}); err != nil {
		t.Fatal(err)
	}
	f := &runtimeCheckpointFixture{p: p, config: juicefsConfig{FilesystemUUID: "123e4567-e89b-12d3-a456-426614174001"}, probe: juicefsRuntimeControlResponse{
		ProtocolVersion: 1, RuntimeABI: juicefsRuntimeControlABI, RuntimeVersion: "1.4.1", SourceCommit: juicefsRuntimeSourceCommit,
		ClientGeneration: "123e4567-e89b-12d3-a456-426614174000", ClientPID: 42, FilesystemUUID: "123e4567-e89b-12d3-a456-426614174001", State: "open"}}
	response := func(req juicefsRuntimeControlRequest) juicefsRuntimeControlResponse {
		r := f.probe
		r.Nonce, r.CheckpointLeaseID = req.Nonce, req.CheckpointLeaseID
		switch req.Action {
		case "seal", "status":
			r.State, r.Sealed, r.Drained = "sealed", true, true
		case "release":
			r.State = "released"
		}
		return r
	}
	ops := juicefsRuntimeCheckpointOps{
		config: func(juicefsVolumeRequest) (juicefsConfig, string, juicefsRuntimeControlResponse, error) {
			return f.config, "root_generation", f.probe, nil
		},
		control: func(_ juicefsConfig, req juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
			f.events = append(f.events, req.Action)
			if req.Action == "seal" && f.failSeal {
				return juicefsRuntimeControlResponse{}, errors.New("injected seal failure")
			}
			return response(req), nil
		},
		transport: func(juicefsAttachmentState) error { return nil }, scopePath: func(juicefsAttachmentState) (string, error) { return "/pt-vms.slice/jfs.scope", nil },
		frozen: func(juicefsRuntimeCheckpointFence) (bool, error) { return f.frozen, nil },
		freeze: func(_ juicefsRuntimeCheckpointFence, freeze bool) error {
			f.events = append(f.events, map[bool]string{true: "freeze", false: "thaw"}[freeze])
			f.frozen = freeze
			return nil
		},
		root: func(juicefsConfig, string) error { return nil }, writeAdmission: func(juicefsConfig, string) (func(), error) { return func() {}, nil },
	}
	return f, ops
}

func TestJuiceFSRuntimeCheckpointPersistsSealBeforeSuccess(t *testing.T) {
	f, ops := newRuntimeCheckpointFixture(t)
	if _, err := juicefsCheckpointQuiesceRuntime(f.p, ops); err != nil {
		t.Fatal(err)
	}
	state, err := juicefsReadRuntimeCheckpoint(f.p.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	if state.Phase != "sealed" || len(state.Members) != 1 || !f.frozen {
		t.Fatalf("missing durable sealed membership: %#v frozen=%v", state, f.frozen)
	}
	barrier, err := readJuiceFSCheckpointQuiesceState(f.p.AttachmentID)
	if err != nil || barrier.State != "quiesced" || barrier.RuntimeFence == nil || barrier.RuntimeFence.Drain == nil {
		t.Fatalf("missing durable drain proof: %#v err=%v", barrier, err)
	}
	if strings.Join(f.events, ",") != "freeze,seal" {
		t.Fatalf("unexpected seal order: %v", f.events)
	}
}

func TestJuiceFSRuntimeCheckpointSealFailureLeavesFrozenManualFence(t *testing.T) {
	f, ops := newRuntimeCheckpointFixture(t)
	f.failSeal = true
	if _, err := juicefsCheckpointQuiesceRuntime(f.p, ops); err == nil {
		t.Fatal("accepted an unacknowledged seal")
	}
	state, err := juicefsReadRuntimeCheckpoint(f.p.CheckpointLeaseID)
	if err != nil || len(state.Members) != 1 || state.Phase != "preparing" {
		t.Fatalf("seal failure lost durable member intent: %#v err=%v", state, err)
	}
	barrier, err := readJuiceFSCheckpointQuiesceState(f.p.AttachmentID)
	if err != nil || barrier.State != "freezing" || !f.frozen {
		t.Fatalf("seal failure released writes: %#v frozen=%v err=%v", barrier, f.frozen, err)
	}
	if strings.Contains(strings.Join(f.events, ","), "thaw") {
		t.Fatal("failed seal thawed a fenced writer")
	}
}

func TestJuiceFSRuntimeCheckpointLastResumeReleasesClient(t *testing.T) {
	f, ops := newRuntimeCheckpointFixture(t)
	if _, err := juicefsCheckpointQuiesceRuntime(f.p, ops); err != nil {
		t.Fatal(err)
	}
	resume := f.p
	resume.OperationID, resume.QuiesceOperationID = "op_resume", f.p.OperationID
	if _, err := juicefsCheckpointResumeRuntimeV2(resume, ops); err != nil {
		t.Fatal(err)
	}
	state, err := juicefsReadRuntimeCheckpoint(f.p.CheckpointLeaseID)
	if err != nil || state.Phase != "released" || !state.ClientReleased || !state.Members[0].Resumed {
		t.Fatalf("last member did not release client: %#v err=%v", state, err)
	}
	if strings.Join(f.events, ",") != "freeze,seal,thaw,release" {
		t.Fatalf("unexpected release order: %v", f.events)
	}
}

func TestJuiceFSRuntimeCheckpointGenerationChangeRefusesResume(t *testing.T) {
	f, ops := newRuntimeCheckpointFixture(t)
	if _, err := juicefsCheckpointQuiesceRuntime(f.p, ops); err != nil {
		t.Fatal(err)
	}
	old := ops.config
	ops.config = func(p juicefsVolumeRequest) (juicefsConfig, string, juicefsRuntimeControlResponse, error) {
		c, root, probe, err := old(p)
		probe.ClientGeneration = "123e4567-e89b-12d3-a456-426614174099"
		return c, root, probe, err
	}
	resume := f.p
	resume.OperationID, resume.QuiesceOperationID = "op_resume", f.p.OperationID
	if _, err := juicefsCheckpointResumeRuntimeV2(resume, ops); err == nil {
		t.Fatal("generation change released a sealed checkpoint")
	}
	if !f.frozen || strings.Contains(strings.Join(f.events, ","), "thaw") {
		t.Fatalf("generation change thawed writer: %v", f.events)
	}
}

func TestJuiceFSRuntimePublishRejectsMalformedAndForeignReceipts(t *testing.T) {
	f, ops := newRuntimeCheckpointFixture(t)
	p, s := runtimeCheckpointSnapshot(f), runtimeCheckpointPublicationState(f, runtimeCheckpointSnapshot(f), "cloned")
	ops.control = func(_ juicefsConfig, req juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
		r := f.probe
		r.Nonce, r.CheckpointLeaseID, r.State, r.Sealed, r.Drained, r.Publish = req.Nonce, req.CheckpointLeaseID, "sealed", true, true, []byte("{")
		return r, nil
	}
	if err := juicefsRuntimePublishCheckpointClone(f.config, p, &s, ops); err == nil || s.Published != nil {
		t.Fatal("accepted malformed runtime publication receipt")
	}
	clone := *s.Clone
	foreign := runtimePublishResult(p, clone)
	foreign.FinalInode++
	ops.control = func(_ juicefsConfig, req juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
		return runtimePublishResponse(t, f, req, foreign), nil
	}
	if err := juicefsRuntimePublishCheckpointClone(f.config, p, &s, ops); err == nil || s.Published != nil {
		t.Fatal("accepted foreign runtime publication receipt")
	}
}

func TestJuiceFSRuntimePublishLostReplyRetriesCachedReceiptWithoutClone(t *testing.T) {
	f, ops := newRuntimeCheckpointFixture(t)
	p, s := runtimeCheckpointSnapshot(f), runtimeCheckpointPublicationState(f, runtimeCheckpointSnapshot(f), "cloned")
	clone, calls := *s.Clone, 0
	ops.control = func(_ juicefsConfig, req juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
		if req.Action != "publish" {
			t.Fatalf("unexpected runtime action %q", req.Action)
		}
		calls++
		if calls == 1 {
			return juicefsRuntimeControlResponse{}, errors.New("lost reply after runtime publication")
		}
		return runtimePublishResponse(t, f, req, runtimePublishResult(p, clone)), nil
	}
	if err := juicefsRuntimePublishCheckpointClone(f.config, p, &s, ops); err == nil {
		t.Fatal("lost reply became success without durable receipt")
	}
	if err := juicefsRuntimePublishCheckpointClone(f.config, p, &s, ops); err != nil {
		t.Fatal(err)
	}
	if calls != 2 || s.Published == nil || s.Phase != "published" {
		t.Fatalf("did not recover cached publication: calls=%d state=%+v", calls, s)
	}
}

func TestJuiceFSRuntimePublishPersistFailureNeverClaimsSuccess(t *testing.T) {
	f, ops := newRuntimeCheckpointFixture(t)
	p, s := runtimeCheckpointSnapshot(f), runtimeCheckpointPublicationState(f, runtimeCheckpointSnapshot(f), "cloned")
	clone := *s.Clone
	ops.control = func(_ juicefsConfig, req juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
		return runtimePublishResponse(t, f, req, runtimePublishResult(p, clone)), nil
	}
	badRoot := filepath.Join(t.TempDir(), "not-a-directory")
	if err := os.WriteFile(badRoot, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	oldRoot := juicefsRuntimeCheckpointStateRoot
	juicefsRuntimeCheckpointStateRoot = badRoot
	err := juicefsRuntimePublishCheckpointClone(f.config, p, &s, ops)
	juicefsRuntimeCheckpointStateRoot = oldRoot
	if err == nil {
		t.Fatal("publication receipt persistence failure became success")
	}
}

func TestJuiceFSRuntimePublishReleasedReplayUsesStatusReceipt(t *testing.T) {
	f, ops := newRuntimeCheckpointFixture(t)
	p, s := runtimeCheckpointSnapshot(f), runtimeCheckpointPublicationState(f, runtimeCheckpointSnapshot(f), "released")
	s.ClientReleased = true
	clone := *s.Clone
	ops.control = func(_ juicefsConfig, req juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
		if req.Action != "status" {
			t.Fatalf("released replay retried %q", req.Action)
		}
		r := runtimePublishResponse(t, f, req, runtimePublishResult(p, clone))
		r.State, r.Sealed, r.Drained = "released", false, false
		return r, nil
	}
	if err := juicefsRuntimePublishCheckpointClone(f.config, p, &s, ops); err != nil {
		t.Fatal(err)
	}
	if s.Phase != "released" || s.Published == nil {
		t.Fatalf("released replay did not persist receipt: %+v", s)
	}
}

func TestJuiceFSRuntimeCheckpointReleasedReplaySkipsFrozenAttachmentChecks(t *testing.T) {
	f, ops := newRuntimeCheckpointFixture(t)
	p, s := runtimeCheckpointSnapshot(f), runtimeCheckpointPublicationState(f, runtimeCheckpointSnapshot(f), "released")
	s.ClientReleased = true
	if err := juicefsSaveRuntimeCheckpoint(&s); err != nil {
		t.Fatal(err)
	}
	clone := *s.Clone
	ops.frozen = func(juicefsRuntimeCheckpointFence) (bool, error) {
		t.Fatal("released replay inspected a thawed attachment fence")
		return false, nil
	}
	ops.freeze = func(juicefsRuntimeCheckpointFence, bool) error {
		t.Fatal("released replay changed attachment freeze state")
		return nil
	}
	ops.control = func(_ juicefsConfig, req juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
		if req.Action != "status" {
			t.Fatalf("released retry used %q", req.Action)
		}
		r := runtimePublishResponse(t, f, req, runtimePublishResult(p, clone))
		r.State, r.Sealed, r.Drained = "released", false, false
		return r, nil
	}
	old := juicefsRuntimeCheckpointIO
	juicefsRuntimeCheckpointIO = ops
	t.Cleanup(func() { juicefsRuntimeCheckpointIO = old })
	if err := juicefsRuntimeCheckpointCloneSnapshot(p); err != nil {
		t.Fatal(err)
	}
	got, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil || got.Published == nil || got.Phase != "released" {
		t.Fatalf("released retry did not save receipt: %+v err=%v", got, err)
	}
}

func TestJuiceFSRuntimePublishedEvidenceSurvivesRuntimeReplacementAndRejectsImmutableMutation(t *testing.T) {
	f, _ := newRuntimeCheckpointFixture(t)
	p := runtimeCheckpointSnapshot(f)
	s := runtimeCheckpointPublicationState(f, p, "released")
	s.ClientReleased = true
	s.Clone.CompletedAt = time.Now().UTC()
	published := runtimePublishResult(p, *s.Clone)
	s.Published = &juicefsRuntimeCheckpointPublication{SnapshotID: p.SnapshotID, OperationID: p.OperationID, SourceGeneration: p.SourceGeneration, CompletedAt: time.Now().UTC(), Result: published}
	if err := juicefsSaveRuntimeCheckpoint(&s); err != nil {
		t.Fatal(err)
	}
	if result, err := juicefsRuntimeCheckpointPublishedEvidence(p); err != nil || result["published"] != true {
		t.Fatalf("durable published evidence did not replay after runtime replacement: result=%#v err=%v", result, err)
	}
	wrongQuota := p
	wrongQuota.QuotaBytes += 1 << 30
	if _, err := juicefsRuntimeCheckpointPublishedEvidence(wrongQuota); err == nil {
		t.Fatal("publication evidence accepted a different original request quota")
	}
	wrongLease := p
	wrongLease.CheckpointLeaseID = "lease_other"
	if _, err := juicefsRuntimeCheckpointPublishedEvidenceForState(&wrongLease, s); err == nil {
		t.Fatal("pure publication evidence accepted a request for another checkpoint lease")
	}
	mutations := map[string]func(*juicefsRuntimeCheckpointState){
		"volume":                      func(s *juicefsRuntimeCheckpointState) { s.VolumeID = "other" },
		"organization":                func(s *juicefsRuntimeCheckpointState) { s.OrganizationID = "other" },
		"namespace":                   func(s *juicefsRuntimeCheckpointState) { s.NamespaceFingerprint = strings.Repeat("b", 64) },
		"generation":                  func(s *juicefsRuntimeCheckpointState) { s.VolumeGeneration = "2" },
		"phase":                       func(s *juicefsRuntimeCheckpointState) { s.Phase = "cloned" },
		"clone snapshot":              func(s *juicefsRuntimeCheckpointState) { s.Clone.SnapshotID = "other" },
		"clone operation":             func(s *juicefsRuntimeCheckpointState) { s.Clone.OperationID = "other" },
		"clone source generation":     func(s *juicefsRuntimeCheckpointState) { s.Clone.SourceGeneration++ },
		"clone source path":           func(s *juicefsRuntimeCheckpointState) { s.Clone.Result.SourcePath = "other" },
		"clone destination path":      func(s *juicefsRuntimeCheckpointState) { s.Clone.Result.DestinationPath = "other" },
		"clone completed":             func(s *juicefsRuntimeCheckpointState) { s.Clone.Result.Completed = false },
		"source summary bytes":        func(s *juicefsRuntimeCheckpointState) { s.Clone.Result.SourceSummary.Bytes++ },
		"source summary directories":  func(s *juicefsRuntimeCheckpointState) { s.Clone.Result.SourceSummary.Directories++ },
		"source summary files":        func(s *juicefsRuntimeCheckpointState) { s.Clone.Result.SourceSummary.Files++ },
		"published snapshot":          func(s *juicefsRuntimeCheckpointState) { s.Published.SnapshotID = "other" },
		"published operation":         func(s *juicefsRuntimeCheckpointState) { s.Published.OperationID = "other" },
		"published source generation": func(s *juicefsRuntimeCheckpointState) { s.Published.SourceGeneration++ },
		"published completed":         func(s *juicefsRuntimeCheckpointState) { s.Published.Result.Completed = false },
		"quota":                       func(s *juicefsRuntimeCheckpointState) { s.Published.Result.QuotaBytes += 1 << 30 },
		"inode quota":                 func(s *juicefsRuntimeCheckpointState) { s.Published.Result.InodeQuota++ },
		"final inode":                 func(s *juicefsRuntimeCheckpointState) { s.Published.Result.FinalInode++ },
		"final summary":               func(s *juicefsRuntimeCheckpointState) { s.Published.Result.FinalSummary.Files++ },
		"logical bytes":               func(s *juicefsRuntimeCheckpointState) { s.Published.Result.LogicalBytes++ },
		"inodes":                      func(s *juicefsRuntimeCheckpointState) { s.Published.Result.Inodes++ },
	}
	for name, mutate := range mutations {
		t.Run(name, func(t *testing.T) {
			var altered juicefsRuntimeCheckpointState
			body, _ := json.Marshal(s)
			if err := json.Unmarshal(body, &altered); err != nil {
				t.Fatal(err)
			}
			mutate(&altered)
			if err := juicefsSaveRuntimeCheckpoint(&altered); err != nil {
				t.Fatal(err)
			}
			if _, err := juicefsRuntimeCheckpointPublishedEvidence(p); err == nil {
				t.Fatal("accepted a mutated immutable publication receipt")
			}
			if err := juicefsSaveRuntimeCheckpoint(&s); err != nil {
				t.Fatal(err)
			}
		})
	}
}
