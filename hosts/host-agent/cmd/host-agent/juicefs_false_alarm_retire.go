package main

import (
	"errors"
	"log"
	"os"
	"strings"
	"time"
)

// A root-recovery incident whose root client never moved is a false alarm: the
// FUSE client that served every export before the incident is still the one
// mounted now, so no quota delta was lost and no writer crossed a client
// boundary. The ordinary incident ACK cannot discharge one. It needs a repaired
// child inventory and, when the transport manifest is incomplete, a fleet-wide
// transport closure — both of which exist to recover from a REAL loss.
//
// This operation retires exactly one such incident, and only on local proof:
// the incident envelope recorded no generation change, the current mountinfo
// generation is the very tuple the incident claims was lost, the runtime is
// healthy, and every child fence it wrote carries that same unchanged
// generation. Any other durable recovery record, any torn-down transport and
// any mismatch refuses without touching a file.
type juicefsRootRecoveryFalseAlarmRetireRequest struct {
	OperationID            string `json:"operationId"`
	IncidentID             string `json:"incidentId"`
	PreviousRootGeneration string `json:"previousRootGeneration"`
	RootGeneration         string `json:"rootGeneration"`
	AgentGeneration        string `json:"agentGeneration"`
	QuotaRecoveryCount     int64  `json:"quotaRecoveryCount"`
	GitQuotaRecoveryCount  int64  `json:"gitQuotaRecoveryCount"`
	QuotaRecoveryDigest    string `json:"quotaRecoveryDigest"`
	GitQuotaRecoveryDigest string `json:"gitQuotaRecoveryDigest"`
}

func (p juicefsRootRecoveryFalseAlarmRetireRequest) result(quota, git int) map[string]any {
	return map[string]any{
		"incidentId": p.IncidentID, "previousRootGeneration": p.PreviousRootGeneration,
		"rootGeneration": p.RootGeneration, "agentGeneration": p.AgentGeneration,
		"acknowledged": true, "retired": true,
		"quotaRecoveriesRetired": quota, "gitQuotaRecoveriesRetired": git,
	}
}

var errJuiceFSNotAFalseAlarm = errors.New("JuiceFS root recovery incident is not a proven false alarm")

func retireJuiceFSRootRecoveryFalseAlarm(p juicefsRootRecoveryFalseAlarmRetireRequest) (map[string]any, error) {
	if err := validateJuiceFSIDs(map[string]string{"operation_id": p.OperationID, "incident_id": p.IncidentID, "previous_root_generation": p.PreviousRootGeneration, "root_generation": p.RootGeneration, "agent_generation": p.AgentGeneration}); err != nil {
		return nil, err
	}
	if p.PreviousRootGeneration == "0" || p.PreviousRootGeneration != p.RootGeneration {
		return nil, errJuiceFSNotAFalseAlarm
	}
	c, err := juicefsConfigFromEnv()
	if err != nil {
		return nil, errors.New("JuiceFS false-alarm retire carrier is unavailable")
	}
	// Root recovery holds this writer for its whole teardown/restart. Holding
	// it here means the supervisor cannot start (or be midway through) a real
	// recovery while this incident is being retired.
	juicefsGhostExportRestartMu.Lock()
	defer juicefsGhostExportRestartMu.Unlock()
	juicefsRootMountState.Lock()
	recovering := juicefsRootMountState.recovering
	juicefsRootMountState.Unlock()
	if recovering {
		return nil, errors.New("JuiceFS root recovery is in progress")
	}

	path := juicefsRootRecoveryIncidentStatePath(p.IncidentID)
	var incident juicefsRootRecoveryIncidentState
	if err := readJuiceFSJSON(path, &incident); err != nil || incident.IncidentID != p.IncidentID {
		return nil, errors.New("JuiceFS root recovery incident is unavailable")
	}
	if juicefsPublicRootGeneration(incident.PreviousRootGeneration) != p.PreviousRootGeneration || juicefsPublicRootGeneration(incident.RootGeneration) != p.RootGeneration ||
		incident.AgentGeneration != p.AgentGeneration || incident.QuotaRecoveryCount != p.QuotaRecoveryCount || incident.GitQuotaRecoveryCount != p.GitQuotaRecoveryCount ||
		incident.QuotaRecoveryDigest != p.QuotaRecoveryDigest || incident.GitQuotaRecoveryDigest != p.GitQuotaRecoveryDigest {
		return nil, errors.New("JuiceFS false-alarm retire conflicts with the durable incident identity")
	}
	if incident.State == "acknowledged" {
		if incident.AckOperationID != p.OperationID {
			return nil, errors.New("JuiceFS root recovery incident was acknowledged by a different operation")
		}
		return p.result(0, 0), nil
	}
	if incident.State != "required" {
		return nil, errors.New("JuiceFS root recovery incident is not eligible for retire")
	}
	// The host itself recorded no generation change, and the client mounted
	// now is that exact kernel tuple (mount id, device, fstype): the root
	// client never moved.
	lost := incident.PreviousRootGeneration
	if lost == "" || incident.RootGeneration != lost {
		return nil, errJuiceFSNotAFalseAlarm
	}
	current, err := juicefsMountGenerationProbe(c)
	if err != nil || current != lost {
		return nil, errJuiceFSNotAFalseAlarm
	}
	if !juicefsRuntimeHealthyUnfenced(c) {
		return nil, errors.New("JuiceFS false-alarm retire host is not healthy")
	}

	quota, err := juicefsFalseAlarmQuotaChildren(p.IncidentID, lost)
	if err != nil {
		return nil, err
	}
	git, err := juicefsFalseAlarmGitChildren(p.IncidentID, lost)
	if err != nil {
		return nil, err
	}
	if err := juicefsFalseAlarmNoTransportChildren(); err != nil {
		return nil, err
	}

	now := time.Now().UTC()
	for _, id := range quota {
		unlock := juicefsQuotaRecoveryLeafLock(id)
		state, err := juicefsReadQuotaRecoveryState(id)
		if err == nil && state.State == "required" && state.QuotaRepairIncidentID == p.IncidentID {
			state.State, state.AckOperationID, state.UpdatedAt = "acknowledged", p.OperationID, now
			err = writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(id), state)
		}
		unlock()
		if err != nil {
			return nil, juicefsPostEffectUncertain("false-alarm quota recovery retire", err)
		}
	}
	for _, id := range git {
		state, err := juicefsReadGitQuotaRecoveryState(id)
		if err == nil && state.State == "required" && state.QuotaRepairIncidentID == p.IncidentID {
			state.State, state.AckOperationID, state.UpdatedAt = "acknowledged", p.OperationID, now
			err = writeJuiceFSJSON(juicefsGitQuotaRecoveryStatePath(id), state)
		}
		if err != nil {
			return nil, juicefsPostEffectUncertain("false-alarm Git quota recovery retire", err)
		}
	}
	incident.State, incident.AckOperationID, incident.UpdatedAt = "acknowledged", p.OperationID, now
	if err := writeJuiceFSJSON(path, incident); err != nil {
		return nil, juicefsPostEffectUncertain("false-alarm incident retire", err)
	}
	log.Printf("[juicefs] retired false-alarm root recovery incident %s (%d quota, %d git fences)", p.IncidentID, len(quota), len(git))
	juicefsMaybeUnfenceAfterQuotaRepair(c)
	return p.result(len(quota), len(git)), nil
}

// juicefsFalseAlarmQuotaChildren returns every unacknowledged volume quota
// fence, refusing unless each one belongs to this incident, is still merely
// `required` (no repair ever started) and pins the unchanged root client.
func juicefsFalseAlarmQuotaChildren(incidentID, generation string) ([]string, error) {
	entries, err := os.ReadDir(juicefsQuotaRecoveryStateRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, errors.New("JuiceFS quota recovery inventory is unreadable")
	}
	var ids []string
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		id := strings.TrimSuffix(entry.Name(), ".json")
		state, err := juicefsReadQuotaRecoveryState(id)
		if err != nil {
			return nil, errors.New("JuiceFS quota recovery inventory is unreadable")
		}
		if state.State == "acknowledged" {
			continue
		}
		if state.QuotaRepairIncidentID != incidentID || state.State != "required" || state.PreviousRootGeneration != generation ||
			(state.RootGeneration != "" && state.RootGeneration != generation) {
			return nil, errJuiceFSNotAFalseAlarm
		}
		ids = append(ids, id)
	}
	return ids, nil
}

func juicefsFalseAlarmGitChildren(incidentID, generation string) ([]string, error) {
	entries, err := os.ReadDir(juicefsGitQuotaRecoveryStateRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, errors.New("JuiceFS Git quota recovery inventory is unreadable")
	}
	var ids []string
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		id := strings.TrimSuffix(entry.Name(), ".json")
		state, err := juicefsReadGitQuotaRecoveryState(id)
		if err != nil {
			return nil, errors.New("JuiceFS Git quota recovery inventory is unreadable")
		}
		if state.State == "acknowledged" {
			continue
		}
		if state.QuotaRepairIncidentID != incidentID || state.State != "required" || state.PreviousRootGeneration != generation ||
			(state.RootGeneration != "" && state.RootGeneration != generation) {
			return nil, errJuiceFSNotAFalseAlarm
		}
		ids = append(ids, id)
	}
	return ids, nil
}

// A torn-down read-only transport is real damage even when the client never
// moved: the guest lost its export. That needs the ordinary recovery replay,
// never a retire.
func juicefsFalseAlarmNoTransportChildren() error {
	entries, err := os.ReadDir(juicefsRootRecoveryStateRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return errors.New("JuiceFS root transport recovery inventory is unreadable")
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		var state juicefsRootRecoveryState
		if err := readJuiceFSJSON(juicefsRootRecoveryStatePath(strings.TrimSuffix(entry.Name(), ".json")), &state); err != nil || state.State != "acknowledged" {
			return errors.New("JuiceFS root transport recovery is outstanding; a torn-down export is not a false alarm")
		}
	}
	return nil
}
