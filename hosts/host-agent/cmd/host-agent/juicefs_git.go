package main

// Development-only Git workspaces over JuiceFS.  These intentionally use one
// ordinary repository per workspace rather than `git worktree`: a linked
// worktree writes a .git file containing an absolute host path, which would
// disclose the JuiceFS root to the guest and shares an index across callers.

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const juicefsGitWorkspaceStateRoot = "/var/lib/platinum/juicefs/git-workspaces"
const juicefsGitMergeScratchRoot = "/var/lib/platinum/juicefs/git-merges"

var juicefsGitWriterManifestRoot = "/var/lib/platinum/juicefs/git-root-writers"
var juicefsGitQuotaRecoveryStateRoot = "/var/lib/platinum/juicefs/git-quota-recovery"
var juicefsGitRecoveryManifestComplete atomic.Bool

// juicefsGitCheckpointAfterStage is a deliberately inert test seam.  It lets
// the regression suite mutate a guest file after Git has built the private
// checkpoint index, proving that the commit is made from the checked blobs and
// never by re-reading the guest path during validation or commit.
var juicefsGitCheckpointAfterStage = func() {}

func init() { juicefsGitRecoveryManifestComplete.Store(true) }

// A root FUSE client is shared by hidden canonical Git repositories as well
// as tenant live directories. Persist the project identity before every Git
// mutation so a root-client loss cannot repair only volume quotas while a
// dirty project quota delta remains unaccounted.
type juicefsGitWriterManifest struct {
	ProjectID, OrganizationID, NamespaceFingerprint string
	ProjectQuotaBytes, ProjectInodeQuota            int64
	RootGeneration                                  string
	UpdatedAt                                       time.Time
}

type juicefsGitQuotaRecoveryState struct {
	ProjectID, OrganizationID, NamespaceFingerprint string
	ProjectQuotaBytes, ProjectInodeQuota            int64
	LogicalBytes, LogicalInodes                     int64
	OperationID, AckOperationID                     string
	QuotaRepairLeaseID, QuotaRepairIncidentID       string
	AgentGeneration                                 string
	PreviousRootGeneration, RootGeneration          string
	State                                           string
	UpdatedAt                                       time.Time
}

func juicefsGitWriterManifestPath(projectID string) string {
	return juicefsStatePath(juicefsGitWriterManifestRoot, projectID)
}

func juicefsGitQuotaRecoveryStatePath(projectID string) string {
	return juicefsStatePath(juicefsGitQuotaRecoveryStateRoot, projectID)
}

func juicefsGitRecordRootWriterIntent(p juicefsGitRequest) error {
	if err := validateJuiceFSIDs(map[string]string{"project_id": p.ProjectID, "organization_id": p.OrganizationID}); err != nil || p.NamespaceFingerprint == "" || juicefsGitValidateProjectQuota(p) != nil {
		return errors.New("invalid JuiceFS Git root writer identity")
	}
	generation := ""
	if c, err := juicefsConfigFromEnv(); err == nil {
		generation, _ = juicefsMountGenerationProbe(c)
	}
	return writeJuiceFSJSON(juicefsGitWriterManifestPath(p.ProjectID), juicefsGitWriterManifest{ProjectID: p.ProjectID, OrganizationID: p.OrganizationID, NamespaceFingerprint: p.NamespaceFingerprint, ProjectQuotaBytes: p.ProjectQuotaBytes, ProjectInodeQuota: p.ProjectInodeQuota, RootGeneration: generation, UpdatedAt: time.Now().UTC()})
}

func juicefsGitWriterManifestNeedsRecovery(rootGeneration string) (needs bool, previous string, complete bool) {
	entries, err := os.ReadDir(juicefsGitWriterManifestRoot)
	if err != nil {
		return false, "", os.IsNotExist(err)
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			return true, previous, false
		}
		var manifest juicefsGitWriterManifest
		if err := readJuiceFSJSON(juicefsGitWriterManifestPath(strings.TrimSuffix(entry.Name(), ".json")), &manifest); err != nil || manifest.ProjectID == "" || manifest.RootGeneration == "" {
			return true, previous, false
		}
		if manifest.RootGeneration != rootGeneration {
			if previous == "" {
				previous = manifest.RootGeneration
			}
			needs = true
		}
	}
	return needs, previous, true
}

// juicefsMarkGitProjectQuotaRecoveryRequiredForIncident turns all complete
// durable manifests into exact CP repair work. It returns `complete=false`
// on any unreadable/legacy record so CP can conservatively repair every live
// project instead of assuming the host's project list is exhaustive.
func juicefsMarkGitProjectQuotaRecoveryRequiredForIncident(incidentID, previousRootGeneration, rootGeneration string) (complete bool, err error) {
	entries, err := os.ReadDir(juicefsGitWriterManifestRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return true, nil
		}
		return false, nil
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			return false, nil
		}
		var manifest juicefsGitWriterManifest
		if err := readJuiceFSJSON(juicefsGitWriterManifestPath(strings.TrimSuffix(entry.Name(), ".json")), &manifest); err != nil || manifest.ProjectID == "" || manifest.OrganizationID == "" || manifest.NamespaceFingerprint == "" || juicefsGitValidateProjectQuota(juicefsGitRequest{ProjectQuotaBytes: manifest.ProjectQuotaBytes, ProjectInodeQuota: manifest.ProjectInodeQuota}) != nil {
			return false, nil
		}
		statePath := juicefsGitQuotaRecoveryStatePath(manifest.ProjectID)
		var prior juicefsGitQuotaRecoveryState
		if err := readJuiceFSJSON(statePath, &prior); err == nil {
			if prior.ProjectID != manifest.ProjectID || prior.OrganizationID != manifest.OrganizationID || prior.NamespaceFingerprint != manifest.NamespaceFingerprint || prior.State == "repairing" || prior.State == "manual_required" {
				continue
			}
		} else if !os.IsNotExist(err) {
			return false, nil
		}
		state := juicefsGitQuotaRecoveryState{ProjectID: manifest.ProjectID, OrganizationID: manifest.OrganizationID, NamespaceFingerprint: manifest.NamespaceFingerprint, ProjectQuotaBytes: manifest.ProjectQuotaBytes, ProjectInodeQuota: manifest.ProjectInodeQuota, QuotaRepairIncidentID: incidentID, AgentGeneration: juicefsAgentRecoveryGeneration, PreviousRootGeneration: previousRootGeneration, RootGeneration: rootGeneration, State: "required", UpdatedAt: time.Now().UTC()}
		if err := writeJuiceFSJSON(statePath, state); err != nil {
			return false, err
		}
	}
	return true, nil
}

func juicefsAllGitQuotaRecoveryFencesAcknowledged() bool {
	if !juicefsGitRecoveryManifestComplete.Load() {
		return false
	}
	entries, err := os.ReadDir(juicefsGitQuotaRecoveryStateRoot)
	if err != nil {
		return os.IsNotExist(err)
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		var state juicefsGitQuotaRecoveryState
		if err := readJuiceFSJSON(juicefsGitQuotaRecoveryStatePath(strings.TrimSuffix(entry.Name(), ".json")), &state); err != nil || state.State != "acknowledged" {
			return false
		}
	}
	return true
}

func juicefsSetGitQuotaRecoveryRootGeneration(incidentID, rootGeneration string) error {
	entries, err := os.ReadDir(juicefsGitQuotaRecoveryStateRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		state, err := juicefsReadGitQuotaRecoveryState(strings.TrimSuffix(entry.Name(), ".json"))
		if err != nil {
			return err
		}
		if state.QuotaRepairIncidentID != incidentID || state.State == "acknowledged" {
			continue
		}
		state.RootGeneration, state.UpdatedAt = rootGeneration, time.Now().UTC()
		if err := writeJuiceFSJSON(juicefsGitQuotaRecoveryStatePath(state.ProjectID), state); err != nil {
			return err
		}
	}
	return nil
}

func juicefsGitQuotaRecoveryForBeat() ([]map[string]any, bool) {
	entries, err := os.ReadDir(juicefsGitQuotaRecoveryStateRoot)
	if err != nil {
		return []map[string]any{}, juicefsGitRecoveryManifestComplete.Load() && os.IsNotExist(err)
	}
	states := make([]juicefsGitQuotaRecoveryState, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		var state juicefsGitQuotaRecoveryState
		if err := readJuiceFSJSON(juicefsGitQuotaRecoveryStatePath(strings.TrimSuffix(entry.Name(), ".json")), &state); err != nil || state.ProjectID == "" {
			return []map[string]any{}, false
		}
		if state.State != "acknowledged" {
			states = append(states, state)
		}
	}
	sort.Slice(states, func(i, j int) bool { return states[i].ProjectID < states[j].ProjectID })
	complete := juicefsGitRecoveryManifestComplete.Load()
	if len(states) > 100 {
		states = states[:100]
		complete = false
	}
	result := make([]map[string]any, 0, len(states))
	for _, state := range states {
		result = append(result, map[string]any{"projectId": state.ProjectID, "organizationId": state.OrganizationID, "projectQuotaBytes": state.ProjectQuotaBytes, "projectInodeQuota": state.ProjectInodeQuota, "namespaceFingerprint": state.NamespaceFingerprint, "incidentId": state.QuotaRepairIncidentID, "agentGeneration": state.AgentGeneration, "previousRootGeneration": juicefsPublicRootGeneration(state.PreviousRootGeneration), "rootGeneration": juicefsPublicRootGeneration(state.RootGeneration), "state": state.State})
	}
	return result, complete
}

func juicefsGitQuotaRecoveryManifestForIncident(incidentID string) (int64, string, bool) {
	entries, err := os.ReadDir(juicefsGitQuotaRecoveryStateRoot)
	if err != nil {
		if os.IsNotExist(err) {
			count, digest := juicefsRecoveryManifestDigest(nil)
			return count, digest, juicefsGitRecoveryManifestComplete.Load()
		}
		return 0, "", false
	}
	items := make([]string, 0, len(entries))
	complete := juicefsGitRecoveryManifestComplete.Load()
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			return 0, "", false
		}
		state, err := juicefsReadGitQuotaRecoveryState(strings.TrimSuffix(entry.Name(), ".json"))
		if err != nil {
			return 0, "", false
		}
		if state.State == "acknowledged" {
			continue
		}
		if state.QuotaRepairIncidentID != incidentID || (state.State != "required" && state.State != "repairing" && state.State != "ready" && state.State != "manual_required") {
			complete = false
			continue
		}
		items = append(items, strings.Join([]string{state.ProjectID, state.OrganizationID, strconv.FormatInt(state.ProjectQuotaBytes, 10), strconv.FormatInt(state.ProjectInodeQuota, 10), state.QuotaRepairIncidentID, state.State}, "\x00"))
	}
	count, digest := juicefsRecoveryManifestDigest(items)
	return count, digest, complete && count <= 100
}

func juicefsGitWorkspaceDir(c juicefsConfig, projectID, workspaceID string) (string, error) {
	if err := validateSharedID("project_id", projectID); err != nil {
		return "", err
	}
	if err := validateSharedID("workspace_id", workspaceID); err != nil {
		return "", err
	}
	// Keep the independent normal-repository metadata *under the canonical
	// project's hidden directory*. The hard quota applied to
	// /system/git/<project>.git therefore accounts for both canonical refs and
	// every workspace's private index/object database; a sibling global
	// /system/git/workspaces namespace would bypass project quota/billing.
	dir := filepath.Join(c.MountRoot, "system", "git", projectID+".git", "workspaces", workspaceID+".git")
	if err := os.MkdirAll(filepath.Dir(dir), 0o700); err != nil {
		return "", err
	}
	return dir, nil
}

// juicefsGitExistingWorkspaceDir validates an already-created hidden Git
// directory without creating it.  It is used for replay: local host JSON is
// only recovery evidence and must never turn a missing shared worktree/index
// into a successful create acknowledgement.
func juicefsGitExistingWorkspaceDir(c juicefsConfig, projectID, workspaceID string) (string, error) {
	if err := validateSharedID("project_id", projectID); err != nil {
		return "", err
	}
	if err := validateSharedID("workspace_id", workspaceID); err != nil {
		return "", err
	}
	dir := filepath.Join(c.MountRoot, "system", "git", projectID+".git", "workspaces", workspaceID+".git")
	st, err := os.Lstat(dir)
	if err != nil || !st.IsDir() || st.Mode()&os.ModeSymlink != 0 {
		return "", errors.New("hidden Git workspace directory is unavailable")
	}
	return dir, nil
}

type juicefsGitWorkspace struct {
	WorkspaceID, ProjectID, OrganizationID, VolumeID, SandboxID string
	Branch, BaseCommit, HeadCommit, State, OperationID          string
	RetainUntil                                                 time.Time
	UpdatedAt                                                   time.Time
}

// juicefsGitWorkspaceRegistry is the shared, host-only ownership record for a
// workspace.  It deliberately lives inside the hidden normal Git directory,
// never under the guest-exported `live` tree: a guest can create arbitrary
// files named workspaces but cannot mint or retain this deletion authority.
// Local workspace JSON is a cache/recovery aid only; this record is what a
// different host can inspect after the creating host has crashed.
type juicefsGitWorkspaceRegistry struct {
	WorkspaceID, ProjectID, OrganizationID, VolumeID, SandboxID, OperationID string
}

const juicefsGitWorkspaceRegistryName = ".platinum-workspace"

func juicefsGitWorkspaceRegistryForRequest(p juicefsGitRequest) juicefsGitWorkspaceRegistry {
	return juicefsGitWorkspaceRegistry{
		WorkspaceID: p.WorkspaceID, ProjectID: p.ProjectID, OrganizationID: p.OrganizationID,
		VolumeID: p.VolumeID, SandboxID: p.SandboxID, OperationID: p.OperationID,
	}
}

func (r juicefsGitWorkspaceRegistry) valid() bool {
	return validateJuiceFSIDs(map[string]string{
		"workspace_id": r.WorkspaceID, "project_id": r.ProjectID, "organization_id": r.OrganizationID,
		"volume_id": r.VolumeID, "sandbox_id": r.SandboxID, "operation_id": r.OperationID,
	}) == nil
}

func juicefsGitReadWorkspaceRegistry(path string) (juicefsGitWorkspaceRegistry, error) {
	st, err := os.Lstat(path)
	if err != nil {
		return juicefsGitWorkspaceRegistry{}, err
	}
	if !st.Mode().IsRegular() || st.Mode()&os.ModeSymlink != 0 || st.Size() > 4096 {
		return juicefsGitWorkspaceRegistry{}, errors.New("Git workspace registry is unsafe")
	}
	f, err := os.Open(path)
	if err != nil {
		return juicefsGitWorkspaceRegistry{}, errors.New("Git workspace registry is unavailable")
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, 4097))
	if err != nil || len(b) > 4096 {
		return juicefsGitWorkspaceRegistry{}, errors.New("Git workspace registry cannot be read")
	}
	var registry juicefsGitWorkspaceRegistry
	if err := json.Unmarshal(b, &registry); err != nil || !registry.valid() {
		return juicefsGitWorkspaceRegistry{}, errors.New("Git workspace registry is invalid")
	}
	return registry, nil
}

func juicefsGitWorkspaceRegistryMatchesIdentity(registry juicefsGitWorkspaceRegistry, p juicefsGitRequest) bool {
	return registry.WorkspaceID == p.WorkspaceID &&
		registry.ProjectID == p.ProjectID &&
		registry.OrganizationID == p.OrganizationID &&
		registry.VolumeID == p.VolumeID &&
		registry.SandboxID == p.SandboxID
}

func juicefsGitWorkspaceRegistryMatchesCreate(registry juicefsGitWorkspaceRegistry, p juicefsGitRequest) bool {
	return juicefsGitWorkspaceRegistryMatchesIdentity(registry, p) && registry.OperationID == p.OperationID
}

// juicefsGitPublishWorkspaceRegistry publishes the shared ownership tuple
// before creating a guest worktree.  link(2) makes competing hosts observe a
// complete immutable record; a conflicting CP tuple cannot replace it.
func juicefsGitPublishWorkspaceRegistry(dir string, p juicefsGitRequest) error {
	registry := juicefsGitWorkspaceRegistryForRequest(p)
	if !registry.valid() {
		return errors.New("Git workspace registry identity is invalid")
	}
	path := filepath.Join(dir, juicefsGitWorkspaceRegistryName)
	if existing, err := juicefsGitReadWorkspaceRegistry(path); err == nil {
		if !juicefsGitWorkspaceRegistryMatchesCreate(existing, p) {
			return errors.New("Git workspace registry conflicts with request")
		}
		return nil
	} else if !os.IsNotExist(err) {
		return err
	}
	b, err := json.Marshal(registry)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, juicefsGitWorkspaceRegistryName+".*.tmp")
	if err != nil {
		return errors.New("Git workspace registry cannot be staged")
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if _, err := f.Write(b); err != nil || f.Sync() != nil || f.Close() != nil {
		_ = f.Close()
		return errors.New("Git workspace registry cannot be written")
	}
	if err := os.Link(tmp, path); err != nil {
		if !os.IsExist(err) {
			return errors.New("Git workspace registry cannot be published")
		}
		existing, readErr := juicefsGitReadWorkspaceRegistry(path)
		if readErr != nil || !juicefsGitWorkspaceRegistryMatchesCreate(existing, p) {
			return errors.New("Git workspace registry conflicts with request")
		}
		return nil
	}
	dirF, err := os.Open(dir)
	if err != nil {
		return errors.New("Git workspace registry cannot be synchronized")
	}
	defer dirF.Close()
	if err := dirF.Sync(); err != nil {
		return juicefsPostEffectUncertain("Git workspace registry", err)
	}
	return nil
}

// juicefsGitAdoptWorkspaceRegistry backfills the shared registry only when
// CP supplied the full immutable tuple and both existing guest and hidden Git
// state prove that tuple is a real workspace.  This keeps legacy workspaces
// usable without treating a random guest directory as authority.
func juicefsGitAdoptWorkspaceRegistry(c juicefsConfig, p juicefsGitRequest) (string, error) {
	dir, err := juicefsGitExistingWorkspaceDir(c, p.ProjectID, p.WorkspaceID)
	if err != nil {
		return "", err
	}
	registry, err := juicefsGitReadWorkspaceRegistry(filepath.Join(dir, juicefsGitWorkspaceRegistryName))
	if err == nil {
		if !juicefsGitWorkspaceRegistryMatchesIdentity(registry, p) {
			return "", errors.New("Git workspace registry conflicts with request")
		}
		return dir, nil
	}
	if !os.IsNotExist(err) {
		return "", err
	}
	export, err := openJuiceFSGitWorkspace(c, p.OrganizationID, p.VolumeID, p.WorkspaceID)
	if err != nil {
		return "", errors.New("legacy Git workspace cannot be adopted without its exact guest tree")
	}
	defer export.Close()
	worktree, err := juicefsGitWorkspacePath(export)
	if err != nil {
		return "", err
	}
	if _, err := os.Lstat(filepath.Join(worktree, ".git")); err == nil || !os.IsNotExist(err) {
		return "", errors.New("legacy Git workspace cannot be adopted with guest metadata")
	}
	ctx, cancel := juicefsGitBoundedContext(juicefsGitReadBound)
	defer cancel()
	head, err := juicefsGitRun(ctx, dir, worktree, nil, "rev-parse", "HEAD")
	if err != nil || strings.TrimSpace(string(head)) == "" {
		return "", errors.New("legacy Git workspace cannot be adopted without hidden head evidence")
	}
	branch, err := juicefsGitRun(ctx, dir, worktree, nil, "rev-parse", "--abbrev-ref", "HEAD")
	if err != nil || strings.TrimSpace(string(branch)) != p.Branch {
		return "", errors.New("legacy Git workspace cannot be adopted with a different branch")
	}
	if err := juicefsGitPublishWorkspaceRegistry(dir, p); err != nil {
		return "", err
	}
	return dir, nil
}

func juicefsGitEnsureWorkspaceRegistry(c juicefsConfig, p juicefsGitRequest) (string, error) {
	if err := validateJuiceFSIDs(map[string]string{"workspace_id": p.WorkspaceID, "project_id": p.ProjectID}); err != nil {
		return "", err
	}
	path := filepath.Join(c.MountRoot, "system", "git", p.ProjectID+".git", "workspaces", p.WorkspaceID+".git")
	if _, err := os.Lstat(path); err == nil {
		dir, err := juicefsGitAdoptWorkspaceRegistry(c, p)
		if err != nil {
			return "", err
		}
		registry, err := juicefsGitReadWorkspaceRegistry(filepath.Join(dir, juicefsGitWorkspaceRegistryName))
		if err != nil || !juicefsGitWorkspaceRegistryMatchesCreate(registry, p) {
			return "", errors.New("Git workspace registry conflicts with create request")
		}
		return dir, nil
	} else if !os.IsNotExist(err) {
		return "", errors.New("Git workspace registry directory is unavailable")
	}
	dir, err := juicefsGitWorkspaceDir(c, p.ProjectID, p.WorkspaceID)
	if err != nil {
		return "", err
	}
	// Publish a fully fsync'd staging directory into workspaces atomically. A
	// killed creator therefore leaves no final directory that a replay could
	// mistake for legacy Git state and then require an impossible guest/HEAD
	// adoption proof for. Staging is outside workspaces, hence never deletion
	// authority and never an entry the final fence needs to interpret.
	stagingRoot := filepath.Join(filepath.Dir(filepath.Dir(dir)), ".platinum-workspace-staging")
	if err := os.MkdirAll(stagingRoot, 0o700); err != nil {
		return "", errors.New("Git workspace registry staging cannot be prepared")
	}
	staging, err := os.MkdirTemp(stagingRoot, p.WorkspaceID+".")
	if err != nil {
		return "", errors.New("Git workspace registry staging cannot be prepared")
	}
	defer os.RemoveAll(staging)
	if err := juicefsGitPublishWorkspaceRegistry(staging, p); err != nil {
		return "", err
	}
	if err := os.Rename(staging, dir); err != nil {
		if _, statErr := os.Lstat(dir); statErr == nil {
			dir, adoptErr := juicefsGitAdoptWorkspaceRegistry(c, p)
			if adoptErr != nil {
				return "", adoptErr
			}
			registry, readErr := juicefsGitReadWorkspaceRegistry(filepath.Join(dir, juicefsGitWorkspaceRegistryName))
			if readErr != nil || !juicefsGitWorkspaceRegistryMatchesCreate(registry, p) {
				return "", errors.New("Git workspace registry conflicts with create request")
			}
			return dir, nil
		}
		return "", errors.New("Git workspace registry cannot be published")
	}
	parent, err := os.Open(filepath.Dir(dir))
	if err != nil {
		return "", juicefsPostEffectUncertain("Git workspace registry", err)
	}
	defer parent.Close()
	if err := parent.Sync(); err != nil {
		return "", juicefsPostEffectUncertain("Git workspace registry", err)
	}
	return dir, nil
}

func juicefsGitWorkspaceMatchesDeleteRequest(state juicefsGitWorkspace, p juicefsGitRequest) bool {
	return state.WorkspaceID == p.WorkspaceID && state.ProjectID == p.ProjectID &&
		state.OrganizationID == p.OrganizationID && state.VolumeID == p.VolumeID &&
		state.SandboxID == p.SandboxID && state.Branch == p.Branch
}

// juicefsGitDeleteRegistryPreflight keeps retained deletion independent from
// an old guest tree. A purge needs registry/adoption evidence only while its
// hidden workspace still exists; once that exact root-only directory is gone,
// a post-effect retry must re-run descriptor-confined deletion idempotently.
//
// A legacy hidden directory predates the registry.  It may be purged without
// guest/HEAD adoption only after the caller has opened the exact org-bound
// canonical project and read a matching local workspace mapping.  That lets a
// CP-authorized retry finish an old partial purge whose guest tree is already
// gone, without treating an unmarked hidden directory as shared authority.
func juicefsGitDeleteRegistryPreflight(c juicefsConfig, p juicefsGitRequest, state *juicefsGitWorkspace) error {
	if !p.Purge {
		return nil
	}
	absent, err := juicefsConfinedRelativeAbsent(c, []string{"system", "git", p.ProjectID + ".git", "workspaces", p.WorkspaceID + ".git"})
	if err != nil {
		return err
	}
	if absent {
		return nil
	}
	dir, err := juicefsGitExistingWorkspaceDir(c, p.ProjectID, p.WorkspaceID)
	if err != nil {
		return err
	}
	registry, err := juicefsGitReadWorkspaceRegistry(filepath.Join(dir, juicefsGitWorkspaceRegistryName))
	if err == nil {
		if !juicefsGitWorkspaceRegistryMatchesIdentity(registry, p) {
			return errors.New("Git workspace registry conflicts with delete request")
		}
		return nil
	}
	if !os.IsNotExist(err) {
		return err
	}
	if state == nil || !juicefsGitWorkspaceMatchesDeleteRequest(*state, p) {
		return errors.New("legacy Git workspace purge lacks exact durable mapping")
	}
	return nil
}

func juicefsGitRequireWorkspaceRegistry(c juicefsConfig, p juicefsGitRequest) error {
	_, err := juicefsGitAdoptWorkspaceRegistry(c, p)
	return err
}

type juicefsGitRequest struct {
	WorkspaceID, ProjectID, OrganizationID, VolumeID, SandboxID string
	Branch, BaseCommit, ExpectedHead, ActorID, OperationID      string
	CheckpointID, MergeID, Commit                               string
	WorkspaceGeneration                                         string
	ProjectQuotaBytes, ProjectInodeQuota                        int64
	NamespaceFingerprint                                        string
	Message                                                     string
	Purge                                                       bool
}

func juicefsGitCommandMutates(commandOp string) bool {
	switch commandOp {
	case "volume.juicefs_git_workspace_create", "volume.juicefs_git_checkpoint", "volume.juicefs_git_restore", "volume.juicefs_git_workspace_delete", "volume.juicefs_git_merge", "volume.juicefs_git_project_delete":
		return true
	default:
		return false
	}
}

type juicefsGitProjectQuotaRepairRequest struct {
	OperationID, RepairOperationID, ProjectID, OrganizationID, NamespaceFingerprint string
	QuotaRepairLeaseID, QuotaRepairIncidentID                                       string
	ProjectQuotaBytes, ProjectInodeQuota                                            int64
}

func (p *juicefsGitProjectQuotaRepairRequest) UnmarshalJSON(data []byte) error {
	var raw struct {
		OperationID, RepairOperationID, ProjectID, OrganizationID, NamespaceFingerprint string
		QuotaRepairLeaseID, QuotaRepairIncidentID                                       string
		ProjectQuotaBytes, ProjectInodeQuota                                            int64
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	*p = juicefsGitProjectQuotaRepairRequest(raw)
	return nil
}

func (p juicefsGitProjectQuotaRepairRequest) validate(ack bool) error {
	if err := validateJuiceFSIDs(map[string]string{"operation_id": p.OperationID, "project_id": p.ProjectID, "organization_id": p.OrganizationID, "quota_repair_lease_id": p.QuotaRepairLeaseID, "quota_repair_incident_id": p.QuotaRepairIncidentID}); err != nil {
		return err
	}
	if p.NamespaceFingerprint == "" || juicefsGitValidateProjectQuota(juicefsGitRequest{ProjectQuotaBytes: p.ProjectQuotaBytes, ProjectInodeQuota: p.ProjectInodeQuota}) != nil {
		return errors.New("invalid JuiceFS Git project quota repair identity")
	}
	if ack && (p.RepairOperationID == "" || validateSharedID("repair_operation_id", p.RepairOperationID) != nil || p.RepairOperationID == p.OperationID) {
		return errors.New("invalid JuiceFS Git project quota repair acknowledgement stage")
	}
	return nil
}

func juicefsReadGitQuotaRecoveryState(projectID string) (juicefsGitQuotaRecoveryState, error) {
	var state juicefsGitQuotaRecoveryState
	if err := readJuiceFSJSON(juicefsGitQuotaRecoveryStatePath(projectID), &state); err != nil {
		return juicefsGitQuotaRecoveryState{}, err
	}
	if state.ProjectID != projectID || state.OrganizationID == "" || state.NamespaceFingerprint == "" || state.State == "" {
		return juicefsGitQuotaRecoveryState{}, errors.New("invalid JuiceFS Git quota recovery state")
	}
	return state, nil
}

func juicefsGitProjectRepairIdentityMatches(state juicefsGitQuotaRecoveryState, p juicefsGitProjectQuotaRepairRequest) bool {
	return state.ProjectID == p.ProjectID && state.OrganizationID == p.OrganizationID && state.NamespaceFingerprint == p.NamespaceFingerprint && state.ProjectQuotaBytes == p.ProjectQuotaBytes && state.ProjectInodeQuota == p.ProjectInodeQuota && state.QuotaRepairIncidentID == p.QuotaRepairIncidentID
}

func juicefsGitProjectQuotaRepairResult(p juicefsGitProjectQuotaRepairRequest, state juicefsGitQuotaRecoveryState, acknowledged bool) map[string]any {
	result := map[string]any{"projectId": p.ProjectID, "organizationId": p.OrganizationID, "projectQuotaBytes": p.ProjectQuotaBytes, "projectInodeQuota": p.ProjectInodeQuota, "projectLogicalBytes": state.LogicalBytes, "projectLogicalInodes": state.LogicalInodes, "repaired": true, "quotaRepairIncidentId": state.QuotaRepairIncidentID, "quotaRepairLeaseId": state.QuotaRepairLeaseID}
	if acknowledged {
		result["acknowledged"] = true
	}
	return result
}

func repairJuiceFSGitProjectQuota(p juicefsGitProjectQuotaRepairRequest) (map[string]any, error) {
	if err := p.validate(false); err != nil {
		return nil, err
	}
	c, err := juicefsConfigFromEnv()
	if err != nil || validateJuiceFSNamespace(c, p.NamespaceFingerprint) != nil || !juicefsRuntimeHealthyUnfenced(c) {
		return nil, errors.New("JuiceFS Git project quota repair host is not healthy")
	}
	state, err := juicefsReadGitQuotaRecoveryState(p.ProjectID)
	if err != nil || !juicefsGitProjectRepairIdentityMatches(state, p) || (state.State != "required" && state.State != "repairing" && state.State != "ready") {
		return nil, errors.New("JuiceFS Git project quota repair is not required for this project")
	}
	if state.State == "ready" {
		if state.OperationID != p.OperationID || state.QuotaRepairLeaseID != p.QuotaRepairLeaseID {
			return nil, errors.New("JuiceFS Git project quota repair replay conflicts with durable evidence")
		}
		return juicefsGitProjectQuotaRepairResult(p, state, false), nil
	}
	state.OperationID, state.QuotaRepairLeaseID, state.State, state.UpdatedAt = p.OperationID, p.QuotaRepairLeaseID, "repairing", time.Now().UTC()
	if err := writeJuiceFSJSON(juicefsGitQuotaRecoveryStatePath(p.ProjectID), state); err != nil {
		return nil, err
	}
	internalPath, err := juicefsGitProjectInternalPath(p.ProjectID)
	if err != nil {
		return nil, err
	}
	_, logicalBytes, logicalInodes, err := juicefsQuotaRepairStrict(c, internalPath, p.ProjectQuotaBytes, p.ProjectInodeQuota)
	if err != nil {
		return nil, err
	}
	state.LogicalBytes, state.LogicalInodes, state.State, state.UpdatedAt = logicalBytes, logicalInodes, "ready", time.Now().UTC()
	if err := writeJuiceFSJSON(juicefsGitQuotaRecoveryStatePath(p.ProjectID), state); err != nil {
		return nil, juicefsPostEffectUncertain("Git project quota repair durable evidence", err)
	}
	return juicefsGitProjectQuotaRepairResult(p, state, false), nil
}

func acknowledgeJuiceFSGitProjectQuotaRepair(p juicefsGitProjectQuotaRepairRequest) (map[string]any, error) {
	if err := p.validate(true); err != nil {
		return nil, err
	}
	c, err := juicefsConfigFromEnv()
	if err != nil || validateJuiceFSNamespace(c, p.NamespaceFingerprint) != nil || !juicefsRuntimeHealthyUnfenced(c) {
		return nil, errors.New("JuiceFS Git project quota repair acknowledgement host is not healthy")
	}
	state, err := juicefsReadGitQuotaRecoveryState(p.ProjectID)
	if err != nil || !juicefsGitProjectRepairIdentityMatches(state, p) || (state.State != "ready" && state.State != "acknowledged") || state.OperationID != p.RepairOperationID || state.QuotaRepairLeaseID != p.QuotaRepairLeaseID || (state.AckOperationID != "" && state.AckOperationID != p.OperationID) {
		return nil, errors.New("JuiceFS Git project quota repair acknowledgement conflicts with durable evidence")
	}
	// A local `ready` marker proves that this host completed a strict repair,
	// but it is not authorization to drop the filesystem-wide recovery fence.
	// The control plane may acknowledge only the exact repair completion it
	// durably consumed.  In particular, do not let an ACK for another project,
	// incident, quota boundary, or repaired stage operation clear this project.
	repairReceipt, err := juicefsReadOperationReceipt(p.RepairOperationID)
	if err != nil || repairReceipt.State != "succeeded" || repairReceipt.CommandOp != "volume.juicefs_git_project_quota_repair" || repairReceipt.ProjectID != p.ProjectID || repairReceipt.OrganizationID != p.OrganizationID || repairReceipt.NamespaceFingerprint != p.NamespaceFingerprint || repairReceipt.ProjectQuotaBytes != p.ProjectQuotaBytes || repairReceipt.ProjectInodeQuota != p.ProjectInodeQuota || repairReceipt.QuotaRepairIncidentID != p.QuotaRepairIncidentID || repairReceipt.QuotaRepairLeaseID != p.QuotaRepairLeaseID {
		return nil, errors.New("JuiceFS Git project quota repair acknowledgement lacks exact repair receipt")
	}
	if state.State == "acknowledged" {
		return juicefsGitProjectQuotaRepairResult(p, state, true), nil
	}
	state.AckOperationID, state.State, state.UpdatedAt = p.OperationID, "acknowledged", time.Now().UTC()
	if err := writeJuiceFSJSON(juicefsGitQuotaRecoveryStatePath(p.ProjectID), state); err != nil {
		return nil, juicefsPostEffectUncertain("Git project quota repair acknowledgement durable evidence", err)
	}
	juicefsMaybeUnfenceAfterQuotaRepair(c)
	return juicefsGitProjectQuotaRepairResult(p, state, true), nil
}

// juicefsGitRequestFromReceipt deliberately reconstructs only stable CP IDs
// and quota/fingerprint evidence. It is used after a final host receipt fsync
// loss; no path, credential, or guest-controlled configuration is recovered
// from a local cache.
func juicefsGitRequestFromReceipt(r juicefsOperationReceipt) juicefsGitRequest {
	return juicefsGitRequest{
		WorkspaceID: r.WorkspaceID, ProjectID: r.ProjectID, OrganizationID: r.OrganizationID,
		VolumeID: r.VolumeID, SandboxID: r.SandboxID, Branch: r.Branch, BaseCommit: r.BaseCommit,
		ExpectedHead: r.ExpectedHead, ActorID: r.ActorID, OperationID: r.OperationID,
		CheckpointID: r.CheckpointID, MergeID: r.MergeID, Commit: r.Commit,
		WorkspaceGeneration: r.WorkspaceGeneration, ProjectQuotaBytes: r.ProjectQuotaBytes,
		ProjectInodeQuota: r.ProjectInodeQuota, NamespaceFingerprint: r.NamespaceFingerprint,
		Purge: r.Purge,
	}
}

// juicefsGitWorkspaceReadProof reopens the exact guest worktree and its
// hidden Git directory without creating, checking out, resetting, fetching or
// consulting local workspace JSON. It is the read-only completion authority
// for a lost create/restore receipt.
func juicefsGitWorkspaceReadProof(p juicefsGitRequest, wantHead string) (juicefsGitWorkspace, string, error) {
	if err := juicefsGitValidateRequest(p); err != nil {
		return juicefsGitWorkspace{}, "", err
	}
	c, err := juicefsConfigFromEnv()
	if err != nil || !juicefsGitRuntimeHealthy(c) || juicefsReady(c, p.NamespaceFingerprint) != nil {
		return juicefsGitWorkspace{}, "", errors.New("Development JuiceFS Git capability is unavailable")
	}
	if err := juicefsGitVerifyProjectQuota(c, p); err != nil {
		return juicefsGitWorkspace{}, "", err
	}
	bareCtx, cancelBare := juicefsGitBoundedContext(juicefsGitReadBound)
	if _, err := juicefsGitOpenBare(bareCtx, c, p.ProjectID, p.OrganizationID); err != nil {
		cancelBare()
		return juicefsGitWorkspace{}, "", juicefsGitSharedFSUncertain(bareCtx, "Git workspace read proof", err)
	}
	cancelBare()
	if err := juicefsGitRequireWorkspaceRegistry(c, p); err != nil {
		return juicefsGitWorkspace{}, "", err
	}
	export, err := openJuiceFSGitWorkspace(c, p.OrganizationID, p.VolumeID, p.WorkspaceID)
	if err != nil {
		return juicefsGitWorkspace{}, "", err
	}
	defer export.Close()
	dir, err := juicefsGitWorkspacePath(export)
	if err != nil {
		return juicefsGitWorkspace{}, "", err
	}
	if _, err := os.Lstat(filepath.Join(dir, ".git")); err == nil || !os.IsNotExist(err) {
		return juicefsGitWorkspace{}, "", errors.New("guest-visible Git metadata cannot be verified")
	}
	gitDir, err := juicefsGitExistingWorkspaceDir(c, p.ProjectID, p.WorkspaceID)
	if err != nil {
		return juicefsGitWorkspace{}, "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	headOut, err := juicefsGitRun(ctx, gitDir, dir, nil, "rev-parse", "HEAD")
	if err != nil {
		return juicefsGitWorkspace{}, "", errors.New("Git workspace head cannot be verified")
	}
	head := strings.TrimSpace(string(headOut))
	if head == "" || (wantHead != "" && head != wantHead) {
		return juicefsGitWorkspace{}, "", errors.New("Git workspace head differs from durable operation evidence")
	}
	branchOut, err := juicefsGitRun(ctx, gitDir, dir, nil, "rev-parse", "--abbrev-ref", "HEAD")
	if err != nil || strings.TrimSpace(string(branchOut)) != p.Branch {
		return juicefsGitWorkspace{}, "", errors.New("Git workspace branch cannot be verified")
	}
	treeOut, err := juicefsGitRun(ctx, gitDir, dir, nil, "rev-parse", "HEAD^{tree}")
	if err != nil || strings.TrimSpace(string(treeOut)) == "" {
		return juicefsGitWorkspace{}, "", errors.New("Git workspace tree cannot be verified")
	}
	if wantHead != "" {
		// A restore receipt is stronger than an ordinary branch observation:
		// reject a lost response if any untracked/ignored file survived or if
		// the index/worktree no longer produces the requested commit tree.
		indexTree, treeErr := juicefsGitRun(ctx, gitDir, dir, nil, "write-tree")
		if treeErr != nil || strings.TrimSpace(string(indexTree)) != strings.TrimSpace(string(treeOut)) {
			return juicefsGitWorkspace{}, "", errors.New("Git restored index differs from requested tree")
		}
		status, statusErr := juicefsGitRun(ctx, gitDir, dir, nil, "status", "--porcelain=v1", "--ignored")
		if statusErr != nil || strings.TrimSpace(string(status)) != "" {
			return juicefsGitWorkspace{}, "", errors.New("Git restored worktree is not clean")
		}
	}
	base := p.BaseCommit
	if base == "" {
		base = head
	}
	return juicefsGitWorkspace{WorkspaceID: p.WorkspaceID, ProjectID: p.ProjectID, OrganizationID: p.OrganizationID, VolumeID: p.VolumeID, SandboxID: p.SandboxID, Branch: p.Branch, BaseCommit: base, HeadCommit: head, State: "active", OperationID: p.OperationID}, strings.TrimSpace(string(treeOut)), nil
}

// A conflict is an expected product outcome, not a transport failure. The
// caller gets a bounded result and the canonical bare ref remains unchanged.
type juicefsGitConflictError struct{ reason string }

func (e *juicefsGitConflictError) Error() string { return e.reason }

func juicefsGitRuntimeHealthy(c juicefsConfig) bool {
	if !c.GitWorkspacesEnabled || !juicefsRuntimeHealthy(c) {
		return false
	}
	_, err := juicefsLookPath("git")
	return err == nil
}

func juicefsGitWorkspaceStatePath(id string) string {
	return juicefsStatePath(juicefsGitWorkspaceStateRoot, id)
}

// juicefsResetGitMergeScratch makes a retry independent of a process crash
// during conflict resolution. This directory is root-only host state, never a
// guest path; it is nevertheless checked as a non-symlink before bounded
// removal so an unexpected local corruption becomes a failure, not a walk.
func juicefsResetGitMergeScratch(operationID string) (string, error) {
	if err := validateSharedID("operation_id", operationID); err != nil {
		return "", err
	}
	if err := os.MkdirAll(juicefsGitMergeScratchRoot, 0o700); err != nil {
		return "", errors.New("Git merge scratch root is unavailable")
	}
	root, err := os.Lstat(juicefsGitMergeScratchRoot)
	if err != nil || !root.IsDir() || root.Mode()&os.ModeSymlink != 0 {
		return "", errors.New("Git merge scratch root is unsafe")
	}
	base := filepath.Join(juicefsGitMergeScratchRoot, operationID)
	if st, err := os.Lstat(base); err == nil {
		if !st.IsDir() || st.Mode()&os.ModeSymlink != 0 {
			return "", errors.New("Git merge scratch is unsafe")
		}
		if err := os.RemoveAll(base); err != nil {
			return "", errors.New("Git merge scratch cannot be cleared")
		}
	} else if !os.IsNotExist(err) {
		return "", errors.New("Git merge scratch cannot be inspected")
	}
	if err := os.Mkdir(base, 0o700); err != nil {
		return "", errors.New("Git merge scratch cannot be recreated")
	}
	return base, nil
}

// juicefsCleanupGitMergeScratch clears only stale, bounded root-only scratch
// directories left by a killed host agent. Active commands always recreate
// their own operation directory before use, so nothing is reused blindly.
func juicefsCleanupGitMergeScratch() {
	entries, err := os.ReadDir(juicefsGitMergeScratchRoot)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-24 * time.Hour)
	for i, entry := range entries {
		if i >= 128 || !entry.IsDir() || validateSharedID("operation_id", entry.Name()) != nil {
			continue
		}
		path := filepath.Join(juicefsGitMergeScratchRoot, entry.Name())
		info, statErr := os.Lstat(path)
		if statErr != nil || info.Mode()&os.ModeSymlink != 0 || info.ModTime().After(cutoff) {
			continue
		}
		_ = os.RemoveAll(path)
	}
}

func juicefsGitValidateRequest(p juicefsGitRequest) error {
	if err := validateJuiceFSIDs(map[string]string{
		"workspace_id": p.WorkspaceID, "project_id": p.ProjectID, "organization_id": p.OrganizationID,
		"volume_id": p.VolumeID, "sandbox_id": p.SandboxID, "operation_id": p.OperationID,
	}); err != nil {
		return err
	}
	if err := validateSharedID("branch", p.Branch); err != nil {
		return err
	}
	// `main` is the canonical project baseline, never a sandbox branch. A
	// workspace must have an independently owned ref/index before it can write.
	if p.Branch == "main" {
		return errors.New("Git workspace branch must not be the project default branch")
	}
	if p.ActorID == "" || len(p.ActorID) > 128 || strings.ContainsAny(p.ActorID, "\r\n\x00") {
		return errors.New("invalid Git actor identity")
	}
	return nil
}

func juicefsGitValidateProjectRequest(p juicefsGitRequest) error {
	if err := validateJuiceFSIDs(map[string]string{"project_id": p.ProjectID, "organization_id": p.OrganizationID, "operation_id": p.OperationID}); err != nil {
		return err
	}
	if p.ActorID == "" || len(p.ActorID) > 128 || strings.ContainsAny(p.ActorID, "\r\n\x00") {
		return errors.New("invalid Git actor identity")
	}
	return nil
}

// juicefsGitValidateProjectDeleteRequest is intentionally narrower than the
// workspace and project-mutation validators: project cleanup is dispatched
// only after CP has proved there are no live or retained workspaces, so it
// carries no sandbox, branch, actor, worktree, or caller-supplied path.  Keep
// that small immutable identity at the destructive host boundary.
func juicefsGitValidateProjectDeleteRequest(p juicefsGitRequest) error {
	if err := validateJuiceFSIDs(map[string]string{
		"project_id": p.ProjectID, "organization_id": p.OrganizationID, "operation_id": p.OperationID,
	}); err != nil {
		return err
	}
	return juicefsGitValidateProjectQuota(p)
}

// Canonical bare repositories are intentionally outside tenant volume roots,
// so they must carry their own nonzero enforced JuiceFS capacity and inode
// limits. These numbers originate from the durable CP project reservation; a
// host never invents an unlimited project quota on retry.
func juicefsGitValidateProjectQuota(p juicefsGitRequest) error {
	// JuiceFS CE quota --capacity accepts integral GiB, not byte suffixes.
	// Enforce that at the host boundary so the readback remains a real hard
	// quota rather than a client-version-dependent parse accident.
	if p.ProjectQuotaBytes < 1<<30 || p.ProjectQuotaBytes%(1<<30) != 0 || p.ProjectQuotaBytes > 8192*(1<<30) {
		return errors.New("invalid Git project capacity quota")
	}
	if p.ProjectInodeQuota <= 0 || p.ProjectInodeQuota > 100_000_000 {
		return errors.New("invalid Git project inode quota")
	}
	return nil
}

func juicefsGitProjectInternalPath(projectID string) (string, error) {
	if err := validateSharedID("project_id", projectID); err != nil {
		return "", err
	}
	return "/system/git/" + projectID + ".git", nil
}

func juicefsGitEnsureProjectQuota(c juicefsConfig, p juicefsGitRequest) error {
	if err := juicefsGitValidateProjectQuota(p); err != nil {
		return err
	}
	path, err := juicefsGitProjectInternalPath(p.ProjectID)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	// `quota set` is idempotent for the exact path/limits. Every command then
	// proves the readback before proceeding, so a lost response cannot turn a
	// project repo into unmetered system-namespace storage.
	if _, err := juicefsCommand(ctx, c, "quota", "set", c.MetaURL, "--path", path, "--capacity", strconv.FormatInt(p.ProjectQuotaBytes>>30, 10), "--inodes", strconv.FormatInt(p.ProjectInodeQuota, 10)); err != nil {
		return juicefsPostEffectUncertain("Git project quota apply", err)
	}
	observed, err := juicefsQuotaObservationForPath(c, path)
	if err != nil {
		return juicefsPostEffectUncertain("Git project quota readback", err)
	}
	if observed.QuotaBytes != p.ProjectQuotaBytes || observed.InodeQuota != p.ProjectInodeQuota {
		return juicefsPostEffectUncertain("Git project quota readback", errors.New("Git project JuiceFS quota readback does not match reserved limits"))
	}
	return nil
}

// juicefsGitVerifyProjectQuota is the read-only counterpart used for billing
// evidence.  A usage read must never repair or enlarge a quota: the CP's
// reservation is only proven when the canonical hidden project path already
// carries exactly the requested hard limits.
func juicefsGitVerifyProjectQuota(c juicefsConfig, p juicefsGitRequest) error {
	if err := juicefsGitValidateProjectQuota(p); err != nil {
		return err
	}
	path, err := juicefsGitProjectInternalPath(p.ProjectID)
	if err != nil {
		return err
	}
	observed, err := juicefsQuotaObservationForPath(c, path)
	if err != nil {
		return err
	}
	if observed.QuotaBytes != p.ProjectQuotaBytes || observed.InodeQuota != p.ProjectInodeQuota {
		return errors.New("Git project JuiceFS quota readback does not match reserved limits")
	}
	return nil
}

// Prepare the hidden project directory before `git init --bare` can write any
// objects or refs. A bare repository is not beneath a tenant volume quota, so
// formatting it first and adding quota afterwards would leave a real (if
// short) unbounded growth window on every first project create.
func juicefsGitPrepareProject(c juicefsConfig, p juicefsGitRequest) (string, error) {
	bare, err := juicefsGitBareRepo(c, p.ProjectID)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(bare, 0o700); err != nil {
		return "", errors.New("Git project root cannot be prepared")
	}
	if err := juicefsGitEnsureProjectQuota(c, p); err != nil {
		return "", err
	}
	return bare, nil
}

func juicefsGitProjectEvidence(c juicefsConfig, p juicefsGitRequest) (map[string]any, error) {
	if err := juicefsGitVerifyProjectQuota(c, p); err != nil {
		return nil, err
	}
	path, err := juicefsGitProjectInternalPath(p.ProjectID)
	if err != nil {
		return nil, err
	}
	row, err := juicefsSummaryRow(c, filepath.Join(c.MountRoot, "system", "git", p.ProjectID+".git"))
	if err != nil {
		return nil, err
	}
	// Same convention as juicefsUsage: subtract the directory summary always
	// attributes to the target itself, so a Git project's reported usage
	// agrees with a volume's.
	logicalBytes, logicalInodes, err := juicefsSummaryLogicalUsage(row)
	if err != nil {
		return nil, err
	}
	quota, err := juicefsQuotaObservationForPath(c, path)
	if err != nil {
		return nil, err
	}
	return map[string]any{"projectId": p.ProjectID, "projectLogicalBytes": logicalBytes, "projectLogicalInodes": logicalInodes, "projectQuotaBytes": quota.QuotaBytes, "projectInodeQuota": quota.InodeQuota}, nil
}

// juicefsGitProjectUsage emits only the authoritative, bounded JuiceFS
// summary/quota evidence for one canonical hidden project repository. It does
// not create a repo, alter a quota, accept a path, or expose storage details.
func juicefsGitProjectUsage(p juicefsGitRequest) (map[string]any, error) {
	if err := juicefsGitValidateProjectRequest(p); err != nil {
		return nil, err
	}
	if err := juicefsGitValidateProjectQuota(p); err != nil {
		return nil, err
	}
	c, err := juicefsConfigFromEnv()
	if err != nil || !juicefsGitRuntimeHealthy(c) || juicefsReady(c, p.NamespaceFingerprint) != nil {
		return nil, errors.New("Development JuiceFS Git capability is unavailable")
	}
	bareCtx, cancelBare := juicefsGitBoundedContext(juicefsGitReadBound)
	defer cancelBare()
	if _, err := juicefsGitOpenBare(bareCtx, c, p.ProjectID, p.OrganizationID); err != nil {
		return nil, err
	}
	return juicefsGitProjectEvidence(c, p)
}

// juicefsGitProjectDelete removes exactly the hidden canonical bare repository
// for one CP-scoped project.  It never accepts a path, recreates a missing
// repository, or trusts a host-local workspace cache.  The control plane
// fences workspace rows first; the descriptor-confined preflight below is a
// second, fail-closed guard against a stale row allowing deletion while hidden
// workspace metadata remains.
func juicefsGitProjectDelete(p juicefsGitRequest) (map[string]any, error) {
	if err := juicefsGitValidateProjectDeleteRequest(p); err != nil {
		return nil, err
	}
	c, err := juicefsConfigFromEnv()
	if err != nil || !juicefsRuntimeHealthy(c) || juicefsReady(c, p.NamespaceFingerprint) != nil {
		return nil, errors.New("Development JuiceFS project cleanup capability is unavailable")
	}
	internalPath, err := juicefsGitProjectInternalPath(p.ProjectID)
	if err != nil {
		return nil, err
	}
	parts := []string{"system", "git", p.ProjectID + ".git"}
	absent, err := juicefsConfinedRelativeAbsent(c, parts)
	if err != nil {
		return nil, err
	}
	if absent {
		// Idempotent replay proves both namespace and quota absence.  A missing
		// directory alone is insufficient because a stale JuiceFS quota would
		// continue charging/reserving capacity after CP released the project.
		if err := juicefsQuotaPathRemoved(c, internalPath); err != nil {
			return nil, err
		}
		return map[string]any{"projectId": p.ProjectID, "deleted": true, "quotaReleased": true}, nil
	}
	if err := juicefsGitProjectDeletePreflight(c, p.OrganizationID, p.ProjectID); err != nil {
		return nil, err
	}
	if err := juicefsGitVerifyProjectQuota(c, p); err != nil {
		return nil, err
	}
	// The quota must be cleared and verified while the bare repository
	// directory it is scoped to still resolves -- as in deleteJuiceFSVolume,
	// a check issued after rmr can never succeed. The preflight and quota
	// verification above have already proven there is no live workspace to
	// race against this project's namespace.
	if err := juicefsDeleteQuotaPath(c, internalPath); err != nil {
		return nil, err
	}
	if err := juicefsQuotaPathRemoved(c, internalPath); err != nil {
		return nil, err
	}
	// This is the host-side flush boundary before a destructive `rmr`. The
	// target is derived solely from the validated project ID and root-owned
	// mount configuration; the following rmr still reopens it by descriptor so
	// this preflush cannot authorize a symlink/path substitution.
	if err := juicefsSyncFS(filepath.Join(c.MountRoot, "system", "git", p.ProjectID+".git")); err != nil {
		return nil, err
	}
	if err := juicefsRmrSkipTrashRelative(c, parts); err != nil {
		return nil, err
	}
	return map[string]any{"projectId": p.ProjectID, "deleted": true, "quotaReleased": true}, nil
}

func juicefsGitBareRepo(c juicefsConfig, projectID string) (string, error) {
	if err := validateSharedID("project_id", projectID); err != nil {
		return "", err
	}
	// `system` is never exported: the only guest-visible target is the exact
	// independently initialized workspace descriptor below live/workspaces.
	path := filepath.Join(c.MountRoot, "system", "git", projectID+".git")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return "", err
	}
	return path, nil
}

// juicefsGitExistingBareRepo is deliberately separate from juicefsGitBareRepo:
// GET/status/usage paths must not even create `/system/git` while inspecting a
// missing or corrupt project. Only the create lease calls the creating helper.
func juicefsGitExistingBareRepo(c juicefsConfig, projectID string) (string, error) {
	if err := validateSharedID("project_id", projectID); err != nil {
		return "", err
	}
	bare := filepath.Join(c.MountRoot, "system", "git", projectID+".git")
	st, err := os.Lstat(bare)
	if os.IsNotExist(err) {
		return "", errors.New("canonical Git project is absent")
	}
	if err != nil || !st.IsDir() || st.Mode()&os.ModeSymlink != 0 {
		return "", errors.New("canonical Git project cannot be inspected")
	}
	return bare, nil
}

func juicefsGitProjectMarkerPath(bare string) string {
	return filepath.Join(bare, ".platinum-org")
}

// juicefsGitEnsureProjectMarker binds a canonical project ID to its
// organization *before* git init can create refs or objects.  The marker is
// published with link(2), so another host observes either no marker or one
// complete, fsync'd marker -- never a partially-written organization ID.  That
// makes an interrupted git init/seed safely resumable by the same org while
// keeping a cross-org project-ID race fail closed.
func juicefsGitEnsureProjectMarker(bare, organizationID string) error {
	if err := validateSharedID("organization_id", organizationID); err != nil {
		return err
	}
	marker := juicefsGitProjectMarkerPath(bare)
	if contents, err := os.ReadFile(marker); err == nil {
		if strings.TrimSpace(string(contents)) != organizationID {
			return errors.New("canonical Git project identity conflicts with organization")
		}
		return nil
	} else if !os.IsNotExist(err) {
		return errors.New("canonical Git project identity cannot be inspected")
	}

	staging, err := os.CreateTemp(bare, ".platinum-org-")
	if err != nil {
		return errors.New("canonical Git project identity cannot be prepared")
	}
	stagingPath := staging.Name()
	defer os.Remove(stagingPath)
	if err := staging.Chmod(0o600); err != nil {
		_ = staging.Close()
		return errors.New("canonical Git project identity cannot be prepared")
	}
	if _, err := staging.WriteString(organizationID + "\n"); err != nil {
		_ = staging.Close()
		return errors.New("canonical Git project identity cannot be prepared")
	}
	if err := staging.Sync(); err != nil {
		_ = staging.Close()
		return errors.New("canonical Git project identity cannot be prepared")
	}
	if err := staging.Close(); err != nil {
		return errors.New("canonical Git project identity cannot be prepared")
	}
	if err := os.Link(stagingPath, marker); err != nil {
		if !os.IsExist(err) {
			return errors.New("canonical Git project identity cannot be published")
		}
		contents, readErr := os.ReadFile(marker)
		if readErr != nil || strings.TrimSpace(string(contents)) != organizationID {
			return errors.New("canonical Git project identity conflicts with organization")
		}
		return nil
	}
	// The marker is the operation-bound bootstrap evidence for future retries.
	// If the directory fsync outcome is uncertain, do not claim that later
	// initialization is safe; status/replay will re-read the exact marker.
	dir, err := os.Open(bare)
	if err != nil {
		return juicefsPostEffectUncertain("canonical Git project identity", err)
	}
	defer dir.Close()
	if err := dir.Sync(); err != nil {
		return juicefsPostEffectUncertain("canonical Git project identity", err)
	}
	return nil
}

func juicefsGitWorkspacePath(export *juicefsConfinedExport) (string, error) {
	if export == nil || export.fd < 0 {
		return "", errors.New("Git workspace descriptor is unavailable")
	}
	// The host-agent keeps this descriptor open while git resolves -C. It is
	// never written to .git/config and never crosses a virtio-fs boundary.
	return "/proc/" + strconv.Itoa(os.Getpid()) + "/fd/" + strconv.Itoa(export.fd), nil
}

func juicefsGitEnvironment(extra []string) []string {
	// Do not inherit the host-agent environment: it contains root-only JuiceFS
	// metadata/object-store credentials. Git executes no hook/system/global
	// config and receives only the few explicit ephemeral config entries passed
	// by the caller for a local canonical-bare fetch/push.
	env := []string{"PATH=/usr/bin:/bin", "HOME=/var/empty", "LC_ALL=C", "GIT_CONFIG_NOSYSTEM=1", "GIT_TERMINAL_PROMPT=0", "GIT_OPTIONAL_LOCKS=0", "GIT_ATTR_NOSYSTEM=1"}
	return append(env, extra...)
}

// Every git process in this file runs against the shared JuiceFS FUSE mount.
// When that client wedges -- object-store back-pressure or a metadata stall --
// an unbounded exec parks a root `git` in uninterruptible sleep that nothing
// short of an agent restart reaps, and each redispatch of the same operation
// parks another. These bounds are the same shape as the 60-90s bound on
// `juicefsCommand` and the 15s caller-side return bound on `juicefsSyncFS`.
const (
	// juicefsGitReadBound covers a bare `rev-parse`/`show-ref` identity probe.
	juicefsGitReadBound = 30 * time.Second
	// juicefsGitMutateBound covers repository initialization and the seeding
	// of a project's default branch.
	juicefsGitMutateBound = 60 * time.Second
	// juicefsGitWaitDelay returns the caller after the bound expires even when
	// the killed process is still stuck in kernel I/O, exactly as juicefsSyncFS
	// returns while its native syncfs stays blocked.
	juicefsGitWaitDelay = 5 * time.Second
)

func juicefsGitBoundedContext(bound time.Duration) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), bound)
}

// juicefsGitBoundedCommand is the only constructor for a git process here. It
// pins the WaitDelay so a wedged mount cannot hold the caller forever.
func juicefsGitBoundedCommand(ctx context.Context, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.WaitDelay = juicefsGitWaitDelay
	return cmd
}

// juicefsGitSharedFSUncertain converts an expired shared-mount bound into the
// fenced "effect uncertain" result. A wedged client proves nothing about
// whether an earlier attempt already applied its effect, so an operation that
// could already have landed must not be reported as a definite failure.
// It deliberately keys on the expired deadline, never on plain cancellation:
// callers cancel the bound as soon as the call returns, so treating any
// non-nil ctx.Err() as uncertainty would fence every ordinary failure.
func juicefsGitSharedFSUncertain(ctx context.Context, boundary string, err error) error {
	if err != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return juicefsPostEffectUncertain(boundary, err)
	}
	return err
}

func juicefsGitRun(ctx context.Context, gitDir, workTree string, env []string, args ...string) ([]byte, error) {
	base := []string{"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.attributesfile=/dev/null", "--git-dir=" + gitDir, "--work-tree=" + workTree}
	cmd := juicefsGitBoundedCommand(ctx, append(base, args...)...)
	cmd.Env = juicefsGitEnvironment(env)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, errors.New("Git workspace command failed")
	}
	return out, nil
}

func juicefsGitHostRun(ctx context.Context, dir string, env []string, args ...string) ([]byte, error) {
	base := []string{"-C", dir, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.attributesfile=/dev/null"}
	cmd := juicefsGitBoundedCommand(ctx, append(base, args...)...)
	cmd.Env = juicefsGitEnvironment(env)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, errors.New("Git workspace command failed")
	}
	return out, nil
}

func juicefsGitEnsureBare(ctx context.Context, c juicefsConfig, projectID, organizationID string) (string, error) {
	if err := validateJuiceFSIDs(map[string]string{"project_id": projectID, "organization_id": organizationID}); err != nil {
		return "", err
	}
	bare, err := juicefsGitBareRepo(c, projectID)
	if err != nil {
		return "", err
	}
	if err := os.Mkdir(bare, 0o700); err != nil && !os.IsExist(err) {
		return "", errors.New("canonical Git project directory cannot be prepared")
	}
	// A prior version could have left a non-empty, unmarked bare directory only
	// after mutating Git state.  It cannot be safely attributed to this org, so
	// retain the CP fence rather than letting a new request adopt it. New code
	// always writes the marker before the first Git mutation.
	if _, err := os.Stat(juicefsGitProjectMarkerPath(bare)); os.IsNotExist(err) {
		entries, readErr := os.ReadDir(bare)
		if readErr != nil {
			return "", errors.New("canonical Git project directory cannot be inspected")
		}
		if len(entries) != 0 {
			return "", juicefsPostEffectUncertain("canonical Git project identity", errors.New("canonical Git project has unbound state"))
		}
	} else if err != nil {
		return "", errors.New("canonical Git project identity cannot be inspected")
	}
	if err := juicefsGitEnsureProjectMarker(bare, organizationID); err != nil {
		return "", err
	}
	if _, err := os.Stat(filepath.Join(bare, "HEAD")); err == nil {
		if err := juicefsGitSeedDefaultBranch(ctx, bare); err != nil {
			return "", juicefsPostEffectUncertain("canonical Git default branch", err)
		}
		return bare, nil
	} else if !os.IsNotExist(err) {
		return "", errors.New("canonical Git project cannot be inspected")
	}
	cmd := juicefsGitBoundedCommand(ctx, "init", "--bare", "--initial-branch=main", bare)
	cmd.Env = juicefsGitEnvironment(nil)
	if err := cmd.Run(); err != nil {
		return "", juicefsPostEffectUncertain("canonical Git repository initialization", errors.New("canonical Git repository initialization failed"))
	}
	// Initialize the project's default branch before any workspace branch is
	// created. This explicit system commit is project setup, not an automatic
	// commit for guest filesystem events.
	if err := juicefsGitSeedDefaultBranch(ctx, bare); err != nil {
		return "", juicefsPostEffectUncertain("canonical Git default branch", err)
	}
	return bare, nil
}

// juicefsGitOpenBare is the non-creating counterpart to ensureBare.  A
// retained-workspace delete may run on any compatible host, but it must never
// manufacture a canonical repository (or consume a project quota) merely
// because an old command was replayed after project cleanup.
func juicefsGitOpenBare(ctx context.Context, c juicefsConfig, projectID, organizationID string) (string, error) {
	if err := validateJuiceFSIDs(map[string]string{"project_id": projectID, "organization_id": organizationID}); err != nil {
		return "", err
	}
	bare, err := juicefsGitExistingBareRepo(c, projectID)
	if err != nil {
		return "", err
	}
	if _, err := os.Stat(filepath.Join(bare, "HEAD")); err != nil {
		if os.IsNotExist(err) {
			return "", errors.New("canonical Git project is absent")
		}
		return "", errors.New("canonical Git project cannot be inspected")
	}
	marker, err := os.ReadFile(juicefsGitProjectMarkerPath(bare))
	if err != nil || strings.TrimSpace(string(marker)) != organizationID {
		return "", errors.New("canonical Git project identity conflicts with organization")
	}
	check := juicefsGitBoundedCommand(ctx, "--git-dir="+bare, "rev-parse", "--verify", "refs/heads/main")
	check.Env = juicefsGitEnvironment(nil)
	if err := check.Run(); err != nil {
		return "", errors.New("canonical Git default branch is unavailable")
	}
	return bare, nil
}

func juicefsGitSeedDefaultBranch(ctx context.Context, bare string) error {
	check := juicefsGitBoundedCommand(ctx, "--git-dir="+bare, "rev-parse", "--verify", "refs/heads/main")
	check.Env = juicefsGitEnvironment(nil)
	if err := check.Run(); err == nil {
		return nil
	}
	tmp, err := os.MkdirTemp("", "platinum-juicefs-git-project-")
	if err != nil {
		return errors.New("canonical Git baseline cannot be prepared")
	}
	defer os.RemoveAll(tmp)
	if _, err := juicefsGitHostRun(ctx, tmp, nil, "init", "--initial-branch=main"); err != nil {
		return err
	}
	if _, err := juicefsGitHostRun(ctx, tmp, nil, "-c", "user.name=platinum:system", "-c", "user.email=system@platinum.invalid", "commit", "--allow-empty", "--no-gpg-sign", "-m", "Platinum project initialization"); err != nil {
		return err
	}
	env := []string{"GIT_CONFIG_COUNT=2", "GIT_CONFIG_KEY_0=remote.platinum.url", "GIT_CONFIG_VALUE_0=" + bare, "GIT_CONFIG_KEY_1=protocol.file.allow", "GIT_CONFIG_VALUE_1=always"}
	if _, err := juicefsGitHostRun(ctx, tmp, env, "push", "platinum", "HEAD:refs/heads/main"); err == nil {
		return nil
	}
	// A compatible host can win the same initialization race. Accept it only
	// after readback proves the canonical default ref now exists.
	check = juicefsGitBoundedCommand(ctx, "--git-dir="+bare, "rev-parse", "--verify", "refs/heads/main")
	check.Env = juicefsGitEnvironment(nil)
	if err := check.Run(); err == nil {
		return nil
	}
	return errors.New("canonical Git default branch cannot be initialized")
}

func createJuiceFSGitWorkspace(p juicefsGitRequest) (juicefsGitWorkspace, error) {
	if err := juicefsGitValidateRequest(p); err != nil {
		return juicefsGitWorkspace{}, err
	}
	c, err := juicefsConfigFromEnv()
	if err != nil {
		return juicefsGitWorkspace{}, err
	}
	if err = juicefsReady(c, p.NamespaceFingerprint); err != nil || !juicefsGitRuntimeHealthy(c) {
		return juicefsGitWorkspace{}, errors.New("Development JuiceFS Git capability is unavailable")
	}
	// Project quota and bare identity live in the shared hidden namespace. They
	// must be positively re-read before *every* create replay; a local state
	// file is neither cross-host authority nor proof that a prior partial
	// initialization still exists.
	if _, err := juicefsGitPrepareProject(c, p); err != nil {
		return juicefsGitWorkspace{}, err
	}
	bareCtx, cancelBare := juicefsGitBoundedContext(juicefsGitMutateBound)
	bare, err := juicefsGitEnsureBare(bareCtx, c, p.ProjectID, p.OrganizationID)
	cancelBare()
	if err != nil {
		return juicefsGitWorkspace{}, juicefsGitSharedFSUncertain(bareCtx, "canonical Git project preparation", err)
	}
	// Publish shared workspace ownership before either the guest worktree or
	// the hidden normal repository can be initialized.  A crash therefore
	// leaves a conservative, cross-host deletion fence rather than a guest
	// path being mistaken for ownership.
	gitDir, err := juicefsGitEnsureWorkspaceRegistry(c, p)
	if err != nil {
		return juicefsGitWorkspace{}, err
	}
	statePath := juicefsGitWorkspaceStatePath(p.WorkspaceID)
	var existing juicefsGitWorkspace
	if err := readJuiceFSJSON(statePath, &existing); err == nil {
		if existing.ProjectID != p.ProjectID || existing.OrganizationID != p.OrganizationID || existing.VolumeID != p.VolumeID || existing.SandboxID != p.SandboxID || existing.Branch != p.Branch || existing.State != "active" {
			return juicefsGitWorkspace{}, errors.New("Git workspace replay conflicts with durable identity")
		}
		// Re-open the exact shared worktree beneath the authorized volume. The
		// kernel descriptor rejects a deleted/replaced/symlinked worktree.
		export, exportErr := openJuiceFSGitWorkspace(c, p.OrganizationID, p.VolumeID, p.WorkspaceID)
		if exportErr != nil {
			return juicefsGitWorkspace{}, errors.New("Git workspace replay export is unavailable")
		}
		defer export.Close()
		dir, dirErr := juicefsGitWorkspacePath(export)
		if dirErr != nil {
			return juicefsGitWorkspace{}, dirErr
		}
		if _, statErr := os.Lstat(filepath.Join(dir, ".git")); statErr == nil || !os.IsNotExist(statErr) {
			return juicefsGitWorkspace{}, errors.New("Git workspace replay guest metadata cannot be verified")
		}
		gitDir, gitDirErr := juicefsGitExistingWorkspaceDir(c, p.ProjectID, p.WorkspaceID)
		if gitDirErr != nil {
			return juicefsGitWorkspace{}, gitDirErr
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		head, headErr := juicefsGitRun(ctx, gitDir, dir, nil, "rev-parse", "HEAD")
		if headErr != nil || strings.TrimSpace(string(head)) == "" || (existing.HeadCommit != "" && existing.HeadCommit != strings.TrimSpace(string(head))) {
			return juicefsGitWorkspace{}, errors.New("Git workspace replay head cannot be verified")
		}
		branch, branchErr := juicefsGitRun(ctx, gitDir, dir, nil, "rev-parse", "--abbrev-ref", "HEAD")
		if branchErr != nil || strings.TrimSpace(string(branch)) != p.Branch {
			return juicefsGitWorkspace{}, errors.New("Git workspace replay branch cannot be verified")
		}
		if _, bareErr := juicefsGitOpenBare(ctx, c, p.ProjectID, p.OrganizationID); bareErr != nil {
			return juicefsGitWorkspace{}, bareErr
		}
		existing.HeadCommit = strings.TrimSpace(string(head))
		return existing, nil
	} else if !os.IsNotExist(err) {
		return juicefsGitWorkspace{}, err
	}
	export, err := ensureJuiceFSGitWorkspace(c, p.OrganizationID, p.VolumeID, p.WorkspaceID)
	if err != nil {
		return juicefsGitWorkspace{}, err
	}
	defer export.Close()
	dir, err := juicefsGitWorkspacePath(export)
	if err != nil {
		return juicefsGitWorkspace{}, err
	}
	if _, err := os.Lstat(filepath.Join(dir, ".git")); err == nil {
		return juicefsGitWorkspace{}, errors.New("guest-visible Git metadata is not permitted")
	} else if !os.IsNotExist(err) {
		return juicefsGitWorkspace{}, errors.New("Git workspace metadata cannot be verified")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	// The registry file intentionally makes gitDir exist before initialization;
	// HEAD, not directory existence, is the durable bare-repository proof.
	if _, err = os.Stat(filepath.Join(gitDir, "HEAD")); os.IsNotExist(err) {
		init := juicefsGitBoundedCommand(ctx, "init", "--bare", "--initial-branch="+p.Branch, gitDir)
		init.Env = juicefsGitEnvironment(nil)
		if err = init.Run(); err != nil {
			return juicefsGitWorkspace{}, juicefsPostEffectUncertain("Git workspace metadata initialization", err)
		}
		if _, err = juicefsGitRun(ctx, gitDir, dir, nil, "config", "core.bare", "false"); err != nil {
			return juicefsGitWorkspace{}, juicefsPostEffectUncertain("Git workspace metadata configuration", err)
		}
	} else if err != nil {
		return juicefsGitWorkspace{}, errors.New("Git workspace metadata cannot be verified")
	}
	// Fetch by an ephemeral path argument, never `remote add`: guest-readable
	// .git/config has no usable host remote or JuiceFS root.
	//
	// A workspace's branch is a canonical project branch, so when one already
	// exists the workspace continues it rather than silently rewinding it to
	// the default branch. That is also what keeps the first checkpoint's
	// force-with-lease truthful: the lease names where the workspace believes
	// the canonical branch is, and a workspace that started from somewhere
	// else would never satisfy it.
	canonicalBranchRef := "refs/heads/" + p.Branch
	canonicalBranchExists := false
	if _, refErr := juicefsGitHostRun(ctx, bare, nil, "rev-parse", "--verify", canonicalBranchRef+"^{commit}"); refErr == nil {
		canonicalBranchExists = true
	}
	baseCommit := p.BaseCommit
	if baseCommit == "" {
		baseCommit = "refs/heads/main"
		if canonicalBranchExists {
			baseCommit = canonicalBranchRef
		}
	}
	if _, err = juicefsGitRun(ctx, gitDir, dir, []string{"GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=protocol.file.allow", "GIT_CONFIG_VALUE_0=always"}, "fetch", "--", bare, baseCommit); err != nil {
		return juicefsGitWorkspace{}, juicefsPostEffectUncertain("Git workspace fetch", err)
	}
	if _, err = juicefsGitRun(ctx, gitDir, dir, nil, "checkout", "-B", p.Branch, "FETCH_HEAD", "--"); err != nil {
		return juicefsGitWorkspace{}, juicefsPostEffectUncertain("Git workspace checkout", err)
	}
	// Publish the branch into the canonical repository. Until it exists there,
	// the project has no record of the branch — it is missing from the branch
	// listing, it cannot be merged, and every first checkpoint is rejected and
	// reported as a conflict because its force-with-lease names a commit for a
	// ref the canonical repository has never had. A branch resumed above is
	// already published, so this only ever creates a new one.
	if !canonicalBranchExists {
		publishEnv := []string{"GIT_CONFIG_COUNT=2", "GIT_CONFIG_KEY_0=remote.platinum.url", "GIT_CONFIG_VALUE_0=" + bare, "GIT_CONFIG_KEY_1=protocol.file.allow", "GIT_CONFIG_VALUE_1=always"}
		if _, err = juicefsGitRun(ctx, gitDir, dir, publishEnv, "push", "--atomic", "platinum", "HEAD:"+canonicalBranchRef, "--force-with-lease="+canonicalBranchRef+":"); err != nil {
			// The lease expects the branch to still be absent, so a concurrent
			// creator of the same branch loses here rather than overwriting it.
			if _, refErr := juicefsGitHostRun(ctx, bare, nil, "rev-parse", "--verify", canonicalBranchRef+"^{commit}"); refErr != nil {
				return juicefsGitWorkspace{}, juicefsPostEffectUncertain("Git workspace branch publication", err)
			}
			return juicefsGitWorkspace{}, errors.New("Git workspace branch was published by another writer")
		}
	}
	state := juicefsGitWorkspace{WorkspaceID: p.WorkspaceID, ProjectID: p.ProjectID, OrganizationID: p.OrganizationID, VolumeID: p.VolumeID, SandboxID: p.SandboxID, Branch: p.Branch, BaseCommit: p.BaseCommit, State: "active", OperationID: p.OperationID, UpdatedAt: time.Now().UTC()}
	if head, headErr := juicefsGitRun(ctx, gitDir, dir, nil, "rev-parse", "HEAD"); headErr == nil {
		state.HeadCommit = strings.TrimSpace(string(head))
		if state.BaseCommit == "" {
			state.BaseCommit = state.HeadCommit
		}
	}
	if err := writeJuiceFSJSON(statePath, state); err != nil {
		return juicefsGitWorkspace{}, juicefsPostEffectUncertain("Git workspace durable evidence", err)
	}
	return state, nil
}

func withJuiceFSGitWorkspace(p juicefsGitRequest, fn func(context.Context, string, string, juicefsGitWorkspace, string) (map[string]any, error)) (map[string]any, error) {
	if err := juicefsGitValidateRequest(p); err != nil {
		return nil, err
	}
	var state juicefsGitWorkspace
	if err := readJuiceFSJSON(juicefsGitWorkspaceStatePath(p.WorkspaceID), &state); err != nil {
		if !os.IsNotExist(err) {
			return nil, errors.New("Git workspace mapping is unavailable")
		}
		// Local JSON is recovery evidence/cache, never cross-host authority. A
		// compatible host can hydrate it from CP-fenced stable IDs and inspect the
		// normal clone already stored in the shared authorized workspace.
		state = juicefsGitWorkspace{WorkspaceID: p.WorkspaceID, ProjectID: p.ProjectID, OrganizationID: p.OrganizationID, VolumeID: p.VolumeID, SandboxID: p.SandboxID, Branch: p.Branch, BaseCommit: p.BaseCommit, HeadCommit: p.ExpectedHead, State: "active", OperationID: p.OperationID, UpdatedAt: time.Now().UTC()}
	}
	if state.ProjectID != p.ProjectID || state.OrganizationID != p.OrganizationID || state.VolumeID != p.VolumeID || state.SandboxID != p.SandboxID || state.Branch != p.Branch || (state.State != "active" && state.State != "conflicted") {
		return nil, errors.New("Git workspace identity conflicts with request")
	}
	c, err := juicefsConfigFromEnv()
	if err != nil || !juicefsGitRuntimeHealthy(c) || juicefsReady(c, p.NamespaceFingerprint) != nil {
		return nil, errors.New("Development JuiceFS Git capability is unavailable")
	}
	if err := juicefsGitRequireWorkspaceRegistry(c, p); err != nil {
		return nil, err
	}
	export, err := openJuiceFSGitWorkspace(c, p.OrganizationID, p.VolumeID, p.WorkspaceID)
	if err != nil {
		return nil, err
	}
	defer export.Close()
	dir, err := juicefsGitWorkspacePath(export)
	if err != nil {
		return nil, err
	}
	// This helper serves status/diff and existing-workspace mutations. The
	// project must already have been initialized by workspace create; never let
	// a read or an old-command replay manufacture a quota, bare repo, marker or
	// default branch.
	if err := juicefsGitVerifyProjectQuota(c, p); err != nil {
		return nil, err
	}
	bareCtx, cancelBare := juicefsGitBoundedContext(juicefsGitReadBound)
	bare, err := juicefsGitOpenBare(bareCtx, c, p.ProjectID, p.OrganizationID)
	cancelBare()
	if err != nil {
		return nil, err
	}
	gitDir, err := juicefsGitExistingWorkspaceDir(c, p.ProjectID, p.WorkspaceID)
	if err != nil {
		return nil, err
	}
	if _, err := os.Stat(filepath.Join(gitDir, "HEAD")); err != nil {
		return nil, errors.New("host-only Git metadata is unavailable")
	}
	if _, err := os.Lstat(filepath.Join(dir, ".git")); err == nil {
		return nil, errors.New("guest-visible Git metadata is not permitted")
	} else if !os.IsNotExist(err) {
		return nil, errors.New("Git workspace metadata cannot be verified")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	return fn(ctx, gitDir, dir, state, bare)
}

func juicefsGitReadOnly(p juicefsGitRequest, mode string) (map[string]any, error) {
	if mode == "log" || mode == "branches" {
		return juicefsGitProjectRead(p, mode)
	}
	return withJuiceFSGitWorkspace(p, func(ctx context.Context, gitDir, dir string, state juicefsGitWorkspace, _ string) (map[string]any, error) {
		var args []string
		switch mode {
		case "status":
			args = []string{"status", "--porcelain=v1"}
		case "diff":
			args = []string{"diff", "--no-ext-diff", "--stat"}
		default:
			return nil, errors.New("invalid Git read mode")
		}
		out, err := juicefsGitRun(ctx, gitDir, dir, nil, args...)
		if err != nil {
			return nil, err
		}
		if len(out) > 256*1024 {
			return nil, errors.New("Git response exceeds bounded workspace response")
		}
		return map[string]any{"workspaceId": state.WorkspaceID, mode: juicefsGitSanitizeOutput(out)}, nil
	})
}

// juicefsGitProjectRead deliberately reads canonical-bare state only. Retained
// workspaces outlive their sandbox and may be inspected from any fresh,
// compatible host without reviving or exporting their old guest worktree.
func juicefsGitProjectRead(p juicefsGitRequest, mode string) (map[string]any, error) {
	if err := juicefsGitValidateRequest(p); err != nil {
		return nil, err
	}
	c, err := juicefsConfigFromEnv()
	if err != nil || !juicefsGitRuntimeHealthy(c) || juicefsReady(c, p.NamespaceFingerprint) != nil {
		return nil, errors.New("Development JuiceFS Git capability is unavailable")
	}
	if err := juicefsGitVerifyProjectQuota(c, p); err != nil {
		return nil, err
	}
	bareCtx, cancelBare := juicefsGitBoundedContext(juicefsGitReadBound)
	bare, err := juicefsGitOpenBare(bareCtx, c, p.ProjectID, p.OrganizationID)
	cancelBare()
	if err != nil {
		return nil, err
	}
	ctx, cancel := juicefsGitBoundedContext(juicefsGitReadBound)
	defer cancel()
	var args []string
	switch mode {
	case "log":
		args = []string{"log", "--format=%H%x09%ct%x09%s", "-n", "50", "refs/heads/" + p.Branch}
	case "branches":
		// `for-each-ref` has its own format language, and %x09 is not part of
		// it: the branch listing carried the four characters "%x09" where every
		// caller expects the separator `log` above really does produce.
		args = []string{"for-each-ref", "--format=%(refname:short)\t%(objectname)", "refs/heads"}
	default:
		return nil, errors.New("invalid canonical Git read mode")
	}
	cmd := juicefsGitBoundedCommand(ctx, append([]string{"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.attributesfile=/dev/null", "--git-dir=" + bare}, args...)...)
	cmd.Env = juicefsGitEnvironment(nil)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, errors.New("canonical Git read failed")
	}
	if len(out) > 256*1024 {
		return nil, errors.New("Git response exceeds bounded workspace response")
	}
	return map[string]any{"workspaceId": p.WorkspaceID, mode: juicefsGitSanitizeOutput(out)}, nil
}

func juicefsGitSanitizeOutput(out []byte) string {
	// Git normally emits only relative names and commit metadata. Still remove
	// controls and host-only mount prefixes defensively before a result crosses
	// the agent boundary; bounded callers above cap the response.
	s := strings.ReplaceAll(string(out), "\x00", "")
	s = strings.ReplaceAll(s, "/var/lib/platinum/juicefs", "[host-path]")
	s = strings.Map(func(r rune) rune {
		if r == '\n' || r == '\t' || r >= 0x20 {
			return r
		}
		return -1
	}, s)
	return s
}

// A successful canonical push can race a host crash or a lost command response
// before the local workspace JSON/receipt is published. Persist operation
// identity in a hidden bare ref atomically with the target branch. Commit
// messages are tenant-controlled and are never completion authority.
func juicefsGitOperationToken(kind, stableID, operationID string) (string, error) {
	if err := validateSharedID("Git operation kind", kind); err != nil {
		return "", err
	}
	if err := validateSharedID("Git operation identity", stableID); err != nil {
		return "", err
	}
	if err := validateSharedID("Git operation id", operationID); err != nil {
		return "", err
	}
	return "Platinum-Operation: " + kind + "/" + stableID + "/" + operationID, nil
}

// juicefsGitOperationRef is an exact host-only proof, not a commit-message
// convention.  The operation ID is part of the hidden ref name so a tenant
// can never turn a known ID/token in a commit message into another command's
// completion evidence.
func juicefsGitOperationRef(kind, stableID, operationID string) (string, error) {
	if err := validateSharedID("Git operation kind", kind); err != nil {
		return "", err
	}
	if err := validateSharedID("Git operation identity", stableID); err != nil {
		return "", err
	}
	if err := validateSharedID("Git operation id", operationID); err != nil {
		return "", err
	}
	return "refs/platinum/operations/" + kind + "/" + stableID + "/" + operationID, nil
}

func juicefsGitCommitTree(ctx context.Context, bare, commit string) (string, error) {
	if len(commit) < 40 || len(commit) > 64 || strings.Trim(commit, "0123456789abcdefABCDEF") != "" {
		return "", errors.New("invalid canonical Git commit")
	}
	tree, err := juicefsGitHostRun(ctx, bare, nil, "rev-parse", commit+"^{tree}")
	if err != nil {
		return "", errors.New("canonical Git operation commit is unavailable")
	}
	return strings.TrimSpace(string(tree)), nil
}

func juicefsGitFindOperationCommit(ctx context.Context, bare, kind, stableID, operationID, expectedRef string) (string, string, bool, error) {
	ref, err := juicefsGitOperationRef(kind, stableID, operationID)
	if err != nil {
		return "", "", false, err
	}
	validateCommit := func(commit string) (string, string, bool, error) {
		if expectedRef != "" {
			if _, reachErr := juicefsGitHostRun(ctx, bare, nil, "merge-base", "--is-ancestor", commit, expectedRef); reachErr != nil {
				return "", "", false, errors.New("canonical Git operation commit is not reachable from its expected branch")
			}
		}
		tree, treeErr := juicefsGitCommitTree(ctx, bare, commit)
		if treeErr != nil {
			return "", "", false, treeErr
		}
		return commit, tree, true, nil
	}
	// The ref is written atomically with the target branch by the host-only
	// push below. It is trusted only after expected-branch reachability
	// readback; commit messages are tenant-controlled and never authority.
	if out, refErr := juicefsGitHostRun(ctx, bare, nil, "rev-parse", "--verify", ref+"^{commit}"); refErr == nil {
		return validateCommit(strings.TrimSpace(string(out)))
	}
	return "", "", false, nil
}

type juicefsGitAtomicPushFailure string

const (
	juicefsGitAtomicPushSucceeded  juicefsGitAtomicPushFailure = "succeeded"
	juicefsGitAtomicPushConflicted juicefsGitAtomicPushFailure = "conflicted"
	juicefsGitAtomicPushNoEffect   juicefsGitAtomicPushFailure = "no_effect"
)

// juicefsGitCanonicalRef reads a canonical ref without turning every git
// error into a missing ref. show-ref exit 1 is the sole proved-absent result;
// a timeout, corrupt repository, or other exit remains ambiguous.
func juicefsGitCanonicalRef(ctx context.Context, bare, ref string) (string, bool, error) {
	cmd := juicefsGitBoundedCommand(ctx, "-C", bare, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.attributesfile=/dev/null", "show-ref", "--verify", "--quiet", ref)
	cmd.Env = juicefsGitEnvironment(nil)
	if err := cmd.Run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
			return "", false, nil
		}
		return "", false, errors.New("canonical Git ref readback is unavailable")
	}
	out, err := juicefsGitHostRun(ctx, bare, nil, "rev-parse", "--verify", ref+"^{commit}")
	if err != nil {
		return "", false, errors.New("canonical Git ref commit readback is unavailable")
	}
	commit := strings.TrimSpace(string(out))
	if _, err := juicefsGitCommitTree(ctx, bare, commit); err != nil {
		return "", false, err
	}
	return commit, true, nil
}

// juicefsGitClassifyAtomicPushFailure turns the exact post-push canonical
// state into one of three safe outcomes. Atomic push success requires both
// refs at the intended commit; a missing operation ref plus a target differing
// from the force-with-lease expectation is a normal conflict. Any I/O failure
// or mixed state remains caller-visible post-effect uncertainty.
func juicefsGitClassifyAtomicPushFailure(ctx context.Context, bare, kind, stableID, operationID, targetRef, expectedHead, intendedCommit string) (string, string, juicefsGitAtomicPushFailure, error) {
	opRef, err := juicefsGitOperationRef(kind, stableID, operationID)
	if err != nil {
		return "", "", "", err
	}
	opCommit, opPresent, err := juicefsGitCanonicalRef(ctx, bare, opRef)
	if err != nil {
		return "", "", "", err
	}
	targetCommit, targetPresent, err := juicefsGitCanonicalRef(ctx, bare, targetRef)
	if err != nil {
		return "", "", "", err
	}
	if opPresent && opCommit == intendedCommit && targetPresent && targetCommit == intendedCommit {
		tree, err := juicefsGitCommitTree(ctx, bare, intendedCommit)
		if err != nil {
			return "", "", "", err
		}
		return intendedCommit, tree, juicefsGitAtomicPushSucceeded, nil
	}
	if !opPresent {
		if expectedHead == "" {
			if targetPresent {
				return "", "", juicefsGitAtomicPushConflicted, nil
			}
			return "", "", juicefsGitAtomicPushNoEffect, nil
		}
		if !targetPresent || targetCommit != expectedHead {
			return "", "", juicefsGitAtomicPushConflicted, nil
		}
		return "", "", juicefsGitAtomicPushNoEffect, nil
	}
	// A partial/mismatched hidden operation ref must never be promoted to a
	// completion or ordinary conflict: retain the exact operation fence.
	return "", "", "", errors.New("canonical Git atomic push outcome is ambiguous")
}

func juicefsGitRecordOperationCommit(ctx context.Context, bare, kind, stableID, operationID, commit string) error {
	ref, err := juicefsGitOperationRef(kind, stableID, operationID)
	if err != nil {
		return err
	}
	if _, err := juicefsGitCommitTree(ctx, bare, commit); err != nil {
		return err
	}
	if _, err := juicefsGitHostRun(ctx, bare, nil, "update-ref", ref, commit); err != nil {
		return errors.New("canonical Git operation ref cannot be recorded")
	}
	readback, err := juicefsGitHostRun(ctx, bare, nil, "rev-parse", "--verify", ref+"^{commit}")
	if err != nil || strings.TrimSpace(string(readback)) != commit {
		return errors.New("canonical Git operation ref readback failed")
	}
	return nil
}

func juicefsGitCheckpoint(p juicefsGitRequest) (map[string]any, error) {
	return withJuiceFSGitWorkspace(p, func(ctx context.Context, gitDir, dir string, state juicefsGitWorkspace, bare string) (map[string]any, error) {
		if p.CheckpointID == "" || validateSharedID("checkpoint_id", p.CheckpointID) != nil {
			return nil, errors.New("invalid Git checkpoint identity")
		}
		// Check the canonical operation marker before comparing the local HEAD.
		// A previous attempt may have pushed successfully and then lost its local
		// state/receipt write; returning that commit is the only safe replay.
		if commit, tree, found, err := juicefsGitFindOperationCommit(ctx, bare, "checkpoints", p.CheckpointID, p.OperationID, "refs/heads/"+p.Branch); err != nil {
			return nil, err
		} else if found {
			return juicefsGitFinalizeCheckpoint(ctx, gitDir, dir, state, p, commit, tree)
		}
		if p.ExpectedHead != "" && p.ExpectedHead != state.HeadCommit {
			return map[string]any{"workspaceId": state.WorkspaceID, "projectId": state.ProjectID, "checkpointId": p.CheckpointID, "conflicted": true}, nil
		}
		// The guest can keep writing while this command is in flight.  Never
		// validate paths in that mutable worktree and then have a later `git add`
		// read different bytes.  Build a host-only temporary index, validate the
		// blobs that index actually names, and keep that exact index through the
		// commit.  The normal workspace index and all canonical refs stay untouched
		// until validation and the atomic push have succeeded.
		checkpointIndexEnv, stagedTree, cleanupCheckpointIndex, err := juicefsGitPrepareCheckpointIndex(ctx, gitDir, dir)
		if err != nil {
			return nil, err
		}
		defer cleanupCheckpointIndex()
		name, email := "platinum:"+p.ActorID, p.ActorID+"@platinum.invalid"
		token, err := juicefsGitOperationToken("checkpoints", p.CheckpointID, p.OperationID)
		if err != nil {
			return nil, err
		}
		if _, err := juicefsGitRun(ctx, gitDir, dir, checkpointIndexEnv, "-c", "user.name="+name, "-c", "user.email="+email, "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", boundedJuicefsGitMessage(p.Message), "-m", token); err != nil {
			return nil, err
		}
		head, err := juicefsGitRun(ctx, gitDir, dir, nil, "rev-parse", "HEAD")
		if err != nil {
			return nil, err
		}
		headCommit := strings.TrimSpace(string(head))
		committedTree, err := juicefsGitRun(ctx, gitDir, dir, nil, "rev-parse", "HEAD^{tree}")
		if err != nil || strings.TrimSpace(string(committedTree)) != stagedTree {
			return nil, errors.New("Git checkpoint commit does not match its validated index")
		}
		env := []string{"GIT_CONFIG_COUNT=2", "GIT_CONFIG_KEY_0=remote.platinum.url", "GIT_CONFIG_VALUE_0=" + bare, "GIT_CONFIG_KEY_1=protocol.file.allow", "GIT_CONFIG_VALUE_1=always"}
		lease := "--force-with-lease=refs/heads/" + state.Branch + ":" + state.HeadCommit
		if state.HeadCommit == "" {
			lease = "--force-with-lease=refs/heads/" + state.Branch + ":"
		}
		opRef, err := juicefsGitOperationRef("checkpoints", p.CheckpointID, p.OperationID)
		if err != nil {
			return nil, err
		}
		if _, err := juicefsGitRun(ctx, gitDir, dir, env, "push", "--atomic", "platinum", "HEAD:refs/heads/"+state.Branch, "HEAD:"+opRef, lease); err != nil {
			commit, tree, outcome, readErr := juicefsGitClassifyAtomicPushFailure(ctx, bare, "checkpoints", p.CheckpointID, p.OperationID, "refs/heads/"+state.Branch, state.HeadCommit, headCommit)
			if readErr != nil {
				return nil, juicefsPostEffectUncertain("Git checkpoint push", readErr)
			}
			switch outcome {
			case juicefsGitAtomicPushSucceeded:
				return juicefsGitFinalizeCheckpoint(ctx, gitDir, dir, state, p, commit, tree)
			case juicefsGitAtomicPushConflicted:
				if rollbackErr := juicefsGitRollbackRejectedCheckpoint(ctx, gitDir, dir, state, headCommit); rollbackErr != nil {
					return nil, juicefsPostEffectUncertain("Git checkpoint rejected-push rollback", rollbackErr)
				}
				return map[string]any{"workspaceId": state.WorkspaceID, "projectId": state.ProjectID, "checkpointId": p.CheckpointID, "conflicted": true}, nil
			case juicefsGitAtomicPushNoEffect:
				if rollbackErr := juicefsGitRollbackRejectedCheckpoint(ctx, gitDir, dir, state, headCommit); rollbackErr != nil {
					return nil, juicefsPostEffectUncertain("Git checkpoint rejected-push rollback", rollbackErr)
				}
				return nil, errors.New("Git checkpoint canonical push was rejected")
			default:
				return nil, juicefsPostEffectUncertain("Git checkpoint push", err)
			}
		}
		return juicefsGitFinalizeCheckpoint(ctx, gitDir, dir, state, p, headCommit, stagedTree)
	})
}

func boundedJuicefsGitMessage(message string) string {
	message = strings.TrimSpace(message)
	if message == "" {
		return "Platinum workspace checkpoint"
	}
	if len(message) > 512 {
		return message[:512]
	}
	return message
}

func juicefsGitMaxFileBytes() int64 {
	max := int64(100 << 20)
	if raw := os.Getenv("PT_JUICEFS_GIT_MAX_FILE_BYTES"); raw != "" {
		if n, err := strconv.ParseInt(raw, 10, 64); err == nil && n > 0 {
			max = n
		}
	}
	return max
}

// juicefsGitPrepareCheckpointIndex returns a private host-owned index and the
// exact tree it names.  `git add -A` applies the repository's ignore rules and
// records symlinks as symlink blobs; validation then examines that immutable
// index/object view instead of consulting guest paths a second time.
func juicefsGitPrepareCheckpointIndex(ctx context.Context, gitDir, dir string) ([]string, string, func(), error) {
	privateDir, err := os.MkdirTemp(gitDir, ".checkpoint-index-")
	if err != nil {
		return nil, "", func() {}, errors.New("Git checkpoint index cannot be prepared")
	}
	cleanup := func() { _ = os.RemoveAll(privateDir) }
	indexEnv := []string{"GIT_INDEX_FILE=" + filepath.Join(privateDir, "index")}
	if _, err := juicefsGitRun(ctx, gitDir, dir, indexEnv, "read-tree", "HEAD"); err != nil {
		cleanup()
		return nil, "", func() {}, err
	}
	if _, err := juicefsGitRun(ctx, gitDir, dir, indexEnv, "add", "-A"); err != nil {
		cleanup()
		return nil, "", func() {}, err
	}
	juicefsGitCheckpointAfterStage()
	if err := juicefsGitValidateStagedRegularBlobs(ctx, gitDir, dir, indexEnv); err != nil {
		cleanup()
		return nil, "", func() {}, err
	}
	tree, err := juicefsGitRun(ctx, gitDir, dir, indexEnv, "write-tree")
	if err != nil || strings.TrimSpace(string(tree)) == "" {
		cleanup()
		return nil, "", func() {}, errors.New("Git checkpoint staged tree cannot be verified")
	}
	return indexEnv, strings.TrimSpace(string(tree)), cleanup, nil
}

// juicefsGitValidateStagedRegularBlobs enforces the ordinary-history limit on
// the precise blobs that a private checkpoint index will commit. Git stages a
// symlink as mode 120000, so it is deliberately not dereferenced or measured;
// ignored/generated paths are absent from this index after `git add -A`.
func juicefsGitValidateStagedRegularBlobs(ctx context.Context, gitDir, dir string, indexEnv []string) error {
	out, err := juicefsGitRun(ctx, gitDir, dir, indexEnv, "ls-files", "--stage", "-z")
	if err != nil {
		return err
	}
	max := juicefsGitMaxFileBytes()
	for _, entry := range strings.Split(string(out), "\x00") {
		if entry == "" {
			continue
		}
		meta, _, ok := strings.Cut(entry, "\t")
		fields := strings.Fields(meta)
		if !ok || len(fields) != 3 || fields[2] != "0" {
			return errors.New("Git checkpoint index contains an unsafe entry")
		}
		// Git's regular-file modes are normalized to these two values.  A
		// symlink is mode 120000 and a gitlink is 160000; neither is a regular
		// blob from the guest worktree for this file-size policy.
		if fields[0] != "100644" && fields[0] != "100755" {
			continue
		}
		objectID := fields[1]
		if (len(objectID) != 40 && len(objectID) != 64) || strings.Trim(objectID, "0123456789abcdefABCDEF") != "" {
			return errors.New("Git checkpoint index contains an invalid blob")
		}
		kind, kindErr := juicefsGitRun(ctx, gitDir, dir, indexEnv, "cat-file", "-t", objectID)
		if kindErr != nil || strings.TrimSpace(string(kind)) != "blob" {
			return errors.New("Git checkpoint index regular entry is not a blob")
		}
		size, sizeErr := juicefsGitRun(ctx, gitDir, dir, indexEnv, "cat-file", "-s", objectID)
		if sizeErr != nil {
			return errors.New("Git checkpoint index blob size is unavailable")
		}
		n, parseErr := strconv.ParseInt(strings.TrimSpace(string(size)), 10, 64)
		if parseErr != nil || n < 0 {
			return errors.New("Git checkpoint index blob size is invalid")
		}
		if n > max {
			return errors.New("Git workspace file exceeds ordinary-history size policy")
		}
	}
	return nil
}

// juicefsGitFinalizeCheckpoint first persists the canonical completion then
// refreshes the normal host-only workspace index from that exact commit. The
// latter keeps later status/diff operations correct without ever re-reading a
// guest file; if it cannot be rebuilt, replay re-enters through the hidden
// canonical operation ref and retries rather than claiming an unverified
// completion.
func juicefsGitFinalizeCheckpoint(ctx context.Context, gitDir, dir string, state juicefsGitWorkspace, p juicefsGitRequest, commit, tree string) (map[string]any, error) {
	state.HeadCommit, state.OperationID, state.UpdatedAt = commit, p.OperationID, time.Now().UTC()
	if err := writeJuiceFSJSON(juicefsGitWorkspaceStatePath(state.WorkspaceID), state); err != nil {
		return nil, juicefsPostEffectUncertain("Git checkpoint durable evidence", err)
	}
	if _, err := juicefsGitRun(ctx, gitDir, dir, nil, "read-tree", commit); err != nil {
		return nil, juicefsPostEffectUncertain("Git checkpoint workspace index", err)
	}
	indexTree, err := juicefsGitRun(ctx, gitDir, dir, nil, "write-tree")
	if err != nil || strings.TrimSpace(string(indexTree)) != tree {
		return nil, juicefsPostEffectUncertain("Git checkpoint workspace index", errors.New("Git checkpoint workspace index differs from canonical tree"))
	}
	return map[string]any{"workspaceId": state.WorkspaceID, "projectId": state.ProjectID, "checkpointId": p.CheckpointID, "branch": state.Branch, "commit": commit, "tree": tree}, nil
}

// juicefsGitRollbackRejectedCheckpoint repairs the local normal repository
// after the atomic canonical push is conclusively known to have had no effect
// (or to have conflicted). The private index commit advances local HEAD before
// that push, so returning directly would make status/retry compare guest files
// against an unpushed commit. This moves only host-only Git metadata back to
// the last durable workspace head: read-tree resets the normal index but never
// checks out, deletes, or otherwise changes guest files.
func juicefsGitRollbackRejectedCheckpoint(ctx context.Context, gitDir, dir string, state juicefsGitWorkspace, attemptedHead string) error {
	if state.HeadCommit == "" || attemptedHead == "" || state.Branch == "" {
		return errors.New("Git checkpoint rejected-push rollback lacks durable workspace identity")
	}
	durableTree, err := juicefsGitRun(ctx, gitDir, dir, nil, "rev-parse", "--verify", state.HeadCommit+"^{tree}")
	if err != nil || strings.TrimSpace(string(durableTree)) == "" {
		return errors.New("Git checkpoint rejected-push rollback durable head is unavailable")
	}
	currentHead, err := juicefsGitRun(ctx, gitDir, dir, nil, "rev-parse", "HEAD")
	if err != nil || strings.TrimSpace(string(currentHead)) != attemptedHead {
		return errors.New("Git checkpoint workspace head changed during rejected-push rollback")
	}
	branch, err := juicefsGitRun(ctx, gitDir, dir, nil, "rev-parse", "--abbrev-ref", "HEAD")
	if err != nil || strings.TrimSpace(string(branch)) != state.Branch {
		return errors.New("Git checkpoint workspace branch changed during rejected-push rollback")
	}
	// The expected old value prevents a concurrent local writer from being
	// clobbered. `HEAD` dereferences its normal branch ref; neither command
	// touches the guest worktree.
	if _, err := juicefsGitRun(ctx, gitDir, dir, nil, "update-ref", "HEAD", state.HeadCommit, attemptedHead); err != nil {
		return errors.New("Git checkpoint rejected-push rollback ref update failed")
	}
	rolledBackHead, err := juicefsGitRun(ctx, gitDir, dir, nil, "rev-parse", "HEAD")
	if err != nil || strings.TrimSpace(string(rolledBackHead)) != state.HeadCommit {
		return errors.New("Git checkpoint rejected-push rollback ref readback failed")
	}
	if _, err := juicefsGitRun(ctx, gitDir, dir, nil, "read-tree", state.HeadCommit); err != nil {
		return errors.New("Git checkpoint rejected-push rollback index update failed")
	}
	indexTree, err := juicefsGitRun(ctx, gitDir, dir, nil, "write-tree")
	if err != nil || strings.TrimSpace(string(indexTree)) != strings.TrimSpace(string(durableTree)) {
		return errors.New("Git checkpoint rejected-push rollback index readback failed")
	}
	return nil
}

func juicefsGitDelete(p juicefsGitRequest, retainUntil time.Time) (map[string]any, error) {
	if err := juicefsGitValidateRequest(p); err != nil {
		return nil, err
	}
	c, err := juicefsConfigFromEnv()
	if err != nil || !juicefsGitRuntimeHealthy(c) || juicefsReady(c, p.NamespaceFingerprint) != nil {
		return nil, errors.New("Development JuiceFS Git capability is unavailable")
	}
	// Bare identity is enough for retained deletion. Never require the old
	// sandbox/worktree to still exist merely to update retention metadata.
	bareCtx, cancelBare := juicefsGitBoundedContext(juicefsGitReadBound)
	_, bareErr := juicefsGitOpenBare(bareCtx, c, p.ProjectID, p.OrganizationID)
	cancelBare()
	// A workspace whose create failed before the canonical repository existed
	// has no bare identity to prove, and demanding one made it undeletable
	// forever — which permanently strands its sandbox, because a sandbox may
	// own only one live workspace. Accept the missing project only when the
	// whole project namespace is positively absent: there is then no hidden
	// metadata to reach, no other tenant's repository to confuse it with, and
	// no project quota to account against. Any other identity failure, an
	// absence that cannot be proven included, still refuses.
	uninitializedProject := false
	if bareErr != nil {
		absent, absentErr := juicefsConfinedRelativeAbsent(c, []string{"system", "git", p.ProjectID + ".git"})
		if absentErr != nil || !absent {
			return nil, bareErr
		}
		uninitializedProject = true
	}
	var state juicefsGitWorkspace
	stateLoaded := true
	if err := readJuiceFSJSON(juicefsGitWorkspaceStatePath(p.WorkspaceID), &state); err != nil {
		if !os.IsNotExist(err) {
			return nil, errors.New("Git workspace mapping is unavailable")
		}
		stateLoaded = false
		state = juicefsGitWorkspace{WorkspaceID: p.WorkspaceID, ProjectID: p.ProjectID, OrganizationID: p.OrganizationID, VolumeID: p.VolumeID, SandboxID: p.SandboxID, Branch: p.Branch, BaseCommit: p.BaseCommit, HeadCommit: p.ExpectedHead, State: "retained"}
	}
	if !juicefsGitWorkspaceMatchesDeleteRequest(state, p) {
		return nil, errors.New("Git workspace identity conflicts with request")
	}
	var durableState *juicefsGitWorkspace
	if stateLoaded {
		durableState = &state
	}
	if err := juicefsGitDeleteRegistryPreflight(c, p, durableState); err != nil {
		return nil, err
	}
	if p.Purge {
		// CP dispatches purge only after the exact dedicated virtio-fs
		// attachment reached detached. A host-side recheck cannot prove the
		// guest lifecycle, but descriptor-confined deletion ensures a stale
		// host command cannot reach a sibling workspace or `/system` project.
		if err := juicefsPurgeGitWorkspace(c, p.OrganizationID, p.VolumeID, p.ProjectID, p.WorkspaceID); err != nil {
			return nil, juicefsPostEffectUncertain("Git workspace purge", err)
		}
		// Purge must not merely move workspace bytes into JuiceFS Trash. The
		// confined skip-trash cleanup above is followed by an exact quota/summary
		// readback. We deliberately do not put these values in the delete result;
		// CP consumes project usage only through the separate evidence command.
		// An absent project has no directory to summarize and no quota to read
		// back, so requiring the readback would only reintroduce the refusal.
		if !uninitializedProject {
			if _, err := juicefsGitProjectEvidence(c, p); err != nil {
				return nil, juicefsPostEffectUncertain("Git workspace purge accounting", err)
			}
		}
		if err := os.Remove(juicefsGitWorkspaceStatePath(p.WorkspaceID)); err != nil && !os.IsNotExist(err) {
			return nil, juicefsPostEffectUncertain("Git workspace purge durable evidence", err)
		}
		return map[string]any{"workspaceId": p.WorkspaceID, "projectId": p.ProjectID, "deleted": true}, nil
	}
	state.State, state.RetainUntil, state.OperationID, state.UpdatedAt = "retained", retainUntil.UTC(), p.OperationID, time.Now().UTC()
	if err := writeJuiceFSJSON(juicefsGitWorkspaceStatePath(p.WorkspaceID), state); err != nil {
		return nil, juicefsPostEffectUncertain("Git workspace retention durable evidence", err)
	}
	return map[string]any{"workspaceId": p.WorkspaceID, "projectId": p.ProjectID, "retained": true}, nil
}

// juicefsGitMerge is an explicit project operation. It uses an ephemeral
// host-only repository and a force-with-lease push, so two branch merges can
// never silently overwrite each other. A conflict leaves the canonical bare
// repo untouched and is returned to the caller for resolution.
func juicefsGitMerge(p juicefsGitRequest, sourceBranch, targetBranch, expectedTarget string) (map[string]any, error) {
	if err := juicefsGitValidateProjectRequest(p); err != nil {
		return nil, err
	}
	if err := validateSharedID("source_branch", sourceBranch); err != nil {
		return nil, err
	}
	if err := validateSharedID("target_branch", targetBranch); err != nil {
		return nil, err
	}
	c, err := juicefsConfigFromEnv()
	if err != nil || !juicefsGitRuntimeHealthy(c) {
		return nil, errors.New("Development JuiceFS Git capability is unavailable")
	}
	if err = juicefsReady(c, p.NamespaceFingerprint); err != nil {
		return nil, err
	}
	if _, err := juicefsGitPrepareProject(c, p); err != nil {
		return nil, err
	}
	bareCtx, cancelBare := juicefsGitBoundedContext(juicefsGitMutateBound)
	bare, err := juicefsGitEnsureBare(bareCtx, c, p.ProjectID, p.OrganizationID)
	cancelBare()
	if err != nil {
		return nil, juicefsGitSharedFSUncertain(bareCtx, "canonical Git project preparation", err)
	}
	if p.MergeID == "" || validateSharedID("merge_id", p.MergeID) != nil {
		return nil, errors.New("invalid Git merge identity")
	}
	findCtx, cancelFind := juicefsGitBoundedContext(juicefsGitReadBound)
	replayCommit, replayTree, found, findErr := juicefsGitFindOperationCommit(findCtx, bare, "merges", p.MergeID, p.OperationID, "refs/heads/"+targetBranch)
	cancelFind()
	if findErr != nil {
		// This probe is how an already-applied merge is recognized. A bound
		// that expired against a wedged mount cannot distinguish "not merged"
		// from "merged by an earlier attempt", so it stays fenced.
		return nil, juicefsGitSharedFSUncertain(findCtx, "Git merge replay probe", findErr)
	} else if found {
		return map[string]any{"projectId": p.ProjectID, "mergeId": p.MergeID, "sourceBranch": sourceBranch, "targetBranch": targetBranch, "commit": replayCommit, "tree": replayTree, "merged": true}, nil
	}
	base, err := juicefsResetGitMergeScratch(p.OperationID)
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(base)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	if _, err = juicefsGitHostRun(ctx, base, nil, "init", "--initial-branch="+targetBranch); err != nil {
		return nil, err
	}
	env := []string{"GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=protocol.file.allow", "GIT_CONFIG_VALUE_0=always"}
	if _, err = juicefsGitHostRun(ctx, base, env, "fetch", "--", bare, "refs/heads/"+sourceBranch+":refs/remotes/platinum/"+sourceBranch, "refs/heads/"+targetBranch+":refs/remotes/platinum/"+targetBranch); err != nil {
		return nil, errors.New("Git merge branches are unavailable")
	}
	if _, err = juicefsGitHostRun(ctx, base, nil, "checkout", "-B", targetBranch, "refs/remotes/platinum/"+targetBranch, "--"); err != nil {
		return nil, err
	}
	head, err := juicefsGitHostRun(ctx, base, nil, "rev-parse", "HEAD")
	if err != nil {
		return nil, err
	}
	if expectedTarget != "" && strings.TrimSpace(string(head)) != expectedTarget {
		return map[string]any{"projectId": p.ProjectID, "mergeId": p.MergeID, "sourceBranch": sourceBranch, "targetBranch": targetBranch, "conflicted": true}, nil
	}
	name, email := "platinum:"+p.ActorID, p.ActorID+"@platinum.invalid"
	// Split merge and commit so the host-only operation token is embedded in
	// the canonical commit before it is pushed. A simple post-merge ref is not
	// enough: a crash between branch push and ref update would otherwise make
	// the next retry report a false conflict.
	//
	// `merge` needs the identity too, even with --no-commit: Git resolves the
	// committer before it will record a merge at all, and the environment here
	// deliberately has no system, global or user config to fall back on. Giving
	// it only to `commit` made every merge die on "unable to auto-detect email
	// address" — and that failure is indistinguishable here from a real
	// conflict, so every merge was reported to the caller as conflicted.
	identity := []string{"-c", "user.name=" + name, "-c", "user.email=" + email}
	if _, err = juicefsGitHostRun(ctx, base, nil, append(identity, "merge", "--no-ff", "--no-commit", "refs/remotes/platinum/"+sourceBranch)...); err != nil {
		_, _ = juicefsGitHostRun(ctx, base, nil, "merge", "--abort")
		return map[string]any{"projectId": p.ProjectID, "mergeId": p.MergeID, "sourceBranch": sourceBranch, "targetBranch": targetBranch, "conflicted": true}, nil
	}
	token, tokenErr := juicefsGitOperationToken("merges", p.MergeID, p.OperationID)
	if tokenErr != nil {
		_, _ = juicefsGitHostRun(ctx, base, nil, "merge", "--abort")
		return nil, tokenErr
	}
	if _, err = juicefsGitHostRun(ctx, base, nil, "-c", "user.name="+name, "-c", "user.email="+email, "-c", "commit.gpgSign=false", "commit", "--no-gpg-sign", "-m", boundedJuicefsGitMessage(p.Message), "-m", token); err != nil {
		_, _ = juicefsGitHostRun(ctx, base, nil, "merge", "--abort")
		return nil, err
	}
	merged, err := juicefsGitHostRun(ctx, base, nil, "rev-parse", "HEAD")
	if err != nil {
		return nil, err
	}
	lease := "--force-with-lease=refs/heads/" + targetBranch + ":" + strings.TrimSpace(string(head))
	pushEnv := []string{"GIT_CONFIG_COUNT=2", "GIT_CONFIG_KEY_0=remote.platinum.url", "GIT_CONFIG_VALUE_0=" + bare, "GIT_CONFIG_KEY_1=protocol.file.allow", "GIT_CONFIG_VALUE_1=always"}
	opRef, err := juicefsGitOperationRef("merges", p.MergeID, p.OperationID)
	if err != nil {
		return nil, err
	}
	if _, err = juicefsGitHostRun(ctx, base, pushEnv, "push", "--atomic", "platinum", "HEAD:refs/heads/"+targetBranch, "HEAD:"+opRef, lease); err != nil {
		commit, tree, outcome, readErr := juicefsGitClassifyAtomicPushFailure(ctx, bare, "merges", p.MergeID, p.OperationID, "refs/heads/"+targetBranch, strings.TrimSpace(string(head)), strings.TrimSpace(string(merged)))
		if readErr != nil {
			return nil, juicefsPostEffectUncertain("Git merge push", readErr)
		}
		switch outcome {
		case juicefsGitAtomicPushSucceeded:
			return map[string]any{"projectId": p.ProjectID, "mergeId": p.MergeID, "sourceBranch": sourceBranch, "targetBranch": targetBranch, "commit": commit, "tree": tree, "merged": true}, nil
		case juicefsGitAtomicPushConflicted:
			return map[string]any{"projectId": p.ProjectID, "mergeId": p.MergeID, "sourceBranch": sourceBranch, "targetBranch": targetBranch, "conflicted": true}, nil
		case juicefsGitAtomicPushNoEffect:
			return nil, errors.New("Git merge canonical push was rejected")
		default:
			return nil, juicefsPostEffectUncertain("Git merge push", err)
		}
	}
	tree, err := juicefsGitHostRun(ctx, base, nil, "rev-parse", "HEAD^{tree}")
	if err != nil {
		return nil, juicefsPostEffectUncertain("Git merge canonical readback", err)
	}
	return map[string]any{"projectId": p.ProjectID, "mergeId": p.MergeID, "sourceBranch": sourceBranch, "targetBranch": targetBranch, "commit": strings.TrimSpace(string(merged)), "tree": strings.TrimSpace(string(tree)), "merged": true}, nil
}

// errJuiceFSGitBranchMoved reports that the canonical branch is neither where
// the workspace last left it nor already at the requested commit. That is a
// product-visible conflict for the caller to resolve, never a host fault.
var errJuiceFSGitBranchMoved = errors.New("canonical Git branch moved under the workspace")

// juicefsGitRewindCanonicalBranch points the project's branch at an earlier
// checkpoint, under a lease on the exact commit the workspace believes the
// branch holds. Already being at the target is success, so a replayed restore
// is idempotent rather than a false conflict.
func juicefsGitRewindCanonicalBranch(ctx context.Context, gitDir, dir, bare string, state juicefsGitWorkspace, commit string) error {
	ref := "refs/heads/" + state.Branch
	current, err := juicefsGitHostRun(ctx, bare, nil, "rev-parse", "--verify", ref+"^{commit}")
	if err != nil {
		return errors.New("canonical Git branch is unavailable for restore")
	}
	canonical := strings.TrimSpace(string(current))
	if canonical == commit {
		return nil
	}
	if canonical != state.HeadCommit {
		return errJuiceFSGitBranchMoved
	}
	env := []string{"GIT_CONFIG_COUNT=2", "GIT_CONFIG_KEY_0=remote.platinum.url", "GIT_CONFIG_VALUE_0=" + bare, "GIT_CONFIG_KEY_1=protocol.file.allow", "GIT_CONFIG_VALUE_1=always"}
	if _, err := juicefsGitRun(ctx, gitDir, dir, env, "push", "--atomic", "platinum", commit+":"+ref, "--force-with-lease="+ref+":"+canonical); err != nil {
		readback, readErr := juicefsGitHostRun(ctx, bare, nil, "rev-parse", "--verify", ref+"^{commit}")
		if readErr != nil {
			return juicefsPostEffectUncertain("Git workspace restore canonical rewind", err)
		}
		if strings.TrimSpace(string(readback)) == commit {
			return nil
		}
		return errJuiceFSGitBranchMoved
	}
	return nil
}

func juicefsGitRestore(p juicefsGitRequest, commit string) (map[string]any, error) {
	if commit == "" || len(commit) > 128 || strings.ContainsAny(commit, "\r\n\x00 ") {
		return nil, errors.New("invalid Git checkpoint commit")
	}
	return withJuiceFSGitWorkspace(p, func(ctx context.Context, gitDir, dir string, state juicefsGitWorkspace, bare string) (map[string]any, error) {
		if p.ExpectedHead != "" && p.ExpectedHead != state.HeadCommit {
			return map[string]any{"workspaceId": state.WorkspaceID, "projectId": state.ProjectID, "checkpointId": p.CheckpointID, "conflicted": true}, nil
		}
		if _, err := juicefsGitRun(ctx, gitDir, dir, nil, "cat-file", "-e", commit+"^{commit}"); err != nil {
			return nil, errors.New("Git checkpoint commit is unavailable")
		}
		// Move the canonical branch back with the worktree. A restore that only
		// rewound local HEAD left the project's branch ahead of the workspace,
		// and every later checkpoint was then rejected and reported as a
		// conflict, because its force-with-lease named a commit the branch no
		// longer pointed at. The rewound checkpoints are not lost: each one is
		// pinned by the durable operation ref its push wrote atomically.
		if err := juicefsGitRewindCanonicalBranch(ctx, gitDir, dir, bare, state, commit); err != nil {
			if errors.Is(err, errJuiceFSGitBranchMoved) {
				return map[string]any{"workspaceId": state.WorkspaceID, "projectId": state.ProjectID, "checkpointId": p.CheckpointID, "conflicted": true}, nil
			}
			return nil, err
		}
		if _, err := juicefsGitRun(ctx, gitDir, dir, nil, "reset", "--hard", commit); err != nil {
			return nil, juicefsPostEffectUncertain("Git workspace restore reset", err)
		}
		// reset --hard leaves untracked and ignored files behind. A restore is
		// an exact worktree replacement, not merely a HEAD move, so clean those
		// entries through the already-confined Git worktree before recording any
		// success. Git itself refuses to traverse outside the worktree; no guest
		// pathname is passed to a host filesystem syscall here.
		// Two force flags are required before Git will remove an untracked
		// nested repository. Leaving one behind would make a restore appear
		// clean in ordinary porcelain while executable contents still differ.
		if _, err := juicefsGitRun(ctx, gitDir, dir, nil, "clean", "-ffdx"); err != nil {
			return nil, juicefsPostEffectUncertain("Git workspace restore cleanup", err)
		}
		targetTree, err := juicefsGitRun(ctx, gitDir, dir, nil, "rev-parse", commit+"^{tree}")
		if err != nil {
			return nil, juicefsPostEffectUncertain("Git workspace restore target tree", err)
		}
		tree, err := juicefsGitRun(ctx, gitDir, dir, nil, "write-tree")
		if err != nil || strings.TrimSpace(string(tree)) != strings.TrimSpace(string(targetTree)) {
			return nil, juicefsPostEffectUncertain("Git workspace restore readback", err)
		}
		status, err := juicefsGitRun(ctx, gitDir, dir, nil, "status", "--porcelain=v1", "--ignored")
		if err != nil || strings.TrimSpace(string(status)) != "" {
			return nil, juicefsPostEffectUncertain("Git workspace restore cleanliness", err)
		}
		state.HeadCommit, state.OperationID, state.UpdatedAt = commit, p.OperationID, time.Now().UTC()
		if err := writeJuiceFSJSON(juicefsGitWorkspaceStatePath(state.WorkspaceID), state); err != nil {
			return nil, juicefsPostEffectUncertain("Git workspace restore durable evidence", err)
		}
		return map[string]any{"workspaceId": state.WorkspaceID, "projectId": state.ProjectID, "checkpointId": p.CheckpointID, "branch": state.Branch, "commit": commit, "tree": strings.TrimSpace(string(tree)), "restored": true}, nil
	})
}

func juicefsGitWorkspaceResult(state juicefsGitWorkspace) map[string]any {
	var base any = nil
	if state.BaseCommit != "" {
		base = state.BaseCommit
	}
	return map[string]any{"workspaceId": state.WorkspaceID, "projectId": state.ProjectID, "volumeId": state.VolumeID, "sandboxId": state.SandboxID, "branch": state.Branch, "baseCommit": base, "headCommit": state.HeadCommit}
}
