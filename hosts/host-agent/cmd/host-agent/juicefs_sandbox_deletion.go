package main

import (
	"errors"
	"os"
	"time"
)

var juicefsSandboxDeletionStateRoot = "/var/lib/platinum/juicefs/sandbox-deletions"

type juicefsSandboxDeletionState struct {
	Version     int       `json:"version"`
	SandboxID   string    `json:"sandboxId"`
	CommandID   string    `json:"commandId"`
	CompletedAt time.Time `json:"completedAt"`
}

// This is deletion AUTHORITY, not cached attachment absence. Only the
// authorized sandbox.delete handler calls it, after local cleanup completes.
// It survives an agent restart and intentionally lives outside the deleted
// sandbox's directories. A later checkpoint cancellation must still prove the
// exact current VM, daemon scopes and export absent before returning success.
func juicefsRecordCheckpointSandboxDeletion(commandID, sandboxID string) error {
	if validateSharedID("command_id", commandID) != nil || validateSharedID("sandbox_id", sandboxID) != nil {
		return errors.New("sandbox deletion identity is invalid")
	}
	if !juicefsCheckpointDeletedSandboxAbsent(sandboxID) {
		return errors.New("sandbox deletion guest death is not proven")
	}
	state := juicefsSandboxDeletionState{Version: 1, SandboxID: sandboxID, CommandID: commandID, CompletedAt: time.Now().UTC()}
	return writeJuiceFSJSON(juicefsStatePath(juicefsSandboxDeletionStateRoot, sandboxID), state)
}

func juicefsCheckpointSandboxDeletionAuthorized(sandboxID string) (bool, error) {
	if validateSharedID("sandbox_id", sandboxID) != nil {
		return false, errors.New("sandbox deletion identity is invalid")
	}
	var state juicefsSandboxDeletionState
	err := readJuiceFSJSON(juicefsStatePath(juicefsSandboxDeletionStateRoot, sandboxID), &state)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil || state.Version != 1 || state.SandboxID != sandboxID ||
		validateSharedID("command_id", state.CommandID) != nil || state.CompletedAt.IsZero() {
		return false, errors.New("sandbox deletion authority cannot be proven")
	}
	return true, nil
}
