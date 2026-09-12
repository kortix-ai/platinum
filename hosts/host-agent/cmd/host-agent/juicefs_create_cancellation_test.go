package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

type juicefsCreateCancellationFixture struct {
	request           juicefsOperationStatusRequest
	receipt           juicefsOperationReceipt
	config            juicefsConfig
	proofs, rootReads int
	namespaceErr      bool
	rootChanged       bool
	writer            bool
	quotaOutput       []byte
	quotaErr          bool
	beforeFinalRead   func()
}

func newJuiceFSCreateCancellationFixture(t *testing.T) *juicefsCreateCancellationFixture {
	t.Helper()
	oldRoot, oldRuntime := juicefsOperationStateRoot, juicefsCreateCancellationOperations
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot, juicefsCreateCancellationOperations = oldRoot, oldRuntime })
	f := &juicefsCreateCancellationFixture{
		receipt: juicefsOperationReceipt{
			OperationID: "op_failed_create", Kind: "create", CommandOp: "volume.juicefs_create", State: "started",
			OrganizationID: "org_failed_create", VolumeID: "vol_failed_create", VolumeGeneration: "1",
			NamespaceFingerprint: strings.Repeat("a", 64), ProjectQuotaBytes: 1 << 30, ProjectInodeQuota: 1000,
			UpdatedAt: time.Now().UTC(),
		},
		config: juicefsConfig{MountRoot: t.TempDir()},
	}
	r := f.receipt
	f.request = juicefsOperationStatusRequest{
		CancelUnmaterialized: true, OperationID: r.OperationID, Kind: r.Kind, OrganizationID: r.OrganizationID,
		VolumeID: r.VolumeID, VolumeGeneration: json.RawMessage(`1`), NamespaceFingerprint: r.NamespaceFingerprint,
		FilesystemRecoveryIncidentID: "incident_failed_create", FilesystemRecoveryLeaseID: "lease_failed_create",
	}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
		t.Fatal(err)
	}
	juicefsCreateCancellationOperations = juicefsCreateCancellationRuntime{
		namespace: func(p juicefsVolumeRequest) (juicefsConfig, error) {
			f.proofs++
			if p.OperationID != r.OperationID || p.VolumeID != r.VolumeID || p.OrganizationID != r.OrganizationID || p.VolumeGeneration != r.VolumeGeneration || p.NamespaceFingerprint != r.NamespaceFingerprint || p.QuotaBytes != r.ProjectQuotaBytes || p.InodeQuota != r.ProjectInodeQuota {
				t.Fatal("cancellation proof substituted original create authority")
			}
			if f.namespaceErr {
				return juicefsConfig{}, errors.New("private backend namespace error")
			}
			return f.config, nil
		},
		rootGeneration: func(juicefsConfig) (string, error) {
			f.rootReads++
			if f.rootReads%2 == 0 {
				if f.beforeFinalRead != nil {
					f.beforeFinalRead()
				}
				if f.rootChanged {
					return "root_replaced", nil
				}
			}
			return "root_original", nil
		},
		fences: func(juicefsConfig, juicefsVolumeRequest) error {
			if f.writer {
				return errors.New("private writer marker details")
			}
			return nil
		},
		absent: func(c juicefsConfig, p juicefsVolumeRequest) (bool, error) {
			return juicefsCanonicalVolumeAbsent(c, p.OrganizationID, p.VolumeID)
		},
		quotaAbsent: func(_ juicefsConfig, p juicefsVolumeRequest) error {
			if f.quotaErr {
				return errors.New("private metadata list failure")
			}
			return juicefsQuotaMetadataAbsenceOutput(f.quotaOutput, "/orgs/"+p.OrganizationID+"/volumes/"+p.VolumeID)
		},
	}
	return f
}

func (f *juicefsCreateCancellationFixture) readReceipt(t *testing.T) juicefsOperationReceipt {
	t.Helper()
	var r juicefsOperationReceipt
	if err := readJuiceFSJSON(juicefsOperationReceiptPath(f.receipt.OperationID), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestJuiceFSUnmaterializedCreateCancellationPermanentlyFencesDelayedExecutor(t *testing.T) {
	f := newJuiceFSCreateCancellationFixture(t)
	status, err := juicefsOperationStatusWithResume(f.request)
	if err != nil || status["state"] != "cancelled" || status["operationId"] != f.receipt.OperationID || status["kind"] != "create" {
		t.Fatalf("exact no-effect proof did not cancel original operation: %+v %v", status, err)
	}
	want := juicefsCreateCancellationResult(f.receipt, f.request)
	if !reflect.DeepEqual(status["result"], want) {
		t.Fatalf("cancellation proof lost original identity or recovery epoch: %+v", status)
	}
	r := f.readReceipt(t)
	if !juicefsCancelledCreateReceiptValid(r) || !reflect.DeepEqual(r.Result, want) || r.Resolution != "" {
		t.Fatal("cancellation was not durably recorded as an exact immutable tombstone")
	}
	payload, _ := json.Marshal(map[string]any{
		"operationId": r.OperationID, "volumeId": r.VolumeID, "organizationId": r.OrganizationID,
		"namespaceFingerprint": r.NamespaceFingerprint, "volumeGeneration": r.VolumeGeneration,
		"quotaBytes": r.ProjectQuotaBytes, "inodeQuota": r.ProjectInodeQuota,
	})
	if result, handled, err := juicefsRecoverReceiptReplay(r.CommandOp, payload); !handled || !errors.Is(err, errJuiceFSCreateCancelled) || result != nil {
		t.Fatalf("delayed original create escaped cancellation or returned create success: %+v %v %v", result, handled, err)
	}
	if err := juicefsPersistOperationIntent(r.CommandOp, payload); err == nil {
		t.Fatal("delayed intent replaced a cancellation tombstone")
	}
	if _, err := createJuiceFSVolume(r.VolumeID, r.OrganizationID, r.ProjectQuotaBytes, r.ProjectInodeQuota, r.NamespaceFingerprint, r.OperationID); !errors.Is(err, errJuiceFSCreateCancelled) {
		t.Fatalf("direct create handler crossed the cancellation guard: %v", err)
	}
	r.State, r.Result = "succeeded", map[string]any{"volumeId": r.VolumeID}
	if err := juicefsWriteOperationReceipt(r); err == nil {
		t.Fatal("late create completion overwrote a cancellation tombstone")
	}
	if status, err := juicefsOperationStatus(f.request.OperationID); err != nil || status["state"] != "cancelled" || !reflect.DeepEqual(status["result"], want) {
		t.Fatalf("ordinary status lost the immutable cancellation receipt: %+v %v", status, err)
	}
}

func TestJuiceFSCancelledCreateProducerIsRetainedByAbsenceInventory(t *testing.T) {
	f := newJuiceFSCreateCancellationFixture(t)
	oldAttachment, oldBarrier, oldCheckpoint, oldAbort := juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot
	oldQuota, oldGitQuota, oldGitWriters := juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot, juicefsGitWriterManifestRoot
	oldRoot, oldIncidents := juicefsRootRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot
	juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot = t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot, juicefsGitWriterManifestRoot = t.TempDir(), t.TempDir(), t.TempDir()
	juicefsRootRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot = t.TempDir(), t.TempDir()
	t.Cleanup(func() {
		juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot = oldAttachment, oldBarrier, oldCheckpoint, oldAbort
		juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot, juicefsGitWriterManifestRoot = oldQuota, oldGitQuota, oldGitWriters
		juicefsRootRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot = oldRoot, oldIncidents
	})

	status, err := juicefsOperationStatusWithResume(f.request)
	if err != nil || status["state"] != "cancelled" {
		t.Fatalf("actual cancellation producer did not publish tombstone: %+v %v", status, err)
	}
	raw, err := os.ReadFile(juicefsOperationReceiptPath(f.receipt.OperationID))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsReadOperationReplayReceipt(f.receipt.OperationID); err != nil {
		t.Fatalf("read-only replay rejected producer tombstone: %v", err)
	}
	if err := juicefsRecoveryAbsenceTypedJournal("operations", f.receipt.OperationID, raw); err != nil {
		t.Fatalf("typed absence inventory rejected producer tombstone: %v", err)
	}

	counts, entries, digest, err := juicefsRecoveryAbsenceInventory()
	if err != nil {
		t.Fatalf("complete absence inventory rejected producer tombstone: %v", err)
	}
	fingerprint := juicefsRecoveryAbsenceDeclarationFingerprint(raw)
	wantEntry := "operations/" + f.receipt.OperationID + ".json/" + fingerprint
	if counts["operations"] != 1 || len(entries) != 1 || entries[0] != wantEntry {
		t.Fatalf("inventory did not retain exact cancellation bytes: counts=%#v entries=%#v", counts, entries)
	}
	wantDigest := sha256.Sum256([]byte(wantEntry))
	if digest != hex.EncodeToString(wantDigest[:]) {
		t.Fatalf("inventory digest=%q want exact tombstone digest=%x", digest, wantDigest)
	}

	payload, _ := json.Marshal(map[string]any{
		"operationId": f.receipt.OperationID, "volumeId": f.receipt.VolumeID, "organizationId": f.receipt.OrganizationID,
		"namespaceFingerprint": f.receipt.NamespaceFingerprint, "volumeGeneration": f.receipt.VolumeGeneration,
		"quotaBytes": f.receipt.ProjectQuotaBytes, "inodeQuota": f.receipt.ProjectInodeQuota,
	})
	if result, handled, err := juicefsRecoverReceiptReplay(f.receipt.CommandOp, payload); !handled || !errors.Is(err, errJuiceFSCreateCancelled) || result != nil {
		t.Fatalf("inventory acceptance changed delayed-create cancellation: %+v %v %v", result, handled, err)
	}
	if err := juicefsPersistOperationIntent(f.receipt.CommandOp, payload); err == nil {
		t.Fatal("inventory acceptance allowed delayed intent to replace cancellation tombstone")
	}
	if _, err := createJuiceFSVolume(f.receipt.VolumeID, f.receipt.OrganizationID, f.receipt.ProjectQuotaBytes, f.receipt.ProjectInodeQuota, f.receipt.NamespaceFingerprint, f.receipt.OperationID); !errors.Is(err, errJuiceFSCreateCancelled) {
		t.Fatalf("inventory acceptance crossed original-create cancellation guard: %v", err)
	}
}

func TestJuiceFSOperationReceiptStateValidatorRejectsMalformedShapes(t *testing.T) {
	f := newJuiceFSCreateCancellationFixture(t)
	valid := f.receipt
	valid.State, valid.Result = "cancelled", juicefsCreateCancellationResult(valid, f.request)
	clone := func() juicefsOperationReceipt {
		r := valid
		r.Result = make(map[string]any, len(valid.Result))
		for key, value := range valid.Result {
			r.Result[key] = value
		}
		return r
	}
	for name, mutate := range map[string]func(*juicefsOperationReceipt){
		"cancelled non-create kind":        func(r *juicefsOperationReceipt) { r.Kind = "delete" },
		"cancelled non-create command":     func(r *juicefsOperationReceipt) { r.CommandOp = "volume.juicefs_delete" },
		"missing original operation":       func(r *juicefsOperationReceipt) { delete(r.Result, "originalOperationId") },
		"substituted original operation":   func(r *juicefsOperationReceipt) { r.Result["originalOperationId"] = "op_other" },
		"mismatched volume":                func(r *juicefsOperationReceipt) { r.VolumeID = "vol_other" },
		"mismatched organization":          func(r *juicefsOperationReceipt) { r.OrganizationID = "org_other" },
		"mismatched generation":            func(r *juicefsOperationReceipt) { r.VolumeGeneration = "2" },
		"mismatched namespace":             func(r *juicefsOperationReceipt) { r.NamespaceFingerprint = strings.Repeat("b", 64) },
		"missing unmaterialized":           func(r *juicefsOperationReceipt) { delete(r.Result, "unmaterialized") },
		"missing cancelled":                func(r *juicefsOperationReceipt) { delete(r.Result, "cancelled") },
		"invalid recovery incident":        func(r *juicefsOperationReceipt) { r.Result["filesystemRecoveryIncidentId"] = "../incident" },
		"invalid recovery lease":           func(r *juicefsOperationReceipt) { r.Result["filesystemRecoveryLeaseId"] = "../lease" },
		"nonempty cancellation resolution": func(r *juicefsOperationReceipt) { r.Resolution = "namespace_mutation" },
		"mutated filename":                 func(r *juicefsOperationReceipt) { /* expected ID is changed below */ },
		"started with result":              func(r *juicefsOperationReceipt) { r.State = "started" },
		"manual with result":               func(r *juicefsOperationReceipt) { r.State, r.Resolution = "manual_required", "namespace_mutation" },
		"manual without resolution":        func(r *juicefsOperationReceipt) { r.State, r.Result, r.Resolution = "manual_required", nil, "" },
		"succeeded without result":         func(r *juicefsOperationReceipt) { r.State, r.Result = "succeeded", nil },
	} {
		t.Run(name, func(t *testing.T) {
			r := clone()
			mutate(&r)
			expectedID := r.OperationID
			if name == "mutated filename" {
				expectedID = "op_other"
			}
			if err := juicefsOperationReceiptStateValid(r, expectedID); err == nil {
				t.Fatal("malformed receipt shape unexpectedly accepted")
			}
		})
	}
}

func TestJuiceFSCreateCancellationRequiresExactReceiptAndExplicitEpoch(t *testing.T) {
	f := newJuiceFSCreateCancellationFixture(t)
	for name, mutate := range map[string]func(*juicefsOperationStatusRequest){
		"no cancellation":  func(p *juicefsOperationStatusRequest) { p.CancelUnmaterialized = false },
		"manual retry":     func(p *juicefsOperationStatusRequest) { p.ResumeManual = true },
		"delete authority": func(p *juicefsOperationStatusRequest) { p.DeleteLeaseID = p.OperationID },
		"operation":        func(p *juicefsOperationStatusRequest) { p.OperationID = "op_other" },
		"kind":             func(p *juicefsOperationStatusRequest) { p.Kind = "delete" },
		"organization":     func(p *juicefsOperationStatusRequest) { p.OrganizationID = "org_other" },
		"volume":           func(p *juicefsOperationStatusRequest) { p.VolumeID = "vol_other" },
		"generation":       func(p *juicefsOperationStatusRequest) { p.VolumeGeneration = json.RawMessage(`2`) },
		"no generation":    func(p *juicefsOperationStatusRequest) { p.VolumeGeneration = nil },
		"zero generation":  func(p *juicefsOperationStatusRequest) { p.VolumeGeneration = json.RawMessage(`0`) },
		"namespace":        func(p *juicefsOperationStatusRequest) { p.NamespaceFingerprint = strings.Repeat("b", 64) },
		"no namespace":     func(p *juicefsOperationStatusRequest) { p.NamespaceFingerprint = "" },
		"attachment":       func(p *juicefsOperationStatusRequest) { p.AttachmentID = "att_other" },
		"attach epoch":     func(p *juicefsOperationStatusRequest) { p.AttachEpoch = 1 },
		"snapshot":         func(p *juicefsOperationStatusRequest) { p.SnapshotID = "snap_other" },
		"checkpoint":       func(p *juicefsOperationStatusRequest) { p.CheckpointLeaseID = "checkpoint_other" },
		"quiesce":          func(p *juicefsOperationStatusRequest) { p.QuiesceOperationID = "quiesce_other" },
		"no incident":      func(p *juicefsOperationStatusRequest) { p.FilesystemRecoveryIncidentID = "" },
		"unsafe incident":  func(p *juicefsOperationStatusRequest) { p.FilesystemRecoveryIncidentID = "../incident" },
		"no lease":         func(p *juicefsOperationStatusRequest) { p.FilesystemRecoveryLeaseID = "" },
		"unsafe lease":     func(p *juicefsOperationStatusRequest) { p.FilesystemRecoveryLeaseID = "../lease" },
	} {
		t.Run(name, func(t *testing.T) {
			p := f.request
			mutate(&p)
			if _, err := juicefsCancelUnmaterializedCreate(p); err == nil || f.proofs != 0 {
				t.Fatal("mismatched authority reached physical cancellation proof")
			}
			if f.readReceipt(t).State != "started" {
				t.Fatal("rejected cancellation changed original receipt")
			}
		})
	}
}

func TestJuiceFSCreateCancellationExcludesActiveOriginalExecutor(t *testing.T) {
	f := newJuiceFSCreateCancellationFixture(t)
	payload, _ := json.Marshal(map[string]any{"operationId": f.request.OperationID})
	unlock := juicefsCreateCommandExecutionLock("volume.juicefs_create", payload)
	status, err := juicefsOperationStatusWithResume(f.request)
	unlock()
	if err == nil || !juicefsIsPostEffectUncertain(err) || status != nil || f.proofs != 0 || f.readReceipt(t).State != "started" {
		t.Fatalf("cancellation raced an active original executor: %+v %v", status, err)
	}
	if status, err := juicefsOperationStatusWithResume(f.request); err != nil || status["state"] != "cancelled" {
		t.Fatalf("quiescent original executor stayed permanently blocked: %+v %v", status, err)
	}
}

func TestJuiceFSCreateCancellationRefusesPartialUnknownOrChangedProof(t *testing.T) {
	for _, mode := range []string{"namespace", "writer", "directory", "symlink", "quota", "snapshot quota", "orphan quota", "quota read", "root changed", "succeeded", "late success", "receipt changed", "bad quota"} {
		t.Run(mode, func(t *testing.T) {
			f := newJuiceFSCreateCancellationFixture(t)
			path := juicefsVolumeDir(f.config, f.receipt.OrganizationID, f.receipt.VolumeID)
			switch mode {
			case "namespace":
				f.namespaceErr = true
			case "writer":
				f.writer = true
			case "directory":
				if err := os.MkdirAll(filepath.Join(path, "live"), 0700); err != nil {
					t.Fatal(err)
				}
			case "symlink":
				if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(t.TempDir(), path); err != nil {
					t.Fatal(err)
				}
			case "quota":
				f.quotaOutput = juicefsQuotaInventoryFixture(juicefsInternalPath(f.receipt.OrganizationID, f.receipt.VolumeID))
			case "snapshot quota":
				f.quotaOutput = juicefsQuotaInventoryFixture("/orgs/" + f.receipt.OrganizationID + "/volumes/" + f.receipt.VolumeID + "/versions/snap_old")
			case "orphan quota":
				f.quotaOutput = juicefsQuotaInventoryFixture("inode:987")
			case "quota read":
				f.quotaErr = true
			case "root changed":
				f.rootChanged = true
			case "succeeded":
				r := f.receipt
				r.State, r.Result = "succeeded", map[string]any{"volumeId": r.VolumeID}
				if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
					t.Fatal(err)
				}
			case "late success", "receipt changed":
				f.beforeFinalRead = func() {
					r := f.receipt
					if mode == "late success" {
						r.State, r.Result = "succeeded", map[string]any{"volumeId": r.VolumeID}
					} else {
						r.ProjectInodeQuota++
					}
					if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
						t.Fatal(err)
					}
				}
			case "bad quota":
				r := f.receipt
				r.ProjectInodeQuota = 0
				if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
					t.Fatal(err)
				}
			}
			status, err := juicefsOperationStatusWithResume(f.request)
			if err != nil || status["state"] != "manual_required" || status["resolution"] != "namespace_mutation" || status["result"] != nil {
				t.Fatalf("unproven cancellation did not keep its bounded fence: %+v %v", status, err)
			}
			encoded, _ := json.Marshal(status)
			if strings.Contains(string(encoded), "private") || strings.Contains(string(encoded), f.config.MountRoot) {
				t.Fatal("cancellation refusal leaked private diagnostics")
			}
			if r := f.readReceipt(t); r.State == "cancelled" || ((mode == "succeeded" || mode == "late success") && r.State != "succeeded") {
				t.Fatal("unproven cancellation mutated original terminal authority")
			}
			if mode == "directory" || mode == "symlink" {
				if _, err := os.Lstat(path); err != nil {
					t.Fatal("no-effect proof removed existing shared namespace data")
				}
			}
		})
	}
}

func TestJuiceFSCreateCancellationReplayReprovesCurrentAbsenceAndEpoch(t *testing.T) {
	f := newJuiceFSCreateCancellationFixture(t)
	if _, err := juicefsOperationStatusWithResume(f.request); err != nil {
		t.Fatal(err)
	}
	tombstone, err := os.ReadFile(juicefsOperationReceiptPath(f.receipt.OperationID))
	if err != nil {
		t.Fatal(err)
	}
	p := f.request
	p.FilesystemRecoveryIncidentID, p.FilesystemRecoveryLeaseID = "incident_new", "lease_new"
	status, err := juicefsOperationStatusWithResume(p)
	if err != nil || status["state"] != "cancelled" || !reflect.DeepEqual(status["result"], juicefsCreateCancellationResult(f.receipt, p)) || f.proofs != 2 {
		t.Fatalf("explicit replay reused stale proof or epoch: %+v %v", status, err)
	}
	after, _ := os.ReadFile(juicefsOperationReceiptPath(f.receipt.OperationID))
	if !bytes.Equal(tombstone, after) {
		t.Fatal("new proof epoch rewrote original cancellation tombstone")
	}
	if err := os.MkdirAll(juicefsVolumeDir(f.config, f.receipt.OrganizationID, f.receipt.VolumeID), 0700); err != nil {
		t.Fatal(err)
	}
	status, err = juicefsOperationStatusWithResume(p)
	if err != nil || status["state"] != "manual_required" || status["result"] != nil || f.proofs != 3 {
		t.Fatalf("historical cancellation hid recreated namespace data: %+v %v", status, err)
	}
	after, _ = os.ReadFile(juicefsOperationReceiptPath(f.receipt.OperationID))
	if !bytes.Equal(tombstone, after) {
		t.Fatal("refused fresh proof rewrote original cancellation tombstone")
	}
}

func TestJuiceFSCancelledCreateReceiptRequiresDurableEpochAuthority(t *testing.T) {
	f := newJuiceFSCreateCancellationFixture(t)
	r := f.receipt
	r.State, r.Result = "cancelled", juicefsCreateCancellationResult(r, f.request)
	for _, key := range []string{"filesystemRecoveryIncidentId", "filesystemRecoveryLeaseId", "originalOperationId", "namespaceFingerprint"} {
		t.Run(key, func(t *testing.T) {
			original := r.Result[key]
			delete(r.Result, key)
			if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
				t.Fatal(err)
			}
			if _, err := juicefsReadOperationReplayReceipt(r.OperationID); err == nil {
				t.Fatal("incomplete tombstone was accepted as authoritative cancellation")
			}
			if err := juicefsCreateAdmissionNotCancelled(r.OperationID); !errors.Is(err, errJuiceFSCreateCancelled) {
				t.Fatal("corrupt tombstone allowed original create to execute")
			}
			r.Result[key] = original
		})
	}
}

func TestJuiceFSOriginalCreateExecutionLockPrecedesIntentAndMutation(t *testing.T) {
	source, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	text := string(source)
	start := strings.Index(text, "defer juicefsCreateCommandExecutionLock(c.Op, c.Payload)()")
	replay := strings.Index(text, "juicefsRecoverReceiptReplay(c.Op, c.Payload)")
	intent := strings.Index(text, "juicefsPersistOperationIntent(c.Op, c.Payload)")
	if start < 0 || replay <= start || intent <= replay {
		t.Fatal("original-create exclusion no longer covers replay and intent before side effects")
	}
}
