package main

// Explicit, non-mutating cap0 witness for the CP recovery-abort path.
import (
	"errors"
	"os"
	"time"
)

var juicefsRuntimeRecoverProbeStateRoot = "/var/lib/platinum/juicefs/runtime-recover-probes"
var juicefsRuntimeRecoverProbeConfig = juicefsConfigFromEnv
var juicefsRuntimeRecoverProbeClient = juicefsRuntimeClientProbe

type juicefsRuntimeRecoverProbeRequest struct{ OperationID string }
type juicefsRuntimeRecoverProbeReceipt struct {
	Request   juicefsRuntimeRecoverProbeRequest `json:"request"`
	Result    map[string]any                    `json:"result"`
	UpdatedAt time.Time                         `json:"updatedAt"`
}

func (p juicefsRuntimeRecoverProbeRequest) validated() error {
	if validateSharedID("operation_id", p.OperationID) != nil {
		return errors.New("invalid JuiceFS runtime recovery probe identity")
	}
	return nil
}
func juicefsRuntimeRecoverProbePath(id string) string {
	return juicefsStatePath(juicefsRuntimeRecoverProbeStateRoot, id)
}
func juicefsRuntimeRecoverProbeStatus(id string) (map[string]any, error) {
	var r juicefsRuntimeRecoverProbeReceipt
	if err := readJuiceFSJSON(juicefsRuntimeRecoverProbePath(id), &r); err != nil || r.Request.OperationID != id || r.Request.validated() != nil || r.Result == nil {
		return nil, errors.New("runtime recovery probe receipt unavailable")
	}
	return r.Result, nil
}
func juicefsRuntimeRecoverProbe(p juicefsRuntimeRecoverProbeRequest) (map[string]any, error) {
	if err := p.validated(); err != nil {
		return nil, err
	}
	var old juicefsRuntimeRecoverProbeReceipt
	if err := readJuiceFSJSON(juicefsRuntimeRecoverProbePath(p.OperationID), &old); err == nil {
		if old.Request != p || old.Result == nil {
			return nil, errors.New("runtime recovery probe conflicts with durable receipt")
		}
		return old.Result, nil
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	juicefsRootMountState.Lock()
	defer juicefsRootMountState.Unlock()
	var incident juicefsRootRecoveryIncidentState
	if err := readJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(juicefsRootMountState.incidentID), &incident); err != nil || incident.IncidentID == "" || incident.State != "required" || !juicefsRootMountState.fenced || juicefsRootMountState.recovering {
		return nil, errors.New("runtime recovery probe is outside active root incident")
	}
	c, err := juicefsRuntimeRecoverProbeConfig()
	if err != nil {
		return nil, errors.New("runtime recovery probe host unavailable")
	}
	witness, err := juicefsCurrentRootRecoveryWitness(c, incident)
	if err != nil {
		return nil, errors.New("runtime recovery probe current witness is unavailable")
	}
	// `clientGeneration` remains the compatibility spelling for the current
	// runtime. The explicit current fields prevent CP from mistaking a live
	// restarted client for the immutable incident root identity.
	result := map[string]any{"operationId": p.OperationID, "incidentId": incident.IncidentID, "previousRootGeneration": juicefsPublicRootGeneration(incident.PreviousRootGeneration), "rootGeneration": juicefsPublicRootGeneration(incident.RootGeneration), "agentGeneration": incident.AgentGeneration, "currentRootGeneration": juicefsPublicRootGeneration(witness.CurrentRootGeneration), "currentClientGeneration": witness.CurrentClientGeneration, "clientGeneration": witness.CurrentClientGeneration, "filesystemUuid": witness.FilesystemUUID, "runtimeAbi": witness.RuntimeABI}
	if err := writeJuiceFSJSON(juicefsRuntimeRecoverProbePath(p.OperationID), juicefsRuntimeRecoverProbeReceipt{Request: p, Result: result, UpdatedAt: time.Now().UTC()}); err != nil {
		return nil, err
	}
	return result, nil
}
