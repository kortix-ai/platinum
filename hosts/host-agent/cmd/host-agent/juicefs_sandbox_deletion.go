package main

import (
	"errors"
	"os"
	"time"
)

var juicefsSandboxDeletionStateRoot = "/var/lib/platinum/juicefs/sandbox-deletions"

// juicefsHostConfigured is the live opt-in probe, a var so tests can stand in
// for a configured host without touching the real roots under /var/lib/platinum.
var juicefsHostConfigured = func() bool {
	_, err := juicefsConfigFromEnv()
	return err == nil
}

// Must sandbox.delete prove guest death durably before it may complete?
//
// The tombstone below is deletion AUTHORITY for a later checkpoint
// cancellation or closure journal, and proving it walks /proc, where an
// incomplete inventory fails closed on purpose. That is the right contract on
// a JuiceFS host and pure damage on one that has never spoken JuiceFS —
// production has none, so there a /proc hiccup or a hypervisor that outlived
// SIGKILL failed an ordinary delete, twice, for evidence nothing could ask for.
//
// The gate is host-wide, never per-sandbox: by the time this runs, local
// cleanup has already removed this sandbox's attachment state, so a
// sandbox-scoped question is always false here and would stop writing the
// tombstone entirely. The two inventory roots are created lazily by the first
// record written and outlive their records (juicefsRemoveAttachmentState
// unlinks the file and fsyncs the parent), so they still answer yes for a host
// whose config broke between a delete's first and second attempt. The
// tombstone root itself is derivative and deliberately not consulted, so a host
// that only ever wrote tombstones self-heals. An unreadable root counts as
// present: absence of evidence is not evidence.
func juicefsSandboxDeletionEvidenceRequired() bool {
	if juicefsHostConfigured() {
		return true
	}
	for _, root := range []string{juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot} {
		if _, err := os.Stat(root); err == nil || !os.IsNotExist(err) {
			return true
		}
	}
	return false
}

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
	if !juicefsSandboxDeletionEvidenceRequired() {
		return nil // no JuiceFS on this host: nothing will ever consult a tombstone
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
