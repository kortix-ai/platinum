package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A root-recovery incident is not a local matter: the control plane turns it
// into a filesystem-wide recovery epoch that write-locks every JuiceFS volume
// in every organization. The supervisor may therefore open one only for a loss
// it can actually prove — a root client it observed and then lost. These tests
// pin both halves of that: the no-baseline cases must stay silent, and a real
// generation change must still fence.

type juicefsProbeResult struct {
	generation string
	err        error
}

// juicefsSupervisorRig points every durable JuiceFS recovery root at a fresh
// temp directory and scripts the probe/systemctl/carrier seams, so a supervisor
// test states a property instead of the machine it happens to run on. A real
// carrier needs the exact production mount root and a root-owned metadata CA
// file, which is why juicefsSupervisorCarrier exists as a seam at all.
type juicefsSupervisorRig struct {
	t             *testing.T
	base          string
	results       []juicefsProbeResult
	probeCalls    int
	systemctlArgs [][]string
	systemctlErr  error
}

func newJuiceFSSupervisorRig(t *testing.T) *juicefsSupervisorRig {
	t.Helper()
	t.Setenv("PT_JUICEFS_VOLUMES_ENABLED", "1")
	base := t.TempDir()
	rig := &juicefsSupervisorRig{t: t, base: base}

	oldAttachment, oldQuota, oldTransport := juicefsAttachmentRoot, juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot
	oldGitQuota, oldIncident, oldGitWriter := juicefsGitQuotaRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot, juicefsGitWriterManifestRoot
	oldWitness, oldWitnessProbe, oldWitnessMount := juicefsRootRecoveryCurrentWitnessStateRoot, juicefsRootRecoveryWitnessClientProbe, juicefsRootRecoveryWitnessMountGeneration
	oldProbe, oldSystemctl, oldCarrier := juicefsMountGenerationProbe, juicefsSystemctl, juicefsSupervisorCarrier
	oldGitComplete := juicefsGitRecoveryManifestComplete.Load()
	juicefsRootMountState.Lock()
	oldGeneration, oldIncidentID := juicefsRootMountState.generation, juicefsRootMountState.incidentID
	oldRecovering, oldFenced, oldUnhealthy := juicefsRootMountState.recovering, juicefsRootMountState.fenced, juicefsRootMountState.unhealthySuccessive
	juicefsRootMountState.Unlock()
	t.Cleanup(func() {
		juicefsAttachmentRoot, juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot = oldAttachment, oldQuota, oldTransport
		juicefsGitQuotaRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot, juicefsGitWriterManifestRoot = oldGitQuota, oldIncident, oldGitWriter
		juicefsRootRecoveryCurrentWitnessStateRoot, juicefsRootRecoveryWitnessClientProbe, juicefsRootRecoveryWitnessMountGeneration = oldWitness, oldWitnessProbe, oldWitnessMount
		juicefsMountGenerationProbe, juicefsSystemctl, juicefsSupervisorCarrier = oldProbe, oldSystemctl, oldCarrier
		juicefsGitRecoveryManifestComplete.Store(oldGitComplete)
		juicefsRootMountState.Lock()
		juicefsRootMountState.generation, juicefsRootMountState.incidentID = oldGeneration, oldIncidentID
		juicefsRootMountState.recovering, juicefsRootMountState.fenced, juicefsRootMountState.unhealthySuccessive = oldRecovering, oldFenced, oldUnhealthy
		juicefsRootMountState.Unlock()
	})

	juicefsAttachmentRoot = filepath.Join(base, "attachments")
	juicefsQuotaRecoveryStateRoot = filepath.Join(base, "quota")
	juicefsRootRecoveryStateRoot = filepath.Join(base, "transport")
	juicefsGitQuotaRecoveryStateRoot = filepath.Join(base, "git-quota")
	juicefsRootRecoveryIncidentStateRoot = filepath.Join(base, "incidents")
	juicefsRootRecoveryCurrentWitnessStateRoot = filepath.Join(base, "current-witnesses")
	juicefsGitWriterManifestRoot = filepath.Join(base, "git-writers")
	for _, dir := range rig.roots() {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	// A process that scanned its git-writer manifest successfully. Left false,
	// every restore-from-disk call would fence for that reason alone and the
	// supervisor branches under test would be unreachable.
	juicefsGitRecoveryManifestComplete.Store(true)

	juicefsMountGenerationProbe = func(juicefsConfig) (string, error) {
		i := rig.probeCalls
		rig.probeCalls++
		if len(rig.results) == 0 {
			return "", errors.New("no root mount generation scripted")
		}
		if i >= len(rig.results) {
			i = len(rig.results) - 1
		}
		return rig.results[i].generation, rig.results[i].err
	}
	juicefsRootRecoveryWitnessMountGeneration = func(c juicefsConfig) (string, error) {
		return juicefsMountGenerationProbe(c)
	}
	juicefsSystemctl = func(_ context.Context, args ...string) error {
		rig.systemctlArgs = append(rig.systemctlArgs, args)
		return rig.systemctlErr
	}
	juicefsSupervisorCarrier = func() (juicefsConfig, error) {
		return juicefsConfig{MountRoot: filepath.Join(base, "mount")}, nil
	}
	return rig
}

func (r *juicefsSupervisorRig) roots() []string {
	return []string{
		juicefsAttachmentRoot, juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot,
		juicefsGitQuotaRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot, juicefsGitWriterManifestRoot, juicefsRootRecoveryCurrentWitnessStateRoot,
	}
}

func (r *juicefsSupervisorRig) script(results ...juicefsProbeResult) {
	r.results, r.probeCalls = results, 0
}

func (r *juicefsSupervisorRig) setState(generation string, fenced bool) {
	juicefsRootMountState.Lock()
	juicefsRootMountState.generation, juicefsRootMountState.incidentID = generation, ""
	juicefsRootMountState.recovering, juicefsRootMountState.fenced, juicefsRootMountState.unhealthySuccessive = false, fenced, 0
	juicefsRootMountState.Unlock()
}

func (r *juicefsSupervisorRig) state() (generation, incidentID string, recovering, fenced bool) {
	juicefsRootMountState.Lock()
	defer juicefsRootMountState.Unlock()
	return juicefsRootMountState.generation, juicefsRootMountState.incidentID, juicefsRootMountState.recovering, juicefsRootMountState.fenced
}

func (r *juicefsSupervisorRig) incidents() []juicefsRootRecoveryIncidentState {
	r.t.Helper()
	entries, err := os.ReadDir(juicefsRootRecoveryIncidentStateRoot)
	if err != nil {
		r.t.Fatal(err)
	}
	out := make([]juicefsRootRecoveryIncidentState, 0, len(entries))
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		var state juicefsRootRecoveryIncidentState
		if err := readJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(strings.TrimSuffix(entry.Name(), ".json")), &state); err != nil {
			r.t.Fatal(err)
		}
		out = append(out, state)
	}
	return out
}

// assertNoRecoveryRecords proves the supervisor wrote nothing durable in ANY
// of the three inventories a control plane would read as a filesystem fence.
func (r *juicefsSupervisorRig) assertNoRecoveryRecords() {
	r.t.Helper()
	for _, dir := range []string{juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot} {
		entries, err := os.ReadDir(dir)
		if err != nil {
			r.t.Fatal(err)
		}
		if len(entries) != 0 {
			r.t.Fatalf("recovery record written into %s: %d entries", filepath.Base(dir), len(entries))
		}
	}
}

// juicefsWriteFixtureAttachment persists one durable RW attachment pinned to an
// older root client, with the paired export directory the inventory scanner
// requires.
func juicefsWriteFixtureAttachment(t *testing.T, id, rootGeneration string) {
	t.Helper()
	state := juicefsAttachmentState{Meta: juicefsAttachmentMeta{
		AttachmentID: id, VolumeID: "volume_baseline", OrganizationID: "org_baseline",
		SandboxID: "sandbox_baseline", MountPath: "/data", Subpath: ".", Mode: "rw",
		NamespaceFingerprint: strings.Repeat("a", 64), QuotaBytes: 1 << 30, InodeQuota: 1,
		VolumeGeneration: "1", AttachEpoch: 1,
	}, RootMountGeneration: rootGeneration, RecoveryState: "active"}
	if err := os.MkdirAll(filepath.Join(juicefsAttachmentRoot, id, "export"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(juicefsAttachmentStatePath(id), state); err != nil {
		t.Fatal(err)
	}
}

func TestJuiceFSStartupPreservesExistingFencedIncidentBeforeChildInventory(t *testing.T) {
	rig := newJuiceFSSupervisorRig(t)
	const previous, current, oldAgent, newAgent = "7\x000:50\x00fuse.juicefs", "9\x000:61\x00fuse.juicefs", "agent_before_restart", "agent_after_restart"
	incidentID := strings.Repeat("c", 64)
	oldGeneration := juicefsAgentRecoveryGeneration
	juicefsAgentRecoveryGeneration = newAgent
	t.Cleanup(func() { juicefsAgentRecoveryGeneration = oldGeneration })

	juicefsWriteFixtureAttachment(t, "attachment_startup", previous)
	incident := juicefsRootRecoveryIncidentState{
		IncidentID: incidentID, PreviousRootGeneration: previous, RootGeneration: previous, AgentGeneration: oldAgent,
		QuotaRecoveryManifestComplete: true, RootTransportRecoveryManifestComplete: true, GitQuotaRecoveryManifestComplete: true,
		QuotaRecoveryCount: 1, RootTransportRecoveryCount: 0, GitQuotaRecoveryCount: 1,
		QuotaRecoveryDigest: strings.Repeat("a", 64), RootTransportRecoveryDigest: strings.Repeat("b", 64), GitQuotaRecoveryDigest: strings.Repeat("d", 64),
		State: "required",
	}
	quota := juicefsQuotaRecoveryState{VolumeID: "volume_baseline", OrganizationID: "org_baseline", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "1", QuotaBytes: 1 << 30, InodeQuota: 1, QuotaRepairIncidentID: incidentID, AgentGeneration: oldAgent, PreviousRootGeneration: previous, RootGeneration: previous, State: "required"}
	git := juicefsGitQuotaRecoveryState{ProjectID: "project_startup", OrganizationID: "org_baseline", NamespaceFingerprint: strings.Repeat("a", 64), ProjectQuotaBytes: 1 << 30, ProjectInodeQuota: 1, QuotaRepairIncidentID: incidentID, AgentGeneration: oldAgent, PreviousRootGeneration: previous, RootGeneration: previous, State: "required"}
	manifest := juicefsGitWriterManifest{ProjectID: git.ProjectID, OrganizationID: git.OrganizationID, NamespaceFingerprint: git.NamespaceFingerprint, ProjectQuotaBytes: git.ProjectQuotaBytes, ProjectInodeQuota: git.ProjectInodeQuota, RootGeneration: previous}
	if err := writeJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(incidentID), incident); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(quota.VolumeID), quota); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(juicefsGitQuotaRecoveryStatePath(git.ProjectID), git); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(juicefsGitWriterManifestPath(manifest.ProjectID), manifest); err != nil {
		t.Fatal(err)
	}
	paths := []string{juicefsRootRecoveryIncidentStatePath(incidentID), juicefsQuotaRecoveryStatePath(quota.VolumeID), juicefsGitQuotaRecoveryStatePath(git.ProjectID)}
	before := make([][]byte, len(paths))
	for i, path := range paths {
		var err error
		before[i], err = os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
	}

	rig.script(juicefsProbeResult{generation: current})
	rig.setState("", false)
	juicefsInitializeRootRecoveryFence()

	for i, path := range paths {
		after, err := os.ReadFile(path)
		if err != nil || string(after) != string(before[i]) {
			t.Fatalf("startup rewrote durable recovery evidence %s: err=%v before=%s after=%s", filepath.Base(path), err, before[i], after)
		}
	}
	generation, gotIncident, recovering, fenced := rig.state()
	if generation != current || gotIncident != incidentID || recovering || !fenced {
		t.Fatalf("startup admitted or lost original fence: generation=%q incident=%q recovering=%v fenced=%v", generation, gotIncident, recovering, fenced)
	}
	if len(rig.systemctlArgs) != 0 {
		t.Fatalf("startup attempted recovery work over preserved incident: %v", rig.systemctlArgs)
	}
}

// A root/client restart while an incident remains required must not rewrite the
// historical root/agent tuple to make it look current. Drive the real fenced
// supervisor over root 66 -> 77, then prove stale client/root witnesses are
// rejected before a later healthy tick refreshes current authority. The parent
// and its quota/Git journals must remain byte-for-byte unchanged throughout.
func TestJuiceFSFencedSupervisorRefreshesCurrentWitnessWithoutRewritingIncident(t *testing.T) {
	rig := newJuiceFSSupervisorRig(t)
	const previous = "65\x000:1\x00fuse.juicefs"
	const historical = "66\x000:2\x00fuse.juicefs"
	const current = "77\x000:3\x00fuse.juicefs"
	const filesystemUUID = "123e4567-e89b-12d3-a456-426614174010"
	incidentID := strings.Repeat("e", 64)
	oldAgent := juicefsAgentRecoveryGeneration
	juicefsAgentRecoveryGeneration = "agent_current_witness"
	t.Cleanup(func() { juicefsAgentRecoveryGeneration = oldAgent })

	incident := juicefsRootRecoveryIncidentState{
		IncidentID: incidentID, PreviousRootGeneration: previous, RootGeneration: historical, AgentGeneration: "agent_historical",
		QuotaRecoveryManifestComplete: true, RootTransportRecoveryManifestComplete: true, GitQuotaRecoveryManifestComplete: true,
		QuotaRecoveryDigest: strings.Repeat("a", 64), RootTransportRecoveryDigest: strings.Repeat("b", 64), GitQuotaRecoveryDigest: strings.Repeat("c", 64), State: "required",
	}
	quota := juicefsQuotaRecoveryState{VolumeID: "volume_current_witness", OrganizationID: "org_current_witness", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "1", QuotaBytes: 1 << 30, InodeQuota: 1, QuotaRepairIncidentID: incidentID, AgentGeneration: incident.AgentGeneration, PreviousRootGeneration: previous, RootGeneration: historical, State: "required"}
	git := juicefsGitQuotaRecoveryState{ProjectID: "project_current_witness", OrganizationID: "org_current_witness", NamespaceFingerprint: strings.Repeat("a", 64), ProjectQuotaBytes: 1 << 30, ProjectInodeQuota: 1, QuotaRepairIncidentID: incidentID, AgentGeneration: incident.AgentGeneration, PreviousRootGeneration: previous, RootGeneration: historical, State: "required"}
	if err := writeJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(incidentID), incident); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(quota.VolumeID), quota); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(juicefsGitQuotaRecoveryStatePath(git.ProjectID), git); err != nil {
		t.Fatal(err)
	}
	paths := []string{juicefsRootRecoveryIncidentStatePath(incidentID), juicefsQuotaRecoveryStatePath(quota.VolumeID), juicefsGitQuotaRecoveryStatePath(git.ProjectID)}
	before := make([][]byte, len(paths))
	for i, path := range paths {
		var err error
		if before[i], err = os.ReadFile(path); err != nil {
			t.Fatal(err)
		}
	}

	juicefsSupervisorCarrier = func() (juicefsConfig, error) {
		return juicefsConfig{MountRoot: filepath.Join(rig.base, "mount"), FilesystemUUID: filesystemUUID}, nil
	}
	mountGeneration := current
	juicefsMountGenerationProbe = func(juicefsConfig) (string, error) { return mountGeneration, nil }
	client := "123e4567-e89b-12d3-a456-426614174011"
	advanceMountDuringProbe := ""
	juicefsRootRecoveryWitnessClientProbe = func(juicefsConfig) (juicefsRuntimeControlResponse, error) {
		if advanceMountDuringProbe != "" {
			mountGeneration, advanceMountDuringProbe = advanceMountDuringProbe, ""
		}
		return juicefsRuntimeControlResponse{ClientGeneration: client, FilesystemUUID: filesystemUUID, RuntimeABI: juicefsRuntimeControlABI}, nil
	}
	juicefsRootMountState.Lock()
	// This is the real lost-client shape: the durable incident was captured at
	// root 66, the agent still remembers that fenced baseline, and the kernel
	// has remounted root 77.  Do not preseed 77 here: the supervisor must carry
	// its observed mount through the witness refresh itself.
	juicefsRootMountState.generation, juicefsRootMountState.incidentID = historical, incidentID
	juicefsRootMountState.recovering, juicefsRootMountState.fenced = false, true
	juicefsRootMountState.Unlock()

	juicefsObserveRootMountGeneration()
	if generation, _, _, fenced := rig.state(); generation != current || !fenced {
		t.Fatalf("fenced supervisor did not retain remounted current generation: generation=%q fenced=%v", generation, fenced)
	}
	c := juicefsConfig{MountRoot: filepath.Join(rig.base, "mount"), FilesystemUUID: filesystemUUID}
	first, err := juicefsCurrentRootRecoveryWitness(c, incident)
	if err != nil || first.CurrentRootGeneration != current || first.CurrentClientGeneration != client {
		t.Fatalf("first current witness = %#v, %v", first, err)
	}
	for i, path := range paths {
		after, err := os.ReadFile(path)
		if err != nil || string(after) != string(before[i]) {
			t.Fatalf("fenced witness refresh rewrote historical evidence %s: err=%v", filepath.Base(path), err)
		}
	}

	client = "123e4567-e89b-12d3-a456-426614174012"
	if _, err := juicefsCurrentRootRecoveryWitness(c, incident); err == nil {
		t.Fatal("a client-only restart retained the old current witness")
	}
	juicefsObserveRootMountGeneration()
	second, err := juicefsCurrentRootRecoveryWitness(c, incident)
	if err != nil || second.CurrentClientGeneration != client || second.CurrentRootGeneration != current || second.RootGeneration != historical || second.AgentGeneration != incident.AgentGeneration {
		t.Fatalf("refreshed current witness = %#v, %v", second, err)
	}

	const remounted = "78\x000:4\x00fuse.juicefs"
	mountGeneration = remounted
	if _, err := juicefsCurrentRootRecoveryWitness(c, incident); err == nil {
		t.Fatal("a root remount retained the old current witness")
	}
	juicefsObserveRootMountGeneration()
	third, err := juicefsCurrentRootRecoveryWitness(c, incident)
	if err != nil || third.CurrentRootGeneration != remounted || third.CurrentClientGeneration != client || third.RootGeneration != historical {
		t.Fatalf("remounted current witness = %#v, %v", third, err)
	}

	// A mount switch between the supervisor's first observation and the private
	// runtime probe must not write a witness that joins two different clients.
	// The mount->probe->mount sandwich leaves the old receipt stale; a later
	// stable supervisor tick is the only way to refresh it.
	const movedDuringProbe = "79\x000:5\x00fuse.juicefs"
	advanceMountDuringProbe = movedDuringProbe
	juicefsObserveRootMountGeneration()
	if _, err := juicefsCurrentRootRecoveryWitness(c, incident); err == nil {
		t.Fatal("a mount change during the witness probe retained stale authority")
	}
	juicefsObserveRootMountGeneration()
	fourth, err := juicefsCurrentRootRecoveryWitness(c, incident)
	if err != nil || fourth.CurrentRootGeneration != movedDuringProbe || fourth.CurrentClientGeneration != client || fourth.RootGeneration != historical {
		t.Fatalf("stable post-probe mount witness = %#v, %v", fourth, err)
	}

	// The read-only consumer must use the same sandwich. It cannot mint a new
	// witness, so a mount switch during its private probe leaves authority
	// stale until the fenced supervisor observes a stable next generation.
	const movedDuringReaderProbe = "80\x000:6\x00fuse.juicefs"
	advanceMountDuringProbe = movedDuringReaderProbe
	if _, err := juicefsCurrentRootRecoveryWitness(c, incident); err == nil {
		t.Fatal("a root change during current-witness read retained stale authority")
	}
	juicefsObserveRootMountGeneration()
	fifth, err := juicefsCurrentRootRecoveryWitness(c, incident)
	if err != nil || fifth.CurrentRootGeneration != movedDuringReaderProbe || fifth.CurrentClientGeneration != client || fifth.RootGeneration != historical {
		t.Fatalf("stable post-reader-probe mount witness = %#v, %v", fifth, err)
	}
	for i, path := range paths {
		after, err := os.ReadFile(path)
		if err != nil || string(after) != string(before[i]) {
			t.Fatalf("current-witness refresh rewrote historical evidence %s: err=%v", filepath.Base(path), err)
		}
	}
}

// 1. A brand-new host: the agent starts before the mount is up (or before the
// filesystem has been bootstrapped at all), so the probe fails and this process
// has no baseline. It has admitted nothing over a root client, so there is no
// generation to lose. Opening an incident here fabricated a previous generation
// from the agent's own start time; that record could never be acknowledged, and
// the epoch it created on the control plane fenced the very bootstrap that
// would have created the filesystem.
func TestJuiceFSSupervisorDoesNotOpenAnIncidentBeforeAnyRootGenerationIsObserved(t *testing.T) {
	rig := newJuiceFSSupervisorRig(t)
	rig.systemctlErr = errors.New("systemctl must not be reached")
	rig.script(juicefsProbeResult{err: errors.New("JuiceFS root mount generation is absent")})
	rig.setState("", false)
	before := juicefsMetricCounters.mountRecoveryAttempts.Load()

	for i := 0; i < 3; i++ {
		juicefsObserveRootMountGeneration()
	}

	rig.assertNoRecoveryRecords()
	generation, incidentID, recovering, _ := rig.state()
	if generation != "" {
		t.Fatalf("a failed probe adopted a baseline generation %q", generation)
	}
	if incidentID != "" {
		t.Fatalf("an incident id was minted without an observed root client: %q", incidentID)
	}
	if recovering {
		t.Fatal("the supervisor entered recovery without an observed root client")
	}
	if len(rig.systemctlArgs) != 0 {
		t.Fatalf("the mount unit was restarted without an observed root client: %v", rig.systemctlArgs)
	}
	if got := juicefsMetricCounters.mountRecoveryAttempts.Load(); got != before {
		t.Fatalf("a phantom recovery was counted: attempts %d -> %d", before, got)
	}
}

// 2. Waiting for a baseline is not the same as adopting one blindly. Durable
// attachment records outlive the agent and pin the client that backed their
// export; if the first client this process sees is a different one, that IS a
// loss and must reconcile exactly as agent start does — with the OBSERVED prior
// generation, never a fabricated one.
func TestJuiceFSFirstObservedRootGenerationReconcilesPersistedInventory(t *testing.T) {
	rig := newJuiceFSSupervisorRig(t)
	const older, current = "7\x000:50\x00fuse.juicefs", "9\x000:61\x00fuse.juicefs"
	juicefsWriteFixtureAttachment(t, "attachment_baseline", older)
	rig.script(
		juicefsProbeResult{err: errors.New("JuiceFS root mount generation is absent")},
		juicefsProbeResult{generation: current},
	)
	rig.setState("", false)

	juicefsObserveRootMountGeneration()
	rig.assertNoRecoveryRecords()

	juicefsObserveRootMountGeneration()
	generation, _, _, fenced := rig.state()
	if generation != current {
		t.Fatalf("the first observed generation was not adopted: %q", generation)
	}
	if !fenced {
		t.Fatal("an inventory pinned to a lost client left the host unfenced")
	}
	incidents := rig.incidents()
	if len(incidents) != 1 {
		t.Fatalf("want exactly one root recovery incident, got %d", len(incidents))
	}
	incident := incidents[0]
	if incident.PreviousRootGeneration != older {
		t.Fatalf("previous root generation = %q, want the observed prior client %q", incident.PreviousRootGeneration, older)
	}
	if incident.PreviousRootGeneration == juicefsAgentRecoveryGeneration {
		t.Fatal("the previous root generation was fabricated from the agent start time")
	}
	if incident.RootGeneration != current {
		t.Fatalf("root generation = %q, want %q", incident.RootGeneration, current)
	}
	if incident.State != "required" {
		t.Fatalf("incident state = %q, want required", incident.State)
	}
	if incident.QuotaRecoveryCount != 1 || !incident.QuotaRecoveryManifestComplete {
		t.Fatalf("quota manifest = count %d complete %v, want 1/true", incident.QuotaRecoveryCount, incident.QuotaRecoveryManifestComplete)
	}
	children, err := os.ReadDir(juicefsQuotaRecoveryStateRoot)
	if err != nil || len(children) != 1 {
		t.Fatalf("want exactly one quota recovery child: %v err=%v", children, err)
	}
	child, err := juicefsReadQuotaRecoveryState("volume_baseline")
	if err != nil {
		t.Fatal(err)
	}
	if child.State != "required" || child.QuotaRepairIncidentID != incident.IncidentID {
		t.Fatalf("quota recovery child = %#v, want required under incident %q", child, incident.IncidentID)
	}
}

// 3. THE ANTI-OVER-APPLICATION GUARD. Refusing to open an incident is correct
// only for "this process never observed a root client". A process that HAS a
// baseline and sees the kernel mount identity change has lost a client under
// live exports, and that must still fence the filesystem — including the case
// where the incident's own child inventories are empty, which is exactly the
// shape a failed recovery after a real loss also has.
//
// If someone later widens the no-incident predicate to "previous == root and
// every child count is zero", this test fails: the incident below is written
// with (previous, previous) and empty manifests before the supervised restart.
func TestJuiceFSLiveRootGenerationLossStillOpensAnIncident(t *testing.T) {
	rig := newJuiceFSSupervisorRig(t)
	const previous, replacement = "3\x000:40\x00fuse.juicefs", "5\x000:44\x00fuse.juicefs"
	rig.systemctlErr = errors.New("mount unit restart failed")
	rig.script(juicefsProbeResult{generation: replacement})
	rig.setState(previous, false)
	before := juicefsMetricCounters.mountRecoveryAttempts.Load()

	juicefsObserveRootMountGeneration()

	_, _, recovering, fenced := rig.state()
	if !fenced || recovering {
		t.Fatalf("a live root generation loss left the host unfenced: fenced=%v recovering=%v", fenced, recovering)
	}
	incidents := rig.incidents()
	if len(incidents) != 1 {
		t.Fatalf("a live root generation loss opened %d incidents, want exactly 1", len(incidents))
	}
	incident := incidents[0]
	if incident.PreviousRootGeneration != previous {
		t.Fatalf("previous root generation = %q, want the observed baseline %q", incident.PreviousRootGeneration, previous)
	}
	if incident.PreviousRootGeneration == juicefsAgentRecoveryGeneration {
		t.Fatal("the previous root generation was fabricated from the agent start time")
	}
	if incident.State != "required" {
		t.Fatalf("incident state = %q, want required", incident.State)
	}
	if got := juicefsMetricCounters.mountRecoveryAttempts.Load(); got != before+1 {
		t.Fatalf("recovery attempt was not counted: %d -> %d", before, got)
	}
	var restarted bool
	for _, args := range rig.systemctlArgs {
		if len(args) >= 2 && args[0] == "restart" {
			restarted = true
		}
	}
	if !restarted {
		t.Fatalf("a live root generation loss did not attempt a supervised restart: %v", rig.systemctlArgs)
	}
	if juicefsAllRootRecoveryIncidentsAcknowledged() {
		t.Fatal("an unacknowledged root recovery incident reported as acknowledged")
	}
	juicefsRestoreQuotaRecoveryFenceFromDisk()
	if juicefsAllRootRecoveryIncidentsAcknowledged() {
		t.Fatal("the durable incident stopped fencing across a restore-from-disk")
	}
	if _, _, _, fenced = rig.state(); !fenced {
		t.Fatal("restore-from-disk cleared the fence a live root loss established")
	}
}

// 4. Fail closed at the mint site too. The supervisor never calls this without
// a baseline, but a future caller must not be able to produce an incident whose
// previous generation is fabricated from the agent's start time: such a record
// is unprovable, unacknowledgeable, and fences every volume in every org.
func TestJuiceFSRootRecoveryRefusesToMintAnIncidentWithoutABaseline(t *testing.T) {
	rig := newJuiceFSSupervisorRig(t)
	rig.systemctlErr = errors.New("systemctl must not be reached")
	rig.script(juicefsProbeResult{generation: "5\x000:44\x00fuse.juicefs"})
	rig.setState("", false)

	generation, err := juicefsRecoverRootMount(juicefsConfig{})
	if err == nil {
		t.Fatalf("root recovery minted an incident without a baseline: generation=%q", generation)
	}
	rig.assertNoRecoveryRecords()
	if _, incidentID, _, _ := rig.state(); incidentID != "" {
		t.Fatalf("an incident id was minted without a baseline: %q", incidentID)
	}
	if len(rig.systemctlArgs) != 0 {
		t.Fatalf("the mount unit was restarted without a baseline: %v", rig.systemctlArgs)
	}
}

// 5. Source shape. The agent start time is a process identity, never a mount
// generation; keeping it out of the recovery path is what makes "previous ==
// agent generation" an impossible shape rather than a merely unlikely one. And
// the supervisor must acquire its baseline through the same reconciling path
// agent start uses, not by assigning the first value it sees.
func TestJuiceFSRootRecoveryNeverFabricatesAGenerationFromAgentStart(t *testing.T) {
	src := srcOf(t, "juicefs_volumes.go")
	recover := funcBody(t, src, "func juicefsRecoverRootMount(")
	if strings.Contains(recover, "juicefsAgentRecoveryGeneration") {
		t.Fatal("juicefsRecoverRootMount can still fabricate a previous generation from the agent start time")
	}
	observe := funcBody(t, src, "func juicefsObserveRootMountGeneration(")
	if !strings.Contains(observe, "juicefsEstablishRootMountBaseline()") {
		t.Fatal("the supervisor no longer reconciles persisted inventory when it acquires its baseline")
	}
	if strings.Contains(observe, "juicefsRootMountState.generation = generation") {
		t.Fatal("the supervisor adopts a first observed generation without reconciling persisted inventory")
	}
}

// A systemctl that hangs says nothing about the mount unit. On 9/11 and 9/14 a
// stalled `systemctl is-active` fenced two hosts whose mount units had been
// active for days with zero restarts and an unchanged root generation. The
// probe must answer "unknown" there, fall back to kernel-side proof, and only
// consecutive definitive losses may reach a teardown.
func TestJuiceFSHungSystemctlIsNotARootClientLoss(t *testing.T) {
	const generation, replacement = "53\x000:48\x00fuse.juicefs", "57\x000:52\x00fuse.juicefs"
	setup := func(t *testing.T, direct ...juicefsRootProbeClass) *juicefsSupervisorRig {
		rig := newJuiceFSSupervisorRig(t)
		oldTimeout, oldDirect := juicefsRootProbeSystemctlTimeout, juicefsRootMountDirectProbe
		t.Cleanup(func() { juicefsRootProbeSystemctlTimeout, juicefsRootMountDirectProbe = oldTimeout, oldDirect })
		juicefsRootProbeSystemctlTimeout = 20 * time.Millisecond
		juicefsSystemctl = func(ctx context.Context, args ...string) error {
			if len(args) > 0 && args[0] == "is-active" {
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(60 * time.Second):
					return nil
				}
			}
			return errors.New("mount unit restart failed")
		}
		calls := 0
		juicefsRootMountDirectProbe = func(string) (juicefsRootProbeClass, string) {
			i := calls
			calls++
			if i >= len(direct) {
				i = len(direct) - 1
			}
			if direct[i] == juicefsRootProbeLost {
				return direct[i], "root mount is not connected"
			}
			return direct[i], ""
		}
		rig.script(juicefsProbeResult{generation: generation})
		rig.setState(generation, false)
		return rig
	}

	t.Run("healthy mount behind a hung systemctl never fences", func(t *testing.T) {
		rig := setup(t, juicefsRootProbeHealthy)
		before := juicefsMetricCounters.mountRecoveryAttempts.Load()
		for i := 0; i < 6; i++ {
			juicefsObserveRootMountGeneration()
		}
		if _, incidentID, recovering, fenced := rig.state(); fenced || recovering || incidentID != "" {
			t.Fatalf("a hung systemctl fenced a healthy root client: fenced=%v recovering=%v incident=%q", fenced, recovering, incidentID)
		}
		rig.assertNoRecoveryRecords()
		if got := juicefsMetricCounters.mountRecoveryAttempts.Load(); got != before {
			t.Fatalf("a hung systemctl attempted %d mount recoveries", got-before)
		}
	})

	t.Run("ENOTCONN still fences after three consecutive losses; unknown resets", func(t *testing.T) {
		rig := setup(t,
			juicefsRootProbeLost, juicefsRootProbeLost, juicefsRootProbeUnknown,
			juicefsRootProbeLost, juicefsRootProbeLost, juicefsRootProbeLost)
		for i := 0; i < 5; i++ {
			juicefsObserveRootMountGeneration()
			if _, _, _, fenced := rig.state(); fenced {
				t.Fatalf("fenced after tick %d; an unknown probe must reset the run", i+1)
			}
		}
		juicefsObserveRootMountGeneration()
		if _, _, _, fenced := rig.state(); !fenced {
			t.Fatal("three consecutive ENOTCONN observations left the host unfenced")
		}
		if n := len(rig.incidents()); n != 1 {
			t.Fatalf("a dead client opened %d incidents, want exactly 1", n)
		}
	})

	t.Run("a root generation change fences at once", func(t *testing.T) {
		rig := setup(t, juicefsRootProbeHealthy)
		rig.script(juicefsProbeResult{generation: replacement})
		juicefsObserveRootMountGeneration()
		if _, _, _, fenced := rig.state(); !fenced {
			t.Fatal("a root generation change left the host unfenced")
		}
		if n := len(rig.incidents()); n != 1 {
			t.Fatalf("a generation change opened %d incidents, want exactly 1", n)
		}
	})
}
