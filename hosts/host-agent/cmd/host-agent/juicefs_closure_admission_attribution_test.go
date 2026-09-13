package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// The fixture intentionally snapshots every process-local contribution map:
// ordinary production loading never resets unresolved Close work in-process.
func withJuiceFSClosureAdmissionAttributionFixture(t *testing.T) {
	t.Helper()
	juicefsClosureAdmission.Lock()
	oldRoot := juicefsClosureAdmissionRoot
	oldClosed, oldActive, oldGeneration, oldInitialized := juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.generation, juicefsClosureAdmission.initializedRoot
	oldPins, oldUnresolved := juicefsClosureAdmission.pins, juicefsClosureAdmission.unresolved
	oldOwners, oldPending, oldActivity := juicefsClosureAdmission.owners, juicefsClosureAdmission.pending, juicefsClosureAdmission.activity
	oldUncertain, oldWrite, oldSync := juicefsClosureAdmission.retirementUncertain, juicefsClosureAdmissionWriteJSON, juicefsClosureAdmissionSync
	juicefsClosureAdmissionRoot = t.TempDir()
	juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.generation, juicefsClosureAdmission.initializedRoot = false, 0, 0, ""
	juicefsClosureAdmission.pins, juicefsClosureAdmission.unresolved = nil, nil
	juicefsClosureAdmission.owners, juicefsClosureAdmission.pending, juicefsClosureAdmission.retirementUncertain, juicefsClosureAdmission.activity = nil, nil, nil, nil
	juicefsClosureAdmissionWriteJSON, juicefsClosureAdmissionSync = writeJuiceFSJSON, juicefsClosureAdmissionSyncDir
	juicefsClosureAdmission.Unlock()
	t.Cleanup(func() {
		juicefsClosureAdmission.Lock()
		juicefsClosureAdmissionRoot = oldRoot
		juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.generation, juicefsClosureAdmission.initializedRoot = oldClosed, oldActive, oldGeneration, oldInitialized
		juicefsClosureAdmission.pins, juicefsClosureAdmission.unresolved = oldPins, oldUnresolved
		juicefsClosureAdmission.owners, juicefsClosureAdmission.pending, juicefsClosureAdmission.retirementUncertain, juicefsClosureAdmission.activity = oldOwners, oldPending, oldUncertain, oldActivity
		juicefsClosureAdmissionWriteJSON, juicefsClosureAdmissionSync = oldWrite, oldSync
		juicefsClosureAdmission.Unlock()
	})
}

func TestJuiceFSClosureAdmissionCancellationDoesNotConsumeFailedOtherClose(t *testing.T) {
	withJuiceFSClosureAdmissionAttributionFixture(t)
	if err := juicefsCloseClosureAdmissionOwner("closure_owner_a", "token-a"); err != nil {
		t.Fatal(err)
	}
	juicefsClosureAdmissionWriteJSON = func(path string, v any) error {
		if path == juicefsClosureAdmissionOwnerPath("closure_owner_b") {
			return errors.New("owner-b prewrite failure")
		}
		return writeJuiceFSJSON(path, v)
	}
	if err := juicefsCloseClosureAdmissionOwner("closure_owner_b", "token-b"); err == nil {
		t.Fatal("failed close accepted")
	}
	juicefsClosureAdmissionWriteJSON = writeJuiceFSJSON
	if err := juicefsRetireClosureAdmissionOwner("closure_owner_a", "token-a"); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsClosureAdmissionBegin(); err == nil {
		t.Fatal("A cancellation consumed B's unresolved Close contribution")
	}
}

func TestJuiceFSClosureAdmissionGenericReleasePreservesPendingOtherOwner(t *testing.T) {
	withJuiceFSClosureAdmissionAttributionFixture(t)
	if err := juicefsCloseClosureAdmissionOwner("closure_owner_a", "token-a"); err != nil {
		t.Fatal(err)
	}
	if err := juicefsCloseClosureAdmissionOwner("closure_owner_b", "token-b"); err != nil {
		t.Fatal(err)
	}
	juicefsClosureAdmission.Lock()
	if err := juicefsClosureAdmissionMarkCancellationPendingLocked("closure_owner_a", "token-a"); err != nil {
		juicefsClosureAdmission.Unlock()
		t.Fatal(err)
	}
	juicefsClosureAdmission.Unlock()
	if err := juicefsReleaseClosureAdmissionOwner("closure_owner_b", "token-b"); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsClosureAdmissionBegin(); err == nil {
		t.Fatal("generic release consumed pending cancellation contribution")
	}
}

func TestJuiceFSClosureAdmissionExactFailedCloseRetryConsumesOnlySameOwner(t *testing.T) {
	withJuiceFSClosureAdmissionAttributionFixture(t)
	juicefsClosureAdmissionWriteJSON = func(path string, v any) error {
		if path == juicefsClosureAdmissionOwnerPath("closure_owner_a") {
			return errors.New("first owner write")
		}
		return writeJuiceFSJSON(path, v)
	}
	if err := juicefsCloseClosureAdmissionOwner("closure_owner_a", "token-a"); err == nil {
		t.Fatal("failed Close accepted")
	}
	juicefsClosureAdmissionWriteJSON = writeJuiceFSJSON
	if err := juicefsCloseClosureAdmissionOwner("closure_owner_a", "token-a"); err != nil {
		t.Fatal(err)
	}
	if err := juicefsReleaseClosureAdmissionOwner("closure_owner_a", "token-a"); err != nil {
		t.Fatal(err)
	}
	if leave, err := juicefsClosureAdmissionBegin(); err != nil {
		t.Fatalf("exact retry left stale provisional fence: %v", err)
	} else {
		leave()
	}
}

func TestJuiceFSClosureAdmissionCompletedCancellationReplaysWithoutOwner(t *testing.T) {
	withJuiceFSClosureAdmissionAttributionFixture(t)
	if err := juicefsCloseClosureAdmissionOwner("closure_owner_a", "token-a"); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRetireClosureAdmissionOwner("closure_owner_a", "token-a"); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRetireClosureAdmissionOwner("closure_owner_a", "token-a"); err != nil {
		t.Fatalf("completed replay required removed owner: %v", err)
	}
}

func TestJuiceFSClosureAdmissionLoadsOwnedLegacyMarkerForCancellation(t *testing.T) {
	withJuiceFSClosureAdmissionAttributionFixture(t)
	if err := os.MkdirAll(juicefsClosureAdmissionOwnersRoot(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(juicefsClosureAdmissionMarkerPath(), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(juicefsClosureAdmissionOwnerPath("closure_owner_a"), juicefsClosureAdmissionOwner{Owner: "closure_owner_a", Token: "token-a"}); err != nil {
		t.Fatal(err)
	}
	if err := juicefsLoadClosureAdmissionFence(); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRetireClosureAdmissionOwner("closure_owner_a", "token-a"); err != nil {
		t.Fatal(err)
	}
	if leave, err := juicefsClosureAdmissionBegin(); err != nil {
		t.Fatalf("owned legacy cleanup left fence: %v", err)
	} else {
		leave()
	}
}

func TestJuiceFSClosureAdmissionLimitReservedBeforeOwnerWrite(t *testing.T) {
	withJuiceFSClosureAdmissionAttributionFixture(t)
	if err := os.MkdirAll(juicefsClosureAdmissionOwnersRoot(), 0o700); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < juicefsClosureAdmissionMaxRecords; i++ {
		owner := "closure_limit_" + string(rune('a'+i/26)) + string(rune('a'+i%26))
		if err := writeJuiceFSJSON(juicefsClosureAdmissionOwnerPath(owner), juicefsClosureAdmissionOwner{Owner: owner, Token: "token"}); err != nil {
			t.Fatal(err)
		}
	}
	if err := juicefsCloseClosureAdmissionOwner("closure_limit_new", "token"); err == nil {
		t.Fatal("129th owner was admitted")
	}
	entries, err := os.ReadDir(juicefsClosureAdmissionOwnersRoot())
	if err != nil || len(entries) != juicefsClosureAdmissionMaxRecords {
		t.Fatalf("owner limit mutated: %d, %v", len(entries), err)
	}
}

func TestJuiceFSClosureAdmissionLegacyCleanReleaseReplaysWithoutMarker(t *testing.T) {
	withJuiceFSClosureAdmissionAttributionFixture(t)
	path := juicefsClosureAdmissionReleasedPath("closure_owner_a")
	if err := writeJuiceFSJSON(path, juicefsClosureAdmissionOwner{Owner: "closure_owner_a", Token: "token-a"}); err != nil {
		t.Fatal(err)
	}
	if err := juicefsReleaseClosureAdmissionOwner("closure_owner_a", "token-a"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(juicefsClosureAdmissionRoot, "closed")); !os.IsNotExist(err) {
		t.Fatalf("legacy replay created marker: %v", err)
	}
}

func TestJuiceFSClosureAdmissionFailedLoadDoesNotEraseUnresolvedClose(t *testing.T) {
	withJuiceFSClosureAdmissionAttributionFixture(t)
	juicefsClosureAdmissionWriteJSON = func(path string, v any) error {
		if path == juicefsClosureAdmissionOwnerPath("closure_owner_a") {
			return errors.New("owner write")
		}
		return writeJuiceFSJSON(path, v)
	}
	if err := juicefsCloseClosureAdmissionOwner("closure_owner_a", "token-a"); err == nil {
		t.Fatal("failed Close accepted")
	}
	juicefsClosureAdmissionWriteJSON = writeJuiceFSJSON
	if err := os.WriteFile(juicefsClosureAdmissionMarkerPath(), []byte("bad"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := juicefsLoadClosureAdmissionFence(); err == nil {
		t.Fatal("malformed load accepted")
	}
	if err := os.Remove(juicefsClosureAdmissionMarkerPath()); err != nil {
		t.Fatal(err)
	}
	if err := juicefsLoadClosureAdmissionFence(); err == nil {
		t.Fatal("post-activity repaired load reset contributions")
	}
	juicefsClosureAdmission.Lock()
	found := false
	for _, contribution := range juicefsClosureAdmission.unresolved {
		if contribution.Root == juicefsClosureAdmissionRoot && contribution.Owner == "closure_owner_a" {
			found = true
		}
	}
	juicefsClosureAdmission.Unlock()
	if !found {
		t.Fatal("failed initialization erased unresolved Close contribution")
	}
}

func TestJuiceFSClosureAdmissionRestartLoadsMarkerAbsentPendingRetirement(t *testing.T) {
	withJuiceFSClosureAdmissionAttributionFixture(t)
	if err := juicefsCloseClosureAdmissionOwner("closure_owner_a", "token-a"); err != nil {
		t.Fatal(err)
	}
	failed := false
	juicefsClosureAdmissionWriteJSON = func(path string, v any) error {
		if path == juicefsClosureAdmissionRetirementPath("closure_owner_a") {
			if retirement, ok := v.(juicefsClosureAdmissionRetirement); ok && retirement.CleanupComplete && !failed {
				failed = true
				return errors.New("completion prewrite")
			}
		}
		return writeJuiceFSJSON(path, v)
	}
	if err := juicefsRetireClosureAdmissionOwner("closure_owner_a", "token-a"); err == nil {
		t.Fatal("completion failure accepted")
	}
	juicefsClosureAdmissionWriteJSON = writeJuiceFSJSON
	juicefsClosureAdmission.Lock()
	juicefsClosureAdmission.closed, juicefsClosureAdmission.unresolved, juicefsClosureAdmission.owners, juicefsClosureAdmission.pending, juicefsClosureAdmission.activity, juicefsClosureAdmission.initializedRoot = false, nil, nil, nil, nil, ""
	juicefsClosureAdmission.Unlock()
	if err := juicefsLoadClosureAdmissionFence(); err != nil {
		t.Fatalf("restart rejected pending removed epoch: %v", err)
	}
	if _, err := juicefsClosureAdmissionBegin(); err == nil {
		t.Fatal("restart reopened incomplete retirement")
	}
	if err := juicefsRetireClosureAdmissionOwner("closure_owner_a", "token-a"); err != nil {
		t.Fatal(err)
	}
}

func TestJuiceFSClosureAdmissionRejectsNonCanonicalOwnerRecord(t *testing.T) {
	withJuiceFSClosureAdmissionAttributionFixture(t)
	if err := os.MkdirAll(juicefsClosureAdmissionOwnersRoot(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(juicefsClosureAdmissionMarkerPath(), []byte(`{"version":1,"incarnation":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(filepath.Join(juicefsClosureAdmissionOwnersRoot(), "wrong.json"), juicefsClosureAdmissionOwner{Owner: "closure_owner_a", Token: "token-a", MarkerIncarnation: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}); err != nil {
		t.Fatal(err)
	}
	if err := juicefsLoadClosureAdmissionFence(); err == nil {
		t.Fatal("noncanonical owner path accepted")
	}
}

func TestJuiceFSClosureAdmissionResumesPartialLegacyOwnerMigration(t *testing.T) {
	withJuiceFSClosureAdmissionAttributionFixture(t)
	incarnation := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	if err := os.MkdirAll(juicefsClosureAdmissionOwnersRoot(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(juicefsClosureAdmissionMarkerPath(), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(juicefsClosureAdmissionOwnerPath("closure_owner_a"), juicefsClosureAdmissionOwner{Owner: "closure_owner_a", Token: "token-a", MarkerIncarnation: incarnation}); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(juicefsClosureAdmissionOwnerPath("closure_owner_b"), juicefsClosureAdmissionOwner{Owner: "closure_owner_b", Token: "token-b"}); err != nil {
		t.Fatal(err)
	}
	if err := juicefsLoadClosureAdmissionFence(); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRetireClosureAdmissionOwner("closure_owner_a", "token-a"); err != nil {
		t.Fatal(err)
	}
	marker, exists, legacy, err := juicefsClosureAdmissionReadMarkerLocked()
	if err != nil || !exists || legacy || marker.Incarnation != incarnation {
		t.Fatalf("migration marker = %#v exists=%v legacy=%v err=%v", marker, exists, legacy, err)
	}
	owner, err := juicefsClosureAdmissionReadOwner("closure_owner_b")
	if err != nil || owner.MarkerIncarnation != incarnation {
		t.Fatalf("remaining owner migration = %#v, %v", owner, err)
	}
}

func TestJuiceFSClosureAdmissionGenericReleaseHistoryIsNotCapacityBound(t *testing.T) {
	withJuiceFSClosureAdmissionAttributionFixture(t)
	for i := 0; i < juicefsClosureAdmissionMaxRecords+1; i++ {
		owner := "closure_release_" + string(rune('a'+i/26)) + string(rune('a'+i%26))
		if err := writeJuiceFSJSON(juicefsClosureAdmissionReleasedPath(owner), juicefsClosureAdmissionOwner{Owner: owner, Token: "token"}); err != nil {
			t.Fatal(err)
		}
	}
	if err := juicefsReleaseClosureAdmissionOwner("closure_release_ey", "token"); err != nil {
		t.Fatalf("direct historical release lookup was capacity-bound: %v", err)
	}
}

func TestJuiceFSClosureAdmissionLegacyMigrationFaultRestartAndSecondCancellation(t *testing.T) {
	for _, fault := range []string{"owner-write", "owners-sync"} {
		t.Run(fault, func(t *testing.T) {
			withJuiceFSClosureAdmissionAttributionFixture(t)
			if err := os.MkdirAll(juicefsClosureAdmissionOwnersRoot(), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(juicefsClosureAdmissionMarkerPath(), nil, 0o600); err != nil {
				t.Fatal(err)
			}
			for _, owner := range []juicefsClosureAdmissionOwner{{Owner: "closure_owner_a", Token: "token-a"}, {Owner: "closure_owner_b", Token: "token-b"}} {
				if err := writeJuiceFSJSON(juicefsClosureAdmissionOwnerPath(owner.Owner), owner); err != nil {
					t.Fatal(err)
				}
			}
			if err := juicefsLoadClosureAdmissionFence(); err != nil {
				t.Fatal(err)
			}
			failed, migratedWrites := false, 0
			juicefsClosureAdmissionWriteJSON = func(path string, value any) error {
				if path == juicefsClosureAdmissionOwnerPath("closure_owner_a") || path == juicefsClosureAdmissionOwnerPath("closure_owner_b") {
					if owner, ok := value.(juicefsClosureAdmissionOwner); ok && owner.MarkerIncarnation != "" {
						migratedWrites++
						if fault == "owner-write" && migratedWrites == 2 {
							failed = true
							return errors.New("legacy owner migration write")
						}
					}
				}
				return writeJuiceFSJSON(path, value)
			}
			juicefsClosureAdmissionSync = func(path string) error {
				if fault == "owners-sync" && path == juicefsClosureAdmissionOwnersRoot() && !failed {
					failed = true
					return errors.New("legacy owner migration sync")
				}
				return juicefsClosureAdmissionSyncDir(path)
			}
			if err := juicefsRetireClosureAdmissionOwner("closure_owner_a", "token-a"); err == nil {
				t.Fatal("migration fault accepted")
			}
			if !failed {
				t.Fatal("migration fault was not reached")
			}
			// Explicit fixture restart: production Load refuses post-activity calls.
			juicefsClosureAdmissionWriteJSON, juicefsClosureAdmissionSync = writeJuiceFSJSON, juicefsClosureAdmissionSyncDir
			juicefsClosureAdmission.Lock()
			juicefsClosureAdmission.closed, juicefsClosureAdmission.unresolved, juicefsClosureAdmission.owners, juicefsClosureAdmission.pending, juicefsClosureAdmission.retirementUncertain, juicefsClosureAdmission.activity, juicefsClosureAdmission.initializedRoot = false, nil, nil, nil, nil, nil, ""
			juicefsClosureAdmission.Unlock()
			if err := juicefsLoadClosureAdmissionFence(); err != nil {
				t.Fatalf("restart did not reconstruct migration: %v", err)
			}
			if err := juicefsRetireClosureAdmissionOwner("closure_owner_a", "token-a"); err != nil {
				t.Fatalf("first cancellation after restart: %v", err)
			}
			if err := juicefsRetireClosureAdmissionOwner("closure_owner_b", "token-b"); err != nil {
				t.Fatalf("second cancellation after restart: %v", err)
			}
			if leave, err := juicefsClosureAdmissionBegin(); err != nil {
				t.Fatalf("both migrated owners retained fence: %v", err)
			} else {
				leave()
			}
		})
	}
}
