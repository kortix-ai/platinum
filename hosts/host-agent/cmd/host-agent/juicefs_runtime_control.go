package main

// The maintained JuiceFS client exposes its checkpoint barrier only through
// a private host-root Unix socket. The guest-visible .control inode is never
// a checkpoint authority, and syncfs is not a fallback for this protocol.

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	juicefsRuntimeControlABI         = "platinum-juicefs-control-v1"
	juicefsRuntimeSourceCommit       = "0b90c7db5a929ae6adc5faad948d108efd2c99f9"
	juicefsRuntimeControlSocket      = "/run/platinum/juicefs/control.sock"
	juicefsRuntimeCheckpointProtocol = "client_seal_v2"
)

type juicefsRuntimeControlRequest struct {
	ProtocolVersion          int    `json:"protocolVersion"`
	Action                   string `json:"action"`
	Nonce                    string `json:"nonce"`
	TimeoutMS                int    `json:"timeoutMs"`
	ClientGeneration         string `json:"clientGeneration,omitempty"`
	FilesystemUUID           string `json:"filesystemUuid,omitempty"`
	CheckpointLeaseID        string `json:"checkpointLeaseId,omitempty"`
	SourcePath               string `json:"sourcePath,omitempty"`
	DestinationPath          string `json:"destinationPath,omitempty"`
	SnapshotID               string `json:"snapshotId,omitempty"`
	OperationID              string `json:"operationId,omitempty"`
	NamespaceFingerprint     string `json:"namespaceFingerprint,omitempty"`
	SourceGeneration         int64  `json:"sourceGeneration,omitempty"`
	QuotaBytes               int64  `json:"quotaBytes,omitempty"`
	InodeQuota               int64  `json:"inodeQuota,omitempty"`
	PreviousClientGeneration string `json:"previousClientGeneration,omitempty"`
	RecoveryOperationID      string `json:"recoveryOperationId,omitempty"`
	RecoveryIncidentID       string `json:"recoveryIncidentId,omitempty"`
	RecoveryLeaseID          string `json:"recoveryLeaseId,omitempty"`
	RecoveryProofDigest      string `json:"recoveryProofDigest,omitempty"`
}

type juicefsRuntimeControlResponse struct {
	ProtocolVersion   int                          `json:"protocolVersion"`
	RuntimeABI        string                       `json:"runtimeAbi"`
	RuntimeVersion    string                       `json:"runtimeVersion"`
	SourceCommit      string                       `json:"sourceCommit"`
	ClientGeneration  string                       `json:"clientGeneration"`
	ClientPID         int                          `json:"clientPid"`
	FilesystemUUID    string                       `json:"filesystemUuid"`
	CheckpointLeaseID string                       `json:"checkpointLeaseId"`
	Nonce             string                       `json:"nonce"`
	State             string                       `json:"state"`
	Sealed            bool                         `json:"sealed"`
	Drained           bool                         `json:"drained"`
	RecoveryRequired  bool                         `json:"recoveryRequired"`
	Aborted           bool                         `json:"aborted"`
	RecoveryAbort     *juicefsRuntimeRecoveryAbort `json:"recoveryAbort,omitempty"`
	Errno             int                          `json:"errno"`
	Clone             json.RawMessage              `json:"clone,omitempty"`
	Publish           json.RawMessage              `json:"publish,omitempty"`
}

// This is an attestation returned by the private runtime, not an authority
// supplied by CP.  It deliberately has no transport or mount coordinates.
type juicefsRuntimeRecoveryAbort struct {
	PreviousClientGeneration string `json:"previousClientGeneration"`
	ClientGeneration         string `json:"clientGeneration"`
	CheckpointLeaseID        string `json:"checkpointLeaseId"`
	FilesystemUUID           string `json:"filesystemUuid"`
	RecoveryOperationID      string `json:"recoveryOperationId"`
	RecoveryIncidentID       string `json:"recoveryIncidentId"`
	RecoveryLeaseID          string `json:"recoveryLeaseId"`
	RecoveryProofDigest      string `json:"recoveryProofDigest"`
}

// The runtime, rather than the host agent, is the authority that may create
// clone parents while a client is sealed.  Keep this deliberately small: it
// is completion evidence, not a pathname-capability for callers.
type juicefsRuntimeCloneSummary struct {
	Bytes       int64 `json:"bytes"`
	Directories int64 `json:"directories"`
	Files       int64 `json:"files"`
}

type juicefsRuntimeCloneResult struct {
	Completed          bool                       `json:"completed"`
	SourcePath         string                     `json:"sourcePath"`
	DestinationPath    string                     `json:"destinationPath"`
	SourceInode        uint64                     `json:"sourceInode"`
	DestinationInode   uint64                     `json:"destinationInode"`
	SourceSummary      juicefsRuntimeCloneSummary `json:"sourceSummary"`
	DestinationSummary juicefsRuntimeCloneSummary `json:"destinationSummary"`
}

type juicefsRuntimePublishResult struct {
	Completed        bool                       `json:"completed"`
	SnapshotID       string                     `json:"snapshotId"`
	OperationID      string                     `json:"operationId"`
	SourceGeneration int64                      `json:"sourceGeneration"`
	LogicalBytes     int64                      `json:"logicalBytes"`
	Inodes           int64                      `json:"inodes"`
	FinalInode       uint64                     `json:"finalInode"`
	FinalSummary     juicefsRuntimeCloneSummary `json:"finalSummary"`
	QuotaBytes       int64                      `json:"quotaBytes"`
	InodeQuota       int64                      `json:"inodeQuota"`
}

// Only these account-safe, generation-bound fields may cross the CP boundary.
// Raw mountinfo, PIDs, cgroup paths, and the private socket remain host-local.
type juicefsCheckpointDrainProof struct {
	ProtocolVersion   int    `json:"protocolVersion"`
	RuntimeABI        string `json:"runtimeAbi"`
	ClientGeneration  string `json:"clientGeneration"`
	RootGeneration    string `json:"rootGeneration"`
	CheckpointLeaseID string `json:"checkpointLeaseId"`
	Nonce             string `json:"nonce"`
	Sealed            bool   `json:"sealed"`
	Drained           bool   `json:"drained"`
}

func juicefsRuntimeNonce() (string, error) {
	var nonce [32]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(nonce[:]), nil
}

func juicefsRuntimeUUID(value string) bool {
	if len(value) != 36 || value[8] != '-' || value[13] != '-' || value[18] != '-' || value[23] != '-' {
		return false
	}
	for i, c := range value {
		if i == 8 || i == 13 || i == 18 || i == 23 {
			continue
		}
		if c < '0' || c > '9' {
			if c < 'a' || c > 'f' {
				return false
			}
		}
	}
	return true
}

func juicefsRuntimeHex64(value string) bool {
	if len(value) != 64 {
		return false
	}
	for _, c := range value {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

func juicefsValidateRuntimeResponse(c juicefsConfig, request juicefsRuntimeControlRequest, response juicefsRuntimeControlResponse) error {
	if err := juicefsValidateRuntimeResponseEnvelope(c, request, response); err != nil {
		return err
	}
	if request.Action != "probe" && request.Action != "recover_abort" && response.RecoveryRequired {
		return errors.New("JuiceFS runtime control requires recovery before checkpoint reuse")
	}
	if request.Action == "recover_abort" {
		a := response.RecoveryAbort
		if response.State != "aborted" || !response.Aborted || response.Sealed || response.Drained || response.RecoveryRequired || a == nil ||
			a.PreviousClientGeneration != request.PreviousClientGeneration || a.ClientGeneration != request.ClientGeneration ||
			a.CheckpointLeaseID != request.CheckpointLeaseID || a.FilesystemUUID != c.FilesystemUUID ||
			a.RecoveryOperationID != request.RecoveryOperationID || a.RecoveryIncidentID != request.RecoveryIncidentID ||
			a.RecoveryLeaseID != request.RecoveryLeaseID || a.RecoveryProofDigest != request.RecoveryProofDigest {
			return errors.New("JuiceFS runtime recovery abort acknowledgement is invalid")
		}
	}
	if request.Action == "seal" && (response.State != "sealed" || !response.Sealed || !response.Drained) {
		return errors.New("JuiceFS runtime did not acknowledge a sealed drain")
	}
	if request.Action == "release" && (response.State != "released" || response.Sealed || response.Drained) {
		return errors.New("JuiceFS runtime did not acknowledge release")
	}
	if request.Action == "clone" {
		var clone juicefsRuntimeCloneResult
		if len(response.Clone) == 0 || json.Unmarshal(response.Clone, &clone) != nil || juicefsRuntimeCloneMatches(request.SourcePath, request.DestinationPath, clone) != nil {
			return errors.New("JuiceFS runtime clone acknowledgement is invalid")
		}
	}
	if request.Action == "publish" {
		var publish juicefsRuntimePublishResult
		if len(response.Publish) == 0 || json.Unmarshal(response.Publish, &publish) != nil || !publish.Completed ||
			publish.SnapshotID != request.SnapshotID || publish.OperationID != request.OperationID || publish.SourceGeneration != request.SourceGeneration ||
			publish.QuotaBytes != request.QuotaBytes || publish.InodeQuota != request.InodeQuota || publish.FinalInode == 0 || publish.LogicalBytes < 0 || publish.Inodes < 0 ||
			publish.FinalSummary.Bytes < 0 || publish.FinalSummary.Directories < 1 || publish.FinalSummary.Files < 0 {
			return errors.New("JuiceFS runtime publish acknowledgement is invalid")
		}
	}
	return nil
}

// The shared envelope does not make recovery-required status generally valid:
// ordinary control retains the gate above. It exists only for the explicit
// same-lease retry reader below.
func juicefsValidateRuntimeResponseEnvelope(c juicefsConfig, request juicefsRuntimeControlRequest, response juicefsRuntimeControlResponse) error {
	if response.ProtocolVersion != 1 || response.RuntimeABI != juicefsRuntimeControlABI || response.SourceCommit != juicefsRuntimeSourceCommit || response.RuntimeVersion == "" ||
		response.Errno != 0 || !juicefsRuntimeUUID(response.ClientGeneration) || response.ClientPID <= 0 || response.FilesystemUUID != c.FilesystemUUID ||
		!juicefsRuntimeHex64(request.Nonce) || response.Nonce != request.Nonce {
		return errors.New("JuiceFS runtime control acknowledgement is invalid")
	}
	if request.Action != "probe" && (response.ClientGeneration != request.ClientGeneration || response.CheckpointLeaseID != request.CheckpointLeaseID) {
		return errors.New("JuiceFS runtime control acknowledgement conflicts with client or lease")
	}
	switch response.State {
	case "open", "sealing", "sealed", "cloning", "released", "aborted":
	default:
		return errors.New("JuiceFS runtime control state is unsupported")
	}
	return nil
}

func juicefsValidateRuntimeRecoveryStatusResponse(c juicefsConfig, request juicefsRuntimeControlRequest, response juicefsRuntimeControlResponse) error {
	if request.Action != "status" || juicefsValidateRuntimeResponseEnvelope(c, request, response) != nil ||
		response.State != "sealing" || !response.Sealed || response.Drained || !response.RecoveryRequired || response.Aborted || response.RecoveryAbort != nil {
		return errors.New("JuiceFS runtime recovery status acknowledgement is invalid")
	}
	return nil
}

// juicefsRuntimeCloneMatches is shared by the acknowledgement path and the
// read-only recovery inventory.  Keeping this producer invariant in one place
// prevents a syntactically valid historical journal from becoming evidence for
// a clone that the runtime itself would never have acknowledged.
func juicefsRuntimeCloneMatches(source, destination string, clone juicefsRuntimeCloneResult) error {
	if !clone.Completed || clone.SourcePath != source || clone.DestinationPath != destination ||
		clone.SourceInode == 0 || clone.DestinationInode == 0 ||
		clone.SourceSummary.Bytes < 0 || clone.SourceSummary.Directories < 1 || clone.SourceSummary.Files < 0 ||
		clone.DestinationSummary.Bytes < 0 || clone.DestinationSummary.Directories < 1 || clone.DestinationSummary.Files < 0 ||
		clone.SourceSummary != clone.DestinationSummary {
		return errors.New("JuiceFS runtime clone receipt is invalid")
	}
	return nil
}

func juicefsRuntimeSocketSafe(socket string) error {
	for _, path := range []string{filepath.Dir(socket), socket} {
		info, err := os.Lstat(path)
		if err != nil || info.Mode()&os.ModeSymlink != 0 {
			return errors.New("JuiceFS runtime control socket is unavailable")
		}
		st, ok := info.Sys().(*syscall.Stat_t)
		if !ok || st.Uid != 0 || info.Mode().Perm()&0077 != 0 {
			return errors.New("JuiceFS runtime control socket is not private to host root")
		}
		if path == socket && info.Mode()&os.ModeSocket == 0 {
			return errors.New("JuiceFS runtime control endpoint is not a socket")
		}
		if path != socket && !info.IsDir() {
			return errors.New("JuiceFS runtime control directory is invalid")
		}
	}
	return nil
}

func juicefsCallRuntimeControl(c juicefsConfig, request juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
	return juicefsCallRuntimeControlWithValidator(c, request, juicefsValidateRuntimeResponse)
}

// This private transport is for the explicit retry status read only. It shares
// framing, timeout and decoded-envelope checks with normal control while not
// weakening the ordinary status recovery gate.
func juicefsCallRuntimeRecoveryStatus(c juicefsConfig, request juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
	if request.Action != "status" {
		return juicefsRuntimeControlResponse{}, errors.New("JuiceFS recovery status transport accepts status only")
	}
	return juicefsCallRuntimeControlWithValidator(c, request, juicefsValidateRuntimeRecoveryStatusResponse)
}

func juicefsCallRuntimeControlWithValidator(c juicefsConfig, request juicefsRuntimeControlRequest, validate func(juicefsConfig, juicefsRuntimeControlRequest, juicefsRuntimeControlResponse) error) (juicefsRuntimeControlResponse, error) {
	var response juicefsRuntimeControlResponse
	if err := juicefsRuntimeSocketSafe(juicefsRuntimeControlSocket); err != nil {
		return response, err
	}
	data, err := json.Marshal(request)
	if err != nil || len(data) > 4096 || request.TimeoutMS < 100 || request.TimeoutMS > 120000 {
		return response, errors.New("JuiceFS runtime control request is invalid")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(request.TimeoutMS)*time.Millisecond+2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "juicefs", "platinum-control", "--socket", juicefsRuntimeControlSocket)
	cmd.Stdin = bytes.NewReader(append(data, '\n'))
	// CLI diagnostics may contain private coordinates; neither stderr nor raw
	// stdout is ever returned or logged. Bound the successful JSON response.
	cmd.Stderr = io.Discard
	var out juicefsRuntimeBoundedOutput
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil || out.overflow {
		return response, errors.New("JuiceFS runtime control request failed or timed out")
	}
	decoder := json.NewDecoder(bytes.NewReader(out.Bytes()))
	if decoder.Decode(&response) != nil {
		return response, errors.New("JuiceFS runtime control acknowledgement is malformed")
	}
	var extra any
	if decoder.Decode(&extra) != io.EOF {
		return response, errors.New("JuiceFS runtime control acknowledgement has trailing data")
	}
	if err := validate(c, request, response); err != nil {
		return response, err
	}
	return response, nil
}

type juicefsRuntimeBoundedOutput struct {
	bytes.Buffer
	overflow bool
}

func (b *juicefsRuntimeBoundedOutput) Write(p []byte) (int, error) {
	if b.Len()+len(p) > 16384 {
		b.overflow = true
		return len(p), nil
	}
	return b.Buffer.Write(p)
}

func juicefsRuntimeClientProbe(c juicefsConfig) (juicefsRuntimeControlResponse, error) {
	nonce, err := juicefsRuntimeNonce()
	if err != nil {
		return juicefsRuntimeControlResponse{}, err
	}
	r, err := juicefsCallRuntimeControl(c, juicefsRuntimeControlRequest{ProtocolVersion: 1, Action: "probe", Nonce: nonce, TimeoutMS: 1000})
	if err != nil {
		return r, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "systemctl", "show", "--property=MainPID,ControlGroup", "platinum-juicefs-mount.service").Output()
	fields := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		key, value, ok := strings.Cut(line, "=")
		if ok {
			fields[key] = value
		}
	}
	if err != nil {
		return r, errors.New("JuiceFS runtime control service identity is unavailable")
	}
	mainPID, parseErr := strconv.Atoi(strings.TrimSpace(fields["MainPID"]))
	controlGroup := strings.TrimSpace(fields["ControlGroup"])
	if parseErr != nil || mainPID <= 0 || controlGroup == "" || !juicefsRuntimeServiceDescendant(r.ClientPID, mainPID, controlGroup) {
		return r, errors.New("JuiceFS runtime control does not belong to the mounted service")
	}
	return r, nil
}

func juicefsRuntimeServiceDescendant(pid, mainPID int, controlGroup string) bool {
	if pid <= 0 || mainPID <= 0 || !strings.HasPrefix(controlGroup, "/") || strings.Contains(controlGroup, "..") {
		return false
	}
	seen := map[int]bool{}
	for steps := 0; steps < 64 && pid > 0 && !seen[pid]; steps++ {
		seen[pid] = true
		cgroups, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "cgroup"))
		if err != nil || (!strings.Contains(string(cgroups), ":"+controlGroup+"\n") && !strings.HasSuffix(string(cgroups), ":"+controlGroup)) {
			return false
		}
		if pid == mainPID {
			return true
		}
		stat, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
		if err != nil {
			return false
		}
		close := strings.LastIndexByte(string(stat), ')')
		if close < 0 {
			return false
		}
		fields := strings.Fields(string(stat)[close+1:])
		if len(fields) < 2 {
			return false
		}
		next, err := strconv.Atoi(fields[1])
		if err != nil {
			return false
		}
		pid = next
	}
	return false
}

func juicefsRuntimeCheckpointCapability(c juicefsConfig) bool {
	_, err := juicefsRuntimeClientProbe(c)
	return err == nil
}

func juicefsRuntimeDrainProof(r juicefsRuntimeControlResponse, root string) juicefsCheckpointDrainProof {
	sum := sha256.Sum256([]byte(root))
	return juicefsCheckpointDrainProof{ProtocolVersion: 2, RuntimeABI: r.RuntimeABI, ClientGeneration: r.ClientGeneration,
		RootGeneration: hex.EncodeToString(sum[:]), CheckpointLeaseID: r.CheckpointLeaseID, Nonce: r.Nonce, Sealed: r.Sealed, Drained: r.Drained}
}
