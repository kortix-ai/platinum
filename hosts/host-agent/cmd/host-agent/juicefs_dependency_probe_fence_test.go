package main

import (
	"errors"
	"testing"
)

// A live host fenced itself on 2026-09-02 because the recovery trigger folded
// the metadata/object-store health probes into the same boolean as client
// liveness. One 30-second object-store PUT stall timed out the probe, that
// timeout is cached negative for 45 seconds, so the supervisor counted
// consecutive "unhealthy" ticks and tore down every transport on a root client
// that had never moved. The fence it wrote asserted the loss of a generation it
// simultaneously recorded as current, which is unprovable by construction, and
// nothing on the host or the control plane could clear it afterwards.
func TestJuiceFSSlowDependencyWithLiveRootClientDoesNotFence(t *testing.T) {
	rig := newJuiceFSSupervisorRig(t)
	const generation = "53\x000:48\x00fuse.juicefs"
	// The client is present and unchanged for every tick.
	rig.script(
		juicefsProbeResult{generation: generation},
		juicefsProbeResult{generation: generation},
		juicefsProbeResult{generation: generation},
		juicefsProbeResult{generation: generation},
	)
	rig.setState(generation, false)
	// Liveness says present; only the dependencies are unhappy, which the
	// trigger must now ignore.
	old := juicefsRootClientLost
	juicefsRootClientLost = func(juicefsConfig) (juicefsRootProbeClass, string) { return juicefsRootProbeHealthy, "" }
	t.Cleanup(func() { juicefsRootClientLost = old })
	before := juicefsMetricCounters.mountRecoveryAttempts.Load()

	for i := 0; i < 4; i++ {
		juicefsObserveRootMountGeneration()
	}

	_, incidentID, recovering, fenced := rig.state()
	if fenced || recovering {
		t.Fatalf("a slow dependency fenced a live, unchanged root client: fenced=%v recovering=%v", fenced, recovering)
	}
	if incidentID != "" {
		t.Fatalf("a slow dependency minted recovery incident %q against a live client", incidentID)
	}
	rig.assertNoRecoveryRecords()
	if got := juicefsMetricCounters.mountRecoveryAttempts.Load(); got != before {
		t.Fatalf("a slow dependency attempted %d mount recoveries", got-before)
	}
}

// The other half of the same predicate: a FUSE daemon can die and leave its
// mount entry behind, so the generation is unchanged while the client is really
// gone. That must still fence, or the fix would trade one silent failure for
// another.
func TestJuiceFSDeadClientWithUnchangedGenerationStillFences(t *testing.T) {
	rig := newJuiceFSSupervisorRig(t)
	const generation = "53\x000:48\x00fuse.juicefs"
	rig.systemctlErr = errors.New("mount unit restart failed")
	rig.script(
		juicefsProbeResult{generation: generation},
	)
	rig.setState(generation, false)
	old := juicefsRootClientLost
	juicefsRootClientLost = func(juicefsConfig) (juicefsRootProbeClass, string) {
		return juicefsRootProbeLost, "root mount is not connected"
	}
	t.Cleanup(func() { juicefsRootClientLost = old })

	// Consecutive observations of a lost client, matching the debounce.
	for i := 0; i < juicefsRootLostThreshold; i++ {
		juicefsObserveRootMountGeneration()
	}

	_, _, _, fenced := rig.state()
	if !fenced {
		t.Fatal("a dead client behind an unchanged mount entry left the host unfenced")
	}
	if len(rig.incidents()) != 1 {
		t.Fatalf("a dead client opened %d incidents, want exactly 1", len(rig.incidents()))
	}
}
