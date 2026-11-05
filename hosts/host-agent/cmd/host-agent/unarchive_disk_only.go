package main

// DISK-ONLY UNARCHIVE: an old archive whose guest-RAM image the control plane
// dropped.
//
// An archived sandbox keeps a full stop-snapshot in the CAS: its rootfs, its
// guest RAM (memory.manifest) and the stop's sidecar. The RAM is most of what
// the CAS live set holds for archived boxes (prod 2026-11-05: ~35 of the 46 TB
// live chunk set) and almost nobody comes back for it (16 unarchives against
// 4,913 archives in a week). Behind flags.archive_drop_memory the control plane
// stops referencing the memory manifest of an archive older than
// storage.archive_drop_memory_after_days (apps/api/src/archiveMemoryDrop.ts),
// so the chunk sweep reclaims it, and sends that box's unarchive refs marked
// DiskOnly.
//
// What this host does with them:
//
//  1. validates the disk-only envelope (validateDiskOnlyResumeRefsEnvelope) and
//     the immutable descriptor (validateDiskOnlyResumeDescriptor): the rootfs
//     manifest and the sidecar are pinned by key, size and SHA-256 exactly as a
//     memory resume pins them; the memory entry the descriptor still names is
//     never read;
//  2. materializes the rootfs from the CAS and fetches the sidecar, through the
//     same staged, journaled publication every other snapshot fetch uses;
//  3. keeps only the sidecar's stop-meta.json, rewritten as a DISK-ONLY stop
//     (downgradeSidecarToDiskOnly). config.json and state.json are Cloud
//     Hypervisor restore inputs for the image that is gone; nothing left in the
//     jail claims a RAM image.
//
// The start that follows finds a disk-only stop and cold-boots the kept rootfs
// (loadAndResumeLocked, the path every disk-only stop already takes). The guest
// comes back with its disk as of the stop, freshly booted: processes, memory and
// anything that lived only in RAM are gone.

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// How sandbox.unarchive restores a payload's refs.
const (
	unarchiveFromTarball  = ""          // no usable refs: the tarball path
	unarchiveFromFullRefs = "full"      // rootfs + guest RAM + sidecar over the CAS
	unarchiveFromDiskOnly = "disk_only" // rootfs + stop metadata over the CAS; the start cold-boots
)

// unarchiveRefsMode picks the restore a payload's refs ask for. Contradictory
// refs (marked disk-only yet carrying a memory pointer, or a memory pointer
// without a rootfs) restore from neither: the tarball is the answer.
func unarchiveRefsMode(refs *SnapRefs) string {
	if refs == nil || !refs.HasRootfs() {
		return unarchiveFromTarball
	}
	if refs.DiskOnly {
		if refs.HasMemory() {
			return unarchiveFromTarball
		}
		return unarchiveFromDiskOnly
	}
	if refs.HasMemory() {
		return unarchiveFromFullRefs
	}
	return unarchiveFromTarball
}

// downgradeSidecarToDiskOnly turns an untarred memory-snapshot sidecar into a
// disk-only stop: stop-meta.json with disk_only set, and nothing else. Every
// field the archived stop-meta carries is kept (address, MAC, TAP, CID, shape),
// so the cold boot comes back as the same box; a shape it lacks (an older agent
// wrote it) is taken from the control plane's payload, and with neither the
// restore is refused rather than cold-booting a 0-vCPU VM.
//
// fs_frozen is dropped: it says the MEMORY image holds a frozen filesystem the
// resume must thaw, and there is no memory image. The disk itself was captured
// after the stop's freeze or sync, so it is as current as the stop.
func downgradeSidecarToDiskOnly(snapDir string, fallback diskOnlyShape) error {
	path := filepath.Join(snapDir, "stop-meta.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("read stop-meta: %w", err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		if err == nil {
			err = errors.New("stop-meta is null")
		}
		return fmt.Errorf("decode stop-meta: %w", err)
	}
	var meta stopSnapMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return fmt.Errorf("decode stop-meta: %w", err)
	}
	set := func(key string, v any) error {
		b, err := json.Marshal(v)
		if err != nil {
			return err
		}
		fields[key] = b
		return nil
	}
	if meta.Cpu <= 0 && fallback.Cpu > 0 {
		if err := set("cpu", fallback.Cpu); err != nil {
			return err
		}
		meta.Cpu = fallback.Cpu
	}
	if meta.RamMb <= 0 && fallback.RamMb > 0 {
		if err := set("ram_mb", fallback.RamMb); err != nil {
			return err
		}
		meta.RamMb = fallback.RamMb
	}
	if meta.Cid < 3 && fallback.Cid >= 3 {
		if err := set("cid", fallback.Cid); err != nil {
			return err
		}
	}
	if meta.Cpu <= 0 || meta.RamMb <= 0 {
		return fmt.Errorf("no cpu/ram to cold-boot with (stop-meta cpu=%d ram_mb=%d, payload cpu=%d ramMb=%d)",
			meta.Cpu, meta.RamMb, fallback.Cpu, fallback.RamMb)
	}
	fields["disk_only"] = json.RawMessage("true")
	delete(fields, "fs_frozen")
	entries, err := os.ReadDir(snapDir)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if e.Name() == "stop-meta.json" {
			continue
		}
		if err := os.RemoveAll(filepath.Join(snapDir, e.Name())); err != nil {
			return err
		}
	}
	if err := writeJSONDurable(path, fields); err != nil {
		return fmt.Errorf("write disk-only stop-meta: %w", err)
	}
	return validateDiskOnlyStopSnapshot(snapDir)
}

// validateStagedDiskOnlySnapshot is validateStagedSnapshot for a disk-only
// candidate: the rootfs is the generation's (size and manifest identity), the
// stop-snap is exactly a disk-only stop-meta, and no memory image exists. Then
// the identity marker and the fsync, as for a full candidate, so a later start
// trusts a committed journal the same way.
func validateStagedDiskOnlySnapshot(candidateDir string, refs SnapRefs, rootfsManifestSHA string, timing *resumePhaseRecorder) error {
	rootfs := filepath.Join(candidateDir, "rootfs.ext4")
	snapDir := filepath.Join(candidateDir, "stop-snap")
	info, err := os.Lstat(rootfs)
	if err != nil {
		return fmt.Errorf("validate staged rootfs.ext4: %w", err)
	}
	if !info.Mode().IsRegular() || info.Size() != refs.RootfsSizeBytes {
		return fmt.Errorf("validate staged rootfs.ext4: size=%d want=%d regular=%t", info.Size(), refs.RootfsSizeBytes, info.Mode().IsRegular())
	}
	b, err := os.ReadFile(rootfs + ".manifest-sha256")
	if err != nil || strings.TrimSpace(string(b)) != rootfsManifestSHA {
		return errors.New("validate staged manifest identity rootfs.ext4.manifest-sha256")
	}
	if _, err := os.Lstat(filepath.Join(snapDir, "memory-ranges")); !os.IsNotExist(err) {
		return errors.New("a disk-only candidate holds a memory image")
	}
	if err := validateDiskOnlyStopSnapshot(snapDir); err != nil {
		return err
	}
	if err := writeStopSnapIncarnation(snapDir, refs); err != nil {
		return fmt.Errorf("write staged incarnation: %w", err)
	}
	if timing != nil {
		timing.begin("staged_sync")
		defer timing.begin("")
	}
	if err := syncRestoreCandidate(candidateDir); err != nil {
		return fmt.Errorf("sync staged snapshot: %w", err)
	}
	return syncDirectory(filepath.Dir(candidateDir))
}

// stopSnapshotMatchesDiskOnlyRefs is stopSnapshotMatchesRefs for a disk-only
// generation: the local jail already holds this generation's rootfs beside a
// valid disk-only stop. A retried unarchive, or the one a failed start re-sends,
// then keeps the local disk instead of rolling it back to the archived bytes.
func stopSnapshotMatchesDiskOnlyRefs(jailDir string, refs SnapRefs) bool {
	snapDir := filepath.Join(jailDir, "stop-snap")
	incarnation, err := readStopSnapIncarnation(snapDir)
	if err != nil {
		return false
	}
	if incarnation.Generation != refs.Generation ||
		(refs.CaptureToken != "" && incarnation.CaptureToken != "" && incarnation.CaptureToken != refs.CaptureToken) {
		return false
	}
	rootfs, err := os.Lstat(filepath.Join(jailDir, "rootfs.ext4"))
	if err != nil || !rootfs.Mode().IsRegular() || rootfs.Size() != refs.RootfsSizeBytes {
		return false
	}
	return validateDiskOnlyStopSnapshot(snapDir) == nil
}

// localSnapshotMatchesRefs: the jail already holds exactly the generation the
// refs name, in the shape they name.
func localSnapshotMatchesRefs(jailDir string, refs SnapRefs) bool {
	if refs.DiskOnly {
		return stopSnapshotMatchesDiskOnlyRefs(jailDir, refs)
	}
	return stopSnapshotMatchesRefs(jailDir, refs)
}
