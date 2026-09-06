package main

// Pre-repair physical absence is intentionally not transport closure.  It
// records the local measurement needed to admit recovery work, but never
// releases an attachment or declares final filesystem closure.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

var juicefsRecoveryAbsenceRoot = "/var/lib/platinum/juicefs/recovery-absence"
var juicefsRecoveryAbsenceMu sync.Mutex
var juicefsRecoveryAbsencePreflightCheck = juicefsRecoveryAbsencePreflight

type juicefsRecoveryAbsenceRequest struct {
	Action                 string `json:"action"`
	OperationID            string `json:"operationId"`
	Attempt                string `json:"attempt"`
	RoundID                string `json:"roundId"`
	FleetDigest            string `json:"fleetDigest"`
	ParticipantDigest      string `json:"participantDigest"`
	ObligationDigest       string `json:"obligationDigest"`
	FrozenAggregateDigest  string `json:"frozenAggregateDigest,omitempty"`
	GlobalIncidentID       string `json:"globalIncidentId"`
	LocalIncidentID        string `json:"localIncidentId"`
	SourceHostID           string `json:"sourceHostId"`
	RecoveryLeaseID        string `json:"recoveryLeaseId"`
	ExecutingHostID        string `json:"executingHostId"`
	PreviousRootGeneration string `json:"previousRootGeneration"`
	RootGeneration         string `json:"rootGeneration"`
	AgentGeneration        string `json:"agentGeneration"`
	NamespaceFingerprint   string `json:"namespaceFingerprint"`
	FilesystemUUID         string `json:"filesystemUuid"`
}
type juicefsRecoveryAbsenceState struct {
	juicefsRecoveryAbsenceRequest
	State                   string         `json:"state"`
	BootID                  string         `json:"bootId"`
	CurrentAgentGeneration  string         `json:"currentAgentGeneration"`
	CurrentRootGeneration   string         `json:"currentRootGeneration"`
	CurrentClientGeneration string         `json:"currentClientGeneration"`
	InventoryDigest         string         `json:"inventoryDigest"`
	InventoryCounts         map[string]int `json:"inventoryCounts"`
	PerHostProofDigest      string         `json:"perHostProofDigest"`
	FrozenAt                time.Time      `json:"frozenAt,omitempty"`
	UpdatedAt               time.Time      `json:"updatedAt"`
}

func (p juicefsRecoveryAbsenceRequest) valid() error {
	if p.Action != "prove" && p.Action != "freeze" {
		return errors.New("invalid recovery absence action")
	}
	for _, v := range []string{p.OperationID, p.Attempt, p.RoundID, p.FleetDigest, p.ParticipantDigest, p.ObligationDigest, p.GlobalIncidentID, p.LocalIncidentID, p.SourceHostID, p.RecoveryLeaseID, p.ExecutingHostID, p.PreviousRootGeneration, p.RootGeneration, p.AgentGeneration, p.NamespaceFingerprint, p.FilesystemUUID} {
		if validateSharedID("recovery absence identity", v) != nil {
			return errors.New("invalid recovery absence identity")
		}
	}
	if p.Action == "freeze" && (!juicefsRecoveryDigestValid(p.FrozenAggregateDigest)) {
		return errors.New("invalid frozen recovery aggregate")
	}
	return nil
}
func juicefsRecoveryAbsencePath(round, attempt string) string {
	return juicefsStatePath(juicefsRecoveryAbsenceRoot, round+"-"+attempt)
}

func juicefsRecoveryAbsenceSameProofIntent(a, b juicefsRecoveryAbsenceRequest) bool {
	a.Action, b.Action = "prove", "prove"
	a.FrozenAggregateDigest, b.FrozenAggregateDigest = "", ""
	return a == b
}
func (p juicefsRecoveryAbsenceRequest) admissionOwner() string {
	return "absence_" + p.RoundID + "_" + p.Attempt
}
func (p juicefsRecoveryAbsenceRequest) admissionToken() string {
	h := sha256.Sum256([]byte(strings.Join([]string{p.OperationID, p.Attempt, p.RoundID, p.FleetDigest, p.ParticipantDigest, p.ObligationDigest, p.GlobalIncidentID, p.LocalIncidentID, p.SourceHostID, p.RecoveryLeaseID, p.ExecutingHostID, p.PreviousRootGeneration, p.RootGeneration, p.AgentGeneration, p.NamespaceFingerprint, p.FilesystemUUID}, "\x00")))
	return hex.EncodeToString(h[:])
}

// Preflight is side-effect free so a stale host/namespace/local incident never
// closes the global admission fence. It is repeated after drain because the
// current root/client authority is volatile.
func juicefsRecoveryAbsencePreflight(p juicefsRecoveryAbsenceRequest) (juicefsConfig, error) {
	c, err := juicefsConfigFromEnv()
	if err != nil || c.FilesystemUUID != p.FilesystemUUID || validateJuiceFSNamespace(c, p.NamespaceFingerprint) != nil {
		return juicefsConfig{}, errors.New("recovery absence namespace unavailable")
	}
	if hostID == "" || hostID != p.ExecutingHostID {
		return juicefsConfig{}, errors.New("recovery absence executing host mismatch")
	}
	var incident juicefsRootRecoveryIncidentState
	if err := readJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(p.LocalIncidentID), &incident); err != nil || incident.IncidentID != p.LocalIncidentID || incident.State != "required" || incident.PreviousRootGeneration != juicefsPublicRootGeneration(p.PreviousRootGeneration) || incident.RootGeneration != juicefsPublicRootGeneration(p.RootGeneration) || incident.AgentGeneration != p.AgentGeneration {
		return juicefsConfig{}, errors.New("recovery absence local incident mismatch")
	}
	return c, nil
}

func juicefsRecoveryAbsenceMeasurementCurrent(p juicefsRecoveryAbsenceRequest, s juicefsRecoveryAbsenceState) error {
	c, err := juicefsRecoveryAbsencePreflight(p)
	if err != nil {
		return err
	}
	owner, err := juicefsClosureAdmissionReadOwner(p.admissionOwner())
	if err != nil || owner.Token != p.admissionToken() {
		return errors.New("recovery absence admission fence is not durably held")
	}
	boot, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil || strings.TrimSpace(string(boot)) != s.BootID || juicefsAgentRecoveryGeneration != s.CurrentAgentGeneration {
		return errors.New("recovery absence boot or agent changed")
	}
	gen, err := juicefsRootMountGeneration(c)
	if err != nil || gen != s.CurrentRootGeneration {
		return errors.New("recovery absence root changed")
	}
	probe, err := juicefsRuntimeClientProbe(c)
	if err != nil || probe.ClientGeneration != s.CurrentClientGeneration || probe.FilesystemUUID != s.FilesystemUUID {
		return errors.New("recovery absence client changed")
	}
	_, digest, err := juicefsRecoveryAbsenceInventory()
	if err != nil || digest != s.InventoryDigest || juicefsClosureInventory(c) != nil {
		return errors.New("recovery absence inventory changed")
	}
	return juicefsRecoveryAbsenceFinalWitnessLocked(c, p, s)
}

// juicefsRecoveryAbsenceFinalWitnessLocked is the last check after an
// expensive journal/physical scan and immediately before a frozen authority
// can be consumed. Callers hold juicefsRootMountState: freeze takes it before
// juicefsRecoveryAbsenceMu, and abort already holds it across its private
// mutation. Taking root after absence would invert abort's root -> absence
// ordering and can deadlock a concurrent abort/freeze.
func juicefsRecoveryAbsenceFinalWitnessLocked(c juicefsConfig, p juicefsRecoveryAbsenceRequest, s juicefsRecoveryAbsenceState) error {
	if !juicefsRootMountState.fenced || juicefsRootMountState.recovering || juicefsRootMountState.incidentID != p.LocalIncidentID || juicefsRootMountState.generation != s.CurrentRootGeneration {
		return errors.New("recovery absence active root fence changed during inventory")
	}
	var incident juicefsRootRecoveryIncidentState
	if err := readJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(p.LocalIncidentID), &incident); err != nil || incident.IncidentID != p.LocalIncidentID || incident.State != "required" || incident.PreviousRootGeneration != juicefsPublicRootGeneration(p.PreviousRootGeneration) || incident.RootGeneration != juicefsPublicRootGeneration(p.RootGeneration) || incident.AgentGeneration != p.AgentGeneration {
		return errors.New("recovery absence incident changed")
	}
	witness, err := juicefsCurrentRootRecoveryWitness(c, incident)
	if err != nil || witness.CurrentRootGeneration != s.CurrentRootGeneration || witness.CurrentClientGeneration != s.CurrentClientGeneration {
		return errors.New("recovery absence witness changed during inventory")
	}
	return nil
}

// Read every known local recovery journal as typed JSON inventory. Presence is
// allowed (old checkpoint/quota work is an obligation), but unreadable and
// unknown entries fail closed. Physical actors are separately scanned below.
func juicefsRecoveryAbsenceInventory() (map[string]int, string, error) {
	roots := map[string]string{
		"attachments":         juicefsAttachmentRoot,
		"checkpoint_barriers": juicefsCheckpointQuiesceStateRoot,
		"runtime_checkpoints": juicefsRuntimeCheckpointStateRoot,
		"runtime_aborts":      juicefsRuntimeRecoverAbortStateRoot,
		"quota_recovery":      juicefsQuotaRecoveryStateRoot,
		"git_recovery":        juicefsGitQuotaRecoveryStateRoot,
		"git_writers":         juicefsGitWriterManifestRoot,
		"root_recovery":       juicefsRootRecoveryStateRoot,
		"operations":          juicefsOperationStateRoot,
		"incidents":           juicefsRootRecoveryIncidentStateRoot,
	}
	counts := map[string]int{}
	lines := []string{}
	for kind, root := range roots {
		es, err := os.ReadDir(root)
		if err != nil {
			return nil, "", errors.New("recovery absence journal unreadable")
		}
		for _, e := range es {
			if kind == "attachments" && e.IsDir() {
				continue // checked against its paired typed receipt below.
			}
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
				return nil, "", errors.New("recovery absence journal malformed")
			}
			b, err := os.ReadFile(filepath.Join(root, e.Name()))
			if err != nil {
				return nil, "", errors.New("recovery absence journal unreadable")
			}
			if err := juicefsRecoveryAbsenceTypedJournal(kind, strings.TrimSuffix(e.Name(), ".json"), b); err != nil {
				return nil, "", errors.New("recovery absence journal malformed")
			}
			counts[kind]++
			h := sha256.Sum256(b)
			lines = append(lines, kind+"/"+e.Name()+"/"+hex.EncodeToString(h[:]))
		}
		if kind == "attachments" {
			// This canonical reader validates filename identity, symlink safety,
			// paired export directories, and the permitted virtiofsd log sibling.
			// Do not reimplement that plumbing policy here.
			if _, err := juicefsPersistedAttachmentStates(); err != nil {
				return nil, "", err
			}
		}
	}
	sort.Strings(lines)
	h := sha256.Sum256([]byte(strings.Join(lines, "\n")))
	return counts, hex.EncodeToString(h[:]), nil
}

// The inventory deliberately records unresolved history, including an old
// checkpoint or quota recovery.  It is not a terminal-journal validator: a
// later CP phase decides which typed obligations are dischargeable.  We do
// however reject an unreadable, anonymous, or malformed entry so absence is
// never inferred from a partial local view.
func juicefsRecoveryAbsenceTypedJournal(kind, name string, b []byte) error {
	switch kind {
	case "attachments":
		var s juicefsAttachmentState
		if err := json.Unmarshal(b, &s); err != nil || s.Meta.AttachmentID != name || s.Meta.VolumeID == "" || s.Meta.OrganizationID == "" {
			return errors.New("invalid attachment journal")
		}
	case "checkpoint_barriers":
		var s juicefsCheckpointQuiesceState
		if err := json.Unmarshal(b, &s); err != nil || s.AttachmentID != name || s.OperationID == "" || s.CheckpointLeaseID == "" {
			return errors.New("invalid checkpoint journal")
		}
	case "runtime_checkpoints":
		var s juicefsRuntimeCheckpointState
		if err := json.Unmarshal(b, &s); err != nil || s.CheckpointLeaseID != name || s.VolumeID == "" || s.ClientGeneration == "" {
			return errors.New("invalid runtime checkpoint journal")
		}
	case "runtime_aborts":
		var s juicefsRuntimeRecoverAbortReceipt
		if err := json.Unmarshal(b, &s); err != nil || s.Request.OperationID != name || (s.State != "started" && s.State != "succeeded") || s.Request.validated() != nil {
			return errors.New("invalid runtime abort journal")
		}
	case "quota_recovery":
		var s juicefsQuotaRecoveryState
		if err := json.Unmarshal(b, &s); err != nil || s.VolumeID != name || s.OrganizationID == "" || !juicefsRecoveryAbsenceKnownState(kind, s.State) {
			return errors.New("invalid quota recovery journal")
		}
	case "git_recovery":
		var s juicefsGitQuotaRecoveryState
		if err := json.Unmarshal(b, &s); err != nil || s.ProjectID != name || s.OrganizationID == "" || !juicefsRecoveryAbsenceKnownState(kind, s.State) {
			return errors.New("invalid Git recovery journal")
		}
	case "git_writers":
		var s juicefsGitWriterManifest
		if err := json.Unmarshal(b, &s); err != nil || s.ProjectID != name || s.OrganizationID == "" || s.RootGeneration == "" {
			return errors.New("invalid Git writer journal")
		}
	case "root_recovery":
		var s juicefsRootRecoveryState
		if err := json.Unmarshal(b, &s); err != nil || s.PreviousRootGeneration == "" || s.RootGeneration == "" || !juicefsRecoveryAbsenceKnownState(kind, s.State) {
			return errors.New("invalid root recovery journal")
		}
	case "incidents":
		var s juicefsRootRecoveryIncidentState
		if err := json.Unmarshal(b, &s); err != nil || s.IncidentID != name || s.PreviousRootGeneration == "" || s.RootGeneration == "" || !juicefsRecoveryAbsenceKnownState(kind, s.State) {
			return errors.New("invalid incident journal")
		}
	case "operations":
		var s juicefsOperationReceipt
		if err := json.Unmarshal(b, &s); err != nil || s.OperationID != name || s.Kind == "" || s.CommandOp == "" || !juicefsRecoveryAbsenceKnownState(kind, s.State) {
			return errors.New("invalid operation journal")
		}
	default:
		return errors.New("unknown recovery journal")
	}
	return nil
}

func juicefsRecoveryAbsenceKnownState(kind, state string) bool {
	switch kind {
	case "quota_recovery", "git_recovery":
		return state == "required" || state == "acknowledged"
	case "root_recovery", "incidents":
		return state == "required" || state == "acknowledged"
	case "operations":
		return state == "started" || state == "succeeded" || state == "manual_required"
	}
	return false
}
func juicefsRecoveryAbsence(p juicefsRecoveryAbsenceRequest) (map[string]any, error) {
	if err := p.valid(); err != nil {
		return nil, err
	}
	// Abort holds root before it pins/uses absence authority. Freeze must take
	// the same root -> absence order before its final post-scan CAS.
	if p.Action == "freeze" {
		juicefsRootMountState.Lock()
		defer juicefsRootMountState.Unlock()
	}
	juicefsRecoveryAbsenceMu.Lock()
	absenceLocked := true
	defer func() {
		if absenceLocked {
			juicefsRecoveryAbsenceMu.Unlock()
		}
	}()
	path := juicefsRecoveryAbsencePath(p.RoundID, p.Attempt)
	var prior juicefsRecoveryAbsenceState
	priorErr := readJuiceFSJSON(path, &prior)
	if p.Action == "freeze" {
		if priorErr != nil || !juicefsRecoveryAbsenceSameProofIntent(prior.juicefsRecoveryAbsenceRequest, p) || prior.FrozenAggregateDigest != "" && prior.FrozenAggregateDigest != p.FrozenAggregateDigest {
			return nil, errors.New("recovery absence freeze does not match durable proof")
		}
		if prior.State == "frozen" {
			return juicefsRecoveryAbsenceReceipt(prior, false), nil
		}
		if prior.State != "proved" {
			return nil, errors.New("recovery absence freeze does not match durable proof")
		}
		unpin, err := juicefsClosureAdmissionPin(p.admissionOwner(), p.admissionToken())
		if err != nil {
			return nil, err
		}
		defer unpin()
		if err := juicefsRecoveryAbsenceMeasurementCurrent(prior.juicefsRecoveryAbsenceRequest, prior); err != nil {
			return nil, err
		}
		prior.FrozenAggregateDigest = p.FrozenAggregateDigest
		prior.State = "frozen"
		prior.FrozenAt = time.Now().UTC()
		prior.UpdatedAt = prior.FrozenAt
		if err := writeJuiceFSJSON(path, prior); err != nil {
			return nil, err
		}
		return juicefsRecoveryAbsenceReceipt(prior, true), nil
	}
	if priorErr == nil {
		if prior.State == "frozen" && juicefsRecoveryAbsenceSameProofIntent(prior.juicefsRecoveryAbsenceRequest, p) {
			return juicefsRecoveryAbsenceReceipt(prior, false), nil
		}
		if prior.State == "proved" && juicefsRecoveryAbsenceSameProofIntent(prior.juicefsRecoveryAbsenceRequest, p) {
			return juicefsRecoveryAbsenceReceipt(prior, false), nil
		}
		if prior.State != "started" || !juicefsRecoveryAbsenceSameProofIntent(prior.juicefsRecoveryAbsenceRequest, p) {
			return nil, errors.New("recovery absence durable intent conflicts")
		}
	} else if !os.IsNotExist(priorErr) {
		return nil, errors.New("recovery absence receipt unreadable")
	}
	c, err := juicefsRecoveryAbsencePreflightCheck(p)
	if err != nil {
		return nil, err
	}
	if priorErr != nil {
		started := juicefsRecoveryAbsenceState{juicefsRecoveryAbsenceRequest: p, State: "started", UpdatedAt: time.Now().UTC()}
		if err := writeJuiceFSJSON(path, started); err != nil {
			return nil, err
		}
	}
	// Do not hold absenceMu while the owner close drains existing admissions.
	// An already admitted path may need the root fence before it can leave;
	// freeze intentionally takes root -> absence, so retaining absence here
	// would turn that ordinary drain into a root/absence cycle.
	juicefsRecoveryAbsenceMu.Unlock()
	absenceLocked = false
	if err := juicefsCloseClosureAdmissionOwner(p.admissionOwner(), p.admissionToken()); err != nil {
		return nil, err
	}
	juicefsRecoveryAbsenceMu.Lock()
	absenceLocked = true
	if err := readJuiceFSJSON(path, &prior); err != nil || !juicefsRecoveryAbsenceSameProofIntent(prior.juicefsRecoveryAbsenceRequest, p) {
		return nil, errors.New("recovery absence durable intent changed while closing admission")
	}
	if prior.State == "frozen" || prior.State == "proved" {
		return juicefsRecoveryAbsenceReceipt(prior, false), nil
	}
	if prior.State != "started" {
		return nil, errors.New("recovery absence durable intent changed while closing admission")
	}
	c, err = juicefsRecoveryAbsencePreflightCheck(p)
	if err != nil {
		return nil, err
	}
	counts, inv, err := juicefsRecoveryAbsenceInventory()
	if err != nil {
		return nil, err
	}
	if err := juicefsClosureInventory(c); err != nil {
		return nil, err
	}
	boot, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return nil, errors.New("recovery absence boot unavailable")
	}
	probe, err := juicefsRuntimeClientProbe(c)
	if err != nil {
		return nil, errors.New("recovery absence current client unavailable")
	}
	gen, err := juicefsRootMountGeneration(c)
	if err != nil {
		return nil, err
	}
	h := sha256.Sum256([]byte(strings.Join([]string{p.RoundID, p.FleetDigest, p.ParticipantDigest, p.ObligationDigest, p.OperationID, p.Attempt, strings.TrimSpace(string(boot)), juicefsAgentRecoveryGeneration, gen, probe.ClientGeneration, inv}, "\x00")))
	s := juicefsRecoveryAbsenceState{juicefsRecoveryAbsenceRequest: p, State: "proved", BootID: strings.TrimSpace(string(boot)), CurrentAgentGeneration: juicefsAgentRecoveryGeneration, CurrentRootGeneration: gen, CurrentClientGeneration: probe.ClientGeneration, InventoryDigest: inv, InventoryCounts: counts, PerHostProofDigest: hex.EncodeToString(h[:]), UpdatedAt: time.Now().UTC()}
	if err := writeJuiceFSJSON(path, s); err != nil {
		return nil, err
	}
	return juicefsRecoveryAbsenceReceipt(s, true), nil
}

// Status never measures the machine and never reopens an authority.  A host
// that rebooted after freezing returns the historical receipt only; a new
// prove/freeze tuple is required before pre-repair work can use it.
func juicefsRecoveryAbsenceStatus(operationID, roundID, attempt string) (map[string]any, error) {
	if validateSharedID("operation_id", operationID) != nil || validateSharedID("round_id", roundID) != nil || validateSharedID("attempt", attempt) != nil {
		return nil, errors.New("invalid recovery absence status identity")
	}
	juicefsRecoveryAbsenceMu.Lock()
	defer juicefsRecoveryAbsenceMu.Unlock()
	var s juicefsRecoveryAbsenceState
	if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(roundID, attempt), &s); err != nil || s.OperationID != operationID || s.Attempt != attempt || (s.State != "started" && s.State != "proved" && s.State != "frozen") || s.juicefsRecoveryAbsenceRequest.valid() != nil {
		return nil, errors.New("recovery absence receipt is unavailable")
	}
	r := juicefsRecoveryAbsenceReceipt(s, false)
	r["liveAuthority"] = false
	if s.State == "started" {
		r["needsReproof"] = true
	}
	return r, nil
}
func juicefsRecoveryAbsenceReceipt(s juicefsRecoveryAbsenceState, active bool) map[string]any {
	return map[string]any{"kind": "juicefs_recovery_absence", "state": s.State, "operationId": s.OperationID, "attempt": s.Attempt, "roundId": s.RoundID, "fleetDigest": s.FleetDigest, "participantDigest": s.ParticipantDigest, "obligationDigest": s.ObligationDigest, "globalIncidentId": s.GlobalIncidentID, "localIncidentId": s.LocalIncidentID, "sourceHostId": s.SourceHostID, "recoveryLeaseId": s.RecoveryLeaseID, "executingHostId": s.ExecutingHostID, "previousRootGeneration": s.PreviousRootGeneration, "rootGeneration": s.RootGeneration, "agentGeneration": s.AgentGeneration, "namespaceFingerprint": s.NamespaceFingerprint, "filesystemUuid": s.FilesystemUUID, "bootId": s.BootID, "currentAgentGeneration": s.CurrentAgentGeneration, "currentRootGeneration": s.CurrentRootGeneration, "currentClientGeneration": s.CurrentClientGeneration, "inventoryDigest": s.InventoryDigest, "inventoryCounts": s.InventoryCounts, "perHostProofDigest": s.PerHostProofDigest, "frozenAggregateDigest": s.FrozenAggregateDigest, "activeFence": active}
}
