package main

import (
	"errors"
	"os"
	"path/filepath"
)

type juicefsDeleteProgress struct {
	OperationID          string `json:"operationId"`
	DeleteLeaseID        string `json:"deleteLeaseId"`
	VolumeID             string `json:"volumeId"`
	OrganizationID       string `json:"organizationId"`
	NamespaceFingerprint string `json:"namespaceFingerprint"`
	VolumeGeneration     string `json:"volumeGeneration"`
	QuotaBytes           int64  `json:"quotaBytes"`
	InodeQuota           int64  `json:"inodeQuota"`
	Stage                string `json:"stage"`
}

func juicefsDeleteProgressFor(p juicefsVolumeRequest) juicefsDeleteProgress {
	return juicefsDeleteProgress{
		OperationID: p.OperationID, DeleteLeaseID: p.DeleteLeaseID, VolumeID: p.VolumeID,
		OrganizationID: p.OrganizationID, NamespaceFingerprint: p.NamespaceFingerprint,
		VolumeGeneration: p.VolumeGeneration, QuotaBytes: p.QuotaBytes, InodeQuota: p.InodeQuota,
	}
}

func juicefsDeleteProgressPath(operationID string) string {
	return juicefsStatePath(filepath.Join(juicefsOperationStateRoot, "delete-progress"), operationID)
}

func juicefsDeleteProgressMatches(state juicefsDeleteProgress, p juicefsVolumeRequest) bool {
	state.Stage = ""
	return state == juicefsDeleteProgressFor(p)
}

type juicefsDeleteRuntime struct {
	namespace      func(juicefsVolumeRequest, bool) (juicefsConfig, error)
	rootGeneration func(juicefsConfig) (string, error)
	precondition   func(juicefsConfig, juicefsVolumeRequest, bool) error
	fences         func(juicefsConfig, juicefsVolumeRequest) error
	absent         func(juicefsConfig, juicefsVolumeRequest) (bool, error)
	quotaDelete    func(juicefsConfig, juicefsVolumeRequest) error
	quotaRemoved   func(juicefsConfig, juicefsVolumeRequest) error
	flush          func(juicefsConfig, juicefsVolumeRequest) error
	remove         func(juicefsConfig, juicefsVolumeRequest) error
}

// Recovery must drain retained lifecycle leases before the global filesystem
// fence can clear. Exact cleanup can therefore use a healthy root behind that
// fence, but cannot start during a physical restart or advertise new writes.
// The caller must still bind durable intent and recheck every writer fence.
func juicefsDeleteNamespace(p juicefsVolumeRequest, recovery bool) (juicefsConfig, error) {
	c, err := juicefsConfigFromEnv()
	if err != nil || validateJuiceFSNamespace(c, p.NamespaceFingerprint) != nil {
		return juicefsConfig{}, errors.New("JuiceFS delete namespace is unavailable")
	}
	if recovery {
		if !juicefsRuntimeHealthyUnfenced(c) {
			return juicefsConfig{}, errors.New("JuiceFS cleanup root is not physically healthy")
		}
	} else if juicefsReady(c, p.NamespaceFingerprint) != nil {
		return juicefsConfig{}, errors.New("JuiceFS new delete is fenced")
	}
	if _, err := juicefsDeleteRootGeneration(c); err != nil {
		return juicefsConfig{}, err
	}
	return c, nil
}

func juicefsDeleteRootGeneration(c juicefsConfig) (string, error) {
	juicefsRootMountState.Lock()
	defer juicefsRootMountState.Unlock()
	if juicefsRootMountState.recovering {
		return "", errors.New("JuiceFS cleanup cannot race a physical root restart")
	}
	return juicefsMountGenerationProbe(c)
}

var juicefsDeleteRuntimeOperations = juicefsDeleteRuntime{
	rootGeneration: juicefsDeleteRootGeneration,
	namespace:      juicefsDeleteNamespace,
	precondition: func(c juicefsConfig, p juicefsVolumeRequest, recovery bool) error {
		_, err := hydrateJuiceFSVolumeForRequestWithRootRecovery(c, p, true, recovery)
		if err == nil {
			return nil
		}
		// The delete removes the quota and every byte it accounts for, so a
		// usage count that drifted from the directory (a write through a
		// client that had not loaded the quota yet) must not block it. The
		// authorization is the exact limits, read back without the check.
		return juicefsDeleteQuotaLimitsMatch(c, p)
	},
	fences: func(c juicefsConfig, p juicefsVolumeRequest) error {
		if juicefsVolumeHasAttachment(p.VolumeID) || juicefsVolumeHasPersistedAttachment(p.VolumeID) {
			return errors.New("JuiceFS volume has active attachment")
		}
		if present, err := juicefsVolumeHasWorkspaceMarker(c, p.OrganizationID, p.VolumeID); err != nil || present {
			return errors.New("JuiceFS volume has an active or uncertain workspace fence")
		}
		// Recheck every retry. Local records alone cannot exclude a sibling
		// host writer; only this shared-filesystem marker spans both hosts.
		if present, err := juicefsVolumeHasRWAttachmentMarker(c, p.OrganizationID, p.VolumeID, hostID, true); err != nil || present {
			return errors.New("JuiceFS volume has an active or uncertain writer fence")
		}
		return nil
	},
	absent: func(c juicefsConfig, p juicefsVolumeRequest) (bool, error) {
		return juicefsCanonicalVolumeAbsent(c, p.OrganizationID, p.VolumeID)
	},
	quotaDelete: func(c juicefsConfig, p juicefsVolumeRequest) error {
		return juicefsVolumeQuotaDelete(c, p.OrganizationID, p.VolumeID)
	},
	quotaRemoved: func(c juicefsConfig, p juicefsVolumeRequest) error {
		return juicefsVolumeQuotaRemoved(c, p.OrganizationID, p.VolumeID)
	},
	flush: func(c juicefsConfig, p juicefsVolumeRequest) error {
		// A partial rmr may have removed live already. Its still-confined
		// volume directory pins the same filesystem for the retry's syncfs.
		return juicefsSyncFS(juicefsVolumeDir(c, p.OrganizationID, p.VolumeID))
	},
	remove: func(c juicefsConfig, p juicefsVolumeRequest) error {
		return juicefsRmrSkipTrash(c, juicefsVolumeDir(c, p.OrganizationID, p.VolumeID))
	},
}

// juicefsDeleteQuotaLimitsMatch proves the canonical directory exists and its
// quota has exactly the limits the delete was authorized for, ignoring usage.
func juicefsDeleteQuotaLimitsMatch(c juicefsConfig, p juicefsVolumeRequest) error {
	export, err := openJuiceFSConfinedExport(c, juicefsAttachmentMeta{OrganizationID: p.OrganizationID, VolumeID: p.VolumeID})
	if err != nil {
		return errors.New("JuiceFS canonical volume directory is unavailable")
	}
	export.Close()
	observation, err := juicefsQuotaGetPath(c, juicefsInternalPath(p.OrganizationID, p.VolumeID))
	if err != nil {
		return err
	}
	if observation.QuotaBytes != p.QuotaBytes || observation.InodeQuota != p.InodeQuota {
		return errors.New("JuiceFS canonical volume quota differs from CP evidence")
	}
	return nil
}

type juicefsDeleteAdmission int

const (
	juicefsDeleteNew juicefsDeleteAdmission = iota
	juicefsDeleteReplay
	juicefsDeleteManual
)

// prepared is committed before quota deletion. After that point, replay must
// not require the original quota to still exist: its absence is the intended
// first side effect. Every retry retains the same lease and rechecks writers.
func juicefsRunVolumeDelete(p juicefsVolumeRequest, admission juicefsDeleteAdmission) (resultErr error) {
	phase := "delete_admission"
	defer func() {
		if resultErr != nil {
			resultErr = &juicefsRecoveryPhaseError{phase: phase, cause: resultErr}
		}
	}()
	if err := p.validated(true); err != nil {
		return err
	}
	if p.DeleteLeaseID == "" || validateSharedID("delete_lease_id", p.DeleteLeaseID) != nil || p.DeleteLeaseID != p.OperationID {
		return errors.New("JuiceFS volume delete requires a matching control-plane delete lease")
	}
	unlock := juicefsAttachmentLock("volume-delete/" + p.VolumeID)
	defer unlock()
	runtime := juicefsDeleteRuntimeOperations
	phase = "delete_progress_read"
	var state juicefsDeleteProgress
	stateErr := readJuiceFSJSON(juicefsDeleteProgressPath(p.OperationID), &state)
	if stateErr != nil && !os.IsNotExist(stateErr) {
		return errors.New("JuiceFS delete progress is unreadable")
	}
	if stateErr == nil && (!juicefsDeleteProgressMatches(state, p) || (state.Stage != "prepared" && state.Stage != "quota_removed" && state.Stage != "complete")) {
		return errors.New("JuiceFS delete progress conflicts with its exact lease and volume identity")
	}
	if os.IsNotExist(stateErr) && admission == juicefsDeleteReplay {
		return errors.New("JuiceFS delete replay has no durable mutation authority")
	}
	recovery := stateErr == nil || admission == juicefsDeleteManual
	phase = "delete_namespace"
	c, err := runtime.namespace(p, recovery)
	if err != nil {
		return err
	}
	phase = "delete_root_probe"
	rootGeneration, err := runtime.rootGeneration(c)
	if err != nil {
		return errors.New("JuiceFS delete root generation is unavailable")
	}
	phase = "delete_writer_fences"
	if err := runtime.fences(c, p); err != nil {
		return err
	}
	phase = "delete_directory_probe"
	absent, err := runtime.absent(c, p)
	if err != nil {
		return errors.New("JuiceFS delete volume absence cannot be inspected")
	}
	if state.Stage == "complete" && !absent {
		return errors.New("JuiceFS completed delete namespace unexpectedly exists")
	}
	if os.IsNotExist(stateErr) {
		if !absent {
			phase = "delete_quota_precondition"
			if err := runtime.precondition(c, p, recovery); err != nil {
				// Legacy agents had no progress record. Only a fresh explicit
				// CP recovery lease may reclaim their already-unquota'd tree.
				if admission != juicefsDeleteManual || runtime.quotaRemoved(c, p) != nil {
					return errors.New("JuiceFS delete canonical quota differs from its authorization")
				}
			}
		}
		state = juicefsDeleteProgressFor(p)
		state.Stage = "prepared"
		phase = "delete_progress_write"
		if err := writeJuiceFSJSON(juicefsDeleteProgressPath(p.OperationID), state); err != nil {
			return err
		}
	}
	if !absent {
		phase = "delete_flush"
		if err := runtime.flush(c, p); err != nil {
			return juicefsPostEffectUncertain("volume delete flush", err)
		}
		phase = "delete_quota_remove"
		if runtime.quotaRemoved(c, p) != nil {
			deleteErr := runtime.quotaDelete(c, p)
			// The quota-delete response itself can be lost. Its exact
			// negative readback, not the response, decides whether to advance.
			if err := runtime.quotaRemoved(c, p); err != nil {
				return juicefsPostEffectUncertain("volume delete quota removal", errors.Join(deleteErr, err))
			}
		}
		state.Stage = "quota_removed"
		phase = "delete_progress_write"
		if err := writeJuiceFSJSON(juicefsDeleteProgressPath(p.OperationID), state); err != nil {
			return juicefsPostEffectUncertain("volume delete quota progress", err)
		}
		phase = "delete_directory_remove"
		removeErr := runtime.remove(c, p)
		absent, err = runtime.absent(c, p)
		if err != nil || !absent {
			return juicefsPostEffectUncertain("volume delete directory removal", errors.Join(removeErr, err))
		}
	}
	phase = "delete_quota_final"
	if err := runtime.quotaRemoved(c, p); err != nil {
		return juicefsPostEffectUncertain("volume delete final quota proof", err)
	}
	phase = "delete_root_final"
	currentGeneration, err := runtime.rootGeneration(c)
	if err != nil || currentGeneration != rootGeneration {
		return juicefsPostEffectUncertain("volume delete root generation changed", err)
	}
	phase = "delete_cache_remove"
	if err := juicefsForgetDeletedVolumeCache(p.VolumeID); err != nil {
		return juicefsPostEffectUncertain("volume delete cache removal", err)
	}
	state.Stage = "complete"
	phase = "delete_progress_write"
	if err := writeJuiceFSJSON(juicefsDeleteProgressPath(p.OperationID), state); err != nil {
		return juicefsPostEffectUncertain("volume delete completion progress", err)
	}
	return nil
}

func juicefsForgetDeletedVolumeCache(volumeID string) error {
	path := juicefsStatePath(juicefsVolumeStateRoot, volumeID)
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return err
	}
	dir, err := os.Open(filepath.Dir(path))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func juicefsDeleteRequestFromReceipt(r juicefsOperationReceipt) juicefsVolumeRequest {
	return juicefsVolumeRequest{
		OperationID: r.OperationID, VolumeID: r.VolumeID, OrganizationID: r.OrganizationID,
		NamespaceFingerprint: r.NamespaceFingerprint, VolumeGeneration: r.VolumeGeneration,
		QuotaBytes: r.ProjectQuotaBytes, InodeQuota: r.ProjectInodeQuota,
	}
}

func juicefsReconstructVolumeDelete(r juicefsOperationReceipt) (map[string]any, error) {
	p := juicefsDeleteRequestFromReceipt(r)
	var state juicefsDeleteProgress
	err := readJuiceFSJSON(juicefsDeleteProgressPath(r.OperationID), &state)
	if err == nil {
		p.DeleteLeaseID = state.DeleteLeaseID
		if err := juicefsRunVolumeDelete(p, juicefsDeleteReplay); err != nil {
			return nil, err
		}
	} else if os.IsNotExist(err) {
		// Old started receipts were persisted before handler lease validation.
		// Without progress they authorize only negative post-state proof.
		runtime := juicefsDeleteRuntimeOperations
		c, err := runtime.namespace(p, true)
		if err != nil {
			return nil, err
		}
		generation, err := runtime.rootGeneration(c)
		if err != nil {
			return nil, err
		}
		if err := runtime.fences(c, p); err != nil {
			return nil, err
		}
		absent, err := runtime.absent(c, p)
		if err != nil || !absent {
			return nil, errors.New("volume delete reconstruction cannot prove absence")
		}
		if err := runtime.quotaRemoved(c, p); err != nil {
			return nil, err
		}
		current, err := runtime.rootGeneration(c)
		if err != nil || current != generation {
			return nil, errors.New("volume delete reconstruction root generation changed")
		}
	} else {
		return nil, errors.New("JuiceFS delete progress is unreadable")
	}
	return map[string]any{"volumeId": r.VolumeID, "volumeGeneration": r.VolumeGeneration, "deleted": true}, nil
}

// juicefsProveHistoricalTombstonedVolumeDelete is deliberately proof-only.
// It serves an already tombstoned CP volume whose original manual receipt
// survived an old response loss; it cannot create a delete lease or repeat a
// flush, quota mutation, directory removal, cache eviction, or progress write.
func juicefsProveHistoricalTombstonedVolumeDelete(r juicefsOperationReceipt) (map[string]any, error) {
	if juicefsOperationReceiptStateValid(r, r.OperationID) != nil || r.Kind != "delete" || r.CommandOp != "volume.juicefs_delete" ||
		(r.State != "started" && r.State != "manual_required") || (r.State == "manual_required" && r.Resolution != "attachment_transport" && r.Resolution != "namespace_mutation") || r.Result != nil {
		return nil, errors.New("JuiceFS historical delete proof receipt is not exact")
	}
	p := juicefsDeleteRequestFromReceipt(r)
	if p.validated(false) != nil {
		return nil, errors.New("JuiceFS historical delete proof identity is invalid")
	}
	unlock := juicefsAttachmentLock("volume-delete/" + p.VolumeID)
	defer unlock()
	if progressErr := juicefsHistoricalDeleteProgressMatches(p); progressErr != nil {
		return nil, progressErr
	}
	runtime := juicefsDeleteRuntimeOperations
	c, err := runtime.namespace(p, true)
	if err != nil {
		return nil, err
	}
	before, err := runtime.rootGeneration(c)
	if err != nil {
		return nil, errors.New("JuiceFS historical delete proof root generation is unavailable")
	}
	if err := runtime.fences(c, p); err != nil {
		return nil, err
	}
	absent, err := runtime.absent(c, p)
	if err != nil || !absent {
		return nil, errors.New("JuiceFS historical delete proof cannot prove canonical directory absence")
	}
	if err := runtime.quotaRemoved(c, p); err != nil {
		return nil, errors.New("JuiceFS historical delete proof cannot prove quota absence")
	}
	after, err := runtime.rootGeneration(c)
	if err != nil || after != before {
		return nil, errors.New("JuiceFS historical delete proof root generation changed")
	}
	return map[string]any{"volumeId": r.VolumeID, "volumeGeneration": r.VolumeGeneration, "deleted": true}, nil
}

func juicefsHistoricalDeleteProgressMatches(p juicefsVolumeRequest) error {
	var progress juicefsDeleteProgress
	err := readJuiceFSJSON(juicefsDeleteProgressPath(p.OperationID), &progress)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil || !juicefsDeleteProgressMatches(progress, p) || (progress.Stage != "prepared" && progress.Stage != "quota_removed" && progress.Stage != "complete") {
		return errors.New("JuiceFS historical delete proof progress identity is not exact")
	}
	return nil
}

func juicefsHistoricalDeleteProofResultValid(result map[string]any, r juicefsOperationReceipt) bool {
	return result != nil && result["deleted"] == true && result["volumeId"] == r.VolumeID && result["volumeGeneration"] == r.VolumeGeneration
}

func juicefsResumeManualVolumeDelete(r juicefsOperationReceipt, deleteLeaseID string) (map[string]any, error) {
	p := juicefsDeleteRequestFromReceipt(r)
	p.DeleteLeaseID = deleteLeaseID
	if err := juicefsRunVolumeDelete(p, juicefsDeleteManual); err != nil {
		return nil, err
	}
	return map[string]any{"volumeId": r.VolumeID, "volumeGeneration": r.VolumeGeneration, "deleted": true}, nil
}
