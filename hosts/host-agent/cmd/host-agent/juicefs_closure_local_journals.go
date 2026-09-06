package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// These are evidence readers, not cleanup hooks. A terminal record remains
// valuable after closure and is admitted only after its former transport has
// been independently proved absent.
var juicefsClosureSandboxAbsent = juicefsDetachSandboxAbsent
var juicefsClosureAttachmentDevicePresent = juicefsCHDevicePresent

func juicefsClosureTerminalAttachment(state juicefsAttachmentState, fileID string) error {
	m := state.Meta
	if state.RecoveryState != "detached" || state.Generation == 0 || m.AttachmentID != fileID ||
		validateJuiceFSIDs(map[string]string{"attachment_id": m.AttachmentID, "volume_id": m.VolumeID, "organization_id": m.OrganizationID, "sandbox_id": m.SandboxID, "operation_id": m.OperationID}) != nil ||
		validateSharedMountPath(m.MountPath) != nil || validateSharedSubpath(m.Subpath) != nil ||
		(m.Mode != "ro" && m.Mode != "rw") || m.AttachEpoch < 1 {
		return errors.New("JuiceFS closure attachment journal is not an exact terminal identity")
	}
	if _, err := juicefsCanonicalDecimal([]byte(m.VolumeGeneration)); err != nil || !juicefsRuntimeHex64(m.NamespaceFingerprint) {
		return errors.New("JuiceFS closure attachment journal has invalid terminal generation")
	}
	if _, active := juicefsVolumes.Load(m.AttachmentID); active {
		return errors.New("JuiceFS closure terminal attachment remains active in memory")
	}
	if err := juicefsProveAttachmentScopeAbsent(m.AttachmentID); err != nil {
		return errors.New("JuiceFS closure terminal attachment scope absence is not proven")
	}
	export := filepath.Join(juicefsAttachmentRoot, m.AttachmentID, "export")
	if _, _, mounted, err := juicefsAttachmentExportMountState(export); err != nil || mounted {
		return errors.New("JuiceFS closure terminal attachment export absence is not proven")
	}
	vmsMu.Lock()
	vm := vms[m.SandboxID]
	api := ""
	if vm != nil {
		api = vm.apiSock
	}
	vmsMu.Unlock()
	if api == "" {
		if !juicefsClosureSandboxAbsent(m.SandboxID) {
			return errors.New("JuiceFS closure terminal attachment guest absence is not proven")
		}
		return nil
	}
	present, err := juicefsClosureAttachmentDevicePresent(api, m.AttachmentID)
	if err != nil || present {
		return errors.New("JuiceFS closure terminal attachment device absence is not proven")
	}
	return nil
}

func juicefsClosureAttachmentJournals() error {
	entries, err := os.ReadDir(juicefsAttachmentRoot)
	if err != nil {
		return errors.New("JuiceFS closure local journal is unreadable")
	}
	states := map[string]juicefsAttachmentState{}
	for _, e := range entries {
		if e.IsDir() {
			continue // paired plumbing is checked after its state record.
		}
		if !strings.HasSuffix(e.Name(), ".json") {
			return errors.New("JuiceFS closure local journal is malformed")
		}
		id := strings.TrimSuffix(e.Name(), ".json")
		if id == "" {
			return errors.New("JuiceFS closure local journal is malformed")
		}
		var state juicefsAttachmentState
		if err := readJuiceFSJSON(filepath.Join(juicefsAttachmentRoot, e.Name()), &state); err != nil {
			return errors.New("JuiceFS closure local journal is unreadable")
		}
		if err := juicefsClosureTerminalAttachment(state, id); err != nil {
			return err
		}
		states[id] = state
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		if _, ok := states[e.Name()]; !ok {
			return errors.New("JuiceFS closure local attachment plumbing is unpaired")
		}
		children, err := os.ReadDir(filepath.Join(juicefsAttachmentRoot, e.Name()))
		if err != nil || len(children) != 1 || children[0].Name() != "export" || !children[0].IsDir() {
			return errors.New("JuiceFS closure local attachment plumbing is malformed")
		}
	}
	return nil
}

// Historical terminal receipts are evidence of completed work, not live
// ownership. Everything else in the local journals is an unresolved actor
// until a normal recovery path has acknowledged it.
func juicefsClosureLocalJournals(p juicefsTransportClosureRequest) error {
	check := func(root string, allow func(map[string]any) bool) error {
		entries, err := os.ReadDir(root)
		if err != nil {
			return errors.New("JuiceFS closure local journal is unreadable")
		}
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
				return errors.New("JuiceFS closure local journal is malformed")
			}
			b, err := os.ReadFile(filepath.Join(root, e.Name()))
			if err != nil {
				return errors.New("JuiceFS closure local journal is unreadable")
			}
			var raw map[string]any
			if json.Unmarshal(b, &raw) != nil || !allow(raw) {
				return errors.New("JuiceFS closure has active or malformed local recovery evidence")
			}
		}
		return nil
	}
	if err := juicefsClosureAttachmentJournals(); err != nil {
		return err
	}
	if err := check(juicefsCheckpointQuiesceStateRoot, func(map[string]any) bool { return false }); err != nil {
		return err
	}
	terminal := func(raw map[string]any) bool {
		s, _ := raw["state"].(string)
		return s == "acknowledged" || s == "succeeded" || s == "complete" || s == "released"
	}
	for _, root := range []string{juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot, juicefsOperationStateRoot} {
		if err := check(root, terminal); err != nil {
			return err
		}
	}
	return check(juicefsRootRecoveryIncidentStateRoot, func(raw map[string]any) bool {
		id, _ := raw["incidentId"].(string)
		state, _ := raw["state"].(string)
		if id == p.IncidentID {
			return state == "required" && raw["previousRootGeneration"] == juicefsPublicRootGeneration(p.PreviousRootGeneration) && raw["rootGeneration"] == juicefsPublicRootGeneration(p.RootGeneration) && raw["agentGeneration"] == p.AgentGeneration
		}
		return state == "acknowledged"
	})
}
