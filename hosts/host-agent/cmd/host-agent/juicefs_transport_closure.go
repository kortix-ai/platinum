package main

// Development-only supplementary proof for old root incidents whose original
// transport inventory was incomplete.  This journal is deliberately separate:
// historical evidence is immutable and an absent JSON file is never absence
// proof.  The admission fence is small and global so callers never take it
// while holding an attachment/root lock.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type juicefsTransportClosureRequest struct {
	Action                      string `json:"action"`
	ClosureID                   string `json:"closureId"`
	FleetDigest                 string `json:"fleetDigest"`
	NamespaceFingerprint        string `json:"namespaceFingerprint"`
	FilesystemUUID              string `json:"filesystemUuid"`
	IncidentID                  string `json:"originalIncidentId"`
	SourceHostID                string `json:"sourceHostId"`
	RecoveryLeaseID             string `json:"recoveryLeaseId"`
	PreviousRootGeneration      string `json:"previousRootGeneration"`
	RootGeneration              string `json:"rootGeneration"`
	AgentGeneration             string `json:"agentGeneration"`
	ExecutingHostID             string `json:"executingHostId"`
	BootID                      string `json:"bootId"`
	CurrentRootHostID           string `json:"currentRootHostId"`
	LocalMountGeneration        string `json:"localMountGeneration,omitempty"`
	ProofDigest                 string `json:"closureProofDigest"`
	PerHostProofDigest          string `json:"perHostProofDigest,omitempty"`
	DurableGlobalAdmissionFence bool   `json:"durableGlobalAdmissionFence"`
	FullPhysicalEmptyInventory  bool   `json:"fullPhysicalEmptyInventory"`
	OperationID                 string `json:"operationId"`
}
type juicefsTransportClosureState struct {
	juicefsTransportClosureRequest
	State                    string                                   `json:"state"`
	ProofGeneration          int64                                    `json:"proofGeneration"`
	ProofHistory             []juicefsTransportClosureProofGeneration `json:"proofHistory,omitempty"`
	AgentID                  string                                   `json:"agentId"`
	FrozenAggregateDigest    string                                   `json:"frozenAggregateDigest,omitempty"`
	SupersededAggregates     []string                                 `json:"supersededAggregates,omitempty"`
	SupersedeOperationID     string                                   `json:"supersedeOperationId,omitempty"`
	SupersedeAggregateDigest string                                   `json:"supersedeAggregateDigest,omitempty"`
	// StartedAttempts counts entries into this exact started intent, including
	// the ones a crash never finished. AbandonedReason records why the intent
	// stopped being retried; both are absent from every pre-existing journal.
	StartedAttempts int       `json:"startedAttempts,omitempty"`
	AbandonedReason string    `json:"abandonedReason,omitempty"`
	UpdatedAt       time.Time `json:"updatedAt"`
}

// Every reproof replaces the live witness but retains its prior measurement.
// The immutable closure authority does not change across generations.
type juicefsTransportClosureProofGeneration struct {
	BootID, AgentID, ExecutingHostID, CurrentRootHostID, LocalMountGeneration, PerHostProofDigest string
	Generation                                                                                    int64     `json:"generation"`
	ProvedAt                                                                                      time.Time `json:"provedAt"`
}

func (s juicefsTransportClosureState) proofGeneration() juicefsTransportClosureProofGeneration {
	agent := s.AgentID
	if agent == "" {
		agent = juicefsAgentRecoveryGeneration
	} // legacy journal
	return juicefsTransportClosureProofGeneration{Generation: s.ProofGeneration, BootID: s.BootID, AgentID: agent, ExecutingHostID: s.ExecutingHostID, CurrentRootHostID: s.CurrentRootHostID, LocalMountGeneration: s.LocalMountGeneration, PerHostProofDigest: s.PerHostProofDigest, ProvedAt: s.UpdatedAt}
}

// identity is the CP-authorized immutable source/aggregate tuple.  Runtime
// observations (PID, boot, mount generation) are deliberately not part of it.
type juicefsTransportClosureIdentity struct {
	ClosureID, FleetDigest, NamespaceFingerprint, FilesystemUUID string
	IncidentID, SourceHostID, RecoveryLeaseID                    string
	PreviousRootGeneration, RootGeneration, AgentGeneration      string
}

func (p juicefsTransportClosureRequest) identity() juicefsTransportClosureIdentity {
	return juicefsTransportClosureIdentity{p.ClosureID, p.FleetDigest, p.NamespaceFingerprint, p.FilesystemUUID, p.IncidentID, p.SourceHostID, p.RecoveryLeaseID, p.PreviousRootGeneration, p.RootGeneration, p.AgentGeneration}
}
func (i juicefsTransportClosureIdentity) matches(p juicefsTransportClosureRequest) bool {
	return i == p.identity()
}
func (p juicefsTransportClosureRequest) admissionOwner() string { return "closure_" + p.ClosureID }
func (p juicefsTransportClosureRequest) admissionToken() string {
	h := sha256.Sum256([]byte(strings.Join([]string{p.ClosureID, p.FleetDigest, p.NamespaceFingerprint, p.FilesystemUUID, p.IncidentID, p.SourceHostID, p.RecoveryLeaseID, p.PreviousRootGeneration, p.RootGeneration, p.AgentGeneration}, "\x00")))
	return hex.EncodeToString(h[:])
}

// This exact result is shared by prove, replay, and release.  It gives CP a
// stable receipt contract without treating heartbeat state as journal proof.
type juicefsTransportClosureReceipt struct {
	Kind                         string `json:"kind"`
	ClosureID                    string `json:"closureId"`
	FleetDigest                  string `json:"fleetDigest"`
	State                        string `json:"state"`
	SourceIncidentID             string `json:"sourceIncidentId"`
	SourceHostID                 string `json:"sourceHostId"`
	SourceRecoveryLeaseID        string `json:"sourceRecoveryLeaseId"`
	SourcePreviousRootGeneration string `json:"sourcePreviousRootGeneration"`
	SourceRootGeneration         string `json:"sourceRootGeneration"`
	SourceAgentGeneration        string `json:"sourceAgentGeneration"`
	FilesystemUUID               string `json:"filesystemUuid"`
	NamespaceFingerprint         string `json:"namespaceFingerprint"`
	AggregateProofDigest         string `json:"closureProofDigest"`
	PerHostProofDigest           string `json:"perHostProofDigest"`
	BootID                       string `json:"bootId"`
	AgentID                      string `json:"agentId"`
	ExecutingHostID              string `json:"executingHostId"`
	CurrentRootHostID            string `json:"currentRootHostId"`
	LocalMountGeneration         string `json:"localMountGeneration"`
	DurableGlobalAdmissionFence  bool   `json:"durableGlobalAdmissionFence"`
	FullPhysicalEmptyInventory   bool   `json:"fullPhysicalEmptyInventory"`
	ActiveFence                  bool   `json:"activeFence"`
}

func (s juicefsTransportClosureState) receipt(active bool) juicefsTransportClosureReceipt {
	agent := s.AgentID
	if agent == "" {
		agent = juicefsAgentRecoveryGeneration
	}
	return juicefsTransportClosureReceipt{"transport_closure", s.ClosureID, s.FleetDigest, s.State, s.IncidentID, s.SourceHostID, s.RecoveryLeaseID, s.PreviousRootGeneration, s.RootGeneration, s.AgentGeneration, s.FilesystemUUID, s.NamespaceFingerprint, s.ProofDigest, s.PerHostProofDigest, s.BootID, agent, s.ExecutingHostID, s.CurrentRootHostID, s.LocalMountGeneration, s.DurableGlobalAdmissionFence, s.FullPhysicalEmptyInventory, active}
}
func (s juicefsTransportClosureState) receiptForAggregate(active bool, aggregate string) juicefsTransportClosureReceipt {
	r := s.receipt(active)
	r.AggregateProofDigest = aggregate
	return r
}
func juicefsClosureReceiptMap(r juicefsTransportClosureReceipt) map[string]any {
	b, _ := json.Marshal(r)
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	// Command and result use the original wire names; source* names are kept
	// for heartbeat clarity. Keeping both prevents a status replay from
	// accidentally comparing a partial tuple.
	m["originalIncidentId"], m["previousRootGeneration"], m["rootGeneration"], m["agentGeneration"] = r.SourceIncidentID, r.SourcePreviousRootGeneration, r.SourceRootGeneration, r.SourceAgentGeneration
	m["recoveryLeaseId"] = r.SourceRecoveryLeaseID
	m["proofDigest"] = r.PerHostProofDigest
	return m
}

var juicefsTransportClosureMu sync.RWMutex
var juicefsTransportClosureActive *juicefsTransportClosureState
var juicefsClosureInventory = juicefsCompletePhysicalEmptyInventory
var juicefsTransportClosureConfig = juicefsConfigFromEnv
var juicefsTransportClosureBootstrapIdentity = readJuiceFSBootstrapIdentity
var juicefsTransportClosureRootGeneration = juicefsRootMountGeneration
var juicefsClosureLocalJournalCheck = juicefsClosureLocalJournals
var juicefsTransportClosureBootID = func() (string, error) {
	b, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	return strings.TrimSpace(string(b)), err
}

func juicefsTransportClosureHeartbeatID(value string) bool {
	if len(value) == 0 || len(value) > 200 {
		return false
	}
	for _, r := range value {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-') {
			return false
		}
	}
	return true
}

func juicefsTransportClosureHeartbeatGeneration(value string) bool {
	if len(value) == 0 || len(value) > 19 || (len(value) > 1 && value[0] == '0') {
		return false
	}
	for _, r := range value {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// juicefsTransportClosureHeartbeatStateValid checks the complete active slice
// that reaches CP's strict heartbeat parser. A malformed in-memory journal is
// never a reason to reject an ordinary heartbeat; it simply withholds v1.
func juicefsTransportClosureHeartbeatStateValid(s *juicefsTransportClosureState) bool {
	if s == nil {
		return true
	}
	return (s.State == "active" || s.State == "proved" || s.State == "released") &&
		juicefsTransportClosureHeartbeatID(s.ClosureID) && juicefsRuntimeHex64(s.FleetDigest) &&
		juicefsTransportClosureHeartbeatGeneration(s.PreviousRootGeneration) &&
		juicefsTransportClosureHeartbeatGeneration(s.RootGeneration) &&
		juicefsTransportClosureHeartbeatGeneration(s.AgentGeneration)
}

// juicefsTransportClosureCapabilityForBeat reports protocol support only after
// the host can freshly bind it to the real Development carrier, boot, and
// mounted JuiceFS client. It only observes an existing closure marker for the
// heartbeat; capability is not readiness and never creates or arms a fence.
func juicefsTransportClosureCapabilityForBeat() (int, map[string]any) {
	if os.Getenv("PT_JUICEFS_VOLUMES_ENABLED") != "1" || os.Getenv("PT_JUICEFS_ENVIRONMENT") != "development" || hostID == "" {
		return 0, nil
	}
	c, err := juicefsTransportClosureConfig()
	if err != nil || !juicefsRuntimeUUID(c.FilesystemUUID) {
		return 0, nil
	}
	identity, err := juicefsTransportClosureBootstrapIdentity()
	if err != nil || identity.Name != c.FilesystemName || identity.UUID != c.FilesystemUUID {
		return 0, nil
	}
	fingerprint, err := juicefsBootstrapFingerprint(c)
	if err != nil || identity.ConfigFingerprint != fingerprint {
		return 0, nil
	}
	boot, err := juicefsTransportClosureBootID()
	if err != nil || !juicefsTransportClosureHeartbeatID(boot) || !juicefsTransportClosureHeartbeatID(hostID) || !juicefsTransportClosureHeartbeatID(juicefsAgentRecoveryGeneration) {
		return 0, nil
	}
	generation, err := juicefsTransportClosureRootGeneration(c)
	if err != nil || generation == "" {
		return 0, nil
	}
	// ENOENT is the normal inactive state. Any other inability to inspect the
	// root-owned fence makes the local witness untrustworthy, not eligible.
	_, err = os.Lstat(filepath.Join(juicefsClosureAdmissionRoot, "closed"))
	if err != nil && !os.IsNotExist(err) {
		return 0, nil
	}
	juicefsTransportClosureMu.RLock()
	active := juicefsTransportClosureActive
	if !juicefsTransportClosureHeartbeatStateValid(active) {
		juicefsTransportClosureMu.RUnlock()
		return 0, nil
	}
	beat := juicefsTransportClosureBeat(boot, juicefsAgentRecoveryGeneration, hostID, c.FilesystemUUID, generation, active, err == nil)
	juicefsTransportClosureMu.RUnlock()
	return 1, beat
}

// Caller holds juicefsTransportClosureMu for writing.  A completed release
// may clear only the in-memory witness for its exact durable closure; a newer
// closure must never lose its pointer because an old cleanup finally finished.
func juicefsClearMatchingTransportClosureActive(s juicefsTransportClosureState) {
	if juicefsTransportClosureActive != nil && juicefsTransportClosureActive.ClosureID == s.ClosureID && juicefsTransportClosureActive.identity().matches(s.juicefsTransportClosureRequest) {
		juicefsTransportClosureActive = nil
	}
}

// juicefsClosureProveTerminalError marks a post-fence prove failure that no
// exact retry of the same immutable tuple can ever clear. The distinction is
// load-bearing: the durable admission fence is retained for a failure a retry
// can still consume, and only a terminal one may hand the drain back.
type juicefsClosureProveTerminalError struct{ err error }

func (e juicefsClosureProveTerminalError) Error() string { return e.err.Error() }
func (e juicefsClosureProveTerminalError) Unwrap() error { return e.err }
func juicefsClosureProveTerminal(err error) error        { return juicefsClosureProveTerminalError{err} }
func juicefsClosureProveIsTerminal(err error) bool {
	var terminal juicefsClosureProveTerminalError
	return errors.As(err, &terminal)
}

// A started intent that is entered this many times without ever reaching
// "proved" is abandoned rather than retried. Every entry before that keeps the
// fence, so CP's exact status retry still finds the drain held; the bound only
// exists so an attempt that cannot converge stops fencing the whole host.
const juicefsClosureProveAbandonAfterAttempts = 8

// This is deliberately non-mutating. It runs before the durable admission
// fence so a forged namespace or stale source incident cannot strand normal
// work behind a closure that has no receipt capable of releasing it.
//
// It also runs again after the fence is armed, so its failures are classified:
// an inability to read local authority is transient and keeps the fence for an
// exact retry, while a mismatch against the immutable request tuple is terminal
// — that tuple never changes, so every future retry rejects identically.
func juicefsTransportClosurePreflight(p juicefsTransportClosureRequest) (juicefsConfig, juicefsBootstrapIdentity, error) {
	c, err := juicefsTransportClosureConfig()
	if err != nil {
		return juicefsConfig{}, juicefsBootstrapIdentity{}, errors.New("JuiceFS closure canonical configuration unavailable")
	}
	if c.FilesystemUUID != p.FilesystemUUID || validateJuiceFSNamespace(c, p.NamespaceFingerprint) != nil {
		return juicefsConfig{}, juicefsBootstrapIdentity{}, juicefsClosureProveTerminal(errors.New("JuiceFS closure source namespace does not match host"))
	}
	identity, err := juicefsTransportClosureBootstrapIdentity()
	if err != nil || identity.UUID != c.FilesystemUUID {
		return juicefsConfig{}, juicefsBootstrapIdentity{}, errors.New("JuiceFS closure bootstrap identity is unavailable")
	}
	if hostID == "" {
		return juicefsConfig{}, juicefsBootstrapIdentity{}, errors.New("JuiceFS closure executing host identity does not match")
	}
	if hostID == p.SourceHostID {
		// The incident file stores the RAW root generation — generation, mount
		// device and fstype, NUL-separated — while the payload carries the
		// public generation the control plane holds. Reduce both sides before
		// comparing: reducing only the payload compares a raw composite to a
		// bare number, which never matches, so the source host could never
		// prove a closure. juicefs_root_recovery_witness.go reads this same
		// file and already reduces the local value.
		var incident juicefsRootRecoveryIncidentState
		if err := readJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(p.IncidentID), &incident); err != nil {
			// Being unable to read the incident is an inability to check, never
			// evidence: a transient read error must not abandon a live closure.
			if !os.IsNotExist(err) {
				return juicefsConfig{}, juicefsBootstrapIdentity{}, errors.New("JuiceFS closure original incident is unreadable")
			}
			return juicefsConfig{}, juicefsBootstrapIdentity{}, juicefsClosureProveTerminal(errors.New("JuiceFS closure original incident is not the exact unresolved incident"))
		}
		if incident.IncidentID != p.IncidentID || incident.State != "required" || juicefsPublicRootGeneration(incident.PreviousRootGeneration) != juicefsPublicRootGeneration(p.PreviousRootGeneration) || juicefsPublicRootGeneration(incident.RootGeneration) != juicefsPublicRootGeneration(p.RootGeneration) || incident.AgentGeneration != p.AgentGeneration {
			return juicefsConfig{}, juicefsBootstrapIdentity{}, juicefsClosureProveTerminal(errors.New("JuiceFS closure original incident is not the exact unresolved incident"))
		}
	}
	return c, identity, nil
}

// juicefsAbandonStartedClosureProve hands back the durable global fence that a
// started prove intent armed and will never consume.
//
// The fence is deliberately sticky so a post-fence crash or error keeps a
// drain that CP's exact status retry can still finish. Stickiness is only
// correct while an attempt is live, and nothing else in the agent ever removes
// the marker: an intent that is terminal or out of attempts must retire its own
// fence, or the host refuses to start any sandbox for the life of the machine.
//
// The abandoned tombstone is written before the owner is released, mirroring
// the release path, so a crash in between leaves an attributable fence that the
// next prove for this closure retires. A journal that has advanced past this
// exact started attempt — proved, frozen, or superseded — is never rewritten
// and never releases. Caller holds juicefsTransportClosureMu.
func juicefsAbandonStartedClosureProve(path string, started juicefsTransportClosureState, cause error) error {
	var current juicefsTransportClosureState
	if err := readJuiceFSJSON(path, &current); err != nil || current.State != "started" ||
		!current.identity().matches(started.juicefsTransportClosureRequest) || current.OperationID != started.OperationID ||
		current.ProofDigest != "" || current.FrozenAggregateDigest != "" {
		return cause
	}
	current.State, current.AbandonedReason, current.UpdatedAt = "abandoned", cause.Error(), time.Now().UTC()
	if err := writeJuiceFSJSON(path, current); err != nil {
		return cause
	}
	// Releasing removes only this closure's own owner; a marker another owner
	// (an absence round, a second closure) still holds stays closed.
	if err := juicefsReleaseClosureAdmissionOwner(current.admissionOwner(), current.admissionToken()); err != nil {
		return cause
	}
	juicefsClearMatchingTransportClosureActive(current)
	return cause
}

// juicefsFailedClosureProve decides whether a post-fence prove failure keeps
// the durable global fence its intent armed. Retryable failures keep it: that
// is the documented contract of the started intent and the drain must not
// reopen while CP is still working this attempt.
func juicefsFailedClosureProve(path string, started juicefsTransportClosureState, abandonable bool, cause error) error {
	if !abandonable || !juicefsClosureProveIsTerminal(cause) {
		return cause
	}
	return juicefsAbandonStartedClosureProve(path, started, cause)
}

func (p juicefsTransportClosureRequest) valid() error {
	if p.Action != "prove" && p.Action != "freeze" && p.Action != "supersede" && p.Action != "release" {
		return errors.New("invalid JuiceFS transport closure action")
	}
	// Boot/current-root/proof are host observations, never caller authority.
	for _, v := range []string{p.ClosureID, p.FleetDigest, p.NamespaceFingerprint, p.FilesystemUUID, p.IncidentID, p.SourceHostID, p.RecoveryLeaseID, p.PreviousRootGeneration, p.RootGeneration, p.AgentGeneration, p.OperationID} {
		if err := validateSharedID("closure identity", v); err != nil {
			return errors.New("invalid JuiceFS transport closure identity")
		}
	}
	return nil
}
func juicefsTransportClosure(p juicefsTransportClosureRequest) (map[string]any, error) {
	if err := p.valid(); err != nil {
		return nil, err
	}
	juicefsTransportClosureMu.Lock()
	defer juicefsTransportClosureMu.Unlock()
	path := juicefsStatePath(juicefsTransportClosureStateRoot, p.ClosureID)
	if p.Action == "supersede" {
		var s juicefsTransportClosureState
		if err := readJuiceFSJSON(path, &s); err != nil || s.State != "proved" || !s.identity().matches(p) {
			return nil, errors.New("JuiceFS transport closure supersede does not match frozen aggregate")
		}
		// A lost reply is replayable only for this exact durable supersede
		// operation.  It returns the retired aggregate the CP authenticated;
		// returning the subsequently-cleared live digest would let a status
		// lookup masquerade as a fresh proof.
		if s.SupersedeOperationID == p.OperationID && s.SupersedeAggregateDigest == p.ProofDigest {
			return juicefsClosureReceiptMap(s.receiptForAggregate(true, s.SupersedeAggregateDigest)), nil
		}
		if s.FrozenAggregateDigest == "" || p.ProofDigest != s.FrozenAggregateDigest {
			return nil, errors.New("JuiceFS transport closure supersede does not match frozen aggregate")
		}
		if len(s.SupersededAggregates) >= 8 {
			return nil, errors.New("JuiceFS transport closure supersede history is full")
		}
		s.SupersededAggregates = append(s.SupersededAggregates, s.FrozenAggregateDigest)
		s.FrozenAggregateDigest, s.ProofDigest, s.SupersedeOperationID, s.SupersedeAggregateDigest, s.UpdatedAt = "", "", p.OperationID, p.ProofDigest, time.Now().UTC()
		if err := writeJuiceFSJSON(path, s); err != nil {
			return nil, err
		}
		juicefsTransportClosureActive = nil // force a fresh measured generation
		return juicefsClosureReceiptMap(s.receiptForAggregate(true, p.ProofDigest)), nil
	}
	if p.Action == "freeze" {
		var s juicefsTransportClosureState
		if err := readJuiceFSJSON(path, &s); err != nil || s.State != "proved" || !s.identity().matches(p) || p.ProofDigest == "" {
			return nil, errors.New("JuiceFS transport closure freeze does not match durable proof")
		}
		// A delayed freeze from a retired attempt must not become the current
		// source-ACK aggregate after a fresh reproof.
		for _, retired := range s.SupersededAggregates {
			if p.ProofDigest == retired {
				return nil, errors.New("JuiceFS transport closure freeze names retired aggregate")
			}
		}
		if s.FrozenAggregateDigest != "" {
			if s.FrozenAggregateDigest != p.ProofDigest {
				return nil, errors.New("JuiceFS transport closure aggregate is already frozen")
			}
			return juicefsClosureReceiptMap(s.receipt(true)), nil
		}
		if juicefsTransportClosureActive == nil || juicefsTransportClosureActive.ClosureID != p.ClosureID {
			return nil, errors.New("JuiceFS transport closure needs reproof before freeze")
		}
		// Bind this current measured witness to the CP aggregate before source ACK.
		s.FrozenAggregateDigest, s.ProofDigest, s.OperationID, s.UpdatedAt = p.ProofDigest, p.ProofDigest, p.OperationID, time.Now().UTC()
		if err := writeJuiceFSJSON(path, s); err != nil {
			return nil, err
		}
		juicefsTransportClosureActive = &s
		return juicefsClosureReceiptMap(s.receipt(true)), nil
	}
	if p.Action == "release" {
		var s juicefsTransportClosureState
		if err := readJuiceFSJSON(path, &s); err != nil || !s.identity().matches(p) {
			return nil, errors.New("JuiceFS transport closure release does not match durable proof")
		}
		// A release is authorized only by the exact aggregate that was frozen
		// before the source ACK. A pre-ACK supersede clears this field while
		// retaining the fence, so a delayed old release cannot reopen admission.
		if s.FrozenAggregateDigest == "" || p.ProofDigest != s.FrozenAggregateDigest {
			return nil, errors.New("JuiceFS transport closure release does not match frozen aggregate")
		}
		for _, retired := range s.SupersededAggregates {
			if p.ProofDigest == retired {
				return nil, errors.New("JuiceFS transport closure release names retired aggregate")
			}
		}
		if s.State == "released" {
			// A crash or fsync failure after the durable release tombstone but
			// before owner cleanup is retried only by this exact release tuple.
			if err := juicefsReleaseClosureAdmissionOwner(s.admissionOwner(), s.admissionToken()); err != nil {
				return nil, err
			}
			juicefsClearMatchingTransportClosureActive(s)
			s.DurableGlobalAdmissionFence = false
			return juicefsClosureReceiptMap(s.receipt(false)), nil
		}
		if s.State != "proved" {
			return nil, errors.New("JuiceFS transport closure release is not durable")
		}
		// The authenticated command itself is the CP aggregate ACK. Write and
		// fsync its tombstone before removing the admission marker.
		s.ProofDigest, s.State, s.OperationID, s.UpdatedAt = p.ProofDigest, "released", p.OperationID, time.Now().UTC()
		if err := writeJuiceFSJSON(path, s); err != nil {
			return nil, err
		}
		if err := juicefsReleaseClosureAdmissionOwner(s.admissionOwner(), s.admissionToken()); err != nil {
			return nil, err
		}
		juicefsClearMatchingTransportClosureActive(s)
		s.DurableGlobalAdmissionFence = false
		return juicefsClosureReceiptMap(s.receipt(false)), nil
	}
	var prior *juicefsTransportClosureState
	var durable juicefsTransportClosureState
	reopened := false
	if err := readJuiceFSJSON(path, &durable); err == nil {
		if durable.State == "released" {
			return nil, errors.New("JuiceFS transport closure was released and cannot be reproved")
		}
		if durable.State == "abandoned" {
			if !durable.identity().matches(p) {
				return nil, errors.New("JuiceFS transport closure journal conflicts with proof")
			}
			// The abandoned tombstone precedes owner cleanup, so a crash in
			// between leaves exactly this closure's owner to retire. Finish that
			// here rather than inheriting a global fence no attempt owns.
			if owner, ownerErr := juicefsClosureAdmissionReadOwner(durable.admissionOwner()); ownerErr == nil && owner.Token == durable.admissionToken() {
				if err := juicefsReleaseClosureAdmissionOwner(durable.admissionOwner(), durable.admissionToken()); err != nil {
					return nil, err
				}
				juicefsClearMatchingTransportClosureActive(durable)
			}
			if durable.OperationID == p.OperationID {
				// Replaying the abandoned attempt is not a retry: the intent it
				// names was given up on and its drain was returned to the host.
				// A fresh CP attempt carries a new operation ID and may re-arm.
				return nil, errors.New("JuiceFS transport closure attempt was abandoned")
			}
			reopened, durable = true, juicefsTransportClosureState{}
		}
		if reopened {
			// A distinct CP attempt for the same closure starts a fresh intent.
		} else if durable.State == "started" && durable.identity().matches(p) && durable.OperationID == p.OperationID {
			// Exact post-intent retry: the admission fence may already be held,
			// but the incomplete measurement must never be mistaken for a proof.
		} else if durable.State == "proved" && durable.identity().matches(p) {
			prior = &durable
			if juicefsTransportClosureActive != nil && juicefsTransportClosureActive.ClosureID == p.ClosureID {
				return juicefsClosureReceiptMap(durable.receipt(true)), nil
			}
			// A process restart intentionally loses the in-memory pointer. Keep
			// the durable fence closed and remeasure a fresh witness below rather
			// than orphaning this incident's unique closure journal.
		} else {
			return nil, errors.New("JuiceFS transport closure journal conflicts with proof")
		}
	} else if !os.IsNotExist(err) {
		return nil, errors.New("JuiceFS transport closure journal is unreadable")
	}
	if juicefsTransportClosureActive != nil {
		return nil, errors.New("another JuiceFS transport closure is active")
	}
	c, identity, err := juicefsTransportClosurePreflight(p)
	if err != nil {
		return nil, err
	}
	// A remeasure of an already-proved closure is never abandoned: CP may hold
	// its aggregate, so that drain stays owed until an explicit release.
	abandonable := prior == nil
	if abandonable && durable.State == "started" && durable.StartedAttempts >= juicefsClosureProveAbandonAfterAttempts {
		return nil, juicefsAbandonStartedClosureProve(path, durable, errors.New("JuiceFS transport closure attempt exhausted its prove budget"))
	}
	// Write the exact retry identity before closing admission. A post-fence
	// crash/error therefore has a durable status/retry target and never leaves
	// an anonymous global fence behind. The attempt count rides that same
	// write, so an intent entered but never proved is bounded even when every
	// entry dies before it can record anything else.
	started := durable
	if started.State != "started" {
		started = juicefsTransportClosureState{juicefsTransportClosureRequest: p, State: "started"}
	}
	started.StartedAttempts++
	started.UpdatedAt = time.Now().UTC()
	if err := writeJuiceFSJSON(path, started); err != nil {
		return nil, err
	}
	if err := juicefsCloseClosureAdmissionOwner(p.admissionOwner(), p.admissionToken()); err != nil {
		return nil, err
	}
	// Volatile authority is rechecked after the drain. Anything that changed
	// now remains fenced under the started identity for exact retry/status,
	// unless it is terminal for this immutable tuple — see
	// juicefsAbandonStartedClosureProve.
	c, identity, err = juicefsTransportClosurePreflight(p)
	if err != nil {
		return nil, juicefsFailedClosureProve(path, started, abandonable, err)
	}
	if hostID == p.SourceHostID {
		// Historical executor retirement is part of this source-only proof. It
		// runs after admission drained and the tuple was re-read, but before the
		// local-journal and physical-empty witnesses are committed.
		if err := juicefsRetireClosureHistoricalExecutors(c, p); err != nil {
			return nil, juicefsFailedClosureProve(path, started, abandonable, err)
		}
		if err := juicefsClosureLocalJournalCheck(p); err != nil {
			return nil, juicefsFailedClosureProve(path, started, abandonable, err)
		}
	}
	if err := juicefsClosureInventory(c); err != nil {
		return nil, juicefsFailedClosureProve(path, started, abandonable, err)
	}
	boot, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil || strings.TrimSpace(string(boot)) == "" {
		return nil, juicefsFailedClosureProve(path, started, abandonable, errors.New("JuiceFS closure boot identity unavailable"))
	}
	gen, err := juicefsTransportClosureRootGeneration(c)
	if err != nil {
		return nil, juicefsFailedClosureProve(path, started, abandonable, err)
	}
	// Re-read immediately before committing so proof cannot be based on a
	// stale mount generation or a transport admitted during an earlier scan.
	if err := juicefsClosureInventory(c); err != nil {
		return nil, juicefsFailedClosureProve(path, started, abandonable, err)
	}
	if now, err := juicefsTransportClosureRootGeneration(c); err != nil || now != gen {
		return nil, juicefsFailedClosureProve(path, started, abandonable, errors.New("JuiceFS closure root mount changed during proof"))
	}
	// The CP's attempt-qualified operation ID is part of a measurement.  A
	// superseded attempt that happens to observe the same boot and mount still
	// needs a distinct aggregate; otherwise a retired aggregate could be frozen
	// again after reproof.
	h := sha256.Sum256([]byte(strings.Join([]string{p.IncidentID, p.SourceHostID, p.RecoveryLeaseID, p.PreviousRootGeneration, p.RootGeneration, p.AgentGeneration, p.OperationID, hostID, strings.TrimSpace(string(boot)), c.FilesystemUUID, identity.ConfigFingerprint, gen}, "\x00")))
	p.ExecutingHostID, p.CurrentRootHostID, p.BootID, p.PerHostProofDigest = hostID, hostID, strings.TrimSpace(string(boot)), hex.EncodeToString(h[:])
	p.LocalMountGeneration = strings.Split(gen, "\x00")[0]
	p.DurableGlobalAdmissionFence, p.FullPhysicalEmptyInventory = true, true
	generation := int64(1)
	history := []juicefsTransportClosureProofGeneration(nil)
	if prior != nil {
		generation, history = prior.ProofGeneration+1, append(history, prior.ProofHistory...)
		if prior.ProofGeneration == 0 {
			generation = 2
		}
		// Do not compact this journal: a later aggregate/source-ACK may name
		// any durable generation, and losing that witness would turn an exact
		// release obligation into an unverifiable tombstone.
		if len(history) >= 32 {
			return nil, errors.New("JuiceFS transport closure proof history is full")
		}
		history = append(history, prior.proofGeneration())
	}
	s := juicefsTransportClosureState{juicefsTransportClosureRequest: p, State: "proved", ProofGeneration: generation, ProofHistory: history, AgentID: juicefsAgentRecoveryGeneration, UpdatedAt: time.Now().UTC()}
	if prior != nil {
		s.SupersededAggregates = append(s.SupersededAggregates, prior.SupersededAggregates...)
		s.SupersedeOperationID, s.SupersedeAggregateDigest = prior.SupersedeOperationID, prior.SupersedeAggregateDigest
	}
	if err := writeJuiceFSJSON(path, s); err != nil {
		return nil, err
	}
	juicefsTransportClosureActive = &s
	return juicefsClosureReceiptMap(s.receipt(true)), nil
}

// Status reconciles an exact durable closure receipt. Only a pre-aggregate
// started prove may re-enter its stored handler to remeasure; every other
// status remains non-mutating and no status opens an admission fence.
func juicefsTransportClosureStatus(p juicefsOperationStatusRequest) (map[string]any, error) {
	if p.CommandOp != "volume.juicefs_transport_closure" || (p.Action != "prove" && p.Action != "freeze" && p.Action != "supersede" && p.Action != "release") ||
		validateSharedID("closure_id", p.ClosureID) != nil || validateSharedID("operation_id", p.OriginalOperationID) != nil {
		return nil, errors.New("invalid JuiceFS transport closure status identity")
	}
	juicefsTransportClosureMu.RLock()
	var s juicefsTransportClosureState
	if err := readJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, p.ClosureID), &s); err != nil {
		juicefsTransportClosureMu.RUnlock()
		return nil, errors.New("JuiceFS transport closure receipt is unavailable")
	}
	want := juicefsTransportClosureRequest{ClosureID: p.ClosureID, FleetDigest: p.FleetDigest, NamespaceFingerprint: p.NamespaceFingerprint, FilesystemUUID: p.FilesystemUUID, IncidentID: p.IncidentID, SourceHostID: p.SourceHostID, RecoveryLeaseID: p.RecoveryLeaseID, PreviousRootGeneration: p.PreviousRootGeneration, RootGeneration: p.RootGeneration, AgentGeneration: p.AgentGeneration}
	expectedOperationID := s.OperationID
	if p.Action == "supersede" {
		expectedOperationID = s.SupersedeOperationID
	}
	if p.Action == "prove" && s.State == "started" && s.identity().matches(want) && expectedOperationID == p.OriginalOperationID {
		if p.ClosureProofDigest != "" || s.FrozenAggregateDigest != "" || s.ProofDigest != "" {
			juicefsTransportClosureMu.RUnlock()
			return nil, errors.New("JuiceFS transport closure started status is not pre-aggregate")
		}
		request := s.juicefsTransportClosureRequest
		if request.Action != "prove" || request.OperationID != p.OriginalOperationID {
			juicefsTransportClosureMu.RUnlock()
			return nil, errors.New("JuiceFS transport closure started receipt cannot be retried")
		}
		juicefsTransportClosureMu.RUnlock()
		// A durable started intent is not proof. Re-enter the existing exact
		// handler with the stored operation/identity so it remeasures normally;
		// failures leave that intent and its admission owner for CP's exact
		// status retry rather than manufacturing a partial receipt.
		if _, err := juicefsTransportClosure(request); err != nil {
			return nil, err
		}
		return juicefsTransportClosureStatus(p)
	}
	if !s.identity().matches(want) || expectedOperationID != p.OriginalOperationID || ((p.Action == "prove" || p.Action == "freeze" || p.Action == "supersede") && s.State != "proved") || (p.Action == "release" && s.State != "released") {
		juicefsTransportClosureMu.RUnlock()
		return nil, errors.New("JuiceFS transport closure status does not match durable receipt")
	}
	expectedAggregate := s.ProofDigest
	if p.Action == "supersede" {
		expectedAggregate = s.SupersedeAggregateDigest
	}
	if p.ClosureProofDigest != "" && expectedAggregate != p.ClosureProofDigest {
		juicefsTransportClosureMu.RUnlock()
		return nil, errors.New("JuiceFS transport closure aggregate proof differs")
	}
	if p.Action == "release" {
		if p.ClosureProofDigest == "" || s.FrozenAggregateDigest == "" || s.ProofDigest != s.FrozenAggregateDigest || p.ClosureProofDigest != s.FrozenAggregateDigest {
			juicefsTransportClosureMu.RUnlock()
			return nil, errors.New("JuiceFS transport closure release lacks its exact frozen aggregate")
		}
		for _, retired := range s.SupersededAggregates {
			if p.ClosureProofDigest == retired {
				juicefsTransportClosureMu.RUnlock()
				return nil, errors.New("JuiceFS transport closure release names retired aggregate")
			}
		}
	}
	// Once CP has supplied the aggregate digest, the source ACK obligation is
	// immutable. A later status/release can reconcile that exact receipt but
	// must never silently replace one member of its frozen aggregate.
	needsReproof := p.Action == "prove" && p.ClosureProofDigest == "" && (juicefsTransportClosureActive == nil || juicefsTransportClosureActive.ClosureID != p.ClosureID)
	juicefsTransportClosureMu.RUnlock()
	if needsReproof {
		// Status reconciliation after a restart is the only safe replay: it
		// carries the exact immutable tuple and original operation ID. The
		// existing durable admission marker stays closed throughout remeasure.
		request := s.juicefsTransportClosureRequest
		request.Action, request.OperationID = "prove", p.OriginalOperationID
		if _, err := juicefsTransportClosure(request); err != nil {
			return nil, err
		}
		if err := readJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, p.ClosureID), &s); err != nil {
			return nil, errors.New("JuiceFS transport closure reproof receipt is unavailable")
		}
	}
	if p.Action == "release" {
		// The durable tombstone intentionally precedes owner cleanup.  A status
		// retry is the only way to finish an interrupted cleanup, and it must not
		// claim released until the exact owner/token barriers have completed.
		if err := juicefsReleaseClosureAdmissionOwner(s.admissionOwner(), s.admissionToken()); err != nil {
			return nil, err
		}
		juicefsTransportClosureMu.Lock()
		juicefsClearMatchingTransportClosureActive(s)
		juicefsTransportClosureMu.Unlock()
		s.DurableGlobalAdmissionFence = false
	}
	receipt := s.receipt(s.State == "proved")
	if p.Action == "supersede" {
		receipt = s.receiptForAggregate(true, s.SupersedeAggregateDigest)
	}
	return map[string]any{"kind": "juicefs_transport_closure", "commandOp": "volume.juicefs_transport_closure", "operationId": p.OriginalOperationID, "state": "succeeded", "result": juicefsClosureReceiptMap(receipt)}, nil
}

// juicefsTransportClosureBeat is the production heartbeat serializer. Keeping
// observations as arguments makes its exact JSON contract executable without
// a mounted filesystem or a live closure fence.
func juicefsTransportClosureBeat(boot, agent, currentRootHostID, filesystemUUID, generation string, active *juicefsTransportClosureState, measured bool) map[string]any {
	m := map[string]any{
		"bootId": boot, "agentId": agent, "currentRootHostId": currentRootHostID,
		"filesystemUuid": filesystemUUID, "localMountGeneration": strings.Split(generation, "\x00")[0], "activeFence": false,
	}
	if active == nil {
		return m
	}
	s := active
	m["closureId"], m["fleetDigest"], m["state"], m["activeFence"] = s.ClosureID, s.FleetDigest, s.State, measured
	m["sourcePreviousRootGeneration"], m["sourceRootGeneration"], m["sourceAgentGeneration"] = s.PreviousRootGeneration, s.RootGeneration, s.AgentGeneration
	return m
}

func juicefsTransportClosureForBeat() map[string]any {
	juicefsTransportClosureMu.RLock()
	defer juicefsTransportClosureMu.RUnlock()
	// Do not replay proof-journal observations here: a restart, remount, or
	// lost admission marker must make the heartbeat unusable to CP immediately.
	boot, bootErr := os.ReadFile("/proc/sys/kernel/random/boot_id")
	c, cfgErr := juicefsConfigFromEnv()
	gen := ""
	if cfgErr == nil {
		gen, cfgErr = juicefsRootMountGeneration(c)
	}
	_, fenceErr := os.Lstat(filepath.Join(juicefsClosureAdmissionRoot, "closed"))
	measured := bootErr == nil && cfgErr == nil && fenceErr == nil && strings.TrimSpace(string(boot)) != ""
	return juicefsTransportClosureBeat(strings.TrimSpace(string(boot)), juicefsAgentRecoveryGeneration, hostID, c.FilesystemUUID, gen, juicefsTransportClosureActive, measured)
}
