package main

import (
	"path/filepath"
	"testing"
	"time"
)

func TestJuiceFSQuotaObservationCASRejectsSameIncidentStaleObserver(t *testing.T) {
	oldRoot := juicefsQuotaRecoveryStateRoot
	juicefsQuotaRecoveryStateRoot = filepath.Join(t.TempDir(), "quota")
	t.Cleanup(func() { juicefsQuotaRecoveryStateRoot = oldRoot })
	state := juicefsQuotaRecoveryState{VolumeID: "vol_cas", OrganizationID: "org_cas", NamespaceFingerprint: "namespace", VolumeGeneration: "1",
		QuotaBytes: 1 << 30, InodeQuota: 100, QuotaRepairIncidentID: "incident", QuotaRepairLeaseID: "lease", RootGeneration: "2", State: "required", UpdatedAt: time.Unix(1, 0)}
	if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(state.VolumeID), state); err != nil {
		t.Fatal(err)
	}
	before, err := juicefsReadQuotaRecoveryState(state.VolumeID)
	if err != nil {
		t.Fatal(err)
	}
	// Same incident and identity, but a newer observer already committed a
	// root generation. A stale sample must not roll it back.
	state.RootGeneration, state.UpdatedAt = "3", time.Unix(2, 0)
	if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(state.VolumeID), state); err != nil {
		t.Fatal(err)
	}
	unlock := juicefsQuotaRecoveryLeafLock(state.VolumeID)
	err = juicefsCommitQuotaRecoveryObservationLocked(state.VolumeID, before, "2", juicefsQuotaObservation{QuotaBytes: 1 << 30, InodeQuota: 100})
	unlock()
	if err == nil {
		t.Fatal("stale same-incident quota observer overwrote a newer revision")
	}
	got, err := juicefsReadQuotaRecoveryState(state.VolumeID)
	if err != nil || got.RootGeneration != "3" {
		t.Fatalf("newer recovery state was overwritten: %#v err=%v", got, err)
	}
}
