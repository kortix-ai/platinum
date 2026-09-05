package main

import (
	"errors"
	"os"
	"path/filepath"
	"time"
)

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
