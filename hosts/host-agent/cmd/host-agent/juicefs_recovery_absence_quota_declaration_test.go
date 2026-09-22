package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestJuicefsRecoveryAbsenceQuotaDeclarationFromConservativeInitializer(t *testing.T) {
	old, oldAttachments := juicefsQuotaRecoveryStateRoot, juicefsAttachmentRoot
	juicefsQuotaRecoveryStateRoot = filepath.Join(t.TempDir(), "quota")
	juicefsAttachmentRoot = filepath.Join(t.TempDir(), "attachments")
	t.Cleanup(func() { juicefsQuotaRecoveryStateRoot, juicefsAttachmentRoot = old, oldAttachments })
	p := juicefsRootRecoveryConservativeInitRequest{OperationID: "op_initializer", IncidentID: "incident_initializer", PreviousRootGeneration: "9", RootGeneration: "10", AgentGeneration: "42", VolumeID: "volume_initializer", OrganizationID: "org_initializer", NamespaceFingerprint: strings.Repeat("d", 64), VolumeGeneration: "1", QuotaBytes: 1 << 30, InodeQuota: 1, QuotaRepairLeaseID: "lease_initializer"}
	if _, err := juicefsConservativeInitVolume(p); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(juicefsQuotaRecoveryStatePath(p.VolumeID))
	if err != nil {
		t.Fatal(err)
	}
	d, err := juicefsRecoveryAbsenceQuotaDeclarationFromRaw(raw, p.VolumeID)
	if err != nil || d.IncidentID != p.IncidentID || d.QuotaRepairLeaseID != p.QuotaRepairLeaseID || d.RootGeneration != p.RootGeneration {
		t.Fatalf("initializer declaration = %#v, %v", d, err)
	}
}

func TestJuicefsRecoveryAbsenceQuotaDeclarationFromRaw(t *testing.T) {
	state := juicefsQuotaRecoveryState{VolumeID: "volume_1", OrganizationID: "org_1", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "2", QuotaBytes: 1 << 30, InodeQuota: 3, QuotaRepairIncidentID: "incident_1", QuotaRepairLeaseID: "lease_1", AgentGeneration: "7", PreviousRootGeneration: "6", RootGeneration: "7", State: "required"}
	raw, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	got, err := juicefsRecoveryAbsenceQuotaDeclarationFromRaw(raw, state.VolumeID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Version != 1 || got.VolumeID != state.VolumeID || got.QuotaBytes != state.QuotaBytes {
		t.Fatalf("declaration = %#v", got)
	}
	state.VolumeGeneration = "bad"
	raw, _ = json.Marshal(state)
	if _, err := juicefsRecoveryAbsenceQuotaDeclarationFromRaw(raw, state.VolumeID); err == nil {
		t.Fatal("accepted bad generation")
	}
	state.VolumeGeneration = "2"
	state.QuotaBytes = -1
	raw, _ = json.Marshal(state)
	if _, err := juicefsRecoveryAbsenceQuotaDeclarationFromRaw(raw, state.VolumeID); err == nil {
		t.Fatal("accepted negative quota")
	}
	state.QuotaBytes, state.AgentGeneration = 1<<30, "agent_not_numeric"
	raw, _ = json.Marshal(state)
	if _, err := juicefsRecoveryAbsenceQuotaDeclarationFromRaw(raw, state.VolumeID); err == nil {
		t.Fatal("accepted non-numeric agent generation")
	}
	// The incident-side initializer intentionally persists a required fence
	// before it has a lease/current root. It is observed history, not coverage.
	state.QuotaBytes = 1 << 30
	state.AgentGeneration = "7"
	state.QuotaRepairLeaseID, state.RootGeneration, state.OperationID, state.AckOperationID = "", "", "", ""
	raw, _ = json.Marshal(state)
	pending, err := juicefsRecoveryAbsenceQuotaDeclarationFromRaw(raw, state.VolumeID)
	if err != nil || pending.RootGeneration != "0" || pending.RawRootGeneration != "" {
		t.Fatalf("pending declaration = %#v, %v", pending, err)
	}
	if strings.Contains(string(mustJSON(t, pending)), "rawRootGeneration") {
		t.Fatal("serialized declaration exposed private root")
	}
}

func TestJuicefsRecoveryAbsenceQuotaDeclarationProducerPhases(t *testing.T) {
	base := juicefsQuotaRecoveryState{VolumeID: "volume_phase", OrganizationID: "org_phase", NamespaceFingerprint: strings.Repeat("b", 64), VolumeGeneration: "1", QuotaBytes: 1 << 30, InodeQuota: 1, QuotaRepairIncidentID: "incident_phase", QuotaRepairLeaseID: "lease_phase", AgentGeneration: "1234567890123456789", PreviousRootGeneration: "1\x00private", RootGeneration: "2\x00private", State: "required"}
	for _, phase := range []string{"required", "repairing", "ready", "acknowledged", "manual_required"} {
		s := base
		s.State = phase
		if phase == "repairing" || phase == "ready" || phase == "acknowledged" {
			s.OperationID = "repair_phase"
		}
		if phase == "acknowledged" {
			s.AckOperationID = "ack_phase"
		}
		raw := mustJSON(t, s)
		got, err := juicefsRecoveryAbsenceQuotaDeclarationFromRaw(raw, s.VolumeID)
		if err != nil {
			t.Fatalf("%s rejected: %v", phase, err)
		}
		if got.RootGeneration != "2" || got.RawRootGeneration != s.RootGeneration {
			t.Fatalf("%s root projection = %#v", phase, got)
		}
		if got.SourceFingerprint == "" {
			t.Fatalf("%s lost source fingerprint", phase)
		}
	}
}

func TestJuicefsRecoveryAbsenceQuotaDeclarationBaselineIsBijectionAndPrivate(t *testing.T) {
	// This is the same shape conservative initialization writes before the
	// repair worker can advance it.  The raw root suffix is intentionally real
	// data, not a field-name-only redaction test.
	produced := juicefsQuotaRecoveryState{VolumeID: "volume_init", OrganizationID: "org_init", NamespaceFingerprint: strings.Repeat("c", 64), VolumeGeneration: "1", QuotaBytes: 1 << 30, InodeQuota: 1, QuotaRepairIncidentID: "incident_init", QuotaRepairLeaseID: "lease_init", AgentGeneration: "42", PreviousRootGeneration: "9\x00mountinfo-private", RootGeneration: "10\x00mountinfo-private", State: "required"}
	raw := mustJSON(t, produced)
	d, err := juicefsRecoveryAbsenceQuotaDeclarationFromRaw(raw, produced.VolumeID)
	if err != nil {
		t.Fatal(err)
	}
	entry := "quota_recovery/volume_init.json/" + d.SourceFingerprint
	h := sha256.Sum256([]byte(entry))
	s := juicefsRecoveryAbsenceState{QuotaDeclarationVersion: 1, QuotaDeclarations: []juicefsRecoveryAbsenceQuotaDeclaration{d}, QuotaDeclarationBaselines: map[string][]byte{"volume_init.json": raw}, InventoryCounts: map[string]int{"quota_recovery": 1}, InventoryEntries: []string{entry}, InventoryDigest: hex.EncodeToString(h[:])}
	if err := juicefsRecoveryAbsenceValidateQuotaDeclarationBaseline(s); err != nil {
		t.Fatalf("valid producer state rejected: %v", err)
	}
	receipt, err := juicefsRecoveryAbsenceCheckedReceipt(s, false)
	if err != nil {
		t.Fatal(err)
	}
	public, err := json.Marshal(receipt)
	if err != nil || strings.Contains(string(public), "mountinfo-private") || strings.Contains(string(public), "quotaDeclarationBaselines") {
		t.Fatalf("private baseline escaped: %s %v", public, err)
	}
	for _, mutate := range []func(*juicefsRecoveryAbsenceState){
		func(x *juicefsRecoveryAbsenceState) { delete(x.QuotaDeclarationBaselines, "volume_init.json") },
		func(x *juicefsRecoveryAbsenceState) { x.QuotaDeclarationBaselines["volume_init.json"][0] ^= 1 },
		func(x *juicefsRecoveryAbsenceState) {
			x.QuotaDeclarationBaselines["extra.json"] = append([]byte(nil), raw...)
		},
		func(x *juicefsRecoveryAbsenceState) { x.QuotaDeclarations[0].QuotaBytes += 1 },
		func(x *juicefsRecoveryAbsenceState) {
			x.InventoryEntries[0] = "quota_recovery/replaced.json/" + d.SourceFingerprint
			h := sha256.Sum256([]byte(x.InventoryEntries[0]))
			x.InventoryDigest = hex.EncodeToString(h[:])
		},
	} {
		bad := s
		bad.QuotaDeclarations = append([]juicefsRecoveryAbsenceQuotaDeclaration(nil), s.QuotaDeclarations...)
		bad.QuotaDeclarationBaselines = map[string][]byte{}
		for key, value := range s.QuotaDeclarationBaselines {
			bad.QuotaDeclarationBaselines[key] = append([]byte(nil), value...)
		}
		mutate(&bad)
		if err := juicefsRecoveryAbsenceValidateQuotaDeclarationBaseline(bad); err == nil {
			t.Fatal("accepted tampered quota baseline")
		}
		if _, err := juicefsRecoveryAbsenceCheckedReceipt(bad, false); err == nil {
			t.Fatal("exported tampered quota baseline")
		}
	}
	legacy, err := juicefsRecoveryAbsenceCheckedReceipt(juicefsRecoveryAbsenceState{}, false)
	if err != nil || legacy["quotaDeclarationSchemaVersion"] != nil || legacy["quotaDeclarations"] != nil {
		t.Fatalf("legacy receipt changed: %#v %v", legacy, err)
	}
}

func mustJSON(t *testing.T, value any) []byte {
	t.Helper()
	b, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
