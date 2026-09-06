package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func recoveryAbsenceCancellationFixture(t *testing.T) juicefsRecoveryAbsenceRequest {
	t.Helper()
	oldAbsence, oldAdmission, oldHost := juicefsRecoveryAbsenceRoot, juicefsClosureAdmissionRoot, hostID
	oldWrite, oldClosureWrite, oldSync, oldRemove, oldHook := juicefsRecoveryAbsenceWriteJSON, juicefsClosureAdmissionWriteJSON, juicefsClosureAdmissionSync, juicefsClosureAdmissionRemove, juicefsClosureAdmissionAfterMemoryClose
	juicefsRecoveryAbsenceRoot, juicefsClosureAdmissionRoot, hostID = t.TempDir(), t.TempDir(), "host_cancel"
	juicefsRecoveryAbsenceWriteJSON, juicefsClosureAdmissionWriteJSON = writeJuiceFSJSON, writeJuiceFSJSON
	juicefsClosureAdmissionSync, juicefsClosureAdmissionRemove, juicefsClosureAdmissionAfterMemoryClose = juicefsClosureAdmissionSyncDir, os.Remove, nil
	juicefsClosureAdmission.Lock()
	oldClosed, oldActive, oldPins, oldGeneration, oldInitialized := juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.pins, juicefsClosureAdmission.generation, juicefsClosureAdmission.initializedRoot
	oldUnresolved, oldOwners, oldPending, oldUncertain, oldActivity := juicefsClosureAdmission.unresolved, juicefsClosureAdmission.owners, juicefsClosureAdmission.pending, juicefsClosureAdmission.retirementUncertain, juicefsClosureAdmission.activity
	juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.pins, juicefsClosureAdmission.generation, juicefsClosureAdmission.initializedRoot = false, 0, nil, 0, ""
	juicefsClosureAdmission.unresolved, juicefsClosureAdmission.owners, juicefsClosureAdmission.pending, juicefsClosureAdmission.retirementUncertain, juicefsClosureAdmission.activity = nil, nil, nil, nil, nil
	juicefsClosureAdmission.Unlock()
	t.Cleanup(func() {
		juicefsRecoveryAbsenceRoot, juicefsClosureAdmissionRoot, hostID = oldAbsence, oldAdmission, oldHost
		juicefsRecoveryAbsenceWriteJSON, juicefsClosureAdmissionWriteJSON = oldWrite, oldClosureWrite
		juicefsClosureAdmissionSync, juicefsClosureAdmissionRemove, juicefsClosureAdmissionAfterMemoryClose = oldSync, oldRemove, oldHook
		juicefsClosureAdmission.Lock()
		juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.pins, juicefsClosureAdmission.generation, juicefsClosureAdmission.initializedRoot = oldClosed, oldActive, oldPins, oldGeneration, oldInitialized
		juicefsClosureAdmission.unresolved, juicefsClosureAdmission.owners, juicefsClosureAdmission.pending, juicefsClosureAdmission.retirementUncertain, juicefsClosureAdmission.activity = oldUnresolved, oldOwners, oldPending, oldUncertain, oldActivity
		juicefsClosureAdmission.Unlock()
	})
	p := testRecoveryAbsenceRequest("prove")
	p.FrozenAggregateDigest, p.ExecutingHostID = "", hostID
	return p
}

func writeStartedRecoveryAbsence(t *testing.T, p juicefsRecoveryAbsenceRequest) {
	t.Helper()
	if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(p.RoundID, p.Attempt), juicefsRecoveryAbsenceState{juicefsRecoveryAbsenceRequest: p, State: "started", UpdatedAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
}

func cancellationRequest(p juicefsRecoveryAbsenceRequest) juicefsRecoveryAbsenceRequest {
	p.Action, p.FrozenAggregateDigest = "cancel", ""
	return p
}

func TestJuiceFSRecoveryAbsenceCommandRejectsNewProofBeforeIntentAndKeepsLegacyCancelStatus(t *testing.T) {
	p := recoveryAbsenceCancellationFixture(t)
	for _, action := range []string{"prove", "freeze"} {
		candidate := p
		candidate.Action = action
		if action == "freeze" {
			candidate.FrozenAggregateDigest = "a" + strings.Repeat("0", 63)
		}
		if _, err := juicefsRecoveryAbsenceCommand(candidate); err == nil {
			t.Fatalf("new %s command was admitted", action)
		}
		if _, err := os.Lstat(juicefsRecoveryAbsencePath(candidate.RoundID, candidate.Attempt)); !os.IsNotExist(err) {
			t.Fatalf("new %s command wrote a durable intent: %v", action, err)
		}
		entries, err := os.ReadDir(juicefsClosureAdmissionRoot)
		if err != nil {
			t.Fatalf("read admission root after new %s command: %v", action, err)
		}
		if len(entries) != 0 {
			t.Fatalf("new %s command created admission state: %#v", action, entries)
		}
	}
	writeStartedRecoveryAbsence(t, p)
	if got, err := juicefsRecoveryAbsenceCommand(cancellationRequest(p)); err != nil || got["state"] != "cancelled" {
		t.Fatalf("historical cancellation through command boundary = %#v, %v", got, err)
	}
	if status, err := juicefsRecoveryAbsenceStatus(p.OperationID, p.RoundID, p.Attempt); err != nil || status["state"] != "cancelled" {
		t.Fatalf("historical status after command-boundary cancellation = %#v, %v", status, err)
	}
}

func TestJuiceFSRecoveryAbsenceCancellationPreventsDelayedOwnerClose(t *testing.T) {
	p := recoveryAbsenceCancellationFixture(t)
	writeStartedRecoveryAbsence(t, p)
	got, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p))
	if err != nil || got["state"] != "cancelled" || got["liveAuthority"] != false || got["cleanupPending"] != false {
		t.Fatalf("cancel started = %#v, %v", got, err)
	}
	if err := juicefsCloseClosureAdmissionOwner(p.admissionOwner(), p.admissionToken()); err == nil {
		t.Fatal("cancelled attempt recreated its admission owner")
	}
	if leave, err := juicefsClosureAdmissionBegin(); err != nil {
		t.Fatalf("unacquired cancelled owner retained a process fence: %v", err)
	} else {
		leave()
	}
	if status, err := juicefsRecoveryAbsenceStatus(p.OperationID, p.RoundID, p.Attempt); err != nil || status["state"] != "cancelled" || status["liveAuthority"] != false || status["cleanupPending"] != false {
		t.Fatalf("cancelled status = %#v, %v", status, err)
	}
}

func TestJuiceFSRecoveryAbsenceCancellationPinsAndDurableRetries(t *testing.T) {
	p := recoveryAbsenceCancellationFixture(t)
	writeStartedRecoveryAbsence(t, p)
	if err := juicefsCloseClosureAdmissionOwner(p.admissionOwner(), p.admissionToken()); err != nil {
		t.Fatal(err)
	}
	unpin, err := juicefsClosureAdmissionPin(p.admissionOwner(), p.admissionToken())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err == nil {
		t.Fatal("pinned cancellation cleaned up its owner")
	}
	if status, err := juicefsRecoveryAbsenceStatus(p.OperationID, p.RoundID, p.Attempt); err != nil || status["cleanupPending"] != true || status["liveAuthority"] != false {
		t.Fatalf("pinned cancellation status = %#v, %v", status, err)
	}
	unpin()
	if got, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err != nil || got["state"] != "cancelled" || got["cleanupPending"] != false {
		t.Fatalf("exact cancellation retry = %#v, %v", got, err)
	}
	if err := juicefsCloseClosureAdmissionOwner(p.admissionOwner(), "other-token"); err == nil {
		t.Fatal("retirement permitted a different-token resurrection")
	}
}

func TestJuiceFSRecoveryAbsenceCancellationWriteAndOwnerSyncRetry(t *testing.T) {
	p := recoveryAbsenceCancellationFixture(t)
	writeStartedRecoveryAbsence(t, p)
	juicefsRecoveryAbsenceWriteJSON = func(string, any) error { return errors.New("cancelled write fixture") }
	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err == nil {
		t.Fatal("cancelled write failure accepted")
	}
	if _, err := os.Stat(juicefsClosureAdmissionRetirementPath(p.admissionOwner())); !os.IsNotExist(err) {
		t.Fatalf("retirement followed failed tombstone write: %v", err)
	}
	juicefsRecoveryAbsenceWriteJSON = writeJuiceFSJSON
	if err := juicefsCloseClosureAdmissionOwner(p.admissionOwner(), p.admissionToken()); err != nil {
		t.Fatal(err)
	}
	failed := false
	juicefsClosureAdmissionSync = func(path string) error {
		if path == juicefsClosureAdmissionOwnersRoot() && !failed {
			failed = true
			return errors.New("owners sync fixture")
		}
		return juicefsClosureAdmissionSyncDir(path)
	}
	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err == nil {
		t.Fatal("owner directory sync failure accepted")
	}
	var retirement juicefsClosureAdmissionRetirement
	if err := readJuiceFSJSON(juicefsClosureAdmissionRetirementPath(p.admissionOwner()), &retirement); err != nil || !retirement.Acquired || retirement.CleanupComplete {
		t.Fatalf("owner sync failure lost durable pending retirement: %#v, %v", retirement, err)
	}
	if got, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err != nil || got["cleanupPending"] != false {
		t.Fatalf("owner sync retry = %#v, %v", got, err)
	}
}

func TestJuiceFSRecoveryAbsenceCancellationRetirementAndUnlinkFaultsRetry(t *testing.T) {
	p := recoveryAbsenceCancellationFixture(t)
	writeStartedRecoveryAbsence(t, p)
	juicefsClosureAdmissionWriteJSON = func(path string, v any) error {
		if path == juicefsClosureAdmissionRetirementPath(p.admissionOwner()) {
			return errors.New("retirement write fixture")
		}
		return writeJuiceFSJSON(path, v)
	}
	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err == nil {
		t.Fatal("retirement write failure accepted")
	}
	if _, err := os.Stat(juicefsClosureAdmissionRetirementPath(p.admissionOwner())); !os.IsNotExist(err) {
		t.Fatalf("failed retirement write looked durable: %v", err)
	}
	juicefsClosureAdmissionWriteJSON = writeJuiceFSJSON
	if err := juicefsCloseClosureAdmissionOwner(p.admissionOwner(), p.admissionToken()); err != nil {
		t.Fatal(err)
	}
	failed := false
	juicefsClosureAdmissionRemove = func(path string) error {
		if path == juicefsClosureAdmissionOwnerPath(p.admissionOwner()) && !failed {
			failed = true
			return errors.New("owner unlink fixture")
		}
		return os.Remove(path)
	}
	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err == nil {
		t.Fatal("owner unlink failure accepted")
	}
	if status, err := juicefsRecoveryAbsenceStatus(p.OperationID, p.RoundID, p.Attempt); err != nil || status["cleanupPending"] != true {
		t.Fatalf("unlink-fault status = %#v, %v", status, err)
	}
	juicefsClosureAdmissionRemove = os.Remove
	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err != nil {
		t.Fatalf("owner unlink retry: %v", err)
	}
}

func TestJuiceFSRecoveryAbsenceCancellationRefusesFrozenFence(t *testing.T) {
	p := recoveryAbsenceCancellationFixture(t)
	if err := juicefsCloseClosureAdmissionOwner(p.admissionOwner(), p.admissionToken()); err != nil {
		t.Fatal(err)
	}
	frozen := p
	frozen.FrozenAggregateDigest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(p.RoundID, p.Attempt), juicefsRecoveryAbsenceState{juicefsRecoveryAbsenceRequest: frozen, State: "frozen", FrozenAt: time.Now().UTC(), UpdatedAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err == nil {
		t.Fatal("frozen absence authority was cancelled")
	}
	if owner, err := juicefsClosureAdmissionReadOwner(p.admissionOwner()); err != nil || owner.Token != p.admissionToken() {
		t.Fatalf("frozen owner was released: %#v, %v", owner, err)
	}
}

func TestJuiceFSRecoveryAbsenceCancellationLeavesUnattributedFenceClosed(t *testing.T) {
	p := recoveryAbsenceCancellationFixture(t)
	writeStartedRecoveryAbsence(t, p)
	if err := os.WriteFile(filepath.Join(juicefsClosureAdmissionRoot, "closed"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := juicefsLoadClosureAdmissionFence(); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsClosureAdmissionBegin(); err == nil {
		t.Fatal("unattributed legacy fence was cleared by cancellation")
	}
}

func TestJuiceFSRecoveryAbsenceCancelledHistoryIsValidatedByDiscovery(t *testing.T) {
	p := recoveryAbsenceCancellationFixture(t)
	oldAbort := juicefsRuntimeRecoverAbortStateRoot
	juicefsRuntimeRecoverAbortStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsRuntimeRecoverAbortStateRoot = oldAbort })
	writeStartedRecoveryAbsence(t, p)
	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err != nil {
		t.Fatal(err)
	}
	if _, found, err := juicefsRecoveryAbsenceCheckpointAbortStatusDiscover("unrelated-operation"); err != nil || found {
		t.Fatalf("cancelled history discovery = found=%v err=%v", found, err)
	}
	path := juicefsRecoveryAbsencePath(p.RoundID, p.Attempt)
	var corrupt juicefsRecoveryAbsenceState
	if err := readJuiceFSJSON(path, &corrupt); err != nil {
		t.Fatal(err)
	}
	corrupt.CancelledFrom = "frozen"
	if err := writeJuiceFSJSON(path, corrupt); err != nil {
		t.Fatal(err)
	}
	if _, _, err := juicefsRecoveryAbsenceCheckpointAbortStatusDiscover("unrelated-operation"); err == nil {
		t.Fatal("corrupt cancelled tombstone was skipped by discovery")
	}
}

func TestJuiceFSRecoveryAbsenceCancelledStatusMissingRetirementIsPending(t *testing.T) {
	p := recoveryAbsenceCancellationFixture(t)
	writeStartedRecoveryAbsence(t, p)
	now := time.Now().UTC()
	tombstone := juicefsRecoveryAbsenceState{juicefsRecoveryAbsenceRequest: p, State: "cancelled", CancelledFrom: "started", CancelledAt: now, UpdatedAt: now}
	if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(p.RoundID, p.Attempt), tombstone); err != nil {
		t.Fatal(err)
	}
	status, err := juicefsRecoveryAbsenceStatus(p.OperationID, p.RoundID, p.Attempt)
	if err != nil || status["state"] != "cancelled" || status["liveAuthority"] != false || status["cleanupPending"] != true {
		t.Fatalf("missing retirement status = %#v, %v", status, err)
	}
}

func TestJuiceFSClosureAdmissionOwnerRejectsTargetAndParentSymlinks(t *testing.T) {
	p := recoveryAbsenceCancellationFixture(t)
	if err := os.MkdirAll(juicefsClosureAdmissionOwnersRoot(), 0o700); err != nil {
		t.Fatal(err)
	}
	ownerPath := juicefsClosureAdmissionOwnerPath(p.admissionOwner())
	if err := os.Symlink("elsewhere", ownerPath); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsClosureAdmissionReadOwner(p.admissionOwner()); err == nil {
		t.Fatal("owner symlink was accepted")
	}
	if err := os.Remove(ownerPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(juicefsClosureAdmissionOwnersRoot()); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(t.TempDir(), juicefsClosureAdmissionOwnersRoot()); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsClosureAdmissionReadOwner(p.admissionOwner()); err == nil {
		t.Fatal("owner parent symlink was accepted")
	}
}

func TestJuiceFSRecoveryAbsenceCancelledReplayRepeatsTombstoneBarrier(t *testing.T) {
	p := recoveryAbsenceCancellationFixture(t)
	writeStartedRecoveryAbsence(t, p)
	calls := 0
	juicefsRecoveryAbsenceWriteJSON = func(path string, v any) error {
		calls++
		if err := writeJuiceFSJSON(path, v); err != nil {
			return err
		}
		if calls == 1 {
			return errors.New("post-rename tombstone sync fixture")
		}
		return nil
	}
	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err == nil {
		t.Fatal("post-rename tombstone error accepted")
	}
	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err != nil || calls < 2 {
		t.Fatalf("tombstone retry=%d err=%v", calls, err)
	}
}

func TestJuiceFSRecoveryAbsenceCompletedCancellationCannotReopenLaterClose(t *testing.T) {
	p := recoveryAbsenceCancellationFixture(t)
	writeStartedRecoveryAbsence(t, p)
	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err != nil {
		t.Fatal(err)
	}
	juicefsClosureAdmissionWriteJSON = func(path string, v any) error {
		if path == juicefsClosureAdmissionOwnerPath("closure_other") {
			return errors.New("later owner write fixture")
		}
		return writeJuiceFSJSON(path, v)
	}
	if err := juicefsCloseClosureAdmissionOwner("closure_other", "other-token"); err == nil {
		t.Fatal("later close write failure accepted")
	}
	juicefsClosureAdmissionWriteJSON = writeJuiceFSJSON
	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err != nil {
		t.Fatalf("completed cancellation replay: %v", err)
	}
	if _, err := juicefsClosureAdmissionBegin(); err == nil {
		t.Fatal("completed cancellation reopened later failed close")
	}
}

func TestJuiceFSRecoveryAbsenceProvedCancellationValidatesRetainedDeclarations(t *testing.T) {
	s, _ := checkpointAbortStatusFixture(t, "admitted")
	s.State, s.Action, s.FrozenAggregateDigest, s.FrozenAt = "proved", "prove", "", time.Time{}
	s.CheckpointAbortEffects = map[string]juicefsRecoveryAbsenceAbortEffect{}
	s.BootID, s.CurrentAgentGeneration, s.CurrentRootGeneration, s.UpdatedAt = "historical-boot", "historical-agent", "historical-root", time.Now().UTC()
	s.PerHostProofDigest = juicefsRecoveryAbsencePerHostProofDigest(s.juicefsRecoveryAbsenceRequest, s.BootID, s.CurrentAgentGeneration, s.CurrentRootGeneration, s.CurrentClientGeneration, s.InventoryDigest)
	owners := map[string]juicefsRecoveryAbsenceState{s.RoundID + "\x00" + s.Attempt: s}
	if err := juicefsRecoveryAbsenceUnconsumedStateWithOwnersValid(s, owners); err != nil {
		t.Fatalf("valid retained proved declaration rejected: %v", err)
	}
	bad := s
	bad.CheckpointDeclarations = append([]juicefsRecoveryAbsenceCheckpointDeclaration(nil), s.CheckpointDeclarations...)
	bad.CheckpointDeclarations[0].VolumeGeneration = "rewritten"
	owners[bad.RoundID+"\x00"+bad.Attempt] = bad
	if err := juicefsRecoveryAbsenceUnconsumedStateWithOwnersValid(bad, owners); err == nil {
		t.Fatal("tampered proved checkpoint declaration was accepted")
	}
}
