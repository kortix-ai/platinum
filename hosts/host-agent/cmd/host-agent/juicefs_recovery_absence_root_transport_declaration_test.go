package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestJuicefsRecoveryAbsenceRootTransportDeclarationActualROProducer(t *testing.T) {
	oldRoot, oldAgent := juicefsRootRecoveryStateRoot, juicefsAgentRecoveryGeneration
	juicefsRootRecoveryStateRoot, juicefsAgentRecoveryGeneration = t.TempDir(), "42"
	t.Cleanup(func() { juicefsRootRecoveryStateRoot, juicefsAgentRecoveryGeneration = oldRoot, oldAgent })
	meta := juicefsAttachmentMeta{AttachmentID: "attachment_root_declaration", VolumeID: "volume_root_declaration", OrganizationID: "org_root_declaration", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "2", AttachEpoch: 7, Mode: "ro"}
	if err := juicefsWriteRootTransportRecovery(meta, "incident_root_declaration", "", ""); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(juicefsRootRecoveryStatePath(meta.AttachmentID))
	if err != nil {
		t.Fatal(err)
	}
	d, err := juicefsRecoveryAbsenceRootTransportDeclarationFromRaw(raw, meta.AttachmentID)
	if err != nil || d.State != "transport_required" || d.PreviousRootGeneration != "0" || d.RootGeneration != "0" || d.AttachEpoch != meta.AttachEpoch {
		t.Fatalf("declaration=%#v err=%v", d, err)
	}
	public, err := json.Marshal(d)
	if err != nil || strings.Contains(string(public), "host") || strings.Contains(string(public), "mode") || strings.Contains(string(public), "lease") {
		t.Fatalf("unexpected public transport declaration: %s %v", public, err)
	}
	badMode := meta
	badMode.Mode = "rw"
	if err := juicefsWriteRootTransportRecovery(badMode, "incident_bad_mode", "1", "2"); err == nil {
		t.Fatal("accepted a non-RO root transport producer")
	}
}

func TestJuicefsRecoveryAbsenceRootTransportDeclarationAcknowledgedAndPrivateRoots(t *testing.T) {
	state := juicefsRootRecoveryState{IncidentID: "incident_root_ack", AttachmentID: "attachment_root_ack", VolumeID: "volume_root_ack", OrganizationID: "org_root_ack", NamespaceFingerprint: strings.Repeat("b", 64), VolumeGeneration: "9", AgentGeneration: "19", PreviousRootGeneration: "8\x00private_previous", RootGeneration: "9\x00private_root", AttachEpoch: 4, AckOperationID: "ack_root_transport", NewAttachEpoch: 9, State: "acknowledged"}
	raw := mustJSON(t, state)
	d, err := juicefsRecoveryAbsenceRootTransportDeclarationFromRaw(raw, state.AttachmentID)
	if err != nil || d.PreviousRootGeneration != "8" || d.RootGeneration != "9" || d.RawRootGeneration != state.RootGeneration || d.AckOperationID != state.AckOperationID || d.NewAttachEpoch != state.NewAttachEpoch {
		t.Fatalf("declaration=%#v err=%v", d, err)
	}
	if public, err := json.Marshal(d); err != nil || strings.Contains(string(public), "private") {
		t.Fatalf("private root escaped: %s %v", public, err)
	}
	for _, mutate := range []func(*juicefsRootRecoveryState){
		func(x *juicefsRootRecoveryState) { x.AckOperationID = "" },
		func(x *juicefsRootRecoveryState) { x.NewAttachEpoch = x.AttachEpoch },
		func(x *juicefsRootRecoveryState) { x.NewAttachEpoch = int64(juicefsMetricsMaxCounter) + 1 },
		func(x *juicefsRootRecoveryState) { x.State = "required" },
	} {
		bad := state
		mutate(&bad)
		if _, err := juicefsRecoveryAbsenceRootTransportDeclarationFromRaw(mustJSON(t, bad), bad.AttachmentID); err == nil {
			t.Fatal("accepted malformed root transport acknowledgement")
		}
	}
}

func TestJuicefsRecoveryAbsenceRootTransportDeclarationBaselineAndDrift(t *testing.T) {
	state := juicefsRootRecoveryState{IncidentID: "incident_root_baseline", AttachmentID: "attachment_root_baseline", VolumeID: "volume_root_baseline", OrganizationID: "org_root_baseline", NamespaceFingerprint: strings.Repeat("c", 64), VolumeGeneration: "1", AgentGeneration: "3", PreviousRootGeneration: "1", RootGeneration: "2", AttachEpoch: 1, State: "transport_required"}
	raw := mustJSON(t, state)
	d, err := juicefsRecoveryAbsenceRootTransportDeclarationFromRaw(raw, state.AttachmentID)
	if err != nil {
		t.Fatal(err)
	}
	entry := "root_recovery/" + state.AttachmentID + ".json/" + d.SourceFingerprint
	h := sha256.Sum256([]byte(entry))
	s := juicefsRecoveryAbsenceState{State: "started", RootTransportDeclarationVersion: 1, RootTransportDeclarations: []juicefsRecoveryAbsenceRootTransportDeclaration{d}, RootTransportDeclarationBaselines: map[string][]byte{state.AttachmentID + ".json": raw}, InventoryCounts: map[string]int{"root_recovery": 1}, InventoryEntries: []string{entry}, InventoryDigest: hex.EncodeToString(h[:])}
	if err := juicefsRecoveryAbsenceValidateRootTransportDeclarationBaseline(s); err != nil {
		t.Fatal(err)
	}
	receipt, err := juicefsRecoveryAbsenceCheckedReceipt(s, false)
	if err != nil || receipt["rootTransportDeclarationSchemaVersion"] != 1 {
		t.Fatalf("checked receipt=%#v err=%v", receipt, err)
	}
	for _, mutate := range []func(*juicefsRecoveryAbsenceState){
		func(x *juicefsRecoveryAbsenceState) {
			x.RootTransportDeclarationBaselines[state.AttachmentID+".json"][0] ^= 1
		},
		func(x *juicefsRecoveryAbsenceState) { x.RootTransportDeclarations[0].AttachEpoch++ },
		func(x *juicefsRecoveryAbsenceState) {
			x.InventoryEntries[0] = "root_recovery/other.json/" + d.SourceFingerprint
		},
	} {
		bad := s
		bad.RootTransportDeclarations = append([]juicefsRecoveryAbsenceRootTransportDeclaration(nil), s.RootTransportDeclarations...)
		bad.RootTransportDeclarationBaselines = map[string][]byte{state.AttachmentID + ".json": append([]byte(nil), raw...)}
		bad.InventoryEntries = append([]string(nil), s.InventoryEntries...)
		mutate(&bad)
		if err := juicefsRecoveryAbsenceValidateRootTransportDeclarationBaseline(bad); err == nil {
			t.Fatal("accepted tampered root transport baseline")
		}
	}
	legacy := s
	legacy.RootTransportDeclarationVersion, legacy.RootTransportDeclarations, legacy.RootTransportDeclarationBaselines = 0, nil, nil
	if err := juicefsRecoveryAbsenceValidateRootTransportDeclarationBaseline(legacy); err != nil {
		t.Fatalf("legacy root selector changed: %v", err)
	}
}

func TestJuicefsRecoveryAbsenceRootTransportDeclarationCombinedBaselineBudget(t *testing.T) {
	state := juicefsRootRecoveryState{IncidentID: "incident_root_budget", AttachmentID: "attachment_root_budget", VolumeID: "volume_root_budget", OrganizationID: "org_root_budget", NamespaceFingerprint: strings.Repeat("d", 64), VolumeGeneration: "1", AgentGeneration: "3", PreviousRootGeneration: "1", RootGeneration: "2", AttachEpoch: 1, State: "transport_required"}
	raw := mustJSON(t, state)
	d, err := juicefsRecoveryAbsenceRootTransportDeclarationFromRaw(raw, state.AttachmentID)
	if err != nil {
		t.Fatal(err)
	}
	entry := "root_recovery/" + state.AttachmentID + ".json/" + d.SourceFingerprint
	h := sha256.Sum256([]byte(entry))
	// The bound applies across all three private declaration maps. These
	// retained quota bytes are individually below the read ceiling but cannot
	// be smuggled alongside a root declaration to exceed the terminal record.
	quotaBaselines := map[string][]byte{}
	for i := 0; i < 130; i++ {
		quotaBaselines["quota_"+strconv.Itoa(i)+".json"] = bytesOf('q', juicefsRecoveryAbsenceMaxQuotaBaselineBytes-1)
	}
	s := juicefsRecoveryAbsenceState{State: "started", RootTransportDeclarationVersion: 1, RootTransportDeclarations: []juicefsRecoveryAbsenceRootTransportDeclaration{d}, RootTransportDeclarationBaselines: map[string][]byte{state.AttachmentID + ".json": raw}, QuotaDeclarationBaselines: quotaBaselines, InventoryCounts: map[string]int{"root_recovery": 1}, InventoryEntries: []string{entry}, InventoryDigest: hex.EncodeToString(h[:])}
	if err := juicefsRecoveryAbsenceValidateRootTransportDeclarationBaseline(s); err == nil {
		t.Fatal("accepted declaration baselines above the shared bound")
	}
}

func bytesOf(value byte, count int) []byte {
	return []byte(strings.Repeat(string(value), count))
}

func TestJuicefsRecoveryAbsenceRootTransportDeclarationInventoryUsesActualRawBytes(t *testing.T) {
	oldAttachment, oldBarrier, oldCheckpoint, oldAbort := juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot
	oldQuota, oldGit, oldGitWriter, oldRoot, oldOps, oldIncident := juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot, juicefsGitWriterManifestRoot, juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot
	juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot = t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot, juicefsGitWriterManifestRoot, juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot = t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	t.Cleanup(func() {
		juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot = oldAttachment, oldBarrier, oldCheckpoint, oldAbort
		juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot, juicefsGitWriterManifestRoot, juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot = oldQuota, oldGit, oldGitWriter, oldRoot, oldOps, oldIncident
	})
	state := juicefsRootRecoveryState{IncidentID: "incident_root_inventory", AttachmentID: "attachment_root_inventory", VolumeID: "volume_root_inventory", OrganizationID: "org_root_inventory", NamespaceFingerprint: strings.Repeat("e", 64), VolumeGeneration: "1", AgentGeneration: "4", PreviousRootGeneration: "1", RootGeneration: "2", AttachEpoch: 1, State: "transport_required"}
	if err := writeJuiceFSJSON(juicefsRootRecoveryStatePath(state.AttachmentID), state); err != nil {
		t.Fatal(err)
	}
	counts, entries, _, _, _, _, _, _, roots, baselines, digest, err := juicefsRecoveryAbsenceInventoryWithQuotaGitAndRootTransportDeclarations()
	if err != nil || counts["root_recovery"] != 1 || len(roots) != 1 || len(baselines) != 1 || !strings.HasPrefix(entries[0], "root_recovery/"+state.AttachmentID+".json/") {
		t.Fatalf("inventory counts=%v entries=%v roots=%#v baselines=%d digest=%q err=%v", counts, entries, roots, len(baselines), digest, err)
	}
	old := baselines[state.AttachmentID+".json"]
	state.AckOperationID, state.NewAttachEpoch, state.State = "ack_root_inventory", 2, "acknowledged"
	if err := writeJuiceFSJSON(filepath.Join(juicefsRootRecoveryStateRoot, state.AttachmentID+".json"), state); err != nil {
		t.Fatal(err)
	}
	_, _, _, _, _, _, _, _, _, after, afterDigest, err := juicefsRecoveryAbsenceInventoryWithQuotaGitAndRootTransportDeclarations()
	if err != nil || string(after[state.AttachmentID+".json"]) == string(old) || afterDigest == digest {
		t.Fatalf("raw root update was not observed: digest %q -> %q err=%v", digest, afterDigest, err)
	}
}
