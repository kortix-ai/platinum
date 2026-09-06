package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestJuiceFSClosureLocalJournalsAcceptsOnlyTerminalAttachmentWithIndependentAbsence(t *testing.T) {
	oldRoot, oldScopes, oldGone, oldMount, oldAbsent := juicefsAttachmentRoot, juicefsAttachmentScopes, juicefsAttachmentScopeGone, juicefsAttachmentExportMountState, juicefsClosureSandboxAbsent
	juicefsAttachmentRoot = t.TempDir()
	juicefsAttachmentScopes = func(string) ([]string, error) { return nil, nil }
	juicefsAttachmentScopeGone = func(string) (bool, sharedVolumeSystemdScopeState, error) {
		return true, sharedVolumeSystemdScopeState{}, nil
	}
	juicefsAttachmentExportMountState = func(string) (string, string, bool, error) { return "", "", false, nil }
	juicefsClosureSandboxAbsent = func(string) bool { return true }
	t.Cleanup(func() {
		juicefsAttachmentRoot, juicefsAttachmentScopes, juicefsAttachmentScopeGone, juicefsAttachmentExportMountState, juicefsClosureSandboxAbsent = oldRoot, oldScopes, oldGone, oldMount, oldAbsent
	})
	state := juicefsAttachmentState{Meta: juicefsAttachmentMeta{AttachmentID: "att_terminal", VolumeID: "vol_terminal", OrganizationID: "org_terminal", SandboxID: "sbx_terminal", MountPath: "/data", Mode: "rw", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "1", AttachEpoch: 1, OperationID: "op_terminal"}, Generation: 1, RecoveryState: "detached"}
	if err := writeJuiceFSJSON(juicefsAttachmentStatePath(state.Meta.AttachmentID), state); err != nil {
		t.Fatal(err)
	}
	if err := juicefsClosureAttachmentJournals(); err != nil {
		t.Fatalf("terminal receipt with independently absent transport was rejected: %v", err)
	}
	juicefsClosureSandboxAbsent = func(string) bool { return false }
	if err := juicefsClosureAttachmentJournals(); err == nil {
		t.Fatal("terminal receipt without independent guest-absence proof was accepted")
	}
	juicefsClosureSandboxAbsent = func(string) bool { return true }
	state.RecoveryState = "replay_required"
	if err := writeJuiceFSJSON(juicefsAttachmentStatePath(state.Meta.AttachmentID), state); err != nil {
		t.Fatal(err)
	}
	if err := juicefsClosureAttachmentJournals(); err == nil {
		t.Fatal("nonterminal attachment recovery journal was accepted")
	}
	if err := os.WriteFile(filepath.Join(juicefsAttachmentRoot, "att_corrupt.json"), []byte("not-json"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := juicefsClosureAttachmentJournals(); err == nil {
		t.Fatal("corrupt attachment journal was accepted")
	}
}
