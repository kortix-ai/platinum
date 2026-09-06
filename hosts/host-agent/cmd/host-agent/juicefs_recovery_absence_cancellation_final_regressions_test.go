package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// Cancellation of an acquired owner can finish all physical cleanup and then
// fail while publishing CleanupComplete.  A later, unrelated close may fail
// before its owner is persisted, leaving only a memory fence.  Replaying the
// old cancellation must not mistake that later fence for its own and reopen
// admission.
func TestJuiceFSRecoveryAbsenceAcquiredCancellationReplayPreservesLaterMemoryFence(t *testing.T) {
	p := recoveryAbsenceCancellationFixture(t)
	writeStartedRecoveryAbsence(t, p)
	if err := juicefsCloseClosureAdmissionOwner(p.admissionOwner(), p.admissionToken()); err != nil {
		t.Fatal(err)
	}

	completionFailed := false
	juicefsClosureAdmissionWriteJSON = func(path string, value any) error {
		if path == juicefsClosureAdmissionRetirementPath(p.admissionOwner()) {
			if retirement, ok := value.(juicefsClosureAdmissionRetirement); ok && retirement.CleanupComplete && !completionFailed {
				completionFailed = true
				return errors.New("retirement completion write fixture")
			}
		}
		return writeJuiceFSJSON(path, value)
	}
	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err == nil {
		t.Fatal("cancellation accepted a failed completion write")
	}
	if !completionFailed {
		t.Fatal("completion write fault was not reached")
	}
	var retirement juicefsClosureAdmissionRetirement
	if err := readJuiceFSJSON(juicefsClosureAdmissionRetirementPath(p.admissionOwner()), &retirement); err != nil {
		t.Fatal(err)
	}
	if !retirement.Acquired || retirement.CleanupComplete {
		t.Fatalf("failed completion write was reported durable: %#v", retirement)
	}

	// This close is unrelated and fails before its owner can be persisted.  It
	// nevertheless closes the in-memory admission fence.
	otherOwner := "closure_later_unrelated"
	juicefsClosureAdmissionWriteJSON = func(path string, value any) error {
		if path == juicefsClosureAdmissionOwnerPath(otherOwner) {
			return errors.New("unrelated owner write fixture")
		}
		return writeJuiceFSJSON(path, value)
	}
	if err := juicefsCloseClosureAdmissionOwner(otherOwner, "other-token"); err == nil {
		t.Fatal("unrelated close accepted a failed owner write")
	}
	juicefsClosureAdmissionWriteJSON = writeJuiceFSJSON
	if _, err := juicefsClosureAdmissionBegin(); err == nil {
		t.Fatal("failed unrelated close did not retain its memory fence")
	}

	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err != nil {
		t.Fatalf("old cancellation replay: %v", err)
	}
	if _, err := juicefsClosureAdmissionBegin(); err == nil {
		t.Fatal("old cancellation replay reopened a later unrelated memory fence")
	}
	status, err := juicefsRecoveryAbsenceStatus(p.OperationID, p.RoundID, p.Attempt)
	if err != nil || status["state"] != "cancelled" || status["liveAuthority"] != false || status["cleanupPending"] != false {
		t.Fatalf("replayed cancellation status = %#v, %v", status, err)
	}
}

// Once the cancellation tombstone is complete, a later unrelated closed
// marker must not change its terminal status or make it look authoritative.
func TestJuiceFSRecoveryAbsenceCompletedCancellationStatusSurvivesLaterClosedMarker(t *testing.T) {
	p := recoveryAbsenceCancellationFixture(t)
	writeStartedRecoveryAbsence(t, p)
	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err != nil {
		t.Fatal(err)
	}
	if err := juicefsCloseClosureAdmissionOwner("closure_later_marker", "other-token"); err != nil {
		t.Fatal(err)
	}
	status, err := juicefsRecoveryAbsenceStatus(p.OperationID, p.RoundID, p.Attempt)
	if err != nil || status["state"] != "cancelled" || status["liveAuthority"] != false || status["cleanupPending"] != false || status["activeFence"] != false {
		t.Fatalf("completed cancellation status after unrelated marker = %#v, %v", status, err)
	}
	if _, needsReproof := status["needsReproof"]; needsReproof {
		t.Fatalf("terminal cancellation acquired needsReproof: %#v", status)
	}
}

// A failed owner-directory barrier is observable through status until the
// exact retry has completed all cleanup barriers.
func TestJuiceFSRecoveryAbsenceCancellationStatusReportsPendingUntilSyncRetry(t *testing.T) {
	p := recoveryAbsenceCancellationFixture(t)
	writeStartedRecoveryAbsence(t, p)
	if err := juicefsCloseClosureAdmissionOwner(p.admissionOwner(), p.admissionToken()); err != nil {
		t.Fatal(err)
	}

	failed := false
	juicefsClosureAdmissionSync = func(path string) error {
		if path == juicefsClosureAdmissionOwnersRoot() && !failed {
			failed = true
			return errors.New("owner directory sync fixture")
		}
		return juicefsClosureAdmissionSyncDir(path)
	}
	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err == nil {
		t.Fatal("cancellation accepted a failed owner-directory barrier")
	}
	if !failed {
		t.Fatal("owner-directory sync fault was not reached")
	}
	status, err := juicefsRecoveryAbsenceStatus(p.OperationID, p.RoundID, p.Attempt)
	if err != nil || status["state"] != "cancelled" || status["liveAuthority"] != false || status["cleanupPending"] != true {
		t.Fatalf("failed-sync cancellation status = %#v, %v", status, err)
	}

	juicefsClosureAdmissionSync = juicefsClosureAdmissionSyncDir
	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err != nil {
		t.Fatalf("exact cancellation retry: %v", err)
	}
	status, err = juicefsRecoveryAbsenceStatus(p.OperationID, p.RoundID, p.Attempt)
	if err != nil || status["state"] != "cancelled" || status["liveAuthority"] != false || status["cleanupPending"] != false {
		t.Fatalf("successful-sync cancellation status = %#v, %v", status, err)
	}
}

// A write hook can simulate rename success followed by an fsync/reporting
// error: the durable retirement already says CleanupComplete=true, but the
// caller cannot yet rely on that result.  Keep the original acquired fence
// closed until an exact replay completes the remaining barriers.
func TestJuiceFSRecoveryAbsenceAcquiredCancellationPostRenameCompletionRetry(t *testing.T) {
	p := recoveryAbsenceCancellationFixture(t)
	writeStartedRecoveryAbsence(t, p)
	if err := juicefsCloseClosureAdmissionOwner(p.admissionOwner(), p.admissionToken()); err != nil {
		t.Fatal(err)
	}

	completionFailed := false
	juicefsClosureAdmissionWriteJSON = func(path string, value any) error {
		if path == juicefsClosureAdmissionRetirementPath(p.admissionOwner()) {
			if retirement, ok := value.(juicefsClosureAdmissionRetirement); ok && retirement.CleanupComplete && !completionFailed {
				if err := writeJuiceFSJSON(path, value); err != nil {
					return err
				}
				completionFailed = true
				return errors.New("post-rename retirement completion fixture")
			}
		}
		return writeJuiceFSJSON(path, value)
	}
	if _, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err == nil {
		t.Fatal("cancellation accepted a post-rename completion error")
	}
	if !completionFailed {
		t.Fatal("post-rename completion fault was not reached")
	}
	var retirement juicefsClosureAdmissionRetirement
	if err := readJuiceFSJSON(juicefsClosureAdmissionRetirementPath(p.admissionOwner()), &retirement); err != nil {
		t.Fatal(err)
	}
	if !retirement.Acquired || !retirement.CleanupComplete {
		t.Fatalf("post-rename completion was not persisted: %#v", retirement)
	}
	status, err := juicefsRecoveryAbsenceStatus(p.OperationID, p.RoundID, p.Attempt)
	if err != nil || status["state"] != "cancelled" || status["liveAuthority"] != false || status["cleanupPending"] != true {
		t.Fatalf("post-rename failed status = %#v, %v", status, err)
	}
	if _, err := juicefsClosureAdmissionBegin(); err == nil {
		t.Fatal("post-rename completion error reopened the original fence")
	}

	juicefsClosureAdmissionWriteJSON = writeJuiceFSJSON
	if got, err := juicefsRecoveryAbsenceCancel(cancellationRequest(p)); err != nil || got["state"] != "cancelled" || got["liveAuthority"] != false || got["cleanupPending"] != false {
		t.Fatalf("post-rename exact retry = %#v, %v", got, err)
	}
	status, err = juicefsRecoveryAbsenceStatus(p.OperationID, p.RoundID, p.Attempt)
	if err != nil || status["state"] != "cancelled" || status["liveAuthority"] != false || status["cleanupPending"] != false {
		t.Fatalf("post-rename completed status = %#v, %v", status, err)
	}
	if leave, err := juicefsClosureAdmissionBegin(); err != nil {
		t.Fatalf("completed retry left original fence closed: %v", err)
	} else {
		leave()
	}
}

// Symlink defenses must hold even when the link resolves to a valid,
// matching owner record or owner directory; otherwise a hostile replacement
// can pass a JSON-content-only check.
func TestJuiceFSClosureAdmissionRejectsValidMatchingOwnerSymlink(t *testing.T) {
	p := recoveryAbsenceCancellationFixture(t)
	if err := os.MkdirAll(juicefsClosureAdmissionOwnersRoot(), 0o700); err != nil {
		t.Fatal(err)
	}
	realOwner := filepath.Join(t.TempDir(), "owner.json")
	if err := writeJuiceFSJSON(realOwner, juicefsClosureAdmissionOwner{Owner: p.admissionOwner(), Token: p.admissionToken()}); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(realOwner, juicefsClosureAdmissionOwnerPath(p.admissionOwner())); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsClosureAdmissionReadOwner(p.admissionOwner()); err == nil {
		t.Fatal("valid matching owner symlink was accepted")
	}
}

func TestJuiceFSClosureAdmissionRejectsValidMatchingOwnerDirectorySymlink(t *testing.T) {
	p := recoveryAbsenceCancellationFixture(t)
	realOwners := t.TempDir()
	if err := writeJuiceFSJSON(filepath.Join(realOwners, filepath.Base(juicefsClosureAdmissionOwnerPath(p.admissionOwner()))), juicefsClosureAdmissionOwner{Owner: p.admissionOwner(), Token: p.admissionToken()}); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(realOwners, juicefsClosureAdmissionOwnersRoot()); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsClosureAdmissionReadOwner(p.admissionOwner()); err == nil {
		t.Fatal("valid matching owner-directory symlink was accepted")
	}
}
