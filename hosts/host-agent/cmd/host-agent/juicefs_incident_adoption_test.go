package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// A restarting agent used to mint a second opaque incident for the one
// unresolved root-mount loss already on disk. Both were reported, and the
// control plane's single Development recovery epoch admits exactly one
// incident, so the second restart escalated the whole namespace to
// manual_required -- a state with no operator exit that fences every
// organization. The identifier must survive a restart.
func withJuiceFSRecoveryStateRoots(t *testing.T) {
	t.Helper()
	base := t.TempDir()
	oldQuota, oldGit := juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot
	oldIncident, oldTransport := juicefsRootRecoveryIncidentStateRoot, juicefsRootRecoveryStateRoot
	juicefsQuotaRecoveryStateRoot = filepath.Join(base, "quota")
	juicefsGitQuotaRecoveryStateRoot = filepath.Join(base, "git-quota")
	juicefsRootRecoveryIncidentStateRoot = filepath.Join(base, "incidents")
	juicefsRootRecoveryStateRoot = filepath.Join(base, "transport")
	for _, dir := range []string{juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot, juicefsRootRecoveryStateRoot} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatalf("state root: %v", err)
		}
	}
	t.Cleanup(func() {
		juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot = oldQuota, oldGit
		juicefsRootRecoveryIncidentStateRoot, juicefsRootRecoveryStateRoot = oldIncident, oldTransport
	})
}

func resetJuiceFSProcessIncident() {
	juicefsRootMountState.Lock()
	juicefsRootMountState.incidentID = ""
	juicefsRootMountState.Unlock()
}

const adoptionIncident = "912f8fa536f4296d8dba57edcd2fb1affb6897ee1b86bacf747a3dce1e05aa74"

func TestJuiceFSRestartAdoptsTheOpenRootIncidentInsteadOfMintingASecond(t *testing.T) {
	withJuiceFSRecoveryStateRoots(t)
	resetJuiceFSProcessIncident()
	t.Cleanup(resetJuiceFSProcessIncident)

	if err := writeJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(adoptionIncident), juicefsRootRecoveryIncidentState{
		IncidentID: adoptionIncident, PreviousRootGeneration: "66\x000:72\x00fuse.juicefs",
		RootGeneration: "66\x000:72\x00fuse.juicefs", AgentGeneration: "1788349712520109501",
		State: "required", UpdatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed incident: %v", err)
	}

	first := juicefsRecoveryIncidentForRoot("66\x000:72\x00fuse.juicefs")
	if first != adoptionIncident {
		t.Fatalf("a restart minted a second incident for the open root loss: got %q want %q", first, adoptionIncident)
	}
	// A second restart (fresh process memo, same durable state) must agree.
	resetJuiceFSProcessIncident()
	if second := juicefsRecoveryIncidentForRoot("66\x000:72\x00fuse.juicefs"); second != first {
		t.Fatalf("incident is not stable across restarts: %q then %q", first, second)
	}
}

func TestJuiceFSRestartConsolidatesASupersededQuotaFenceOntoTheOpenIncident(t *testing.T) {
	withJuiceFSRecoveryStateRoots(t)
	resetJuiceFSProcessIncident()
	t.Cleanup(resetJuiceFSProcessIncident)

	if err := writeJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(adoptionIncident), juicefsRootRecoveryIncidentState{
		IncidentID: adoptionIncident, PreviousRootGeneration: "66\x000:72\x00fuse.juicefs",
		RootGeneration: "66\x000:72\x00fuse.juicefs", AgentGeneration: "gen-1", State: "required", UpdatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed incident: %v", err)
	}
	// The fence a later process wrote under its own freshly minted identifier.
	superseded := "ccf93975b9086f9de73d0de1624f47a41629928f3586df405b8168c636aed65e"
	fence := juicefsQuotaRecoveryState{
		VolumeID: "vol_01M1GG9WE7JJ6N71Q1TRRRXGM1", OrganizationID: "org_seed_dev_team",
		NamespaceFingerprint: "55d123edf314eadaf94b2e644e3894159e6e93607ab396d80b6fcee8a7871ba5",
		VolumeGeneration:     "1", QuotaBytes: 5368709120, InodeQuota: 100000,
		QuotaRepairIncidentID: superseded, AgentGeneration: "gen-2", State: "required", UpdatedAt: time.Now().UTC(),
	}
	if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(fence.VolumeID), fence); err != nil {
		t.Fatalf("seed fence: %v", err)
	}

	if got := juicefsRecoveryIncidentForRoot("66\x000:72\x00fuse.juicefs"); got != adoptionIncident {
		t.Fatalf("adopted %q, want the open root incident %q", got, adoptionIncident)
	}
	after, err := juicefsReadQuotaRecoveryState(fence.VolumeID)
	if err != nil {
		t.Fatalf("read back fence: %v", err)
	}
	if after.QuotaRepairIncidentID != adoptionIncident {
		t.Fatalf("the superseded fence still reports %q; the epoch would flap between two incidents forever", after.QuotaRepairIncidentID)
	}
	if after.State != "required" || after.QuotaBytes != fence.QuotaBytes || after.VolumeGeneration != fence.VolumeGeneration {
		t.Fatalf("consolidation altered fence substance: %+v", after)
	}
}

func TestJuiceFSConsolidationNeverTouchesADispatchedFence(t *testing.T) {
	withJuiceFSRecoveryStateRoots(t)
	resetJuiceFSProcessIncident()
	t.Cleanup(resetJuiceFSProcessIncident)

	// A dispatched fence's identifier is half of an in-flight receipt.
	inflight := juicefsQuotaRecoveryState{
		VolumeID: "vol_inflight", OrganizationID: "org_seed_dev_team",
		NamespaceFingerprint: "55d123edf314eadaf94b2e644e3894159e6e93607ab396d80b6fcee8a7871ba5",
		VolumeGeneration:     "1", QuotaBytes: 1073741824, InodeQuota: 10,
		QuotaRepairIncidentID: "aaaaaaaa3a91036326afad3d384b3a9380bb559d4761529ddd69b71b3dd0ece5",
		OperationID:           "jfop_inflight-repair", AgentGeneration: "gen-1", State: "required", UpdatedAt: time.Now().UTC(),
	}
	if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(inflight.VolumeID), inflight); err != nil {
		t.Fatalf("seed: %v", err)
	}
	juicefsConsolidateRecoveryIncidents(adoptionIncident)
	after, err := juicefsReadQuotaRecoveryState(inflight.VolumeID)
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	if after.QuotaRepairIncidentID != inflight.QuotaRepairIncidentID {
		t.Fatalf("consolidation re-stamped a dispatched fence, orphaning its receipt: %q", after.QuotaRepairIncidentID)
	}
}

func TestJuiceFSMintsAFreshIncidentWhenNoRecoveryIsOpen(t *testing.T) {
	withJuiceFSRecoveryStateRoots(t)
	resetJuiceFSProcessIncident()
	t.Cleanup(resetJuiceFSProcessIncident)

	// An acknowledged record is history, not an open incident.
	if err := writeJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(adoptionIncident), juicefsRootRecoveryIncidentState{
		IncidentID: adoptionIncident, PreviousRootGeneration: "1", RootGeneration: "2",
		AgentGeneration: "gen-1", State: "acknowledged", UpdatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	got := juicefsRecoveryIncidentForRoot("77")
	if got == adoptionIncident {
		t.Fatal("adopted an acknowledged incident; a new loss must open its own")
	}
	if len(got) != 64 {
		t.Fatalf("expected a freshly minted opaque incident, got %q", got)
	}
}
