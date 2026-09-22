package main

import (
	"errors"
	"os"
	"path/filepath"
)

var (
	juicefsDetachGuestUnmount    = juicefsUnmountGuestIfMounted
	juicefsDetachTransportAbsent = juicefsProveAttachmentTransportAbsent
	juicefsDetachRemoveMarker    = juicefsRemoveDetachedAttachmentMarker
)

// A previous cleanup can already have unmounted and removed the export. Do
// not sync an ordinary backing directory or turn its ENOENT into a permanent
// retry failure. Mount-table uncertainty still refuses destructive cleanup.
func juicefsFlushExportForCleanup(export string) error {
	_, _, mounted, err := juicefsAttachmentExportMountState(export)
	if err != nil {
		return errors.New("JuiceFS cleanup export mount state is unavailable")
	}
	if !mounted {
		return nil
	}
	return juicefsSyncFS(export)
}

func juicefsRemoveDetachedAttachmentMarker(p juicefsDetachRequest) error {
	c, err := juicefsConfigFromEnv()
	if err != nil || validateJuiceFSNamespace(c, p.NamespaceFingerprint) != nil {
		return errors.New("JuiceFS attachment fence namespace cannot be verified")
	}
	// The empty directory underneath an unavailable root mount is not proof
	// that the shared marker is absent. Keep local identity until the real
	// root generation is positively present before and after retraction.
	generation, err := juicefsMountGenerationProbe(c)
	if err != nil {
		return errors.New("JuiceFS attachment fence root mount is unavailable")
	}
	if err := juicefsRemoveRWAttachmentMarker(c, p.OrganizationID, p.VolumeID, p.AttachmentID); err != nil {
		return err
	}
	current, err := juicefsMountGenerationProbe(c)
	if err != nil || current != generation {
		return errors.New("JuiceFS attachment fence root generation changed")
	}
	return nil
}

func juicefsDetachRequestForMeta(meta juicefsAttachmentMeta) juicefsDetachRequest {
	return juicefsDetachRequest{
		juicefsVolumeRequest: juicefsVolumeRequest{
			OperationID: meta.OperationID, VolumeID: meta.VolumeID, OrganizationID: meta.OrganizationID,
			NamespaceFingerprint: meta.NamespaceFingerprint, VolumeGeneration: meta.VolumeGeneration,
			QuotaBytes: meta.QuotaBytes, InodeQuota: meta.InodeQuota,
		},
		AttachmentID: meta.AttachmentID, SandboxID: meta.SandboxID,
		MountPath: meta.MountPath, AttachEpoch: meta.AttachEpoch,
	}
}

// juicefsDetachProcScan is the machine-wide hypervisor scan behind every
// absence proof. It is a seam because the scan reads every process on the host
// and fails closed on any cmdline it cannot read -- correct for an absence
// proof, but it makes the answer depend on processes the caller does not own.
// Production always reads /proc; a focused test supplies the process table it
// is actually reasoning about. The fail-closed rule itself is covered directly
// on scanCHProcsWith.
var juicefsDetachProcScan = scanCHProcs

func juicefsDetachSandboxAbsent(sandboxID string) bool {
	vmsMu.Lock()
	_, tracked := vms[sandboxID]
	vmsMu.Unlock()
	if tracked {
		return false
	}
	processes, complete := juicefsDetachProcScan()
	return complete && processes[filepath.Join(dataRoot, "vms", sandboxID, "api.sock")] == 0
}

func juicefsRemoveAttachmentState(attachmentID string) error {
	path := juicefsAttachmentStatePath(attachmentID)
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

// A completed process scan can prove a stopped/deleted guest is gone even
// while its old daemon and bind export still exist. An authorized exact detach
// must finish that physical tail instead of requiring the guest to restart.
// The caller holds the attachment lock and has matched the durable identity.
func juicefsDetachAfterGuestAbsence(m *juicefsVolumeMount, p juicefsDetachRequest) error {
	if !juicefsDetachSandboxAbsent(p.SandboxID) {
		return errors.New("JuiceFS detach cannot prove its sandbox process is absent")
	}
	m.mu.Lock()
	m.stopping = true
	m.mu.Unlock()
	if err := juicefsFlushExportForCleanup(m.export); err != nil {
		// A retained original detach can prove a narrowly-authorized canonical
		// root flush when only its old export dentry is gone. Never broaden this
		// to generic cleanup or rollback: every other flush failure remains
		// fenced as uncertain.
		if recovered := juicefsFlushGhostExportForRetainedDetach(m, p, err); recovered != nil {
			juicefsMarkRecovery(m, "flush_uncertain", recovered)
			return recovered
		}
	}
	if err := juicefsStopVirtiofsd(m); err != nil {
		juicefsMarkRecovery(m, "replay_required", err)
		return err
	}
	if err := juicefsProveAttachmentScopeAbsent(p.AttachmentID); err != nil {
		return err
	}
	if err := juicefsRemoveAttachmentBase(filepath.Dir(m.export), m.export); err != nil {
		juicefsMarkRecovery(m, "replay_required", err)
		return err
	}
	if err := juicefsDetachTransportAbsent(p); err != nil {
		return err
	}
	// Detach permanently retires this attachment just as sandbox.delete does.
	// Retain checkpoint cancellation proof before its source metadata is lost.
	if err := juicefsRecordDeletedAttachmentCheckpointAbsence(m.meta); err != nil {
		return err
	}
	return juicefsFinalizeDetachedAttachment(p)
}

// This also covers an old cleanup that removed transport or attachment JSON
// before recording its checkpoint tombstone. The barrier retains the missing
// metadata, but only exact detach identity plus full physical absence permits
// recording it; a running or merely untracked guest is never sufficient.
func juicefsRecordDetachedCheckpointAbsence(p juicefsDetachRequest) error {
	if !juicefsDetachSandboxAbsent(p.SandboxID) {
		return nil
	}
	barrier, err := readJuiceFSCheckpointQuiesceState(p.AttachmentID)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return errors.New("detached checkpoint identity is unreadable")
	}
	meta := juicefsAttachmentMeta{AttachmentID: barrier.AttachmentID, VolumeID: barrier.VolumeID, OrganizationID: barrier.OrganizationID,
		SandboxID: barrier.SandboxID, MountPath: barrier.MountPath, Subpath: barrier.Subpath, Mode: barrier.Mode,
		NamespaceFingerprint: barrier.NamespaceFingerprint, VolumeGeneration: barrier.VolumeGeneration, AttachEpoch: barrier.AttachEpoch}
	if !juicefsDetachStateMatchesRequest(juicefsAttachmentState{Meta: meta}, p) {
		return errors.New("detached checkpoint conflicts with the exact cleanup request")
	}
	return juicefsRecordDeletedAttachmentCheckpointAbsence(meta)
}

// Rollback is ordered. A failed guest/device/daemon stop must keep the bind
// export and cross-host writer marker; evaluating all steps in errors.Join
// used to retract that marker even while a writable transport could survive.
func juicefsRollbackAttachment(m *juicefsVolumeMount, api string, guestMayExist, deviceMayExist bool) error {
	m.mu.Lock()
	m.stopping = true
	m.mu.Unlock()
	if guestMayExist {
		if _, err := juicefsDetachGuestUnmount(m.meta.SandboxID, m.meta.MountPath); err != nil {
			return err
		}
	}
	if err := juicefsFlushExportForCleanup(m.export); err != nil {
		return err
	}
	if deviceMayExist {
		if err := juicefsRemoveStaleCHDevice(api, m.meta.AttachmentID); err != nil {
			return err
		}
	}
	if err := juicefsStopVirtiofsd(m); err != nil {
		return err
	}
	if err := juicefsProveAttachmentScopeAbsent(m.meta.AttachmentID); err != nil {
		return err
	}
	if err := juicefsRemoveAttachmentBase(filepath.Dir(m.export), m.export); err != nil {
		return err
	}
	return juicefsDetachRemoveMarker(juicefsDetachRequestForMeta(m.meta))
}
