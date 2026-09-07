package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func quotaHandoffFixture(t *testing.T) juicefsQuotaHandoffRequest {
	t.Helper()
	oldRoot, oldOps, oldProof := juicefsQuotaRecoveryStateRoot, juicefsOperationStateRoot, juicefsQuotaHandoffAbsence
	root := t.TempDir()
	juicefsQuotaRecoveryStateRoot, juicefsOperationStateRoot = filepath.Join(root, "quota"), filepath.Join(root, "ops")
	juicefsQuotaHandoffAbsence = func(juicefsQuotaHandoffRequest) error { return nil }
	t.Cleanup(func() {
		juicefsQuotaRecoveryStateRoot, juicefsOperationStateRoot, juicefsQuotaHandoffAbsence = oldRoot, oldOps, oldProof
	})
	return juicefsQuotaHandoffRequest{juicefsVolumeRequest: juicefsVolumeRequest{OperationID: "op_handoff", OrganizationID: "org_handoff", VolumeID: "vol_handoff", VolumeGeneration: "1", NamespaceFingerprint: strings.Repeat("a", 64), QuotaBytes: 1 << 30, InodeQuota: 1000},
		PreviousIncidentID: "incident_old", PreviousQuotaRepairLeaseID: "lease_old", PreviousRecoveryOperationID: "op_old",
		NextIncidentID: "incident_new", NextQuotaRepairLeaseID: "lease_new", NextSourceHostID: "host_new",
		NextPreviousRootGeneration: "2", NextRootGeneration: "3", NextAgentGeneration: "4", AttachmentManifestDigest: strings.Repeat("b", 64)}
}

func TestJuiceFSQuotaHandoffAbsentStateStillPermanentlyRetiresOldLease(t *testing.T) {
	p := quotaHandoffFixture(t)
	if _, err := handoffJuiceFSQuotaRecovery(p, false); err != nil {
		t.Fatal(err)
	}
	if err := juicefsQuotaLeaseNotRetired(p.VolumeID, p.PreviousQuotaRepairLeaseID); err == nil {
		t.Fatal("absent state did not fence old executor")
	}
	if err := juicefsQuotaLeaseNotRetired(p.VolumeID, p.NextQuotaRepairLeaseID); err != nil {
		t.Fatal(err)
	}
	status, found, err := juicefsQuotaHandoffStatus(p.OperationID)
	if err != nil || !found || status["state"] != "succeeded" {
		t.Fatalf("status=%v found=%v err=%v", status, found, err)
	}
	// Recover the crash between permanent completion and final operation fsync.
	if err := writeJuiceFSJSON(juicefsQuotaHandoffOperationPath(p.OperationID), juicefsQuotaHandoffJournal{Request: p}); err != nil {
		t.Fatal(err)
	}
	status, _, err = juicefsQuotaHandoffStatus(p.OperationID)
	if err != nil || status["state"] != "succeeded" {
		t.Fatal("complete lease tombstone not recovered", err)
	}
	for _, mutate := range []func(*juicefsQuotaHandoffRequest){
		func(q *juicefsQuotaHandoffRequest) { q.NextQuotaRepairLeaseID = "lease_foreign" },
		func(q *juicefsQuotaHandoffRequest) { q.NextRootGeneration = "5" },
		func(q *juicefsQuotaHandoffRequest) { q.AttachmentManifestDigest = strings.Repeat("c", 64) },
		func(q *juicefsQuotaHandoffRequest) { q.OperationID = "op_foreign" },
	} {
		q := p
		mutate(&q)
		if _, err := handoffJuiceFSQuotaRecovery(q, true); err == nil {
			t.Fatal("accepted changed handoff identity")
		}
	}
}

func TestJuiceFSQuotaHandoffRequiresExplicitResumeAfterUnprovenAbsence(t *testing.T) {
	p := quotaHandoffFixture(t)
	juicefsQuotaHandoffAbsence = func(juicefsQuotaHandoffRequest) error { return errors.New("writer remains") }
	if _, err := handoffJuiceFSQuotaRecovery(p, false); err == nil {
		t.Fatal("writer was ignored")
	}
	if err := juicefsQuotaLeaseNotRetired(p.VolumeID, p.PreviousQuotaRepairLeaseID); err != nil {
		t.Fatal("pre-proof failure retired lease")
	}
	status, found, err := juicefsQuotaHandoffStatus(p.OperationID)
	if err != nil || !found || status["state"] != "manual_required" {
		t.Fatal("missing manual fence")
	}
	juicefsQuotaHandoffAbsence = func(juicefsQuotaHandoffRequest) error { return nil }
	if _, err := handoffJuiceFSQuotaRecovery(p, false); err == nil {
		t.Fatal("blind redelivery resumed incomplete handoff")
	}
	if _, err := handoffJuiceFSQuotaRecovery(p, true); err != nil {
		t.Fatal(err)
	}
}

func TestJuiceFSQuotaHandoffRetiresOnlyUnexecutedMatchingRecord(t *testing.T) {
	for _, executed := range []bool{false, true} {
		t.Run(map[bool]string{false: "unexecuted", true: "executed"}[executed], func(t *testing.T) {
			p := quotaHandoffFixture(t)
			s := juicefsQuotaRecoveryState{VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, NamespaceFingerprint: p.NamespaceFingerprint,
				VolumeGeneration: p.VolumeGeneration, QuotaBytes: p.QuotaBytes, InodeQuota: p.InodeQuota, QuotaRepairIncidentID: p.PreviousIncidentID, QuotaRepairLeaseID: p.PreviousQuotaRepairLeaseID, State: "required"}
			if executed {
				s.OperationID = "op_executed"
			}
			if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(p.VolumeID), s); err != nil {
				t.Fatal(err)
			}
			_, err := handoffJuiceFSQuotaRecovery(p, false)
			if executed {
				if err == nil {
					t.Fatal("executed recovery retired")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if _, err := os.Stat(juicefsQuotaRecoveryStatePath(p.VolumeID)); !os.IsNotExist(err) {
				t.Fatal("old record remains", err)
			}
		})
	}
}

func TestJuiceFSQuotaHandoffGuardsSucceededAndStartedReceiptReplay(t *testing.T) {
	p := quotaHandoffFixture(t)
	if _, err := handoffJuiceFSQuotaRecovery(p, false); err != nil {
		t.Fatal(err)
	}
	for _, state := range []string{"started", "succeeded"} {
		r := juicefsOperationReceipt{OperationID: "op_prior", Kind: "quota_repair", CommandOp: "volume.juicefs_quota_repair", State: state,
			VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, VolumeGeneration: p.VolumeGeneration, NamespaceFingerprint: p.NamespaceFingerprint,
			QuotaRepairLeaseID: p.PreviousQuotaRepairLeaseID, QuotaRepairIncidentID: p.PreviousIncidentID, Result: map[string]any{"repaired": true}}
		if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
			t.Fatal(err)
		}
		if _, err := juicefsOperationStatus(r.OperationID); err == nil {
			t.Fatal("retired receipt returned status success")
		}
		if _, err := juicefsReconstructStartedOperation(r); err == nil {
			t.Fatal("retired receipt reconstructed")
		}
		payload, _ := json.Marshal(map[string]any{"operationId": r.OperationID, "volumeId": p.VolumeID, "quotaRepairLeaseId": p.PreviousQuotaRepairLeaseID})
		if _, handled, err := juicefsRecoverReceiptReplay(r.CommandOp, payload); !handled || err == nil {
			t.Fatal("retired old executor can replay")
		}
	}
}

func TestJuiceFSQuotaHandoffSerializesExecutorAndStatus(t *testing.T) {
	p := quotaHandoffFixture(t)
	payload, _ := json.Marshal(map[string]any{"volumeId": p.VolumeID})
	release := juicefsQuotaCommandExecutionLock("volume.juicefs_quota_repair", payload)
	acquired := make(chan func(), 1)
	go func() { acquired <- juicefsQuotaCommandExecutionLock("volume.juicefs_quota_recovery_handoff", payload) }()
	select {
	case unlock := <-acquired:
		unlock()
		release()
		t.Fatal("handoff crossed active executor")
	default:
	}
	release()
	(<-acquired)()
}

func TestJuiceFSQuotaHandoffNeverDeletesConcurrentForeignRecoveryState(t *testing.T) {
	p := quotaHandoffFixture(t)
	absenceStarted, allowAbsence := make(chan struct{}), make(chan struct{})
	juicefsQuotaHandoffAbsence = func(juicefsQuotaHandoffRequest) error {
		close(absenceStarted)
		<-allowAbsence
		return nil
	}
	done := make(chan error, 1)
	go func() { _, err := handoffJuiceFSQuotaRecovery(p, false); done <- err }()
	<-absenceStarted
	foreign := juicefsQuotaRecoveryState{VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, NamespaceFingerprint: p.NamespaceFingerprint,
		VolumeGeneration: p.VolumeGeneration, QuotaBytes: p.QuotaBytes, InodeQuota: p.InodeQuota,
		QuotaRepairIncidentID: "incident_foreign", QuotaRepairLeaseID: "lease_foreign", State: "required"}
	if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(p.VolumeID), foreign); err != nil {
		t.Fatal(err)
	}
	close(allowAbsence)
	if err := <-done; err == nil {
		t.Fatal("handoff retired a concurrent foreign recovery state")
	}
	got, err := juicefsReadQuotaRecoveryState(p.VolumeID)
	if err != nil || got.QuotaRepairIncidentID != foreign.QuotaRepairIncidentID || got.QuotaRepairLeaseID != foreign.QuotaRepairLeaseID {
		t.Fatalf("foreign recovery state was altered: %#v err=%v", got, err)
	}
}
