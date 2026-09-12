package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type juicefsSnapshotDeleteRuntime struct {
	namespace      func(juicefsVolumeRequest, bool) (juicefsConfig, error)
	rootGeneration func(juicefsConfig) (string, error)
	hydrate        func(juicefsConfig, juicefsVolumeRequest, bool) error
	read           func(juicefsConfig, string, string, string) (juicefsSnapshotState, error)
	save           func(juicefsConfig, juicefsSnapshotState) error
	targets        func(juicefsConfig, juicefsVolumeRequest, string) ([]string, error)
	remove         func(juicefsConfig, string) error
	quotaRemoved   func(juicefsConfig, string) error
}

var juicefsSnapshotDeleteRuntimeOperations = juicefsSnapshotDeleteRuntime{
	namespace: juicefsDeleteNamespace, rootGeneration: juicefsDeleteRootGeneration,
	hydrate: func(c juicefsConfig, p juicefsVolumeRequest, recovery bool) error {
		_, err := hydrateJuiceFSVolumeForRequestWithRootRecovery(c, p, true, recovery)
		return err
	},
	read: readJuiceFSSnapshotState, save: writeJuiceFSSnapshotState,
	targets: juicefsSnapshotDeleteTargets, remove: juicefsRemoveSnapshotDeletePath,
	quotaRemoved: juicefsQuotaPathRemoved,
}

// Return only the canonical immutable snapshot and its private clone stages.
// An unreadable or non-directory stage is uncertainty, not an empty inventory.
func juicefsSnapshotDeleteTargets(c juicefsConfig, p juicefsVolumeRequest, snapshotID string) ([]string, error) {
	target := juicefsVersionDir(c, p.OrganizationID, p.VolumeID, snapshotID)
	var targets []string
	if st, err := os.Lstat(target); err == nil {
		if !st.IsDir() || st.Mode()&os.ModeSymlink != 0 {
			return nil, errors.New("snapshot deletion target is not a confined directory")
		}
		targets = append(targets, target)
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	parent := filepath.Dir(target)
	entries, err := os.ReadDir(parent)
	if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	for _, entry := range entries {
		if !strings.HasPrefix(entry.Name(), ".staging-"+snapshotID+"-") {
			continue
		}
		if !entry.IsDir() || entry.Type()&os.ModeSymlink != 0 {
			return nil, errors.New("snapshot deletion stage inventory is uncertain")
		}
		targets = append(targets, filepath.Join(parent, entry.Name()))
	}
	return targets, nil
}

type juicefsQuotaDirectoryDeleteRuntime struct {
	quotaRemoved func(juicefsConfig, string) error
	quotaDelete  func(juicefsConfig, string) error
	remove       func(juicefsConfig, string) error
	absent       func(string) (bool, error)
}

var juicefsSnapshotDeletePathRuntime = juicefsQuotaDirectoryDeleteRuntime{
	quotaRemoved: juicefsQuotaPathRemoved, quotaDelete: juicefsDeleteQuotaPath,
	remove: juicefsRmrSkipTrash,
	absent: func(path string) (bool, error) {
		_, err := os.Lstat(path)
		if os.IsNotExist(err) {
			return true, nil
		}
		return false, err
	},
}

func juicefsRemoveSnapshotDeletePath(c juicefsConfig, target string) error {
	rel, err := filepath.Rel(c.MountRoot, target)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return errors.New("snapshot cleanup target escapes its namespace")
	}
	internal := "/" + filepath.ToSlash(rel)
	ops := juicefsSnapshotDeletePathRuntime
	if ops.quotaRemoved(c, internal) != nil {
		deleteErr := ops.quotaDelete(c, internal)
		if err := ops.quotaRemoved(c, internal); err != nil {
			return juicefsPostEffectUncertain("snapshot quota removal", errors.Join(deleteErr, err))
		}
	}
	removeErr := ops.remove(c, target)
	absent, err := ops.absent(target)
	if err != nil || !absent {
		return juicefsPostEffectUncertain("snapshot directory removal", errors.Join(removeErr, err))
	}
	if err := ops.quotaRemoved(c, internal); err != nil {
		return juicefsPostEffectUncertain("snapshot final quota proof", err)
	}
	return nil
}

func juicefsSnapshotDeleteIdentity(state juicefsSnapshotState, p juicefsVolumeRequest, snapshotID string) bool {
	return state.VolumeID == p.VolumeID && state.OrganizationID == p.OrganizationID && state.SnapshotID == snapshotID && state.NamespaceFingerprint == p.NamespaceFingerprint
}

func juicefsSnapshotDeleteLeaseMatches(state juicefsSnapshotState, p juicefsVolumeRequest, snapshotID string) bool {
	return juicefsSnapshotDeleteIdentity(state, p, snapshotID) && state.OperationID == p.OperationID && state.CheckpointLeaseID == p.CheckpointLeaseID && state.QuotaBytes == p.QuotaBytes && state.InodeQuota == p.InodeQuota && (state.DeleteVolumeGeneration == "" || state.DeleteVolumeGeneration == p.VolumeGeneration)
}

func juicefsRunSnapshotDelete(p juicefsVolumeRequest, snapshotID string, replay bool) error {
	if err := p.validated(true); err != nil {
		return err
	}
	if err := validateSharedID("snapshot_id", snapshotID); err != nil {
		return err
	}
	if p.CheckpointLeaseID == "" || validateSharedID("checkpoint_lease_id", p.CheckpointLeaseID) != nil {
		return errors.New("JuiceFS snapshot delete requires a valid exclusive checkpoint lease")
	}
	unlock := juicefsAttachmentLock("snapshot-delete/" + p.VolumeID + "/" + snapshotID)
	defer unlock()
	ops := juicefsSnapshotDeleteRuntimeOperations
	c, err := ops.namespace(p, replay)
	if err != nil {
		return err
	}
	generation, err := ops.rootGeneration(c)
	if err != nil {
		return err
	}
	prior, priorErr := ops.read(c, p.OrganizationID, p.VolumeID, snapshotID)
	if priorErr != nil && !os.IsNotExist(priorErr) {
		return errors.New("JuiceFS snapshot evidence is unreadable")
	}
	if priorErr == nil && !juicefsSnapshotDeleteIdentity(prior, p, snapshotID) {
		return errors.New("JuiceFS snapshot evidence conflicts with delete request")
	}
	if replay && (priorErr != nil || (prior.State != "deleting" && prior.State != "deleted") || !juicefsSnapshotDeleteLeaseMatches(prior, p, snapshotID)) {
		return errors.New("snapshot delete reconstruction lacks exact durable mutation authority")
	}
	if prior.State == "deleting" && !juicefsSnapshotDeleteLeaseMatches(prior, p, snapshotID) {
		return errors.New("snapshot deletion is owned by another exact operation and lease")
	}
	if priorErr == nil && prior.State != "ready" && prior.State != "cloning" && prior.State != "publishing" && prior.State != "deleting" && prior.State != "deleted" {
		return errors.New("JuiceFS snapshot state is not safely removable")
	}
	targets, err := ops.targets(c, p, snapshotID)
	if err != nil {
		return err
	}
	target := juicefsVersionDir(c, p.OrganizationID, p.VolumeID, snapshotID)
	if os.IsNotExist(priorErr) {
		for _, path := range targets {
			if path == target {
				return errors.New("JuiceFS published snapshot lacks canonical completion evidence")
			}
		}
	}
	if replay && prior.State == "deleted" && len(targets) != 0 {
		return errors.New("completed snapshot deletion namespace unexpectedly exists")
	}
	if prior.State != "deleted" || !replay {
		if err := ops.hydrate(c, p, replay); err != nil {
			return err
		}
		deleting := juicefsSnapshotState{VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, SnapshotID: snapshotID, OperationID: p.OperationID, NamespaceFingerprint: p.NamespaceFingerprint, CheckpointLeaseID: p.CheckpointLeaseID, DeleteVolumeGeneration: p.VolumeGeneration, QuotaBytes: p.QuotaBytes, InodeQuota: p.InodeQuota, SourceGeneration: prior.SourceGeneration, State: "deleting", UpdatedAt: time.Now().UTC()}
		if err := ops.save(c, deleting); err != nil {
			return err
		}
		for _, path := range targets {
			if err := ops.remove(c, path); err != nil {
				return err
			}
		}
		prior = deleting
	}
	targets, err = ops.targets(c, p, snapshotID)
	if err != nil || len(targets) != 0 {
		return juicefsPostEffectUncertain("snapshot final namespace proof", err)
	}
	if err := ops.quotaRemoved(c, juicefsVersionInternalPath(p.OrganizationID, p.VolumeID, snapshotID)); err != nil {
		return juicefsPostEffectUncertain("snapshot final quota proof", err)
	}
	current, err := ops.rootGeneration(c)
	if err != nil || current != generation {
		return juicefsPostEffectUncertain("snapshot delete root generation changed", err)
	}
	if prior.State != "deleted" {
		prior.State, prior.UpdatedAt = "deleted", time.Now().UTC()
		if err := ops.save(c, prior); err != nil {
			return juicefsPostEffectUncertain("snapshot delete durable evidence", err)
		}
	}
	return nil
}

func juicefsReconstructSnapshotDelete(r juicefsOperationReceipt) (map[string]any, error) {
	p := juicefsDeleteRequestFromReceipt(r)
	p.CheckpointLeaseID = r.CheckpointLeaseID
	if err := juicefsRunSnapshotDelete(p, r.SnapshotID, true); err != nil {
		return nil, err
	}
	return map[string]any{"volumeId": r.VolumeID, "snapshotId": r.SnapshotID, "volumeGeneration": r.VolumeGeneration, "deleted": true}, nil
}
