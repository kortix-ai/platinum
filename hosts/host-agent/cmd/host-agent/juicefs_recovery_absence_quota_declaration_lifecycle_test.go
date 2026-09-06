package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

// TestJuicefsRecoveryAbsenceQuotaDeclarationPublicLifecycle keeps the
// checkpoint's clone/publish history from freshAbortCallerFixture, but creates
// the absence authority through the public prove/freeze entrypoint. In
// particular, it never fabricates a frozen v1 record or a quota repair result.
func TestJuicefsRecoveryAbsenceQuotaDeclarationPublicLifecycle(t *testing.T) {
	for _, tc := range []struct {
		name                 string
		readyQuota           bool
		readyGitQuota        bool
		acknowledgedGitQuota bool
		nearLimitQuota       bool
		overBudgetQuota      bool
		combinedQuotaBudget  bool
		rootTransport        bool
		legacy               bool
		wantDeclarations     int
		wantGitDeclarations  int
		wantRootDeclarations int
	}{
		{name: "zero quota", wantDeclarations: 0},
		{name: "ready quota", readyQuota: true, wantDeclarations: 1},
		{name: "ready Git quota freezes and rejects raw progress", readyGitQuota: true, wantDeclarations: 0, wantGitDeclarations: 1},
		{name: "acknowledged Git quota completes public abort", acknowledgedGitQuota: true, wantDeclarations: 0, wantGitDeclarations: 1},
		{name: "near limit quota", nearLimitQuota: true, wantDeclarations: 11},
		{name: "over budget quota", overBudgetQuota: true, wantDeclarations: 0},
		{name: "combined volume Git and root transport budget", combinedQuotaBudget: true, wantDeclarations: 0},
		{name: "RO transport journal freezes and rejects raw acknowledgement", rootTransport: true, wantDeclarations: 0, wantRootDeclarations: 1},
		{name: "legacy zero quota", legacy: true, wantDeclarations: 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// freshAbortCallerFixture deliberately closes admission for its
			// authority. Restore the process-global state from before that
			// fixture after every nested cleanup has run.
			juicefsClosureAdmission.Lock()
			beforeFixtureClosed, beforeFixtureActive, beforeFixturePins := juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.pins
			juicefsClosureAdmission.Unlock()
			t.Cleanup(func() {
				juicefsClosureAdmission.Lock()
				juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.pins = beforeFixtureClosed, beforeFixtureActive, beforeFixturePins
				juicefsClosureAdmission.Unlock()
			})
			_, p, _ := freshAbortCallerFixture(t)

			// Isolate the public authority from the fixture's prior absence
			// record and from any quota journal it used to produce the checkpoint.
			oldAbsence, oldAdmission, oldQuota, oldGit, oldRootTransport := juicefsRecoveryAbsenceRoot, juicefsClosureAdmissionRoot, juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot
			juicefsRecoveryAbsenceRoot, juicefsClosureAdmissionRoot, juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot = t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
			for _, root := range []string{juicefsRecoveryAbsenceRoot, juicefsClosureAdmissionRoot, juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot} {
				entries, err := os.ReadDir(root)
				if err != nil || len(entries) != 0 {
					t.Fatalf("new lifecycle root %q entries=%#v err=%v", root, entries, err)
				}
			}
			t.Cleanup(func() {
				juicefsRecoveryAbsenceRoot, juicefsClosureAdmissionRoot, juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot = oldAbsence, oldAdmission, oldQuota, oldGit, oldRootTransport
			})

			juicefsClosureAdmission.Lock()
			oldClosed, oldActive, oldPins := juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.pins
			juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.pins = false, 0, nil
			juicefsClosureAdmission.Unlock()
			t.Cleanup(func() {
				juicefsClosureAdmission.Lock()
				juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.pins = oldClosed, oldActive, oldPins
				juicefsClosureAdmission.Unlock()
			})

			// The real preflight is intentional. These seams only give it the same
			// live config/namespace/client/root observations as the abort caller.
			oldPreflight := juicefsRecoveryAbsencePreflightCheck
			oldConfig, oldNamespace := juicefsRecoveryAbsenceConfig, juicefsRecoveryAbsenceNamespace
			oldClient, oldMount := juicefsRecoveryAbsenceClientProbe, juicefsRecoveryAbsenceRootGeneration
			juicefsRecoveryAbsencePreflightCheck = juicefsRecoveryAbsencePreflight
			juicefsRecoveryAbsenceConfig = juicefsRuntimeRecoverAbortConfig
			juicefsRecoveryAbsenceNamespace = juicefsRuntimeRecoverAbortNamespace
			juicefsRecoveryAbsenceClientProbe = juicefsRuntimeRecoverAbortClientProbe
			juicefsRecoveryAbsenceRootGeneration = juicefsRuntimeRecoverAbortMountGeneration
			t.Cleanup(func() {
				juicefsRecoveryAbsencePreflightCheck = oldPreflight
				juicefsRecoveryAbsenceConfig, juicefsRecoveryAbsenceNamespace = oldConfig, oldNamespace
				juicefsRecoveryAbsenceClientProbe, juicefsRecoveryAbsenceRootGeneration = oldClient, oldMount
			})

			if tc.readyQuota {
				// Producer-shaped durable input only: this test does not invoke or
				// claim to exercise actual quota repair.
				quota := juicefsQuotaRecoveryState{VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, NamespaceFingerprint: p.NamespaceFingerprint, VolumeGeneration: p.VolumeGeneration, QuotaBytes: 1 << 30, InodeQuota: 19, QuotaRepairIncidentID: p.RecoveryIncidentID, QuotaRepairLeaseID: p.RecoveryLeaseID, AgentGeneration: "19", PreviousRootGeneration: p.RecoveryAbsence.PreviousRootGeneration, RootGeneration: p.RecoveryAbsence.RootGeneration, OperationID: "quota_ready_lifecycle", State: "ready"}
				if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(quota.VolumeID), quota); err != nil {
					t.Fatal(err)
				}
			}
			if tc.readyGitQuota || tc.acknowledgedGitQuota {
				// This is the real conservative producer's durable required fence,
				// advanced only to the producer's ready shape so public absence can
				// capture its exact nonterminal journal bytes without running repair.
				init := juicefsRootRecoveryConservativeInitRequest{ProjectID: "project_git_lifecycle", OrganizationID: p.OrganizationID, NamespaceFingerprint: p.NamespaceFingerprint, ProjectQuotaBytes: 1 << 30, ProjectInodeQuota: 19, IncidentID: p.RecoveryIncidentID, QuotaRepairLeaseID: p.RecoveryLeaseID, AgentGeneration: "19", PreviousRootGeneration: p.RecoveryAbsence.PreviousRootGeneration, RootGeneration: p.RecoveryAbsence.RootGeneration}
				if _, err := juicefsConservativeInitProject(init); err != nil {
					t.Fatal(err)
				}
				state, err := juicefsReadGitQuotaRecoveryState(init.ProjectID)
				if err != nil || state.State != "required" {
					t.Fatalf("conservative Git producer=%#v err=%v", state, err)
				}
				state.State, state.OperationID = "ready", "repair_git_lifecycle"
				if tc.acknowledgedGitQuota {
					state.State, state.AckOperationID = "acknowledged", "ack_git_lifecycle"
				}
				if err := writeJuiceFSJSON(juicefsGitQuotaRecoveryStatePath(state.ProjectID), state); err != nil {
					t.Fatal(err)
				}
			}
			if tc.rootTransport {
				oldAgent := juicefsAgentRecoveryGeneration
				// The fresh-abort fixture's agent identity is deliberately an
				// opaque witness string. The actual RO journal producer stores an
				// agent generation, which is a canonical decimal on real hosts.
				juicefsAgentRecoveryGeneration = "19"
				t.Cleanup(func() { juicefsAgentRecoveryGeneration = oldAgent })
				meta := juicefsAttachmentMeta{AttachmentID: "attachment_root_lifecycle", VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, NamespaceFingerprint: p.NamespaceFingerprint, VolumeGeneration: p.VolumeGeneration, AttachEpoch: 4, Mode: "ro"}
				if err := juicefsWriteRootTransportRecovery(meta, p.RecoveryIncidentID, p.RecoveryAbsence.PreviousRootGeneration, p.RecoveryAbsence.RootGeneration); err != nil {
					t.Fatal(err)
				}
			}
			if tc.nearLimitQuota || tc.overBudgetQuota || tc.combinedQuotaBudget {
				count := 11
				if tc.overBudgetQuota {
					count = 16
				}
				if tc.combinedQuotaBudget {
					count = 8
				}
				if tc.nearLimitQuota {
					maxOperationID := strings.Repeat("o", 128)
					p.OperationID, p.RecoveryOperationID = maxOperationID, maxOperationID
					p.RecoveryAbsence.OperationID = maxOperationID
				}
				if tc.combinedQuotaBudget {
					for i := 0; i < 8; i++ {
						git := juicefsGitQuotaRecoveryState{ProjectID: fmt.Sprintf("git_budget_%d", i), OrganizationID: p.OrganizationID, NamespaceFingerprint: p.NamespaceFingerprint, ProjectQuotaBytes: 1 << 30, ProjectInodeQuota: 19, QuotaRepairIncidentID: p.RecoveryIncidentID, AgentGeneration: "19", PreviousRootGeneration: p.RecoveryAbsence.PreviousRootGeneration, RootGeneration: p.RecoveryAbsence.RootGeneration, State: "required"}
						raw, err := json.Marshal(git)
						if err != nil || len(raw) >= juicefsRecoveryAbsenceMaxQuotaBaselineBytes {
							t.Fatalf("Git producer raw=%d err=%v", len(raw), err)
						}
						raw = append(raw, strings.Repeat(" ", juicefsRecoveryAbsenceMaxQuotaBaselineBytes-len(raw))...)
						if err := os.WriteFile(juicefsGitQuotaRecoveryStatePath(git.ProjectID), raw, 0o600); err != nil {
							t.Fatal(err)
						}
						root := juicefsRootRecoveryState{IncidentID: p.RecoveryIncidentID, AttachmentID: fmt.Sprintf("root_budget_%d", i), VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, NamespaceFingerprint: p.NamespaceFingerprint, VolumeGeneration: p.VolumeGeneration, AgentGeneration: "19", PreviousRootGeneration: p.RecoveryAbsence.PreviousRootGeneration, RootGeneration: p.RecoveryAbsence.RootGeneration, AttachEpoch: int64(i + 1), State: "transport_required"}
						raw, err = json.Marshal(root)
						if err != nil || len(raw) >= juicefsRecoveryAbsenceMaxQuotaBaselineBytes {
							t.Fatalf("root transport producer raw=%d err=%v", len(raw), err)
						}
						raw = append(raw, strings.Repeat(" ", juicefsRecoveryAbsenceMaxQuotaBaselineBytes-len(raw))...)
						if err := os.WriteFile(juicefsRootRecoveryStatePath(root.AttachmentID), raw, 0o600); err != nil {
							t.Fatal(err)
						}
					}
				}
				for i := 0; i < count; i++ {
					quota := juicefsQuotaRecoveryState{VolumeID: fmt.Sprintf("quota_lifecycle_%d", i), OrganizationID: p.OrganizationID, NamespaceFingerprint: p.NamespaceFingerprint, VolumeGeneration: p.VolumeGeneration, QuotaBytes: 1 << 30, InodeQuota: 19, QuotaRepairIncidentID: p.RecoveryIncidentID, AgentGeneration: "19", PreviousRootGeneration: p.RecoveryAbsence.PreviousRootGeneration, RootGeneration: p.RecoveryAbsence.RootGeneration, State: "required"}
					raw, err := json.Marshal(quota)
					if err != nil || len(raw) >= juicefsRecoveryAbsenceMaxQuotaBaselineBytes {
						t.Fatalf("quota producer raw=%d err=%v", len(raw), err)
					}
					// Trailing JSON whitespace is preserved as producer history and
					// accepted by the real parser; it exercises base64 expansion
					// without inventing a declaration field.
					raw = append(raw, strings.Repeat(" ", juicefsRecoveryAbsenceMaxQuotaBaselineBytes-len(raw))...)
					if err := os.WriteFile(juicefsQuotaRecoveryStatePath(quota.VolumeID), raw, 0o600); err != nil {
						t.Fatal(err)
					}
				}
			}

			prove := *p.RecoveryAbsence
			prove.Action, prove.FrozenAggregateDigest = "prove", ""
			proved, err := juicefsRecoveryAbsence(prove)
			if tc.overBudgetQuota || tc.combinedQuotaBudget {
				if err == nil {
					t.Fatal("over-budget producer journals were proved")
				}
				var started juicefsRecoveryAbsenceState
				if readErr := readJuiceFSJSON(juicefsRecoveryAbsencePath(prove.RoundID, prove.Attempt), &started); readErr != nil || started.State != "started" {
					t.Fatalf("over-budget proof durable state=%#v err=%v", started, readErr)
				}
				if started.PerHostProofDigest != "" || len(started.CheckpointAbortEffects) != 0 || started.RootTransportDeclarationVersion != 0 || len(started.RootTransportDeclarations) != 0 || len(started.RootTransportDeclarationBaselines) != 0 {
					t.Fatalf("over-budget proof persisted authority: %#v", started)
				}
				compactCount := 16
				if tc.combinedQuotaBudget {
					compactCount = 8
				}
				for i := 0; i < compactCount; i++ {
					quota := juicefsQuotaRecoveryState{VolumeID: fmt.Sprintf("quota_lifecycle_%d", i), OrganizationID: p.OrganizationID, NamespaceFingerprint: p.NamespaceFingerprint, VolumeGeneration: p.VolumeGeneration, QuotaBytes: 1 << 30, InodeQuota: 19, QuotaRepairIncidentID: p.RecoveryIncidentID, AgentGeneration: "19", PreviousRootGeneration: p.RecoveryAbsence.PreviousRootGeneration, RootGeneration: p.RecoveryAbsence.RootGeneration, State: "required"}
					if writeErr := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(quota.VolumeID), quota); writeErr != nil {
						t.Fatal(writeErr)
					}
				}
				if tc.combinedQuotaBudget {
					for i := 0; i < 8; i++ {
						git := juicefsGitQuotaRecoveryState{ProjectID: fmt.Sprintf("git_budget_%d", i), OrganizationID: p.OrganizationID, NamespaceFingerprint: p.NamespaceFingerprint, ProjectQuotaBytes: 1 << 30, ProjectInodeQuota: 19, QuotaRepairIncidentID: p.RecoveryIncidentID, AgentGeneration: "19", PreviousRootGeneration: p.RecoveryAbsence.PreviousRootGeneration, RootGeneration: p.RecoveryAbsence.RootGeneration, State: "required"}
						if err := writeJuiceFSJSON(juicefsGitQuotaRecoveryStatePath(git.ProjectID), git); err != nil {
							t.Fatal(err)
						}
						root := juicefsRootRecoveryState{IncidentID: p.RecoveryIncidentID, AttachmentID: fmt.Sprintf("root_budget_%d", i), VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, NamespaceFingerprint: p.NamespaceFingerprint, VolumeGeneration: p.VolumeGeneration, AgentGeneration: "19", PreviousRootGeneration: p.RecoveryAbsence.PreviousRootGeneration, RootGeneration: p.RecoveryAbsence.RootGeneration, AttachEpoch: int64(i + 1), State: "transport_required"}
						if err := writeJuiceFSJSON(juicefsRootRecoveryStatePath(root.AttachmentID), root); err != nil {
							t.Fatal(err)
						}
					}
				}
				if retry, retryErr := juicefsRecoveryAbsence(prove); retryErr != nil || retry["state"] != "proved" {
					t.Fatalf("trimmed started retry=%#v err=%v", retry, retryErr)
				} else if tc.combinedQuotaBudget {
					roots, ok := retry["rootTransportDeclarations"].([]juicefsRecoveryAbsenceRootTransportDeclaration)
					if !ok || retry["rootTransportDeclarationSchemaVersion"] != 1 || len(roots) != 8 {
						t.Fatalf("trimmed retry root declarations=%#v", retry)
					}
				}
				retryFreeze := prove
				retryFreeze.Action, retryFreeze.FrozenAggregateDigest = "freeze", p.RecoveryAbsence.FrozenAggregateDigest
				if retry, retryErr := juicefsRecoveryAbsence(retryFreeze); retryErr != nil || retry["state"] != "frozen" {
					t.Fatalf("trimmed retry freeze=%#v err=%v", retry, retryErr)
				}
				return
			}
			if err != nil || proved["state"] != "proved" || proved["quotaDeclarationSchemaVersion"] != 1 || proved["rootTransportDeclarationSchemaVersion"] != 1 {
				t.Fatalf("public prove=%#v err=%v", proved, err)
			}
			declarations, ok := proved["quotaDeclarations"].([]juicefsRecoveryAbsenceQuotaDeclaration)
			if !ok || len(declarations) != tc.wantDeclarations {
				t.Fatalf("public quota declarations=%#v", proved["quotaDeclarations"])
			}
			gitDeclarations, ok := proved["gitQuotaDeclarations"].([]juicefsRecoveryAbsenceGitQuotaDeclaration)
			if !ok || len(gitDeclarations) != tc.wantGitDeclarations || proved["gitQuotaDeclarationSchemaVersion"] != 1 {
				t.Fatalf("public Git quota declarations=%#v", proved["gitQuotaDeclarations"])
			}
			rootDeclarations, ok := proved["rootTransportDeclarations"].([]juicefsRecoveryAbsenceRootTransportDeclaration)
			if !ok || len(rootDeclarations) != tc.wantRootDeclarations {
				t.Fatalf("public root transport declarations=%#v", proved["rootTransportDeclarations"])
			}
			owner, err := juicefsClosureAdmissionReadOwner(prove.admissionOwner())
			if err != nil || owner.Token != prove.admissionToken() {
				t.Fatalf("proved admission owner=%#v err=%v", owner, err)
			}
			if tc.legacy {
				var legacy juicefsRecoveryAbsenceState
				if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(prove.RoundID, prove.Attempt), &legacy); err != nil {
					t.Fatal(err)
				}
				legacy.QuotaDeclarationVersion, legacy.QuotaDeclarations, legacy.QuotaDeclarationBaselines = 0, nil, nil
				legacy.GitQuotaDeclarationVersion, legacy.GitQuotaDeclarations, legacy.GitQuotaDeclarationBaselines = 0, nil, nil
				legacy.RootTransportDeclarationVersion, legacy.RootTransportDeclarations, legacy.RootTransportDeclarationBaselines = 0, nil, nil
				legacy.CheckpointAbortEffectVersion, legacy.CheckpointAbortEffects = 0, nil
				if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(prove.RoundID, prove.Attempt), legacy); err != nil {
					t.Fatal(err)
				}
			}
			freeze := prove
			freeze.Action, freeze.FrozenAggregateDigest = "freeze", p.RecoveryAbsence.FrozenAggregateDigest
			frozenReceipt, err := juicefsRecoveryAbsence(freeze)
			if err != nil || frozenReceipt["state"] != "frozen" {
				t.Fatalf("public freeze=%#v err=%v", frozenReceipt, err)
			}
			var frozen juicefsRecoveryAbsenceState
			if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(freeze.RoundID, freeze.Attempt), &frozen); err != nil {
				t.Fatal(err)
			}
			if frozen.State != "frozen" || frozen.FrozenAggregateDigest != freeze.FrozenAggregateDigest {
				t.Fatalf("durable frozen authority=%#v", frozen)
			}
			if tc.readyGitQuota {
				status, err := juicefsRecoveryAbsenceStatus(prove.OperationID, prove.RoundID, prove.Attempt)
				if err != nil || status["gitQuotaDeclarationSchemaVersion"] != 1 {
					t.Fatalf("historical Git status=%#v err=%v", status, err)
				}
				legacy := frozen
				legacy.GitQuotaDeclarationVersion, legacy.GitQuotaDeclarations, legacy.GitQuotaDeclarationBaselines = 0, nil, nil
				if err := juicefsRecoveryAbsenceCurrentInventoryMatches(legacy); err == nil {
					t.Fatal("legacy Git selector accepted ready producer journal or implicitly upgraded it")
				}
				var gitState juicefsGitQuotaRecoveryState
				if err := readJuiceFSJSON(juicefsGitQuotaRecoveryStatePath("project_git_lifecycle"), &gitState); err != nil {
					t.Fatal(err)
				}
				gitState.LogicalBytes = 1
				if err := writeJuiceFSJSON(juicefsGitQuotaRecoveryStatePath(gitState.ProjectID), gitState); err != nil {
					t.Fatal(err)
				}
				if err := juicefsRecoveryAbsenceCurrentInventoryMatches(frozen); err == nil {
					t.Fatal("Git raw journal progress retained frozen authority")
				}
				if status, err := juicefsRecoveryAbsenceStatus(prove.OperationID, prove.RoundID, prove.Attempt); err != nil || status["inventoryDigest"] != frozen.InventoryDigest || status["liveAuthority"] != false {
					t.Fatalf("historical status changed after Git progress: %#v %v", status, err)
				}
				var stored juicefsRecoveryAbsenceState
				if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(freeze.RoundID, freeze.Attempt), &stored); err != nil {
					t.Fatal(err)
				}
				stored.GitQuotaDeclarationBaselines["project_git_lifecycle.json"][0] ^= 1
				if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(freeze.RoundID, freeze.Attempt), stored); err != nil {
					t.Fatal(err)
				}
				if _, err := juicefsRecoveryAbsenceStatus(prove.OperationID, prove.RoundID, prove.Attempt); err == nil {
					t.Fatal("absence status accepted tampered persisted Git baseline")
				}
				return
			}
			if tc.legacy {
				if frozen.CheckpointAbortEffectVersion != 0 || len(frozen.CheckpointAbortEffects) != 0 {
					t.Fatalf("legacy freeze acquired v1 effect authority: %#v", frozen)
				}
				if replay, replayErr := juicefsRecoveryAbsence(freeze); replayErr != nil || replay["state"] != "frozen" {
					t.Fatalf("legacy public freeze replay=%#v err=%v", replay, replayErr)
				}
				return
			}
			fingerprint := juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(frozen.CheckpointDeclarations[0])
			proofDigest, err := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(frozen, fingerprint, p.OperationID)
			if err != nil {
				t.Fatal(err)
			}
			p.RecoveryAbsence, p.RecoveryProofDigest = &freeze, proofDigest
			proofBefore, baselinesBefore := frozen.PerHostProofDigest, append([]juicefsRecoveryAbsenceAbortBaseline(nil), frozen.BaselineAbortReceipts...)

			oldBridge := juicefsRuntimeRecoverAbortBridge
			bridgeCalls := 0
			juicefsRuntimeRecoverAbortBridge = func(_ juicefsConfig, request juicefsRuntimeRecoverAbortRequest) (juicefsRuntimeControlResponse, error) {
				bridgeCalls++
				return juicefsRuntimeControlResponse{RecoveryAbort: &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: request.PreviousClientGeneration, ClientGeneration: request.ClientGeneration, CheckpointLeaseID: request.CheckpointLeaseID, FilesystemUUID: request.FilesystemUUID, RecoveryOperationID: request.RecoveryOperationID, RecoveryIncidentID: request.RecoveryIncidentID, RecoveryLeaseID: request.RecoveryLeaseID, RecoveryProofDigest: request.RecoveryProofDigest}}, nil
			}
			t.Cleanup(func() { juicefsRuntimeRecoverAbortBridge = oldBridge })

			if result, err := juicefsRuntimeRecoverAbort(p); err != nil || result["aborted"] != true || bridgeCalls != 1 {
				t.Fatalf("public abort=%#v err=%v bridgeCalls=%d", result, err, bridgeCalls)
			}
			status, err := juicefsRuntimeRecoverAbortStatus(p.OperationID)
			if err != nil || status["aborted"] != true {
				t.Fatalf("explicit abort status=%#v err=%v", status, err)
			}
			if tc.acknowledgedGitQuota {
				var stored juicefsRecoveryAbsenceState
				if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(freeze.RoundID, freeze.Attempt), &stored); err != nil {
					t.Fatal(err)
				}
				stored.GitQuotaDeclarationBaselines["project_git_lifecycle.json"][0] ^= 1
				if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(freeze.RoundID, freeze.Attempt), stored); err != nil {
					t.Fatal(err)
				}
				if _, err := juicefsRuntimeRecoverAbortStatus(p.OperationID); err == nil {
					t.Fatal("historical abort discovery accepted tampered persisted Git baseline")
				}
				return
			}
			receipt, err := juicefsReadRuntimeRecoverAbortReceipt(p.OperationID)
			if err != nil || receipt.State != "succeeded" || !receipt.Issued {
				t.Fatalf("abort receipt=%#v err=%v", receipt, err)
			}
			var durable juicefsRecoveryAbsenceState
			if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(freeze.RoundID, freeze.Attempt), &durable); err != nil {
				t.Fatal(err)
			}
			effect := durable.CheckpointAbortEffects[p.CheckpointLeaseID+"\x00"+p.PreviousClientGeneration]
			if effect.Stage != "succeeded" || !juicefsRuntimeRecoverAbortRequestMatches(effect.Request, p) {
				t.Fatalf("terminal checkpoint effect=%#v", effect)
			}
			checkpoint, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
			if err != nil || checkpoint.Phase != "aborted" || checkpoint.Abort == nil || !juicefsRuntimeRecoverAbortMatches(p, checkpoint.Abort) {
				t.Fatalf("checkpoint abort=%#v err=%v", checkpoint, err)
			}
			if durable.PerHostProofDigest != proofBefore || !reflect.DeepEqual(durable.BaselineAbortReceipts, baselinesBefore) {
				t.Fatalf("abort rewrote frozen proof or baselines: durable=%#v", durable)
			}
			if err := juicefsRecoveryAbsenceCurrentInventoryMatches(durable); err != nil {
				t.Fatalf("terminal inventory no longer matches frozen authority: %v", err)
			}
			if tc.rootTransport {
				// The public prove/freeze/abort path must leave a discoverable
				// nonempty root declaration before any child ACK drift occurs.
				if historical, err := juicefsRecoveryAbsenceStatus(prove.OperationID, prove.RoundID, prove.Attempt); err != nil || historical["rootTransportDeclarationSchemaVersion"] != 1 {
					t.Fatalf("historical root transport receipt=%#v err=%v", historical, err)
				}
				if authority, found, err := juicefsRecoveryAbsenceCheckpointAbortStatusDiscover(p.OperationID); err != nil || !found || authority.Effect.Stage != "succeeded" {
					t.Fatalf("historical root transport abort discovery found=%t authority=%#v err=%v", found, authority, err)
				}
				var rootState juicefsRootRecoveryState
				if err := readJuiceFSJSON(juicefsRootRecoveryStatePath("attachment_root_lifecycle"), &rootState); err != nil {
					t.Fatal(err)
				}
				rootState.State, rootState.AckOperationID, rootState.NewAttachEpoch = "acknowledged", "ack_root_lifecycle", rootState.AttachEpoch+2
				if err := writeJuiceFSJSON(juicefsRootRecoveryStatePath(rootState.AttachmentID), rootState); err != nil {
					t.Fatal(err)
				}
				if err := juicefsRecoveryAbsenceCurrentInventoryMatches(durable); err == nil {
					t.Fatal("root transport raw acknowledgement retained frozen authority")
				}
				if historical, err := juicefsRecoveryAbsenceStatus(prove.OperationID, prove.RoundID, prove.Attempt); err != nil || historical["inventoryDigest"] != durable.InventoryDigest {
					t.Fatalf("historical root transport receipt drifted=%#v err=%v", historical, err)
				}
				var stored juicefsRecoveryAbsenceState
				if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(freeze.RoundID, freeze.Attempt), &stored); err != nil {
					t.Fatal(err)
				}
				stored.RootTransportDeclarationBaselines["attachment_root_lifecycle.json"][0] ^= 1
				if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(freeze.RoundID, freeze.Attempt), stored); err != nil {
					t.Fatal(err)
				}
				if _, err := juicefsRuntimeRecoverAbortStatus(p.OperationID); err == nil {
					t.Fatal("historical abort discovery accepted tampered persisted root transport baseline")
				}
			}
		})
	}
}

// These are real durable quota producers, not hand-written declaration JSON.
func TestJuicefsRecoveryAbsenceQuotaDeclarationInitialIncidentProducer(t *testing.T) {
	old := juicefsQuotaRecoveryStateRoot
	juicefsQuotaRecoveryStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsQuotaRecoveryStateRoot = old })
	meta := juicefsAttachmentMeta{AttachmentID: "attachment_initial", VolumeID: "volume_initial", OrganizationID: "org_initial", Mode: "rw", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "1", QuotaBytes: 1 << 30, InodeQuota: 1}
	if err := juicefsMarkQuotaRepairRequired(meta); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(juicefsQuotaRecoveryStatePath(meta.VolumeID))
	if err != nil {
		t.Fatal(err)
	}
	d, err := juicefsRecoveryAbsenceQuotaDeclarationFromRaw(raw, meta.VolumeID)
	if err != nil || d.State != "required" || d.PreviousRootGeneration != "0" {
		t.Fatalf("initial producer declaration = %#v, %v", d, err)
	}
}

func TestJuicefsRecoveryAbsenceQuotaDeclarationPersistedStatusAndVersionSelector(t *testing.T) {
	oldAbsence, oldQuota := juicefsRecoveryAbsenceRoot, juicefsQuotaRecoveryStateRoot
	oldAttachment, oldBarrier, oldCheckpoint, oldAbort := juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot
	oldGit, oldGitWriter, oldRoot, oldOps, oldIncident := juicefsGitQuotaRecoveryStateRoot, juicefsGitWriterManifestRoot, juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot
	juicefsRecoveryAbsenceRoot, juicefsQuotaRecoveryStateRoot = t.TempDir(), t.TempDir()
	juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot = t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	juicefsGitQuotaRecoveryStateRoot, juicefsGitWriterManifestRoot, juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot = t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	t.Cleanup(func() {
		juicefsRecoveryAbsenceRoot, juicefsQuotaRecoveryStateRoot = oldAbsence, oldQuota
		juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot = oldAttachment, oldBarrier, oldCheckpoint, oldAbort
		juicefsGitQuotaRecoveryStateRoot, juicefsGitWriterManifestRoot, juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot = oldGit, oldGitWriter, oldRoot, oldOps, oldIncident
	})
	quota := juicefsQuotaRecoveryState{VolumeID: "volume_ready", OrganizationID: "org_ready", NamespaceFingerprint: strings.Repeat("b", 64), VolumeGeneration: "1", QuotaBytes: 1 << 30, InodeQuota: 1, QuotaRepairIncidentID: "incident_ready", QuotaRepairLeaseID: "lease_ready", AgentGeneration: "42", PreviousRootGeneration: "1", RootGeneration: "2", OperationID: "repair_ready", State: "ready"}
	if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(quota.VolumeID), quota); err != nil {
		t.Fatal(err)
	}
	counts, entries, checkpoints, aborts, declarations, raw, digest, err := juicefsRecoveryAbsenceInventoryWithQuotaDeclarations()
	if err != nil || len(declarations) != 1 || len(raw) != 1 {
		t.Fatalf("v1 producer inventory = %#v %#v %v", declarations, raw, err)
	}
	p := testRecoveryAbsenceRequest("prove")
	s := juicefsRecoveryAbsenceState{juicefsRecoveryAbsenceRequest: p, State: "frozen", InventoryCounts: counts, InventoryEntries: entries, InventoryDigest: digest, CheckpointDeclarations: checkpoints, BaselineAbortReceipts: aborts, CheckpointAbortEffectVersion: juicefsRecoveryAbsenceCheckpointAbortEffectVersion, CheckpointAbortEffects: map[string]juicefsRecoveryAbsenceAbortEffect{}, QuotaDeclarationVersion: 1, QuotaDeclarations: declarations, QuotaDeclarationBaselines: raw, UpdatedAt: time.Now().UTC()}
	s.PerHostProofDigest = juicefsRecoveryAbsencePerHostProofDigest(p, s.BootID, s.CurrentAgentGeneration, s.CurrentRootGeneration, s.CurrentClientGeneration, digest)
	if err := juicefsRecoveryAbsenceCurrentInventoryMatches(s); err != nil {
		t.Fatalf("v1 ready state was not remeasurable: %v", err)
	}
	if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(p.RoundID, p.Attempt), s); err != nil {
		t.Fatal(err)
	}
	if status, err := juicefsRecoveryAbsenceStatus(p.OperationID, p.RoundID, p.Attempt); err != nil || status["quotaDeclarationSchemaVersion"] != 1 {
		t.Fatalf("persisted v1 status = %#v %v", status, err)
	}
	if status, err := juicefsRecoveryAbsenceStatus(p.OperationID, p.RoundID, p.Attempt); err != nil || status["gitQuotaDeclarationSchemaVersion"] != nil || status["gitQuotaDeclarations"] != nil {
		t.Fatalf("persisted volume-v1/Git-v0 status upgraded Git declarations = %#v %v", status, err)
	}
	legacy := s
	legacy.QuotaDeclarationVersion, legacy.QuotaDeclarations, legacy.QuotaDeclarationBaselines = 0, nil, nil
	if err := juicefsRecoveryAbsenceCurrentInventoryMatches(legacy); err == nil {
		t.Fatal("legacy selector accepted a ready producer state")
	}
	if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(p.RoundID, p.Attempt), legacy); err != nil {
		t.Fatal(err)
	}
	if status, err := juicefsRecoveryAbsenceStatus(p.OperationID, p.RoundID, p.Attempt); err != nil || status["quotaDeclarationSchemaVersion"] != nil {
		t.Fatalf("v0 replay upgraded receipt = %#v %v", status, err)
	}
	for _, tamper := range []func(*juicefsRecoveryAbsenceState){
		func(x *juicefsRecoveryAbsenceState) { x.QuotaDeclarationBaselines["volume_ready.json"][0] ^= 1 },
		func(x *juicefsRecoveryAbsenceState) { x.QuotaDeclarations[0].QuotaBytes++ },
		func(x *juicefsRecoveryAbsenceState) {
			x.InventoryEntries[0] = "quota_recovery/volume_ready.json/" + strings.Repeat("0", 64)
		},
		func(x *juicefsRecoveryAbsenceState) {
			// Correlate the raw declaration/inventory rewrite, but retain the
			// original per-host proof. A receipt must not trust that stale digest.
			x.QuotaDeclarationBaselines["volume_ready.json"][0] ^= 1
			h := sha256.Sum256(x.QuotaDeclarationBaselines["volume_ready.json"])
			x.InventoryEntries[0] = "quota_recovery/volume_ready.json/" + hex.EncodeToString(h[:])
			h = sha256.Sum256([]byte(x.InventoryEntries[0]))
			x.InventoryDigest = hex.EncodeToString(h[:])
		},
	} {
		bad := s
		bad.QuotaDeclarations = append([]juicefsRecoveryAbsenceQuotaDeclaration(nil), s.QuotaDeclarations...)
		bad.QuotaDeclarationBaselines = map[string][]byte{}
		for key, value := range s.QuotaDeclarationBaselines {
			bad.QuotaDeclarationBaselines[key] = append([]byte(nil), value...)
		}
		tamper(&bad)
		if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(p.RoundID, p.Attempt), bad); err != nil {
			t.Fatal(err)
		}
		if _, err := juicefsRecoveryAbsenceStatus(p.OperationID, p.RoundID, p.Attempt); err == nil {
			t.Fatal("tampered v1 status exported")
		}
	}
}
