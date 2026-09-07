package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
)

// These are evidence readers, not cleanup hooks. A terminal record remains
// valuable after closure and is admitted only after its former transport has
// been independently proved absent.
var juicefsClosureSandboxAbsent = juicefsDetachSandboxAbsent
var juicefsClosureAttachmentDevicePresent = juicefsCHDevicePresent
var juicefsClosureCanonicalConfig = juicefsConfigFromEnv
var juicefsClosureRootGeneration = juicefsRootMountGeneration

// juicefsClosureWriterScratch recognizes only the regular, uncommitted name
// shape made by writeJuiceFSJSON: <state-id>.json.<CreateTemp nonce>.tmp.
// A scratch file is never evidence and is deliberately retained for ordinary
// filesystem cleanup; all other names, including symlinks and malformed
// committed .json records, remain a fail-closed closure blocker.
func juicefsClosureWriterScratch(entry os.DirEntry) bool {
	if entry.IsDir() || entry.Type()&os.ModeSymlink != 0 {
		return false
	}
	stem, ok := strings.CutSuffix(entry.Name(), ".tmp")
	if !ok {
		return false
	}
	id, nonce, ok := strings.Cut(stem, ".json.")
	if !ok || validateSharedID("JuiceFS closure scratch identity", id) != nil || nonce == "" {
		return false
	}
	for _, digit := range nonce {
		if digit < '0' || digit > '9' {
			return false
		}
	}
	info, err := entry.Info()
	return err == nil && info.Mode().IsRegular() && info.Mode()&os.ModeSymlink == 0
}

// juicefsClosureOperationJournalEntries returns committed operation receipts
// after recognizing the one durable subdirectory owned by volume deletion.
// Delete progress is never closure authority by itself: every record must bind
// exactly to an already-succeeded delete receipt. In particular, an interrupted
// progress write or an unresolved parent remains a fail-closed closure blocker.
// This reader intentionally performs no recovery, deletion, or retirement.
func juicefsClosureOperationJournalEntries() ([]os.DirEntry, error) {
	entries, err := os.ReadDir(juicefsOperationStateRoot)
	if err != nil {
		return nil, errors.New("JuiceFS closure operation journal is unreadable")
	}
	committed := make([]os.DirEntry, 0, len(entries))
	for _, entry := range entries {
		if entry.Name() != "delete-progress" {
			committed = append(committed, entry)
			continue
		}
		if err := juicefsClosureCompletedDeleteProgress(entry); err != nil {
			return nil, err
		}
	}
	return committed, nil
}

// juicefsClosureCompletedDeleteProgress admits only completed, immutable
// delete progress records whose parent succeeded receipt proves the same
// operation. An empty directory is harmless: it has no operation authority and
// can be left by an interrupted directory creation before the first write.
func juicefsClosureCompletedDeleteProgress(entry os.DirEntry) error {
	if entry.Name() != "delete-progress" {
		return errors.New("JuiceFS closure delete progress directory is malformed")
	}
	path := filepath.Join(juicefsOperationStateRoot, "delete-progress")
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("JuiceFS closure delete progress directory is unsafe")
	}
	progressEntries, err := os.ReadDir(path)
	if err != nil {
		return errors.New("JuiceFS closure delete progress directory is unreadable")
	}
	for _, progressEntry := range progressEntries {
		if !strings.HasSuffix(progressEntry.Name(), ".json") {
			return errors.New("JuiceFS closure delete progress record is malformed")
		}
		operationID := strings.TrimSuffix(progressEntry.Name(), ".json")
		if validateSharedID("operation_id", operationID) != nil {
			return errors.New("JuiceFS closure delete progress record is malformed")
		}
		progressPath := filepath.Join(path, progressEntry.Name())
		progressInfo, err := os.Lstat(progressPath)
		if err != nil || !progressInfo.Mode().IsRegular() || progressInfo.Mode()&os.ModeSymlink != 0 {
			return errors.New("JuiceFS closure delete progress record is unsafe")
		}
		var progress juicefsDeleteProgress
		if err := readJuiceFSJSON(progressPath, &progress); err != nil || progress.OperationID != operationID || progress.DeleteLeaseID != operationID || progress.Stage != "complete" {
			return errors.New("JuiceFS closure delete progress record is not terminal")
		}
		parent, err := juicefsReadOperationReplayReceipt(operationID)
		if err != nil || parent.Kind != "delete" || parent.CommandOp != "volume.juicefs_delete" || parent.State != "succeeded" || !juicefsHistoricalDeleteProofResultValid(parent.Result, parent) {
			return errors.New("JuiceFS closure delete progress parent receipt is unresolved")
		}
		request := juicefsDeleteRequestFromReceipt(parent)
		request.DeleteLeaseID = progress.DeleteLeaseID
		if request.validated(true) != nil || !juicefsRuntimeHex64(request.NamespaceFingerprint) || !juicefsDeleteProgressMatches(progress, request) {
			return errors.New("JuiceFS closure delete progress identity is not exact")
		}
	}
	return nil
}

func juicefsClosureTerminalAttachment(state juicefsAttachmentState, fileID string) error {
	m := state.Meta
	if state.RecoveryState != "detached" || state.Generation == 0 || m.AttachmentID != fileID ||
		validateJuiceFSIDs(map[string]string{"attachment_id": m.AttachmentID, "volume_id": m.VolumeID, "organization_id": m.OrganizationID, "sandbox_id": m.SandboxID, "operation_id": m.OperationID}) != nil ||
		validateSharedMountPath(m.MountPath) != nil || validateSharedSubpath(m.Subpath) != nil ||
		(m.Mode != "ro" && m.Mode != "rw") || m.AttachEpoch < 1 {
		return errors.New("JuiceFS closure attachment journal is not an exact terminal identity")
	}
	if _, err := juicefsCanonicalDecimal([]byte(m.VolumeGeneration)); err != nil || !juicefsRuntimeHex64(m.NamespaceFingerprint) {
		return errors.New("JuiceFS closure attachment journal has invalid terminal generation")
	}
	if _, active := juicefsVolumes.Load(m.AttachmentID); active {
		return errors.New("JuiceFS closure terminal attachment remains active in memory")
	}
	if err := juicefsProveAttachmentScopeAbsent(m.AttachmentID); err != nil {
		return errors.New("JuiceFS closure terminal attachment scope absence is not proven")
	}
	export := filepath.Join(juicefsAttachmentRoot, m.AttachmentID, "export")
	if _, _, mounted, err := juicefsAttachmentExportMountState(export); err != nil || mounted {
		return errors.New("JuiceFS closure terminal attachment export absence is not proven")
	}
	vmsMu.Lock()
	vm := vms[m.SandboxID]
	api := ""
	if vm != nil {
		api = vm.apiSock
	}
	vmsMu.Unlock()
	if api == "" {
		if !juicefsClosureSandboxAbsent(m.SandboxID) {
			return errors.New("JuiceFS closure terminal attachment guest absence is not proven")
		}
		return nil
	}
	present, err := juicefsClosureAttachmentDevicePresent(api, m.AttachmentID)
	if err != nil || present {
		return errors.New("JuiceFS closure terminal attachment device absence is not proven")
	}
	return nil
}

func juicefsClosureAttachmentJournals() error {
	entries, err := os.ReadDir(juicefsAttachmentRoot)
	if err != nil {
		return errors.New("JuiceFS closure local journal is unreadable")
	}
	states := map[string]juicefsAttachmentState{}
	for _, e := range entries {
		if e.IsDir() {
			continue // paired plumbing is checked after its state record.
		}
		if juicefsClosureWriterScratch(e) {
			continue
		}
		if !strings.HasSuffix(e.Name(), ".json") {
			return errors.New("JuiceFS closure local journal is malformed")
		}
		id := strings.TrimSuffix(e.Name(), ".json")
		if id == "" {
			return errors.New("JuiceFS closure local journal is malformed")
		}
		var state juicefsAttachmentState
		if err := readJuiceFSJSON(filepath.Join(juicefsAttachmentRoot, e.Name()), &state); err != nil {
			return errors.New("JuiceFS closure local journal is unreadable")
		}
		if err := juicefsClosureTerminalAttachment(state, id); err != nil {
			return err
		}
		states[id] = state
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		if _, ok := states[e.Name()]; !ok {
			return errors.New("JuiceFS closure local attachment plumbing is unpaired")
		}
		children, err := os.ReadDir(filepath.Join(juicefsAttachmentRoot, e.Name()))
		if err != nil || len(children) != 1 || children[0].Name() != "export" || !children[0].IsDir() {
			return errors.New("JuiceFS closure local attachment plumbing is malformed")
		}
	}
	return nil
}

// A legacy deleted guest can retain its checkpoint barrier after the exact
// resume completed. It is terminal evidence only when both the original
// barrier and the producer's durable receipt agree, the sandbox.delete
// tombstone exists, and the old transport is still physically absent.
func juicefsClosureTerminalCheckpointBarrier(state juicefsCheckpointQuiesceState) (juicefsOperationReceipt, error) {
	if state.RetainedCancellation {
		return juicefsClosureRetainedCheckpointCancellation(state)
	}
	if state.Protocol != "" || state.RuntimeFence != nil || state.State != "resumed" || !state.GuestDeleted ||
		state.ResumeOperationID == "" || state.OperationID == "" || state.UpdatedAt.IsZero() {
		return juicefsOperationReceipt{}, errors.New("JuiceFS closure checkpoint barrier is not a deleted-guest terminal record")
	}
	if validateJuiceFSIDs(map[string]string{
		"attachment_id": state.AttachmentID, "volume_id": state.VolumeID, "organization_id": state.OrganizationID,
		"sandbox_id": state.SandboxID, "checkpoint_lease_id": state.CheckpointLeaseID,
		"resume_operation_id": state.ResumeOperationID, "quiesce_operation_id": state.OperationID,
	}) != nil || validateSharedMountPath(state.MountPath) != nil || validateSharedSubpath(state.Subpath) != nil ||
		state.Mode != "rw" || state.AttachEpoch < 1 || state.AttachEpoch > int64(juicefsMetricsMaxCounter) ||
		!juicefsRuntimeHex64(state.NamespaceFingerprint) {
		return juicefsOperationReceipt{}, errors.New("JuiceFS closure checkpoint barrier has invalid terminal identity")
	}
	if _, err := juicefsCanonicalDecimal([]byte(state.VolumeGeneration)); err != nil {
		return juicefsOperationReceipt{}, errors.New("JuiceFS closure checkpoint barrier has invalid terminal generation")
	}
	receipt, err := juicefsClosureTerminalCheckpointReceipt(state)
	if err != nil {
		return juicefsOperationReceipt{}, err
	}
	authorized, err := juicefsCheckpointSandboxDeletionAuthorized(state.SandboxID)
	if err != nil || !authorized {
		return juicefsOperationReceipt{}, errors.New("JuiceFS closure checkpoint deletion tombstone is not proven")
	}
	if err := juicefsProveDeletedCheckpointTransportAbsent(state); err != nil {
		return juicefsOperationReceipt{}, errors.New("JuiceFS closure checkpoint transport absence is not proven")
	}
	if attachment, err := readJuiceFSAttachmentState(state.AttachmentID); err == nil {
		if !juicefsCheckpointBarrierMatchesAttachmentState(state, attachment) || juicefsClosureTerminalAttachment(attachment, state.AttachmentID) != nil {
			return juicefsOperationReceipt{}, errors.New("JuiceFS closure checkpoint attachment is not terminal")
		}
	} else if !os.IsNotExist(err) {
		return juicefsOperationReceipt{}, errors.New("JuiceFS closure checkpoint attachment is unreadable")
	}
	return receipt, nil
}

// juicefsClosureRetainedCheckpointCancellation is a reader-only exception for
// the historical no-freeze cancellation.  Unlike deleted-guest checkpoint
// completion it retains a failed-start sandbox, so every old writer witness
// must independently be gone before its original manual quiesce is ignored.
func juicefsClosureRetainedCheckpointCancellation(state juicefsCheckpointQuiesceState) (juicefsOperationReceipt, error) {
	unlock, locked := juicefsQuotaCommandExecutionTryLock(state.VolumeID)
	if !locked {
		return juicefsOperationReceipt{}, errors.New("JuiceFS closure retained checkpoint executor is active")
	}
	defer unlock()
	before, err := readJuiceFSCheckpointQuiesceState(state.AttachmentID)
	if err != nil || !juicefsClosureCheckpointBarrierStable(state, before) {
		return juicefsOperationReceipt{}, errors.New("JuiceFS closure retained checkpoint barrier is unreadable")
	}
	_, original, resume, detach, err := juicefsClosureReadRetainedCheckpointCancellation(before)
	if err != nil {
		return juicefsOperationReceipt{}, err
	}
	if err := juicefsClosureProveRetainedCheckpointAbsence(before); err != nil {
		return juicefsOperationReceipt{}, err
	}
	after, err := readJuiceFSCheckpointQuiesceState(before.AttachmentID)
	if err != nil {
		return juicefsOperationReceipt{}, errors.New("JuiceFS closure retained checkpoint barrier is unreadable after absence proof")
	}
	_, currentOriginal, currentResume, currentDetach, err := juicefsClosureReadRetainedCheckpointCancellation(after)
	if err != nil || !juicefsClosureCheckpointBarrierStable(before, after) ||
		!juicefsClosureCheckpointReceiptStable(original, currentOriginal) ||
		!juicefsClosureCheckpointReceiptStable(resume, currentResume) ||
		!juicefsClosureCheckpointReceiptStable(detach, currentDetach) {
		return juicefsOperationReceipt{}, errors.New("JuiceFS closure retained checkpoint evidence changed during proof")
	}
	return original, nil
}

func juicefsClosureReadRetainedCheckpointCancellation(state juicefsCheckpointQuiesceState) (juicefsCheckpointQuiesceState, juicefsOperationReceipt, juicefsOperationReceipt, juicefsOperationReceipt, error) {
	if state.Protocol != "" || state.RuntimeFence != nil || state.State != "resumed" || state.GuestDeleted || !state.NoFreeze || !state.RetainedCancellation ||
		state.ResumeOperationID == "" || state.OperationID == "" || state.UpdatedAt.IsZero() ||
		validateJuiceFSIDs(map[string]string{"attachment_id": state.AttachmentID, "volume_id": state.VolumeID, "organization_id": state.OrganizationID, "sandbox_id": state.SandboxID, "checkpoint_lease_id": state.CheckpointLeaseID, "resume_operation_id": state.ResumeOperationID, "quiesce_operation_id": state.OperationID}) != nil ||
		validateSharedMountPath(state.MountPath) != nil || validateSharedSubpath(state.Subpath) != nil || state.Mode != "rw" || state.AttachEpoch < 1 || state.AttachEpoch > int64(juicefsMetricsMaxCounter) || !juicefsRuntimeHex64(state.NamespaceFingerprint) {
		return state, juicefsOperationReceipt{}, juicefsOperationReceipt{}, juicefsOperationReceipt{}, errors.New("JuiceFS closure retained checkpoint barrier is not an exact no-freeze terminal record")
	}
	if _, err := juicefsCanonicalDecimal([]byte(state.VolumeGeneration)); err != nil {
		return state, juicefsOperationReceipt{}, juicefsOperationReceipt{}, juicefsOperationReceipt{}, errors.New("JuiceFS closure retained checkpoint barrier has invalid generation")
	}
	var original, resume juicefsOperationReceipt
	if err := readJuiceFSJSON(juicefsOperationReceiptPath(state.OperationID), &original); err != nil ||
		juicefsOperationReceiptStateValid(original, state.OperationID) != nil ||
		original.Kind != "checkpoint_quiesce" || original.CommandOp != "volume.juicefs_checkpoint_quiesce" || original.State != "manual_required" || original.Resolution != "attachment_transport" || original.Result != nil || original.CheckpointProtocolVersion != 0 || original.RetainedCheckpointCancellation ||
		!juicefsClosureCheckpointReceiptTupleMatches(original, state) || original.CheckpointLeaseID != state.CheckpointLeaseID {
		return state, juicefsOperationReceipt{}, juicefsOperationReceipt{}, juicefsOperationReceipt{}, errors.New("JuiceFS closure retained checkpoint original receipt is not exact")
	}
	if err := readJuiceFSJSON(juicefsOperationReceiptPath(state.ResumeOperationID), &resume); err != nil ||
		juicefsOperationReceiptStateValid(resume, state.ResumeOperationID) != nil || resume.Kind != "checkpoint_resume" || resume.CommandOp != "volume.juicefs_checkpoint_resume" || resume.State != "succeeded" || !resume.RetainedCheckpointCancellation || resume.CheckpointProtocolVersion != 0 || resume.QuiesceOperationID != state.OperationID ||
		!juicefsClosureCheckpointReceiptTupleMatches(resume, state) || resume.CheckpointLeaseID != state.CheckpointLeaseID || !juicefsClosureRetainedResumeResultMatches(resume.Result, state) {
		return state, juicefsOperationReceipt{}, juicefsOperationReceipt{}, juicefsOperationReceipt{}, errors.New("JuiceFS closure retained checkpoint resume receipt is not exact")
	}
	detach, err := juicefsClosureUniqueRetainedCheckpointDetach(state)
	if err != nil {
		return state, juicefsOperationReceipt{}, juicefsOperationReceipt{}, juicefsOperationReceipt{}, err
	}
	return state, original, resume, detach, nil
}

func juicefsClosureCheckpointReceiptTupleMatches(r juicefsOperationReceipt, state juicefsCheckpointQuiesceState) bool {
	return r.VolumeID == state.VolumeID && r.OrganizationID == state.OrganizationID && r.AttachmentID == state.AttachmentID && r.SandboxID == state.SandboxID &&
		r.MountPath == state.MountPath && r.Subpath == state.Subpath && r.Mode == state.Mode && r.NamespaceFingerprint == state.NamespaceFingerprint && r.VolumeGeneration == state.VolumeGeneration && r.AttachEpoch == state.AttachEpoch
}

func juicefsClosureUniqueRetainedCheckpointDetach(state juicefsCheckpointQuiesceState) (juicefsOperationReceipt, error) {
	entries, err := juicefsClosureOperationJournalEntries()
	if err != nil {
		return juicefsOperationReceipt{}, errors.New("JuiceFS closure retained checkpoint detach receipt inventory is unreadable")
	}
	var found []juicefsOperationReceipt
	for _, entry := range entries {
		if juicefsClosureWriterScratch(entry) {
			continue
		}
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			return juicefsOperationReceipt{}, errors.New("JuiceFS closure retained checkpoint detach receipt inventory is malformed")
		}
		operationID := strings.TrimSuffix(entry.Name(), ".json")
		var receipt juicefsOperationReceipt
		if err := readJuiceFSJSON(filepath.Join(juicefsOperationStateRoot, entry.Name()), &receipt); err != nil || juicefsOperationReceiptStateValid(receipt, operationID) != nil {
			return juicefsOperationReceipt{}, errors.New("JuiceFS closure retained checkpoint detach receipt inventory is invalid")
		}
		// Legacy detach receipts predate checkpoint leases and do not preserve a
		// causal CP operation link.  They therefore bind only their immutable
		// attachment tuple; uniqueness plus fresh absence is terminal evidence,
		// not a claim about which historical detach command caused cancellation.
		if receipt.Kind == "detach" && receipt.CommandOp == "volume.juicefs_detach" && receipt.State == "succeeded" && juicefsClosureDetachReceiptTupleMatches(receipt, state) && juicefsClosureDetachResultMatches(receipt.Result, state) {
			found = append(found, receipt)
		}
	}
	if len(found) != 1 {
		return juicefsOperationReceipt{}, errors.New("JuiceFS closure retained checkpoint has no unique matching detach receipt")
	}
	return found[0], nil
}

func juicefsClosureDetachReceiptTupleMatches(r juicefsOperationReceipt, state juicefsCheckpointQuiesceState) bool {
	if r.VolumeID != state.VolumeID || r.OrganizationID != state.OrganizationID || r.AttachmentID != state.AttachmentID || r.SandboxID != state.SandboxID ||
		r.MountPath != state.MountPath || r.NamespaceFingerprint != state.NamespaceFingerprint || r.VolumeGeneration != state.VolumeGeneration || r.AttachEpoch != state.AttachEpoch ||
		r.CheckpointProtocolVersion != 0 || r.CheckpointLeaseID != "" || r.QuiesceOperationID != "" {
		return false
	}
	// Old detach payloads never serialized mode or subpath. Their omission is
	// accepted only for this legacy detach schema; any supplied value must bind
	// the same durable attachment tuple and cannot widen it.
	return (r.Mode == "" || r.Mode == state.Mode) && (r.Subpath == "" || r.Subpath == state.Subpath)
}

func juicefsClosureProveRetainedCheckpointAbsence(state juicefsCheckpointQuiesceState) error {
	c, err := juicefsClosureCanonicalConfig()
	if err != nil {
		return errors.New("JuiceFS closure retained checkpoint canonical configuration is unavailable")
	}
	fingerprint, err := juicefsConfigFingerprint(c)
	if err != nil || fingerprint != state.NamespaceFingerprint {
		return errors.New("JuiceFS closure retained checkpoint namespace differs from canonical configuration")
	}
	root, err := juicefsClosureRootGeneration(c)
	if err != nil || root == "" {
		return errors.New("JuiceFS closure retained checkpoint root generation is unavailable")
	}
	if present, err := juicefsVolumeHasRWAttachmentMarker(c, state.OrganizationID, state.VolumeID, "", false); err != nil || present {
		return errors.New("JuiceFS closure retained checkpoint writer marker absence is not proven")
	}
	if _, err := os.Lstat(juicefsAttachmentStatePath(state.AttachmentID)); !os.IsNotExist(err) {
		return errors.New("JuiceFS closure retained checkpoint attachment state absence is not proven")
	}
	p := juicefsDetachRequest{juicefsVolumeRequest: juicefsVolumeRequest{VolumeID: state.VolumeID, OrganizationID: state.OrganizationID, NamespaceFingerprint: state.NamespaceFingerprint, VolumeGeneration: state.VolumeGeneration}, AttachmentID: state.AttachmentID, SandboxID: state.SandboxID, MountPath: state.MountPath, AttachEpoch: state.AttachEpoch}
	if err := juicefsProveAttachmentAbsent(p); err != nil {
		return errors.New("JuiceFS closure retained checkpoint transport absence is not proven")
	}
	after, err := juicefsClosureCanonicalConfig()
	if err != nil {
		return errors.New("JuiceFS closure retained checkpoint canonical configuration changed during proof")
	}
	afterFingerprint, err := juicefsConfigFingerprint(after)
	afterRoot, rootErr := juicefsClosureRootGeneration(after)
	if err != nil || rootErr != nil || afterFingerprint != fingerprint || afterRoot != root {
		return errors.New("JuiceFS closure retained checkpoint canonical root changed during proof")
	}
	return nil
}

func juicefsClosureRetainedResumeResultMatches(result map[string]any, state juicefsCheckpointQuiesceState) bool {
	return result != nil && result["resumed"] == true && result["checkpointCancelled"] == true && result["guestTransportAbsent"] == true &&
		result["attachmentId"] == state.AttachmentID && result["volumeId"] == state.VolumeID && result["volumeGeneration"] == state.VolumeGeneration && result["checkpointLeaseId"] == state.CheckpointLeaseID && juicefsClosureResultEpochMatches(result, state.AttachEpoch)
}

func juicefsClosureDetachResultMatches(result map[string]any, state juicefsCheckpointQuiesceState) bool {
	return result != nil && result["detached"] == true && result["attachmentId"] == state.AttachmentID && result["volumeId"] == state.VolumeID && result["volumeGeneration"] == state.VolumeGeneration && juicefsClosureResultEpochMatches(result, state.AttachEpoch)
}

func juicefsClosureResultEpochMatches(result map[string]any, want int64) bool {
	epoch, ok := juicefsResultAttachEpoch(result)
	return ok && epoch == want
}

// juicefsClosureRetainedCheckpointReceipt recognizes only the original
// unresolved quiesce receipt; the shared validator re-reads every companion
// witness and proves absence before allowing the local-journal reader to skip
// it.
func juicefsClosureRetainedCheckpointReceipt(r juicefsOperationReceipt) bool {
	if r.Kind != "checkpoint_quiesce" || r.CommandOp != "volume.juicefs_checkpoint_quiesce" || r.State != "manual_required" || r.OperationID == "" {
		return false
	}
	state, err := readJuiceFSCheckpointQuiesceState(r.AttachmentID)
	if err != nil || state.OperationID != r.OperationID {
		return false
	}
	original, err := juicefsClosureRetainedCheckpointCancellation(state)
	return err == nil && juicefsClosureCheckpointReceiptStable(original, r)
}

func juicefsClosureTerminalCheckpointReceipt(state juicefsCheckpointQuiesceState) (juicefsOperationReceipt, error) {
	receipt, err := juicefsReadOperationReplayReceipt(state.ResumeOperationID)
	if err != nil || receipt.CheckpointProtocolVersion != 0 || receipt.Kind != "checkpoint_resume" ||
		receipt.CommandOp != "volume.juicefs_checkpoint_resume" || receipt.State != "succeeded" ||
		receipt.VolumeID != state.VolumeID || receipt.OrganizationID != state.OrganizationID ||
		receipt.AttachmentID != state.AttachmentID || receipt.SandboxID != state.SandboxID ||
		receipt.MountPath != state.MountPath || receipt.Subpath != state.Subpath || receipt.Mode != state.Mode ||
		receipt.NamespaceFingerprint != state.NamespaceFingerprint || receipt.VolumeGeneration != state.VolumeGeneration ||
		receipt.AttachEpoch != state.AttachEpoch || receipt.CheckpointLeaseID != state.CheckpointLeaseID ||
		receipt.QuiesceOperationID != state.OperationID || receipt.Result == nil || receipt.Result["resumed"] != true ||
		receipt.Result["attachmentAbsent"] != true || receipt.Result["attachmentId"] != state.AttachmentID ||
		receipt.Result["volumeId"] != state.VolumeID || receipt.Result["volumeGeneration"] != state.VolumeGeneration ||
		receipt.Result["checkpointLeaseId"] != state.CheckpointLeaseID {
		return juicefsOperationReceipt{}, errors.New("JuiceFS closure checkpoint resume receipt does not match the terminal barrier")
	}
	if epoch, ok := juicefsResultAttachEpoch(receipt.Result); !ok || epoch != state.AttachEpoch {
		return juicefsOperationReceipt{}, errors.New("JuiceFS closure checkpoint resume receipt has an invalid attachment epoch")
	}
	return receipt, nil
}

func juicefsClosureCheckpointBarrierStable(before, after juicefsCheckpointQuiesceState) bool {
	beforeJSON, beforeErr := json.Marshal(before)
	afterJSON, afterErr := json.Marshal(after)
	return beforeErr == nil && afterErr == nil && string(beforeJSON) == string(afterJSON)
}

func juicefsClosureCheckpointReceiptStable(before, after juicefsOperationReceipt) bool {
	beforeJSON, err := json.Marshal(before)
	if err != nil {
		return false
	}
	afterJSON, err := json.Marshal(after)
	return err == nil && string(beforeJSON) == string(afterJSON)
}

func juicefsClosureCheckpointJournals() error {
	entries, err := os.ReadDir(juicefsCheckpointQuiesceStateRoot)
	if err != nil {
		return errors.New("JuiceFS closure local journal is unreadable")
	}
	for _, entry := range entries {
		if juicefsClosureWriterScratch(entry) {
			continue
		}
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			return errors.New("JuiceFS closure local journal is malformed")
		}
		attachmentID := strings.TrimSuffix(entry.Name(), ".json")
		if validateSharedID("attachment_id", attachmentID) != nil {
			return errors.New("JuiceFS closure checkpoint journal identity is invalid")
		}
		state, err := readJuiceFSCheckpointQuiesceState(attachmentID)
		receipt, validationErr := juicefsClosureTerminalCheckpointBarrier(state)
		if err != nil || validationErr != nil {
			return errors.New("JuiceFS closure has active or malformed local recovery evidence")
		}
		current, err := readJuiceFSCheckpointQuiesceState(attachmentID)
		currentReceipt, validationErr := juicefsClosureTerminalCheckpointBarrier(current)
		if err != nil || validationErr != nil || !juicefsClosureCheckpointBarrierStable(state, current) || !juicefsClosureCheckpointReceiptStable(receipt, currentReceipt) {
			return errors.New("JuiceFS closure checkpoint terminal evidence changed during proof")
		}
	}
	return nil
}

// Historical terminal receipts are evidence of completed work, not live
// ownership. Everything else in the local journals is an unresolved actor
// until a normal recovery path has acknowledged it.
// juicefsClosureExcludeUnrelatedConservativeInit is not a retirement and does
// not change the original receipt. It is a narrow reader-side exclusion for a
// legacy, different-namespace conservative-init whose only claimed effect was
// creation of its local quota journal. That journal must be truly absent under
// the same executor lock; any present, unreadable or substituted object keeps
// the receipt an explicit closure blocker.
func juicefsClosureExcludeUnrelatedConservativeInit(p juicefsTransportClosureRequest, r juicefsOperationReceipt) bool {
	// Reconstruct the immutable command tuple before treating the old receipt
	// as unrelated.  This is intentionally the same volume-only contract the
	// command admitted: an arbitrary started record must not acquire the
	// reader-side exclusion merely by carrying a foreign namespace fingerprint.
	init := juicefsRootRecoveryConservativeInitRequest{
		OperationID: r.OperationID, IncidentID: r.QuotaRepairIncidentID,
		PreviousRootGeneration: r.PreviousRootGeneration, RootGeneration: r.RootGeneration,
		AgentGeneration: r.AgentGeneration, VolumeID: r.VolumeID, ProjectID: r.ProjectID,
		OrganizationID: r.OrganizationID, NamespaceFingerprint: r.NamespaceFingerprint,
		VolumeGeneration: r.VolumeGeneration, QuotaBytes: r.ProjectQuotaBytes,
		InodeQuota: r.ProjectInodeQuota, QuotaRepairLeaseID: r.QuotaRepairLeaseID,
	}
	if r.CommandOp != "volume.juicefs_root_recovery_conservative_init" || r.Kind != "root_recovery_conservative_init" ||
		(r.State != "started" && r.State != "manual_required") || !init.isVolume() || init.validated() != nil ||
		r.NamespaceFingerprint == "" || !juicefsRuntimeHex64(r.NamespaceFingerprint) ||
		!juicefsClosureAdmissionIsClosed() {
		return false
	}
	unlock, locked := juicefsQuotaCommandExecutionTryLock(r.VolumeID)
	if !locked {
		return false
	}
	defer unlock()
	before, err := juicefsClosureCanonicalConfig()
	if err != nil || before.FilesystemUUID != p.FilesystemUUID {
		return false
	}
	beforeFP, err := juicefsConfigFingerprint(before)
	if err != nil || beforeFP != p.NamespaceFingerprint || r.NamespaceFingerprint == beforeFP {
		return false
	}
	beforeRoot, err := juicefsClosureRootGeneration(before)
	if err != nil || beforeRoot == "" {
		return false
	}
	var current juicefsOperationReceipt
	if err := readJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), &current); err != nil || !reflect.DeepEqual(current, r) {
		return false
	}
	journal := juicefsQuotaRecoveryStatePath(r.VolumeID)
	if _, err := os.Lstat(journal); !os.IsNotExist(err) {
		return false
	}
	// The reader does not treat a mismatch as absence: it reuses the normal
	// physical-empty inventory while admission is closed, then samples current
	// config/root identity again before allowing this one legacy receipt past.
	if err := juicefsClosureInventory(before); err != nil {
		return false
	}
	after, err := juicefsClosureCanonicalConfig()
	if err != nil || after.FilesystemUUID != p.FilesystemUUID {
		return false
	}
	afterFP, err := juicefsConfigFingerprint(after)
	if err != nil || afterFP != beforeFP {
		return false
	}
	afterRoot, err := juicefsClosureRootGeneration(after)
	if err != nil || afterRoot != beforeRoot || !juicefsClosureAdmissionIsClosed() {
		return false
	}
	_, err = os.Lstat(journal)
	return os.IsNotExist(err)
}

func juicefsClosureLocalJournals(p juicefsTransportClosureRequest) error {
	check := func(root string, allow func(map[string]any) bool) error {
		entries, err := os.ReadDir(root)
		if err != nil {
			return errors.New("JuiceFS closure local journal is unreadable")
		}
		for _, e := range entries {
			if juicefsClosureWriterScratch(e) {
				continue
			}
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
				return errors.New("JuiceFS closure local journal is malformed")
			}
			b, err := os.ReadFile(filepath.Join(root, e.Name()))
			if err != nil {
				return errors.New("JuiceFS closure local journal is unreadable")
			}
			var raw map[string]any
			if json.Unmarshal(b, &raw) != nil || !allow(raw) {
				return errors.New("JuiceFS closure has active or malformed local recovery evidence")
			}
		}
		return nil
	}
	if err := juicefsClosureAttachmentJournals(); err != nil {
		return err
	}
	if err := juicefsClosureCheckpointJournals(); err != nil {
		return err
	}
	terminal := func(raw map[string]any) bool {
		s, _ := raw["state"].(string)
		return s == "acknowledged" || s == "succeeded" || s == "complete" || s == "released"
	}
	for _, root := range []string{juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot} {
		if err := check(root, terminal); err != nil {
			return err
		}
	}
	if err := check(juicefsOperationStateRoot, func(raw map[string]any) bool {
		state, _ := raw["state"].(string)
		if state == "started" || state == "manual_required" {
			encoded, err := json.Marshal(raw)
			if err != nil {
				return false
			}
			var receipt juicefsOperationReceipt
			return json.Unmarshal(encoded, &receipt) == nil && (juicefsClosureExcludeUnrelatedConservativeInit(p, receipt) || juicefsClosureRetainedCheckpointReceipt(receipt))
		}
		if state != "superseded" {
			return terminal(raw)
		}
		// Superseded is terminal only when it is our typed, durable
		// non-success receipt. A bare state string cannot make an old executor
		// disappear from the source closure inventory.
		encoded, err := json.Marshal(raw)
		if err != nil {
			return false
		}
		var receipt juicefsOperationReceipt
		return json.Unmarshal(encoded, &receipt) == nil && receipt.OperationID != "" && juicefsOperationReceiptStateValid(receipt, receipt.OperationID) == nil
	}); err != nil {
		return err
	}
	return check(juicefsRootRecoveryIncidentStateRoot, func(raw map[string]any) bool {
		id, _ := raw["incidentId"].(string)
		state, _ := raw["state"].(string)
		if id == p.IncidentID {
			return state == "required" && raw["previousRootGeneration"] == juicefsPublicRootGeneration(p.PreviousRootGeneration) && raw["rootGeneration"] == juicefsPublicRootGeneration(p.RootGeneration) && raw["agentGeneration"] == p.AgentGeneration
		}
		return state == "acknowledged"
	})
}
