package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
)

var errJuiceFSCheckpointUnsupported = errors.New("JuiceFS live checkpoint freeze is unsupported by this guest kernel")

func juicefsCheckpointTerminal(state juicefsCheckpointQuiesceState) bool {
	return state.State == "resumed" || state.State == "aborted"
}

func juicefsCheckpointRecoverablePhase(state juicefsCheckpointQuiesceState) bool {
	if state.Protocol == juicefsRuntimeCheckpointProtocol {
		return state.RuntimeFence != nil && (state.State == "freezing" || state.State == "quiesced" || state.State == "resuming")
	}
	if state.Protocol != "" {
		return false
	}
	switch state.State {
	case "freezing", "frozen", "host_readonly", "quiesced", "resuming":
		return true
	}
	return false
}

func juicefsCheckpointSave(state *juicefsCheckpointQuiesceState, phase string) error {
	state.State, state.UpdatedAt = phase, time.Now().UTC()
	return writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(state.AttachmentID), *state)
}

type juicefsCheckpointResumeOps struct {
	readOnly             func(string) (bool, error)
	remount              func(string, bool) error
	transport            func(juicefsAttachmentState, bool) error
	thaw                 func(juicefsCheckpointQuiesceRequest) error
	writesAllowed        func(juicefsCheckpointQuiesceRequest, juicefsAttachmentState) (func(), error)
	deletedAbsent        func(juicefsCheckpointQuiesceState) error
	deletedAuthority     func(string) (bool, error)
	retainedCancellation func(juicefsCheckpointQuiesceRequest) error
}

var juicefsCheckpointResumeRuntime = juicefsCheckpointResumeOps{
	readOnly: juicefsExportReadOnly,
	remount:  remountJuiceFSExportReadOnly,
	transport: func(state juicefsAttachmentState, ro bool) error {
		return juicefsProvePersistedAttachmentTransport(state, ro, "active", "checkpoint_quiesced", "checkpoint_manual_required")
	},
	thaw: func(p juicefsCheckpointQuiesceRequest) error { return juicefsGuestCheckpointThawWith(guestExec, p) },
	writesAllowed: func(p juicefsCheckpointQuiesceRequest, attachment juicefsAttachmentState) (func(), error) {
		c, err := juicefsConfigFromEnv()
		if err != nil || juicefsReady(c, p.NamespaceFingerprint) != nil {
			return nil, errors.New("checkpoint cannot release writes while filesystem recovery is active")
		}
		// Linearize write release against the supervisor's root-recovery
		// admission. Recovery drops this lock before taking attachment locks,
		// so holding it through thaw cannot invert the attachment lock order.
		juicefsRootMountState.Lock()
		generation, err := juicefsMountGenerationProbe(c)
		if err != nil || attachment.RootMountGeneration == "" || generation != attachment.RootMountGeneration ||
			juicefsRootMountState.generation != generation || juicefsRootMountState.fenced || juicefsRootMountState.recovering {
			juicefsRootMountState.Unlock()
			return nil, errors.New("checkpoint cannot release a changed or recovering root client")
		}
		return juicefsRootMountState.Unlock, nil
	},
	deletedAbsent:        juicefsProveDeletedCheckpointTransportAbsent,
	deletedAuthority:     juicefsCheckpointSandboxDeletionAuthorized,
	retainedCancellation: juicefsProveRetainedCheckpointCancellation,
}

// juicefsProveRetainedCheckpointCancellation is deliberately narrower than
// deleted-sandbox checkpoint recovery. It proves that the original legacy
// quiesce cannot leave a surviving writer transport; it neither deletes an
// attachment nor asserts that an export was removed.
func juicefsProveRetainedCheckpointCancellation(p juicefsCheckpointQuiesceRequest) error {
	if p.CheckpointProtocolVersion != 0 || validateSharedID("quiesce_operation_id", p.QuiesceOperationID) != nil {
		return errors.New("retained checkpoint cancellation lacks an original legacy quiesce")
	}
	var receipt juicefsOperationReceipt
	if err := readJuiceFSJSON(juicefsOperationReceiptPath(p.QuiesceOperationID), &receipt); err != nil ||
		juicefsOperationReceiptStateValid(receipt, p.QuiesceOperationID) != nil ||
		receipt.Kind != "checkpoint_quiesce" || receipt.CommandOp != "volume.juicefs_checkpoint_quiesce" ||
		receipt.State != "manual_required" || receipt.Resolution != "attachment_transport" || receipt.Result != nil ||
		receipt.CheckpointProtocolVersion != 0 || receipt.CheckpointLeaseID != p.CheckpointLeaseID ||
		receipt.AttachmentID != p.AttachmentID || receipt.VolumeID != p.VolumeID ||
		receipt.OrganizationID != p.OrganizationID || receipt.SandboxID != p.SandboxID ||
		receipt.MountPath != p.MountPath || receipt.Subpath != p.Subpath || receipt.Mode != p.Mode ||
		receipt.NamespaceFingerprint != p.NamespaceFingerprint || receipt.VolumeGeneration != p.VolumeGeneration ||
		receipt.AttachEpoch != p.AttachEpoch {
		return errors.New("retained checkpoint cancellation receipt identity is not exact")
	}
	// A completed Cloud Hypervisor process inventory proves both the guest API
	// and its device are absent. It fails closed on an incomplete inventory.
	if !juicefsDetachSandboxAbsent(p.SandboxID) {
		return errors.New("retained checkpoint cancellation guest/device absence is not proven")
	}
	attachment, err := readJuiceFSAttachmentState(p.AttachmentID)
	if err != nil || !juicefsCheckpointBarrierMatchesAttachmentState(juicefsCheckpointQuiesceStateFor(p, "resuming"), attachment) {
		return errors.New("retained checkpoint cancellation attachment identity is not exact")
	}
	dead, err := sharedVolumeRecordedProcessConfirmedDead(attachment.VirtiofsPID, attachment.VirtiofsStart)
	if err != nil || !dead {
		return errors.New("retained checkpoint cancellation recorded daemon death is not proven")
	}
	if err := juicefsProveAttachmentScopeAbsent(p.AttachmentID); err != nil {
		return errors.New("retained checkpoint cancellation daemon scope absence is not proven")
	}
	return nil
}

// A resume also cancels an incomplete quiesce, but only under its original
// operation/lease/epoch. It may never infer that an unknown freeze succeeded.
// In particular a cancellation arriving before a delayed quiesce records a
// terminal tombstone so that the later quiesce cannot re-block released writes.
func checkpointResumeJuiceFSAttachment(p juicefsCheckpointQuiesceRequest) (map[string]any, error) {
	if p.CheckpointProtocolVersion == 2 {
		return juicefsCheckpointResumeRuntimeV2(p, juicefsRuntimeCheckpointIO)
	}
	if p.CheckpointProtocolVersion != 0 {
		return nil, errors.New("JuiceFS checkpoint resume protocol is unsupported")
	}
	return checkpointResumeJuiceFSAttachmentWith(p, juicefsCheckpointResumeRuntime)
}

func checkpointResumeJuiceFSAttachmentWith(p juicefsCheckpointQuiesceRequest, ops juicefsCheckpointResumeOps) (map[string]any, error) {
	if err := p.validated(); err != nil {
		return nil, err
	}
	unlock := juicefsAttachmentLock(p.AttachmentID)
	defer unlock()
	state, err := readJuiceFSCheckpointQuiesceState(p.AttachmentID)
	missing := os.IsNotExist(err)
	if err != nil && !missing {
		return nil, juicefsPostEffectUncertain("checkpoint resume barrier", errors.New("checkpoint resume barrier is unreadable"))
	}
	if missing {
		if validateSharedID("quiesce_operation_id", p.QuiesceOperationID) != nil {
			return nil, errors.New("checkpoint cancellation lacks the original quiesce operation")
		}
		if p.RetainedCheckpointCancellation {
			if ops.retainedCancellation == nil || ops.retainedCancellation(p) != nil {
				return nil, juicefsPostEffectUncertain("retained checkpoint cancellation absence", errors.New("retained checkpoint cancellation cannot prove no freeze"))
			}
			state = juicefsCheckpointQuiesceStateFor(p, "resumed")
			state.OperationID, state.ResumeOperationID, state.NoFreeze, state.RetainedCancellation = p.QuiesceOperationID, p.OperationID, true, true
			if err := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(p.AttachmentID), state); err != nil {
				return nil, juicefsPostEffectUncertain("retained checkpoint cancellation durable evidence", err)
			}
			result := juicefsCheckpointQuiesceResult(p, true)
			result["checkpointCancelled"], result["guestTransportAbsent"] = true, true
			return result, nil
		}
		state = juicefsCheckpointQuiesceStateFor(p, "resuming")
		state.OperationID = p.QuiesceOperationID
		state.NoFreeze = true
	} else if !juicefsCheckpointQuiesceIdentityMatches(state, p) || (p.QuiesceOperationID != "" && p.QuiesceOperationID != state.OperationID) {
		return nil, errors.New("checkpoint resume conflicts with the original quiesce identity")
	}
	if p.RetainedCheckpointCancellation && !missing && !state.RetainedCancellation {
		return nil, errors.New("retained checkpoint cancellation refuses an existing legacy barrier")
	}
	if state.ResumeOperationID != "" && state.ResumeOperationID != p.OperationID {
		return nil, errors.New("checkpoint resume conflicts with its durable resume operation")
	}
	if state.Protocol != "" || (!juicefsCheckpointRecoverablePhase(state) && !juicefsCheckpointTerminal(state)) {
		return nil, juicefsPostEffectUncertain("checkpoint resume protocol", errors.New("checkpoint resume protocol or phase is unsupported"))
	}
	if state.RetainedCancellation {
		if state.State != "resumed" || !state.NoFreeze || state.OperationID != p.QuiesceOperationID || state.ResumeOperationID != p.OperationID {
			return nil, errors.New("retained checkpoint cancellation tombstone conflicts with retry")
		}
		result := juicefsCheckpointQuiesceResult(p, true)
		result["checkpointCancelled"], result["guestTransportAbsent"] = true, true
		return result, nil
	}
	if !state.GuestDeleted && ops.deletedAuthority != nil {
		// Quiesce may fail before creating its own barrier (or never arrive),
		// while a subsequent authorized sandbox.delete removes its attachment
		// metadata. Missing files alone are not deletion authority. The durable
		// sandbox tombstone plus the fresh physical proof below cover this gap.
		authorized, err := ops.deletedAuthority(p.SandboxID)
		if err != nil {
			return nil, juicefsPostEffectUncertain("checkpoint sandbox deletion authority", err)
		}
		state.GuestDeleted = authorized
	}
	if state.GuestDeleted {
		if err := ops.deletedAbsent(state); err != nil {
			return nil, juicefsPostEffectUncertain("checkpoint deleted guest absence", err)
		}
		state.ResumeOperationID = p.OperationID
		if err := juicefsCheckpointSave(&state, "resumed"); err != nil {
			return nil, juicefsPostEffectUncertain("checkpoint deleted guest release", err)
		}
		result := juicefsCheckpointQuiesceResult(p, true)
		result["attachmentAbsent"] = true
		return result, nil
	}
	attachment, err := readJuiceFSAttachmentState(p.AttachmentID)
	if err != nil || !juicefsCheckpointBarrierMatchesAttachmentState(state, attachment) {
		return nil, juicefsPostEffectUncertain("checkpoint resume attachment", errors.New("checkpoint resume attachment identity cannot be proven"))
	}
	export := filepath.Join(juicefsAttachmentRoot, p.AttachmentID, "export")
	ro, err := ops.readOnly(export)
	if err != nil || ops.transport(attachment, ro) != nil {
		return nil, juicefsPostEffectUncertain("checkpoint resume inherited transport", errors.New("checkpoint transport cannot be proven"))
	}
	// `aborted` means the kernel explicitly rejected FIFREEZE without an
	// effect; `resumed` is a previously proven thaw. Neither authorizes thawing
	// somebody else's freeze. Missing state likewise predates any freeze.
	needThaw := !state.NoFreeze && !juicefsCheckpointTerminal(state)
	if !needThaw && ro {
		return nil, juicefsPostEffectUncertain("checkpoint resume no-effect readback", errors.New("unfrozen checkpoint has unexpected read-only export"))
	}
	if needThaw {
		release, err := ops.writesAllowed(p, attachment)
		if err != nil {
			return nil, juicefsPostEffectUncertain("checkpoint resume recovery fence", err)
		}
		defer release()
	} else {
		// Keep no-effect cancellation a no-op even if the agent crashes after
		// persisting `resuming` but before the terminal evidence write.
		state.NoFreeze = true
	}
	state.ResumeOperationID = p.OperationID
	if err := juicefsCheckpointSave(&state, "resuming"); err != nil {
		// Atomic rename may have committed ResumeOperationID before a later
		// directory fsync fails. A terminal CP failure could then never reuse
		// that exact ID, stranding a potentially frozen attachment forever.
		return nil, juicefsPostEffectUncertain("checkpoint resume durable intent", err)
	}
	if ro {
		if err := ops.remount(export, false); err != nil {
			return nil, juicefsPostEffectUncertain("checkpoint resume host export", err)
		}
	}
	if err := ops.transport(attachment, false); err != nil {
		return nil, juicefsPostEffectUncertain("checkpoint resume before guest thaw", err)
	}
	if needThaw {
		if err := ops.thaw(p); err != nil {
			return nil, juicefsPostEffectUncertain("checkpoint resume guest thaw", err)
		}
	}
	if err := ops.transport(attachment, false); err != nil {
		return nil, juicefsPostEffectUncertain("checkpoint resume final transport", err)
	}
	if err := juicefsCheckpointSave(&state, "resumed"); err != nil {
		return nil, juicefsPostEffectUncertain("checkpoint resume durable evidence", err)
	}
	if err := writeJuiceFSAttachmentRecoveryState(attachment, "active"); err != nil {
		return nil, juicefsPostEffectUncertain("checkpoint resumed attachment evidence", err)
	}
	juicefsCheckpointRestoreSupervision(p.AttachmentID)
	return juicefsCheckpointQuiesceResult(p, true), nil
}

// fsfreeze's FITHAW ioctl returns EINVAL when no freeze is held. With the
// exact virtio-fs source pinned and LC_ALL=C this is positive no-freeze
// evidence for legacy `freezing` intents whose FIFREEZE was unsupported.
// Other failures and lost/timeout responses remain uncertain.
func juicefsGuestCheckpointThawWith(execFn func(string, []string, time.Duration) (any, error), p juicefsCheckpointQuiesceRequest) error {
	script := "LC_ALL=C; export LC_ALL; command -v fsfreeze >/dev/null 2>&1 || exit 81; " +
		"awk -v p=" + shellQuote(p.MountPath) + " -v tag=" + shellQuote(sharedVolumeTag(p.AttachmentID)) + " '$2 == p && $3 == \"virtiofs\" && $1 == tag { n++ } END { exit n == 1 ? 0 : 1 }' /proc/mounts || exit 82; " +
		"result=$(fsfreeze -u -- " + shellQuote(p.MountPath) + " 2>&1); rc=$?; " +
		"if [ \"$rc\" -eq 0 ]; then printf thawed; else case \"$result\" in *': Invalid argument') printf unfrozen ;; *) exit 83 ;; esac; fi"
	r, err := execFn(p.SandboxID, []string{"sh", "-c", script}, 20*time.Second)
	rm, ok := r.(map[string]any)
	if err != nil || !ok || exitCodeOf(rm) != 0 {
		return errors.New("checkpoint thaw is not confirmed")
	}
	out := strings.TrimSpace(asString(rm["stdout"]))
	if out != "thawed" && out != "unfrozen" {
		return errors.New("checkpoint thaw evidence is malformed")
	}
	return nil
}

func juicefsCheckpointRestoreSupervision(attachmentID string) {
	if value, ok := juicefsVolumes.Load(attachmentID); ok {
		m := value.(*juicefsVolumeMount)
		m.mu.Lock()
		adopted := m.cmd == nil && !m.stopping && !m.adoptedWatching
		if adopted {
			m.adoptedWatching = true
		}
		m.mu.Unlock()
		if adopted {
			go juicefsSuperviseAdoptedVirtiofs(m)
		}
	}
}

// Re-adopt the existing daemon/device without issuing freeze, thaw, unmount,
// or restart. Partial remains partial until an exact cancellation arrives.
func juicefsAdoptPendingCheckpointAttachment(state juicefsAttachmentState, barrier juicefsCheckpointQuiesceState, api, jail string, epoch uint64) error {
	if !juicefsCheckpointRecoverablePhase(barrier) || !juicefsCheckpointBarrierMatchesAttachmentState(barrier, state) ||
		state.RootMountGeneration == "" || api == "" || jail == "" {
		return errors.New("partial checkpoint identity cannot be adopted")
	}
	export := filepath.Join(juicefsAttachmentRoot, state.Meta.AttachmentID, "export")
	ro, err := juicefsExportReadOnly(export)
	if err != nil || juicefsProvePersistedAttachmentTransport(state, ro, "active", "checkpoint_quiesced", "checkpoint_manual_required") != nil {
		return errors.New("partial checkpoint transport cannot be proven")
	}
	m := &juicefsVolumeMount{meta: state.Meta, export: export,
		socket: filepath.Join(jail, "juicefs-"+sharedVolumeTag(state.Meta.AttachmentID)+".sock"), epoch: epoch,
		generation: state.Generation, rootMountGeneration: state.RootMountGeneration,
		pid: state.VirtiofsPID, start: state.VirtiofsStart, scope: state.VirtiofsScope, done: make(chan struct{})}
	if existing, loaded := juicefsVolumes.LoadOrStore(state.Meta.AttachmentID, m); loaded && !juicefsAttachmentIdentityMatches(existing.(*juicefsVolumeMount).meta, state.Meta) {
		return errors.New("partial checkpoint conflicts with an active attachment")
	}
	return writeJuiceFSAttachmentRecoveryState(state, "checkpoint_quiesced")
}

// sandbox.delete calls this after exact daemon/export cleanup while the
// attachment identity is still durable. Cancellation can then retire the
// checkpoint after guest deletion without ever recreating that guest.
func juicefsRecordDeletedAttachmentCheckpointAbsence(meta juicefsAttachmentMeta) error {
	state, err := readJuiceFSCheckpointQuiesceState(meta.AttachmentID)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil || !juicefsCheckpointBarrierMatchesAttachmentState(state, juicefsAttachmentState{Meta: meta}) {
		return errors.New("deleted checkpoint identity cannot be proven")
	}
	if err := juicefsProveDeletedCheckpointTransportAbsent(state); err != nil {
		return err
	}
	state.GuestDeleted, state.UpdatedAt = true, time.Now().UTC()
	return writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(meta.AttachmentID), state)
}

// Older agents could remove attachment metadata while leaving a checkpoint
// intent. An authorized sandbox.delete retry must still record the absence:
// the checkpoint itself retains the exact old attachment identity. Merely
// finding no in-memory VM in ordinary checkpoint_resume is not this authority.
func juicefsRecordDeletedSandboxCheckpointAbsence(sandboxID string) error {
	return juicefsRecordDeletedSandboxCheckpointAbsenceWith(sandboxID, juicefsProveDeletedCheckpointTransportAbsent)
}

func juicefsRecordDeletedSandboxCheckpointAbsenceWith(sandboxID string, prove func(juicefsCheckpointQuiesceState) error) error {
	if validateSharedID("sandbox_id", sandboxID) != nil {
		return errors.New("deleted checkpoint sandbox identity is invalid")
	}
	entries, err := os.ReadDir(juicefsCheckpointQuiesceStateRoot)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return errors.New("deleted checkpoint inventory is unreadable")
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		attachmentID := strings.TrimSuffix(entry.Name(), ".json")
		if validateSharedID("attachment_id", attachmentID) != nil {
			return errors.New("deleted checkpoint inventory identity is invalid")
		}
		state, err := readJuiceFSCheckpointQuiesceState(attachmentID)
		if err != nil {
			return errors.New("deleted checkpoint inventory cannot be proven")
		}
		if state.SandboxID != sandboxID {
			continue
		}
		if err := func() error {
			unlock := juicefsAttachmentLock(attachmentID)
			defer unlock()
			current, err := readJuiceFSCheckpointQuiesceState(attachmentID)
			if err != nil || current.OperationID != state.OperationID || current.CheckpointLeaseID != state.CheckpointLeaseID || current.SandboxID != sandboxID {
				return errors.New("deleted checkpoint changed during cleanup")
			}
			if err := prove(current); err != nil {
				return err
			}
			current.GuestDeleted, current.UpdatedAt = true, time.Now().UTC()
			return writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(attachmentID), current)
		}(); err != nil {
			return err
		}
	}
	return nil
}

var juicefsCheckpointDeletedSandboxAbsent = func(sandboxID string) bool {
	vmsMu.Lock()
	_, running := vms[sandboxID]
	vmsMu.Unlock()
	if running {
		return false
	}
	processes, complete := scanCHProcs()
	return complete && processes[filepath.Join(dataRoot, "vms", sandboxID, "api.sock")] == 0
}

func juicefsProveDeletedCheckpointTransportAbsent(state juicefsCheckpointQuiesceState) error {
	if !juicefsCheckpointDeletedSandboxAbsent(state.SandboxID) {
		return errors.New("deleted checkpoint guest death is not proven")
	}
	if attachment, err := readJuiceFSAttachmentState(state.AttachmentID); err == nil {
		if !juicefsCheckpointBarrierMatchesAttachmentState(state, attachment) {
			return errors.New("deleted checkpoint conflicts with a later attachment")
		}
	} else if !os.IsNotExist(err) {
		return errors.New("deleted checkpoint attachment inventory is unreadable")
	}
	if err := juicefsProveAttachmentScopeAbsent(state.AttachmentID); err != nil {
		return err
	}
	export := filepath.Join(juicefsAttachmentRoot, state.AttachmentID, "export")
	if _, _, mounted, err := juicefsAttachmentExportMountState(export); err != nil || mounted {
		return errors.New("deleted checkpoint export absence is not proven")
	}
	return nil
}
