package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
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
	oldProbe, oldSystemctl, oldCarrier := juicefsMountGenerationProbe, juicefsSystemctl, juicefsSupervisorCarrier
	oldGitComplete := juicefsGitRecoveryManifestComplete.Load()
	juicefsRootMountState.Lock()
	oldGeneration, oldIncidentID := juicefsRootMountState.generation, juicefsRootMountState.incidentID
	oldRecovering, oldFenced, oldUnhealthy := juicefsRootMountState.recovering, juicefsRootMountState.fenced, juicefsRootMountState.unhealthySuccessive
	juicefsRootMountState.Unlock()
	t.Cleanup(func() {
		juicefsAttachmentRoot, juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot = oldAttachment, oldQuota, oldTransport
		juicefsGitQuotaRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot, juicefsGitWriterManifestRoot = oldGitQuota, oldIncident, oldGitWriter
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
		juicefsGitQuotaRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot, juicefsGitWriterManifestRoot,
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
