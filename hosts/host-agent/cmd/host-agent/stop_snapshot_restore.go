package main

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	stopSnapRestoreJournalName = ".stop-snap-restore.json"
	stopSnapIncarnationName    = ".restore-incarnation.json"
	stopSnapRestoreVersion     = 1
)

type stopSnapIncarnation struct {
	Version      int    `json:"version"`
	CaptureToken string `json:"capture_token"`
	Generation   string `json:"generation"`
}

type stopSnapRestoreJournal struct {
	Version              int    `json:"version"`
	Generation           string `json:"generation"`
	CaptureToken         string `json:"capture_token"`
	CandidateBase        string `json:"candidate_base"`
	Phase                string `json:"phase"`
	RollbackFromPhase    string `json:"rollback_from_phase,omitempty"`
	OldRootfs            bool   `json:"old_rootfs"`
	OldRootfsETag        bool   `json:"old_rootfs_etag"`
	OldRootfsManifestSHA bool   `json:"old_rootfs_manifest_sha"`
	OldSnapDir           bool   `json:"old_snap_dir"`
}

type localStopSnapshotObservation struct {
	Identity string
}

type snapshotStartLifecycleResult struct {
	IP             string
	AlreadyRunning bool
	release        func()
}

func (result *snapshotStartLifecycleResult) releaseLifecycle() {
	if result.release != nil {
		result.release()
		result.release = nil
	}
}

var snapshotRestorePublishHook = func(string) error { return nil }

func lockSnapLifecycle(sandboxID string) func() {
	mu := getSnapStagingLock(sandboxID)
	mu.Lock()
	return mu.Unlock
}

func snapshotRestoreJournalPath(jailDir string) string {
	return filepath.Join(jailDir, stopSnapRestoreJournalName)
}

func snapshotIncarnationPath(snapDir string) string {
	return filepath.Join(snapDir, stopSnapIncarnationName)
}

func writeJSONDurable(path string, value any) error {
	b, err := json.Marshal(value)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".new.")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(b); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	return syncDirectory(filepath.Dir(path))
}

func syncDirectory(path string) error {
	d, err := os.Open(path)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

func syncRegularFile(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

func syncRestoreCandidate(candidateDir string) error {
	return filepath.WalkDir(candidateDir, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return fmt.Errorf("restore candidate contains symlink %s", path)
		}
		if entry.Type().IsRegular() {
			return syncRegularFile(path)
		}
		if entry.IsDir() {
			return syncDirectory(path)
		}
		return fmt.Errorf("restore candidate contains unsupported entry %s", path)
	})
}

func readStopSnapMarker(snapDir string) (stopSnapIncarnation, error) {
	var incarnation stopSnapIncarnation
	path := snapshotIncarnationPath(snapDir)
	info, err := os.Lstat(path)
	if err != nil {
		return incarnation, err
	}
	if !info.Mode().IsRegular() {
		return incarnation, errors.New("stop snapshot identity is not a regular file")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return incarnation, err
	}
	if err := json.Unmarshal(b, &incarnation); err != nil {
		return incarnation, err
	}
	if incarnation.Version != stopSnapRestoreVersion {
		return stopSnapIncarnation{}, errors.New("invalid stop snapshot marker version")
	}
	return incarnation, nil
}

func readStopSnapIncarnation(snapDir string) (stopSnapIncarnation, error) {
	incarnation, err := readStopSnapMarker(snapDir)
	if err != nil {
		return incarnation, err
	}
	if incarnation.Generation == "" ||
		!resumeGenerationPattern.MatchString(incarnation.Generation) {
		return stopSnapIncarnation{}, errors.New("invalid stop snapshot incarnation")
	}
	return incarnation, nil
}

func writeLocalStopCapture(snapDir, captureToken string) error {
	if captureToken == "" {
		return nil
	}
	return writeJSONDurable(snapshotIncarnationPath(snapDir), stopSnapIncarnation{
		Version: stopSnapRestoreVersion, CaptureToken: captureToken,
	})
}

func persistFullStopCapture(snapDir, captureToken string, resume func() error) error {
	if err := writeLocalStopCapture(snapDir, captureToken); err != nil {
		if resumeErr := resume(); resumeErr != nil {
			return fmt.Errorf("write stop capture identity: %w (resume failed: %v)", err, resumeErr)
		}
		return fmt.Errorf("write stop capture identity: %w", err)
	}
	return nil
}

func writeStopSnapIncarnation(snapDir string, refs SnapRefs) error {
	if refs.Generation == "" || !resumeGenerationPattern.MatchString(refs.Generation) {
		return errors.New("invalid stop snapshot generation")
	}
	return writeJSONDurable(snapshotIncarnationPath(snapDir), stopSnapIncarnation{
		Version: stopSnapRestoreVersion, CaptureToken: refs.CaptureToken, Generation: refs.Generation,
	})
}

func stopSnapshotMatchesRefs(jailDir string, refs SnapRefs) bool {
	snapDir := filepath.Join(jailDir, "stop-snap")
	incarnation, err := readStopSnapIncarnation(snapDir)
	if err != nil {
		return false
	}
	if incarnation.Generation != refs.Generation ||
		(refs.CaptureToken != "" && incarnation.CaptureToken != refs.CaptureToken) {
		return false
	}
	rootfs, err := os.Lstat(filepath.Join(jailDir, "rootfs.ext4"))
	if err != nil || !rootfs.Mode().IsRegular() || rootfs.Size() != refs.RootfsSizeBytes {
		return false
	}
	memory, err := os.Lstat(filepath.Join(snapDir, "memory-ranges"))
	if err != nil || !memory.Mode().IsRegular() || memory.Size() != refs.MemSizeBytes {
		return false
	}
	return validateResumeSidecarDir(snapDir) == nil
}

func localStopSnapshotUsableForRefs(jailDir string, refs SnapRefs) (bool, error) {
	snapDir := filepath.Join(jailDir, "stop-snap")
	marker, markerErr := readStopSnapMarker(snapDir)
	if markerErr == nil {
		if marker.CaptureToken == "" && marker.Generation == "" {
			return false, errors.New("stop snapshot identity has no capture token or generation")
		}
		if marker.CaptureToken != "" && marker.CaptureToken != refs.CaptureToken {
			return false, errors.New("local stop snapshot capture does not match authoritative refs")
		}
		if marker.Generation != "" {
			if marker.Generation != refs.Generation {
				return false, errors.New("local stop snapshot generation does not match authoritative refs")
			}
			return stopSnapshotMatchesRefs(jailDir, refs), nil
		}
	} else if !os.IsNotExist(markerErr) {
		return false, fmt.Errorf("read local stop snapshot identity: %w", markerErr)
	}
	rootfs, err := os.Lstat(filepath.Join(jailDir, "rootfs.ext4"))
	if err != nil || !rootfs.Mode().IsRegular() || rootfs.Size() == 0 {
		return false, nil
	}
	var localMeta stopSnapMeta
	if b, err := os.ReadFile(filepath.Join(snapDir, "stop-meta.json")); err == nil && json.Unmarshal(b, &localMeta) == nil && localMeta.DiskOnly {
		return validateDiskOnlyStopSnapshot(snapDir) == nil, nil
	}
	meta, err := validateStopSnapshotSidecar(snapDir)
	if err != nil {
		return false, nil
	}
	memory, err := os.Lstat(filepath.Join(snapDir, "memory-ranges"))
	return !meta.DiskOnly && err == nil && memory.Mode().IsRegular() && memory.Size() > 0, nil
}

func observeLocalStopSnapshot(jailDir string) localStopSnapshotObservation {
	// Standalone fetch releases the lifecycle lock while bytes materialize. A
	// local stop may replace a legacy snapshot (which has no incarnation marker)
	// in that interval, so existence + marker text is not a sufficient optimistic
	// fence. Hash the small identity files and record size/mtime for the large
	// disk and memory image. Publication rechecks this exact observation under
	// the lifecycle lock and refuses to overwrite anything that changed.
	h := sha256.New()
	for _, path := range []string{
		filepath.Join(jailDir, "rootfs.ext4"),
		filepath.Join(jailDir, "rootfs.ext4.manifest-etag"),
		filepath.Join(jailDir, "rootfs.ext4.manifest-sha256"),
		filepath.Join(jailDir, "stop-snap", "memory-ranges"),
		snapshotIncarnationPath(filepath.Join(jailDir, "stop-snap")),
		filepath.Join(jailDir, "stop-snap", "config.json"),
		filepath.Join(jailDir, "stop-snap", "state.json"),
		filepath.Join(jailDir, "stop-snap", "stop-meta.json"),
	} {
		info, err := os.Lstat(path)
		fmt.Fprintf(h, "%s\x00", filepath.Base(path))
		if err != nil {
			fmt.Fprintf(h, "error=%v\x00", err)
			continue
		}
		fmt.Fprintf(h, "mode=%d size=%d mtime=%d\x00", info.Mode(), info.Size(), info.ModTime().UnixNano())
		if info.Mode().IsRegular() && info.Size() <= 16<<20 {
			f, openErr := os.Open(path)
			if openErr != nil {
				fmt.Fprintf(h, "open=%v\x00", openErr)
				continue
			}
			_, copyErr := io.Copy(h, f)
			closeErr := f.Close()
			fmt.Fprintf(h, "copy=%v close=%v\x00", copyErr, closeErr)
		}
	}
	return localStopSnapshotObservation{Identity: fmt.Sprintf("%x", h.Sum(nil))}
}

func sameLocalStopSnapshot(a, b localStopSnapshotObservation) bool { return a == b }

func migratedSandboxDirCleanupAllowed(sandboxID, jailDir string, notAfterMs int64, expectedCaptureToken string) (bool, string) {
	if notAfterMs <= 0 {
		return false, "missing-cutoff"
	}
	if expectedCaptureToken == "" {
		return false, "missing-capture-fence"
	}
	if snapshotSandboxRunning(sandboxID, jailDir) {
		return false, "sandbox-running"
	}
	marker, err := readStopSnapMarker(filepath.Join(jailDir, "stop-snap"))
	if err != nil || marker.CaptureToken != expectedCaptureToken {
		return false, "capture-changed"
	}
	rootfs, err := os.Lstat(filepath.Join(jailDir, "rootfs.ext4"))
	if err != nil || !rootfs.Mode().IsRegular() {
		return false, "rootfs-ambiguous"
	}
	if rootfs.ModTime().UnixMilli() > notAfterMs {
		return false, "round-trip-guard"
	}
	return true, ""
}

// runSnapshotStartLifecycle is the host command's stopped->running critical
// section. It owns one uninterrupted lifecycle lock from journal recovery and
// local-generation selection through CH readiness. Different command IDs can
// arrive concurrently; the second observes the VM installed by the first and
// returns idempotently instead of launching another CH.
func runSnapshotStartLifecycle(
	sandboxID, jailDir string,
	refs *SnapRefs,
	fetchAuthoritative func() error,
	resume func() (string, error),
) (snapshotStartLifecycleResult, error) {
	unlock := lockSnapLifecycle(sandboxID)
	if err := recoverSnapshotRestoreTransaction(sandboxID, jailDir); err != nil {
		unlock()
		return snapshotStartLifecycleResult{}, fmt.Errorf("recover interrupted stop snapshot restore: %w", err)
	}
	vmsMu.Lock()
	running := vms[sandboxID]
	vmsMu.Unlock()
	if running != nil {
		return snapshotStartLifecycleResult{IP: running.ip, AlreadyRunning: true, release: unlock}, nil
	}
	if findCHPidForSock(filepath.Join(jailDir, "api.sock")) > 0 {
		unlock()
		return snapshotStartLifecycleResult{}, errors.New("cloud-hypervisor already exists without a recovered VM entry")
	}
	if refs != nil && (refs.HasMemory() || refs.HasRootfs()) {
		usable, err := localStopSnapshotUsableForRefs(jailDir, *refs)
		if err != nil {
			unlock()
			return snapshotStartLifecycleResult{}, fmt.Errorf("inspect local stop snapshot identity: %w", err)
		}
		if !usable {
			if fetchAuthoritative == nil {
				unlock()
				return snapshotStartLifecycleResult{}, errors.New("authoritative snapshot fetch is unavailable")
			}
			if err := fetchAuthoritative(); err != nil {
				unlock()
				return snapshotStartLifecycleResult{}, fmt.Errorf("snap fetch before start: %w", err)
			}
		}
	}
	ip, err := resume()
	if err != nil {
		unlock()
		return snapshotStartLifecycleResult{}, err
	}
	return snapshotStartLifecycleResult{IP: ip, release: unlock}, nil
}

func validateStopSnapshotSidecar(snapDir string) (stopSnapMeta, error) {
	for _, name := range sidecarFileNames {
		path := filepath.Join(snapDir, name)
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() {
			if err == nil {
				err = errors.New("not a regular file")
			}
			return stopSnapMeta{}, fmt.Errorf("required sidecar %s: %w", name, err)
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return stopSnapMeta{}, fmt.Errorf("required sidecar %s: %w", name, err)
		}
		var object map[string]json.RawMessage
		if err := json.Unmarshal(b, &object); err != nil || object == nil {
			if err == nil {
				err = errors.New("expected JSON object")
			}
			return stopSnapMeta{}, fmt.Errorf("required sidecar %s: %w", name, err)
		}
		switch name {
		case "config.json":
			// These two objects are stable CH restore inputs across the supported
			// versions. Requiring their presence rejects `{}` before replacing a
			// usable local generation without pinning optional/device fields that
			// legitimately vary by runtime and CH release.
			for _, field := range []string{"cpus", "memory"} {
				var value map[string]json.RawMessage
				if raw, ok := object[field]; !ok || json.Unmarshal(raw, &value) != nil || len(value) == 0 {
					return stopSnapMeta{}, fmt.Errorf("required sidecar config.json has no %s object", field)
				}
			}
		case "state.json":
			// CH's serialized state keys have changed over time, but an empty
			// object cannot describe any resumable VM on any supported version.
			if len(object) == 0 {
				return stopSnapMeta{}, errors.New("required sidecar state.json is empty")
			}
		}
	}
	var meta stopSnapMeta
	b, _ := os.ReadFile(filepath.Join(snapDir, "stop-meta.json"))
	if err := json.Unmarshal(b, &meta); err != nil {
		return stopSnapMeta{}, fmt.Errorf("stop-meta.json: %w", err)
	}
	if meta.IP == "" || meta.Mac == "" || meta.Tap == "" || meta.Rootfs == "" || meta.Cpu < 0 || meta.RamMb < 0 {
		return stopSnapMeta{}, errors.New("stop-meta.json is incompatible with a snapshot restore")
	}
	return meta, nil
}

func validateDiskOnlyStopSnapshot(snapDir string) error {
	path := filepath.Join(snapDir, "stop-meta.json")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		if err == nil {
			err = errors.New("not a regular file")
		}
		return fmt.Errorf("required sidecar stop-meta.json: %w", err)
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("required sidecar stop-meta.json: %w", err)
	}
	var meta stopSnapMeta
	if err := json.Unmarshal(b, &meta); err != nil {
		return fmt.Errorf("stop-meta.json: %w", err)
	}
	if !meta.DiskOnly || meta.IP == "" || meta.Mac == "" || meta.Tap == "" || meta.Rootfs == "" || meta.Cpu < 0 || meta.RamMb < 0 {
		return errors.New("stop-meta.json is incompatible with a disk-only restore")
	}
	return nil
}

func validateResumeSidecarDir(snapDir string) error {
	meta, err := validateStopSnapshotSidecar(snapDir)
	if err != nil {
		return err
	}
	if meta.DiskOnly {
		return errors.New("stop-meta.json is incompatible with a memory snapshot restore")
	}
	return nil
}

func validateStagedSnapshot(candidateDir string, refs SnapRefs, rootfsManifestSHA, memoryManifestSHA string) error {
	rootfs := filepath.Join(candidateDir, "rootfs.ext4")
	snapDir := filepath.Join(candidateDir, "stop-snap")
	for path, expected := range map[string]int64{
		rootfs:                                  refs.RootfsSizeBytes,
		filepath.Join(snapDir, "memory-ranges"): refs.MemSizeBytes,
	} {
		info, err := os.Lstat(path)
		if err != nil {
			return fmt.Errorf("validate staged %s: %w", filepath.Base(path), err)
		}
		if !info.Mode().IsRegular() || info.Size() != expected {
			return fmt.Errorf("validate staged %s: size=%d want=%d regular=%t", filepath.Base(path), info.Size(), expected, info.Mode().IsRegular())
		}
	}
	for path, expected := range map[string]string{
		rootfs + ".manifest-sha256":                             rootfsManifestSHA,
		filepath.Join(snapDir, "memory-ranges.manifest-sha256"): memoryManifestSHA,
	} {
		b, err := os.ReadFile(path)
		if err != nil || strings.TrimSpace(string(b)) != expected {
			return fmt.Errorf("validate staged manifest identity %s", filepath.Base(path))
		}
	}
	if err := validateResumeSidecarDir(snapDir); err != nil {
		return err
	}
	if err := writeStopSnapIncarnation(snapDir, refs); err != nil {
		return fmt.Errorf("write staged incarnation: %w", err)
	}
	if err := syncRestoreCandidate(candidateDir); err != nil {
		return fmt.Errorf("sync staged snapshot: %w", err)
	}
	return syncDirectory(filepath.Dir(candidateDir))
}

func statExists(path string) (bool, error) {
	_, err := os.Lstat(path)
	if err == nil {
		return true, nil
	}
	if os.IsNotExist(err) {
		return false, nil
	}
	return false, err
}

func validateRestoreJournal(jailDir string, journal stopSnapRestoreJournal) (string, error) {
	if journal.Version != stopSnapRestoreVersion || journal.CandidateBase == "" ||
		filepath.Base(journal.CandidateBase) != journal.CandidateBase ||
		!strings.HasPrefix(journal.CandidateBase, ".stop-snap-restore-") ||
		journal.Generation == "" || !resumeGenerationPattern.MatchString(journal.Generation) {
		return "", errors.New("invalid stop snapshot restore journal")
	}
	knownForwardPhase := journal.Phase == "prepared" || journal.Phase == "committed"
	for _, phase := range []string{"old_rootfs_moved", "old_rootfs_etag_moved", "old_rootfs_sha_moved", "new_rootfs_live", "new_rootfs_etag_live", "new_rootfs_sha_live", "old_snap_moved", "new_snap_live"} {
		knownForwardPhase = knownForwardPhase || journal.Phase == phase
	}
	knownRollbackPhase := false
	for _, phase := range []string{"rollback_rootfs", "rollback_rootfs_etag", "rollback_rootfs_sha", "rollback_snap"} {
		knownRollbackPhase = knownRollbackPhase || journal.Phase == phase
	}
	if !knownForwardPhase && !knownRollbackPhase {
		return "", errors.New("invalid stop snapshot restore journal phase")
	}
	if knownRollbackPhase && !restoreForwardPhaseKnown(journal.RollbackFromPhase) {
		return "", errors.New("rollback journal is missing its forward publication phase")
	}
	candidate := filepath.Join(jailDir, journal.CandidateBase)
	rel, err := filepath.Rel(jailDir, candidate)
	if err != nil || rel == "." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", errors.New("stop snapshot restore journal escapes jail")
	}
	return candidate, nil
}

func loadRestoreJournal(jailDir string) (stopSnapRestoreJournal, string, error) {
	var journal stopSnapRestoreJournal
	b, err := os.ReadFile(snapshotRestoreJournalPath(jailDir))
	if err != nil {
		return journal, "", err
	}
	if err := json.Unmarshal(b, &journal); err != nil {
		return journal, "", fmt.Errorf("decode restore journal: %w", err)
	}
	candidate, err := validateRestoreJournal(jailDir, journal)
	return journal, candidate, err
}

func moveIfPresent(from, to string) error {
	exists, err := statExists(from)
	if err != nil || !exists {
		return err
	}
	if err := os.RemoveAll(to); err != nil {
		return err
	}
	return os.Rename(from, to)
}

func syncRenameParents(from, to string) error {
	fromParent, toParent := filepath.Dir(from), filepath.Dir(to)
	if err := syncDirectory(fromParent); err != nil {
		return err
	}
	if toParent != fromParent {
		return syncDirectory(toParent)
	}
	return nil
}

func restorePhaseReached(current, target string) bool {
	order := []string{"prepared", "old_rootfs_moved", "old_rootfs_etag_moved", "old_rootfs_sha_moved", "new_rootfs_live", "new_rootfs_etag_live", "new_rootfs_sha_live", "old_snap_moved", "new_snap_live", "committed"}
	currentIndex, targetIndex := -1, -1
	for i, phase := range order {
		if phase == current {
			currentIndex = i
		}
		if phase == target {
			targetIndex = i
		}
	}
	return currentIndex >= targetIndex && targetIndex >= 0
}

func restoreForwardPhaseKnown(phase string) bool {
	for _, known := range []string{"prepared", "old_rootfs_moved", "old_rootfs_etag_moved", "old_rootfs_sha_moved", "new_rootfs_live", "new_rootfs_etag_live", "new_rootfs_sha_live", "old_snap_moved", "new_snap_live"} {
		if phase == known {
			return true
		}
	}
	return false
}

func validateOldComponentForRollback(live, backup string, oldPresent, moveRecorded bool) error {
	backupPresent, err := statExists(backup)
	if err != nil {
		return err
	}
	if backupPresent || !oldPresent {
		return nil
	}
	livePresent, err := statExists(live)
	if err != nil {
		return err
	}
	if moveRecorded {
		return errors.New("journal records old component moved but backup is missing")
	}
	if !livePresent {
		return errors.New("old component is missing from both live and backup paths")
	}
	return nil
}

func restoreOldComponent(live, backup string, oldPresent bool) error {
	backupPresent, err := statExists(backup)
	if err != nil {
		return err
	}
	if oldPresent && backupPresent {
		if err := os.RemoveAll(live); err != nil {
			return err
		}
		if err := os.Rename(backup, live); err != nil {
			return err
		}
		return syncRenameParents(backup, live)
	}
	if !oldPresent {
		if err := os.RemoveAll(live); err != nil {
			return err
		}
		return syncDirectory(filepath.Dir(live))
	}
	livePresent, err := statExists(live)
	if err != nil {
		return err
	}
	if !livePresent {
		return errors.New("old component is missing from both live and backup paths")
	}
	return nil
}

func recoverSnapshotRestoreTransaction(sandboxID, jailDir string) error {
	journal, candidate, err := loadRestoreJournal(jailDir)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if snapshotSandboxRunning(sandboxID, jailDir) {
		return errors.New("refusing stop snapshot transaction recovery while sandbox is running")
	}
	if journal.Phase != "committed" {
		components := []struct {
			live, backup, movedPhase, rollbackPhase string
			old                                     bool
		}{
			{filepath.Join(jailDir, "rootfs.ext4"), filepath.Join(candidate, "old-rootfs.ext4"), "old_rootfs_moved", "rollback_rootfs", journal.OldRootfs},
			{filepath.Join(jailDir, "rootfs.ext4.manifest-etag"), filepath.Join(candidate, "old-rootfs.ext4.manifest-etag"), "old_rootfs_etag_moved", "rollback_rootfs_etag", journal.OldRootfsETag},
			{filepath.Join(jailDir, "rootfs.ext4.manifest-sha256"), filepath.Join(candidate, "old-rootfs.ext4.manifest-sha256"), "old_rootfs_sha_moved", "rollback_rootfs_sha", journal.OldRootfsManifestSHA},
			{filepath.Join(jailDir, "stop-snap"), filepath.Join(candidate, "old-stop-snap"), "old_snap_moved", "rollback_snap", journal.OldSnapDir},
		}
		start := 0
		for i, component := range components {
			if journal.Phase == component.rollbackPhase {
				start = i
				break
			}
		}
		forwardPhase := journal.RollbackFromPhase
		if forwardPhase == "" {
			forwardPhase = journal.Phase
		}
		for i := start; i < len(components); i++ {
			component := components[i]
			intentAlreadyDurable := journal.Phase == component.rollbackPhase
			if !intentAlreadyDurable {
				// Before recording rollback intent, preserve the old fail-closed
				// check: a forward journal that says an old component moved must
				// still have either its backup or an un-moved live original.
				if err := validateOldComponentForRollback(component.live, component.backup, component.old, restorePhaseReached(forwardPhase, component.movedPhase)); err != nil {
					return fmt.Errorf("rollback preflight %s: %w", filepath.Base(component.live), err)
				}
				if journal.RollbackFromPhase == "" {
					journal.RollbackFromPhase = forwardPhase
				}
				if err := updateRestoreJournal(jailDir, &journal, component.rollbackPhase); err != nil {
					return fmt.Errorf("record rollback intent for %s: %w", filepath.Base(component.live), err)
				}
			}
			if err := restoreOldComponent(component.live, component.backup, component.old); err != nil {
				return fmt.Errorf("rollback %s: %w", filepath.Base(component.live), err)
			}
			if err := snapshotRestorePublishHook("after_" + component.rollbackPhase); err != nil {
				return err
			}
		}
	}
	if err := os.RemoveAll(candidate); err != nil {
		return err
	}
	if err := os.Remove(snapshotRestoreJournalPath(jailDir)); err != nil && !os.IsNotExist(err) {
		return err
	}
	return syncDirectory(jailDir)
}

func updateRestoreJournal(jailDir string, journal *stopSnapRestoreJournal, phase string) error {
	journal.Phase = phase
	if err := writeJSONDurable(snapshotRestoreJournalPath(jailDir), journal); err != nil {
		return err
	}
	return snapshotRestorePublishHook(phase)
}

func publishStagedSnapshot(jailDir, candidateDir string, refs SnapRefs) error {
	if filepath.Dir(candidateDir) != jailDir || filepath.Base(candidateDir) == candidateDir || !strings.HasPrefix(filepath.Base(candidateDir), ".stop-snap-restore-") {
		return errors.New("restore candidate is outside jail")
	}
	journal := stopSnapRestoreJournal{
		Version: stopSnapRestoreVersion, Generation: refs.Generation, CaptureToken: refs.CaptureToken,
		CandidateBase: filepath.Base(candidateDir), Phase: "prepared",
	}
	var err error
	journal.OldRootfs, err = statExists(filepath.Join(jailDir, "rootfs.ext4"))
	if err != nil {
		return err
	}
	journal.OldRootfsETag, err = statExists(filepath.Join(jailDir, "rootfs.ext4.manifest-etag"))
	if err != nil {
		return err
	}
	journal.OldRootfsManifestSHA, err = statExists(filepath.Join(jailDir, "rootfs.ext4.manifest-sha256"))
	if err != nil {
		return err
	}
	journal.OldSnapDir, err = statExists(filepath.Join(jailDir, "stop-snap"))
	if err != nil {
		return err
	}
	if err := updateRestoreJournal(jailDir, &journal, "prepared"); err != nil {
		return err
	}

	steps := []struct{ phase, from, to string }{
		{"old_rootfs_moved", filepath.Join(jailDir, "rootfs.ext4"), filepath.Join(candidateDir, "old-rootfs.ext4")},
		{"old_rootfs_etag_moved", filepath.Join(jailDir, "rootfs.ext4.manifest-etag"), filepath.Join(candidateDir, "old-rootfs.ext4.manifest-etag")},
		{"old_rootfs_sha_moved", filepath.Join(jailDir, "rootfs.ext4.manifest-sha256"), filepath.Join(candidateDir, "old-rootfs.ext4.manifest-sha256")},
		{"new_rootfs_live", filepath.Join(candidateDir, "rootfs.ext4"), filepath.Join(jailDir, "rootfs.ext4")},
		{"new_rootfs_etag_live", filepath.Join(candidateDir, "rootfs.ext4.manifest-etag"), filepath.Join(jailDir, "rootfs.ext4.manifest-etag")},
		{"new_rootfs_sha_live", filepath.Join(candidateDir, "rootfs.ext4.manifest-sha256"), filepath.Join(jailDir, "rootfs.ext4.manifest-sha256")},
		{"old_snap_moved", filepath.Join(jailDir, "stop-snap"), filepath.Join(candidateDir, "old-stop-snap")},
		{"new_snap_live", filepath.Join(candidateDir, "stop-snap"), filepath.Join(jailDir, "stop-snap")},
	}
	for _, step := range steps {
		if err := snapshotRestorePublishHook("before_" + step.phase); err != nil {
			return err
		}
		if err := moveIfPresent(step.from, step.to); err != nil {
			return fmt.Errorf("%s: %w", step.phase, err)
		}
		if err := syncRenameParents(step.from, step.to); err != nil {
			return fmt.Errorf("sync %s: %w", step.phase, err)
		}
		if err := updateRestoreJournal(jailDir, &journal, step.phase); err != nil {
			return err
		}
	}
	return updateRestoreJournal(jailDir, &journal, "committed")
}

func snapshotSandboxRunning(sandboxID, jailDir string) bool {
	vmsMu.Lock()
	_, tracked := vms[sandboxID]
	vmsMu.Unlock()
	return tracked || findCHPidForSock(filepath.Join(jailDir, "api.sock")) > 0
}

func newSnapshotRestoreCandidate(jailDir, generation string) (string, error) {
	if !resumeGenerationPattern.MatchString(generation) {
		return "", errors.New("invalid restore generation")
	}
	return os.MkdirTemp(jailDir, ".stop-snap-restore-"+generation+"-")
}

func sweepInterruptedSnapshotRestores() {
	vmsRoot := filepath.Join(dataRoot, "vms")
	entries, err := os.ReadDir(vmsRoot)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		id := entry.Name()
		jailDir := filepath.Join(vmsRoot, id)
		if _, err := os.Stat(snapshotRestoreJournalPath(jailDir)); err != nil {
			continue
		}
		unlock := lockSnapLifecycle(id)
		err := recoverSnapshotRestoreTransaction(id, jailDir)
		unlock()
		if err != nil {
			log.Printf("[host-agent] sandbox %s: interrupted snapshot restore remains fenced: %v", id, err)
		}
	}
}

func removeRestoreCandidateUnlessJournaled(jailDir, candidateDir string) {
	journal, journalCandidate, err := loadRestoreJournal(jailDir)
	_ = journal
	if err != nil && !os.IsNotExist(err) {
		return
	}
	if err == nil && journalCandidate == candidateDir {
		return
	}
	_ = os.RemoveAll(candidateDir)
}

func snapshotRestoreAge(path string) time.Duration {
	info, err := os.Stat(path)
	if err != nil {
		return 0
	}
	return time.Since(info.ModTime())
}
