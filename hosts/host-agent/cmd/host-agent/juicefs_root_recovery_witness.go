package main

// A root-recovery incident is immutable historical evidence.  The root mount
// and private runtime client can legitimately restart while that incident is
// still fenced, so their *current* identities live in this separate journal.
// Never rewrite the incident envelope or its quota/Git children to make a new
// client look historical.

import (
	"errors"
	"reflect"
	"time"
)

var juicefsRootRecoveryCurrentWitnessStateRoot = "/var/lib/platinum/juicefs/root-recovery-current-witnesses"

// Narrow seam for the fenced-supervisor regression. It shares the recovery
// probe's production decoder seam so the Go wire emitter and the supervisor
// cannot attest different private-runtime observations.
var juicefsRootRecoveryWitnessClientProbe = func(c juicefsConfig) (juicefsRuntimeControlResponse, error) {
	return juicefsRuntimeRecoverProbeClient(c)
}
var juicefsRootRecoveryWitnessMountGeneration = juicefsRootMountGeneration

type juicefsRootRecoveryCurrentWitnessState struct {
	IncidentID              string    `json:"incidentId"`
	PreviousRootGeneration  string    `json:"previousRootGeneration"`
	RootGeneration          string    `json:"rootGeneration"`
	AgentGeneration         string    `json:"agentGeneration"`
	CurrentRootGeneration   string    `json:"currentRootGeneration"`
	CurrentClientGeneration string    `json:"currentClientGeneration"`
	FilesystemUUID          string    `json:"filesystemUuid"`
	RuntimeABI              string    `json:"runtimeAbi"`
	UpdatedAt               time.Time `json:"updatedAt"`
}

func juicefsRootRecoveryCurrentWitnessPath(incidentID string) string {
	return juicefsStatePath(juicefsRootRecoveryCurrentWitnessStateRoot, incidentID)
}

func juicefsRootRecoveryCurrentWitnessMatchesIncident(w juicefsRootRecoveryCurrentWitnessState, incident juicefsRootRecoveryIncidentState) bool {
	return w.IncidentID == incident.IncidentID &&
		w.PreviousRootGeneration == incident.PreviousRootGeneration &&
		w.RootGeneration == incident.RootGeneration &&
		w.AgentGeneration == incident.AgentGeneration
}

// A refresh may advance the in-memory mount generation, but never its durable
// incident identity.  This is the root-state revision we compare-and-swap
// around the mount -> runtime probe -> mount observation window.
type juicefsRootRecoveryWitnessFenceRevision struct {
	generation string
	incidentID string
	recovering bool
	fenced     bool
}

func juicefsRootRecoveryWitnessFenceRevisionLocked() juicefsRootRecoveryWitnessFenceRevision {
	return juicefsRootRecoveryWitnessFenceRevision{
		generation: juicefsRootMountState.generation, incidentID: juicefsRootMountState.incidentID,
		recovering: juicefsRootMountState.recovering, fenced: juicefsRootMountState.fenced,
	}
}

func juicefsRootRecoveryWitnessFenceRevisionActive(revision juicefsRootRecoveryWitnessFenceRevision, incidentID string) bool {
	return revision.fenced && !revision.recovering && revision.incidentID == incidentID
}

// juicefsRefreshRootRecoveryCurrentWitness is the sole writer for mutable
// current authority. The caller has already observed the mount while fenced;
// re-read it after the runtime probe so a mount switch cannot be persisted as a
// coherent witness. A probe failure leaves the prior witness unusable rather
// than fabricating a current client.
func juicefsRefreshRootRecoveryCurrentWitness(c juicefsConfig, incidentID, observedRootGeneration string) (juicefsRootRecoveryCurrentWitnessState, error) {
	if observedRootGeneration == "" || juicefsPublicRootGeneration(observedRootGeneration) == "0" {
		return juicefsRootRecoveryCurrentWitnessState{}, errors.New("current JuiceFS root generation is unavailable")
	}
	juicefsRootMountState.Lock()
	revision := juicefsRootRecoveryWitnessFenceRevisionLocked()
	juicefsRootMountState.Unlock()
	if !juicefsRootRecoveryWitnessFenceRevisionActive(revision, incidentID) {
		return juicefsRootRecoveryCurrentWitnessState{}, errors.New("current JuiceFS root witness is outside the active fence")
	}
	var incident juicefsRootRecoveryIncidentState
	if err := readJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(incidentID), &incident); err != nil || incident.IncidentID != incidentID || incident.State != "required" || juicefsPublicRootGeneration(incident.PreviousRootGeneration) == "0" || juicefsPublicRootGeneration(incident.RootGeneration) == "0" || incident.AgentGeneration == "" {
		return juicefsRootRecoveryCurrentWitnessState{}, errors.New("current JuiceFS root witness incident is unavailable")
	}
	probe, err := juicefsRootRecoveryWitnessClientProbe(c)
	if err != nil || !juicefsRuntimeUUID(probe.ClientGeneration) || probe.FilesystemUUID != c.FilesystemUUID {
		return juicefsRootRecoveryCurrentWitnessState{}, errors.New("current JuiceFS runtime witness is unavailable")
	}
	confirmedRootGeneration, err := juicefsRootRecoveryWitnessMountGeneration(c)
	if err != nil || confirmedRootGeneration != observedRootGeneration {
		return juicefsRootRecoveryCurrentWitnessState{}, errors.New("current JuiceFS root changed while witnessing runtime")
	}
	w := juicefsRootRecoveryCurrentWitnessState{
		IncidentID: incident.IncidentID, PreviousRootGeneration: incident.PreviousRootGeneration,
		RootGeneration: incident.RootGeneration, AgentGeneration: incident.AgentGeneration,
		CurrentRootGeneration: confirmedRootGeneration, CurrentClientGeneration: probe.ClientGeneration,
		FilesystemUUID: probe.FilesystemUUID, RuntimeABI: probe.RuntimeABI, UpdatedAt: time.Now().UTC(),
	}
	// The final fence/incident CAS is intentionally after the second mount
	// observation.  An ACK or a newer recovery epoch may have changed the
	// active fence while the private runtime was queried; never persist a
	// current witness across that boundary.  Holding this short mutex through
	// the atomic write makes durable witness and memory advance together.
	juicefsRootMountState.Lock()
	defer juicefsRootMountState.Unlock()
	if juicefsRootRecoveryWitnessFenceRevisionLocked() != revision {
		return juicefsRootRecoveryCurrentWitnessState{}, errors.New("current JuiceFS root witness fence changed while witnessing runtime")
	}
	var currentIncident juicefsRootRecoveryIncidentState
	if err := readJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(incidentID), &currentIncident); err != nil || !reflect.DeepEqual(currentIncident, incident) {
		return juicefsRootRecoveryCurrentWitnessState{}, errors.New("current JuiceFS root witness incident changed while witnessing runtime")
	}
	if err := writeJuiceFSJSON(juicefsRootRecoveryCurrentWitnessPath(incidentID), w); err != nil {
		return juicefsRootRecoveryCurrentWitnessState{}, err
	}
	// This is deliberately not incident.RootGeneration: it is only the current
	// local mount baseline after the fenced witness proves the remounted client.
	juicefsRootMountState.generation = confirmedRootGeneration
	return w, nil
}

// juicefsCurrentRootRecoveryWitness validates a previously fenced witness
// against the machine now. It does not refresh or mutate anything: callers
// with a changed root/client must obtain a new supervisor-written witness and
// re-prove any absence authority.
func juicefsCurrentRootRecoveryWitness(c juicefsConfig, incident juicefsRootRecoveryIncidentState) (juicefsRootRecoveryCurrentWitnessState, error) {
	var w juicefsRootRecoveryCurrentWitnessState
	if err := readJuiceFSJSON(juicefsRootRecoveryCurrentWitnessPath(incident.IncidentID), &w); err != nil || !juicefsRootRecoveryCurrentWitnessMatchesIncident(w, incident) || juicefsPublicRootGeneration(w.CurrentRootGeneration) == "0" || !juicefsRuntimeUUID(w.CurrentClientGeneration) || w.FilesystemUUID != c.FilesystemUUID || w.RuntimeABI != juicefsRuntimeControlABI {
		return juicefsRootRecoveryCurrentWitnessState{}, errors.New("current JuiceFS recovery witness is unavailable")
	}
	rootGeneration, err := juicefsRootRecoveryWitnessMountGeneration(c)
	if err != nil || rootGeneration != w.CurrentRootGeneration {
		return juicefsRootRecoveryCurrentWitnessState{}, errors.New("current JuiceFS recovery root changed")
	}
	probe, err := juicefsRootRecoveryWitnessClientProbe(c)
	if err != nil || probe.ClientGeneration != w.CurrentClientGeneration || probe.FilesystemUUID != w.FilesystemUUID {
		return juicefsRootRecoveryCurrentWitnessState{}, errors.New("current JuiceFS recovery client changed")
	}
	confirmedRootGeneration, err := juicefsRootRecoveryWitnessMountGeneration(c)
	if err != nil || confirmedRootGeneration != rootGeneration {
		return juicefsRootRecoveryCurrentWitnessState{}, errors.New("current JuiceFS recovery root changed while reading runtime")
	}
	return w, nil
}
