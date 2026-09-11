package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func checkpointDeletionFixture(t *testing.T) {
	t.Helper()
	oldRoot, oldAbsent, oldConfigured := juicefsSandboxDeletionStateRoot, juicefsCheckpointDeletedSandboxAbsent, juicefsHostConfigured
	juicefsSandboxDeletionStateRoot = t.TempDir()
	juicefsCheckpointDeletedSandboxAbsent = func(string) bool { return true }
	juicefsHostConfigured = func() bool { return true } // every scenario here is a JuiceFS host
	t.Cleanup(func() {
		juicefsSandboxDeletionStateRoot, juicefsCheckpointDeletedSandboxAbsent, juicefsHostConfigured = oldRoot, oldAbsent, oldConfigured
	})
}

func TestJuiceFSCheckpointMissingBarrierAfterAuthorizedSandboxDelete(t *testing.T) {
	for _, phase := range []string{"", "aborted", "freezing"} {
		t.Run(phase, func(t *testing.T) {
			f := newCheckpointRecoveryFixture(t, phase)
			checkpointDeletionFixture(t)
			juicefsVolumes.Delete(f.p.AttachmentID)
			if err := os.Remove(juicefsAttachmentStatePath(f.p.AttachmentID)); err != nil {
				t.Fatal(err)
			}
			f.rootRecovery = true // deletion cancellation must not release writes
			f.ops.deletedAuthority = juicefsCheckpointSandboxDeletionAuthorized
			if err := juicefsRecordCheckpointSandboxDeletion("cmd_delete", f.p.SandboxID); err != nil {
				t.Fatal(err)
			}
			result, err := checkpointResumeJuiceFSAttachmentWith(f.resume(), f.ops)
			if err != nil || result["resumed"] != true || result["attachmentAbsent"] != true {
				t.Fatal("deleted cancellation remained blocked", result, err)
			}
			state, err := readJuiceFSCheckpointQuiesceState(f.p.AttachmentID)
			if err != nil || !state.GuestDeleted || state.State != "resumed" ||
				state.OperationID != f.p.OperationID || state.ResumeOperationID != f.resume().OperationID ||
				state.AttachEpoch != f.p.AttachEpoch || state.CheckpointLeaseID != f.p.CheckpointLeaseID {
				t.Fatal("deleted cancellation lost exact identity", state, err)
			}
			if strings.Join(f.events, ",") != "deleted-absence" {
				t.Fatal("deleted cancellation touched a guest or export", f.events)
			}
			f.fail = "deleted-absence"
			if _, err := checkpointResumeJuiceFSAttachmentWith(f.resume(), f.ops); !juicefsIsPostEffectUncertain(err) {
				t.Fatal("terminal replay did not re-prove current absence", err)
			}
		})
	}
}

func TestJuiceFSCheckpointMissingMetadataIsNotDeletionAuthority(t *testing.T) {
	f := newCheckpointRecoveryFixture(t, "")
	checkpointDeletionFixture(t)
	f.ops.deletedAuthority = juicefsCheckpointSandboxDeletionAuthorized
	if err := os.Remove(juicefsAttachmentStatePath(f.p.AttachmentID)); err != nil {
		t.Fatal(err)
	}
	if _, err := checkpointResumeJuiceFSAttachmentWith(f.resume(), f.ops); !juicefsIsPostEffectUncertain(err) {
		t.Fatal("missing attachment was treated as deleted", err)
	}
	if _, err := readJuiceFSCheckpointQuiesceState(f.p.AttachmentID); !os.IsNotExist(err) || len(f.events) != 0 {
		t.Fatal("unauthorized absence created a tombstone", err, f.events)
	}
}

func TestJuiceFSCheckpointSandboxDeleteStillRequiresCurrentPhysicalAbsence(t *testing.T) {
	f := newCheckpointRecoveryFixture(t, "")
	checkpointDeletionFixture(t)
	f.ops.deletedAuthority = juicefsCheckpointSandboxDeletionAuthorized
	if err := juicefsRecordCheckpointSandboxDeletion("cmd_delete", f.p.SandboxID); err != nil {
		t.Fatal(err)
	}
	f.fail = "deleted-absence"
	if _, err := checkpointResumeJuiceFSAttachmentWith(f.resume(), f.ops); !juicefsIsPostEffectUncertain(err) {
		t.Fatal("deletion authority was mistaken for current absence", err)
	}
	if _, err := readJuiceFSCheckpointQuiesceState(f.p.AttachmentID); !os.IsNotExist(err) {
		t.Fatal("unproven absence committed checkpoint release", err)
	}
}

func TestJuiceFSSandboxDeletionAuthorityRequiresCompletedExactEvidence(t *testing.T) {
	checkpointDeletionFixture(t)
	const sandboxID = "sbx_deleted"
	for _, state := range []juicefsSandboxDeletionState{
		{},
		{Version: 2, SandboxID: sandboxID, CommandID: "cmd_delete", CompletedAt: time.Now()},
		{Version: 1, SandboxID: "sbx_other", CommandID: "cmd_delete", CompletedAt: time.Now()},
		{Version: 1, SandboxID: sandboxID, CommandID: "../wrong", CompletedAt: time.Now()},
		{Version: 1, SandboxID: sandboxID, CommandID: "cmd_delete"},
	} {
		if err := writeJuiceFSJSON(juicefsStatePath(juicefsSandboxDeletionStateRoot, sandboxID), state); err != nil {
			t.Fatal(err)
		}
		if ok, err := juicefsCheckpointSandboxDeletionAuthorized(sandboxID); ok || err == nil {
			t.Fatal("invalid deletion authority accepted", state, err)
		}
	}
	juicefsCheckpointDeletedSandboxAbsent = func(string) bool { return false }
	if err := juicefsRecordCheckpointSandboxDeletion("cmd_delete", "sbx_live"); err == nil {
		t.Fatal("live VM received a deletion tombstone")
	}
	if _, err := os.Stat(juicefsStatePath(juicefsSandboxDeletionStateRoot, "sbx_live")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("unproven guest death persisted deletion", err)
	}
}

func TestJuiceFSSandboxDeletionAuthorityIOFailureStaysUncertain(t *testing.T) {
	f := newCheckpointRecoveryFixture(t, "")
	checkpointDeletionFixture(t)
	f.ops.deletedAuthority = juicefsCheckpointSandboxDeletionAuthorized
	if err := os.Mkdir(juicefsStatePath(juicefsSandboxDeletionStateRoot, f.p.SandboxID), 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := checkpointResumeJuiceFSAttachmentWith(f.resume(), f.ops); !juicefsIsPostEffectUncertain(err) || len(f.events) != 0 {
		t.Fatal("unreadable deletion authority was ignored", err, f.events)
	}
}

func TestJuiceFSSandboxDeleteWritesAuthorityOnlyAfterCleanup(t *testing.T) {
	source, err := os.ReadFile(filepath.Join("main.go"))
	if err != nil {
		t.Fatal(err)
	}
	block := strings.SplitN(strings.SplitN(string(source), "case \"sandbox.delete\":", 2)[1], "case \"sandbox.snapshot\":", 2)[0]
	cleanup := strings.Index(block, "removeSandboxLocalArtifacts(p.SandboxID)")
	proof := strings.Index(block, "juicefsRecordCheckpointSandboxDeletion(c.ID, p.SandboxID)")
	complete := strings.Index(block, "stateUpdate = map[string]any")
	if cleanup < 0 || proof < cleanup || complete < proof {
		t.Fatal("deletion authority escaped the completed cleanup boundary")
	}
}

// The production shape: no opt-in and no inventory root ever created. Every
// root is redirected below one TempDir so a stray write is caught here instead
// of landing on the host, and the /proc walk fails the test if it is reached.
func sandboxDeletionHostWithoutJuiceFS(t *testing.T) string {
	t.Helper()
	oldConfigured, oldAbsent := juicefsHostConfigured, juicefsCheckpointDeletedSandboxAbsent
	oldAttachments, oldBarriers, oldDeletions := juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsSandboxDeletionStateRoot
	base := t.TempDir()
	juicefsHostConfigured = func() bool { return false }
	juicefsCheckpointDeletedSandboxAbsent = func(string) bool {
		t.Fatal("guest-death proof (a /proc walk) ran on a host without JuiceFS")
		return false
	}
	juicefsAttachmentRoot = filepath.Join(base, "attachments")
	juicefsCheckpointQuiesceStateRoot = filepath.Join(base, "checkpoint-quiesce")
	juicefsSandboxDeletionStateRoot = filepath.Join(base, "sandbox-deletions")
	t.Cleanup(func() {
		juicefsHostConfigured, juicefsCheckpointDeletedSandboxAbsent = oldConfigured, oldAbsent
		juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsSandboxDeletionStateRoot = oldAttachments, oldBarriers, oldDeletions
	})
	return base
}

func TestJuiceFSSandboxDeleteOnHostWithoutJuiceFSNeedsNoEvidence(t *testing.T) {
	sandboxDeletionHostWithoutJuiceFS(t)
	if err := juicefsRecordCheckpointSandboxDeletion("cmd_delete", "sbx_plain"); err != nil {
		t.Fatalf("a delete on a host without JuiceFS was refused for evidence: %v", err)
	}
	if _, err := os.Stat(juicefsSandboxDeletionStateRoot); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a host without JuiceFS grew a tombstone inventory", err)
	}
	if ok, err := juicefsCheckpointSandboxDeletionAuthorized("sbx_plain"); ok || err != nil {
		t.Fatal("skipped evidence became deletion authority", ok, err)
	}
	// Identity validation is not part of the JuiceFS contract and still holds.
	if err := juicefsRecordCheckpointSandboxDeletion("cmd_delete", "../sbx_plain"); err == nil {
		t.Fatal("invalid sandbox identity was accepted on a host without JuiceFS")
	}
}

func TestJuiceFSSandboxDeleteEvidenceRequiredByConfigOrDurableInventory(t *testing.T) {
	for name, arm := range map[string]func(t *testing.T, base string){
		"configured": func(*testing.T, string) { juicefsHostConfigured = func() bool { return true } },
		"attachment root": func(t *testing.T, _ string) {
			if err := os.MkdirAll(juicefsAttachmentRoot, 0o700); err != nil {
				t.Fatal(err)
			}
		},
		"checkpoint root": func(t *testing.T, _ string) {
			if err := os.MkdirAll(juicefsCheckpointQuiesceStateRoot, 0o700); err != nil {
				t.Fatal(err)
			}
		},
		"unreadable root": func(t *testing.T, base string) {
			// A regular file where the directory belongs: Stat fails ENOTDIR,
			// which is not absence and must fail closed.
			if err := os.WriteFile(filepath.Join(base, "blocker"), nil, 0o600); err != nil {
				t.Fatal(err)
			}
			juicefsAttachmentRoot = filepath.Join(base, "blocker", "attachments")
		},
	} {
		t.Run(name, func(t *testing.T) {
			base := sandboxDeletionHostWithoutJuiceFS(t)
			arm(t, base)
			juicefsCheckpointDeletedSandboxAbsent = func(string) bool { return false }
			if err := juicefsRecordCheckpointSandboxDeletion("cmd_delete", "sbx_live"); err == nil {
				t.Fatal("unproven guest death completed a delete on a JuiceFS host")
			}
			juicefsCheckpointDeletedSandboxAbsent = func(string) bool { return true }
			if err := juicefsRecordCheckpointSandboxDeletion("cmd_delete", "sbx_gone"); err != nil {
				t.Fatal(err)
			}
			if ok, err := juicefsCheckpointSandboxDeletionAuthorized("sbx_gone"); !ok || err != nil {
				t.Fatal("proven deletion did not become authority", ok, err)
			}
		})
	}
}

func TestJuiceFSHostConfiguredProbeFollowsTheOptIn(t *testing.T) {
	juicefsUnconfigured(t)
	if juicefsHostConfigured() {
		t.Fatal("a host that never opted into JuiceFS reported itself configured")
	}
}
