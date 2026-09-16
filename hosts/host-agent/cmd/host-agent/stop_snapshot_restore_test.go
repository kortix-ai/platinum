package main

import (
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

const restoreTestGeneration = "1786663000123-0123456789abcdef0123456789abcdef"

func writeRestoreTestFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func writeRestoreTestGeneration(t *testing.T, base, label string) {
	t.Helper()
	writeRestoreTestFile(t, filepath.Join(base, "rootfs.ext4"), label+"-root")
	writeRestoreTestFile(t, filepath.Join(base, "rootfs.ext4.manifest-etag"), label+"-etag")
	writeRestoreTestFile(t, filepath.Join(base, "rootfs.ext4.manifest-sha256"), label+"-sha")
	snap := filepath.Join(base, "stop-snap")
	writeRestoreTestFile(t, filepath.Join(snap, "config.json"), `{"cpus":{"boot_vcpus":1},"memory":{"size":1048576},"generation":"`+label+`"}`)
	writeRestoreTestFile(t, filepath.Join(snap, "state.json"), `{"generation":"`+label+`"}`)
	writeRestoreTestFile(t, filepath.Join(snap, "stop-meta.json"), `{"ip":"10.42.0.2","mac":"02:00:00:00:00:02","tap":"pt-tap-2","rootfs":"/x/rootfs.ext4"}`)
	writeRestoreTestFile(t, filepath.Join(snap, "memory-ranges"), label+"-memory")
}

func restoreTestContents(t *testing.T, jail string) (string, string, string) {
	t.Helper()
	read := func(path string) string {
		b, err := os.ReadFile(path)
		if err != nil {
			return "<missing>"
		}
		return string(b)
	}
	return read(filepath.Join(jail, "rootfs.ext4")),
		read(filepath.Join(jail, "stop-snap", "memory-ranges")),
		read(filepath.Join(jail, "stop-snap", "config.json"))
}

func TestSnapshotRestoreCrashRecoveryNeverLeavesMixedGeneration(t *testing.T) {
	phases := []string{
		"prepared",
		"before_old_rootfs_moved", "old_rootfs_moved",
		"before_old_rootfs_etag_moved", "old_rootfs_etag_moved",
		"before_old_rootfs_sha_moved", "old_rootfs_sha_moved",
		"before_new_rootfs_live", "new_rootfs_live",
		"before_new_rootfs_etag_live", "new_rootfs_etag_live",
		"before_new_rootfs_sha_live", "new_rootfs_sha_live",
		"before_old_snap_moved", "old_snap_moved",
		"before_new_snap_live", "new_snap_live",
		"committed",
	}
	for _, oldPresent := range []bool{false, true} {
		for _, phase := range phases {
			name := phase
			if oldPresent {
				name = "old_present/" + name
			} else {
				name = "old_absent/" + name
			}
			t.Run(name, func(t *testing.T) {
				jail := t.TempDir()
				if oldPresent {
					writeRestoreTestGeneration(t, jail, "old")
				}
				candidate, err := newSnapshotRestoreCandidate(jail, restoreTestGeneration)
				if err != nil {
					t.Fatal(err)
				}
				writeRestoreTestGeneration(t, candidate, "new")
				refs := SnapRefs{Generation: restoreTestGeneration, CaptureToken: "cmd_new"}
				previousHook := snapshotRestorePublishHook
				t.Cleanup(func() { snapshotRestorePublishHook = previousHook })
				snapshotRestorePublishHook = func(at string) error {
					if at == phase {
						return errors.New("simulated process interruption")
					}
					return nil
				}
				if err := publishStagedSnapshot(jail, candidate, refs); err == nil {
					t.Fatalf("publication reached completion instead of interrupting at %s", phase)
				}
				snapshotRestorePublishHook = previousHook
				if err := recoverSnapshotRestoreTransaction("sbx-restore-test", jail); err != nil {
					t.Fatal(err)
				}
				// Recovery is idempotent; startup and start may both invoke it.
				if err := recoverSnapshotRestoreTransaction("sbx-restore-test", jail); err != nil {
					t.Fatal(err)
				}
				root, memory, config := restoreTestContents(t, jail)
				if phase == "committed" {
					if root != "new-root" || memory != "new-memory" || config != `{"cpus":{"boot_vcpus":1},"memory":{"size":1048576},"generation":"new"}` {
						t.Fatalf("committed generation not preserved: root=%q memory=%q config=%q", root, memory, config)
					}
				} else if oldPresent {
					if root != "old-root" || memory != "old-memory" || config != `{"cpus":{"boot_vcpus":1},"memory":{"size":1048576},"generation":"old"}` {
						t.Fatalf("old generation not restored: root=%q memory=%q config=%q", root, memory, config)
					}
				} else if root != "<missing>" || memory != "<missing>" || config != "<missing>" {
					t.Fatalf("rollback invented a live generation: root=%q memory=%q config=%q", root, memory, config)
				}
				if _, err := os.Stat(snapshotRestoreJournalPath(jail)); !os.IsNotExist(err) {
					t.Fatalf("journal survived recovery: %v", err)
				}
			})
		}
	}
}

func TestSnapshotRestoreRollbackIsRestartSafeAcrossEveryRename(t *testing.T) {
	phases := []string{
		"rollback_rootfs", "after_rollback_rootfs",
		"rollback_rootfs_etag", "after_rollback_rootfs_etag",
		"rollback_rootfs_sha", "after_rollback_rootfs_sha",
		"rollback_snap", "after_rollback_snap",
	}
	for _, oldPresent := range []bool{false, true} {
		for _, phase := range phases {
			name := phase
			if oldPresent {
				name = "old_present/" + name
			} else {
				name = "old_absent/" + name
			}
			t.Run(name, func(t *testing.T) {
				jail := t.TempDir()
				if oldPresent {
					writeRestoreTestGeneration(t, jail, "old")
				}
				candidate, err := newSnapshotRestoreCandidate(jail, restoreTestGeneration)
				if err != nil {
					t.Fatal(err)
				}
				writeRestoreTestGeneration(t, candidate, "new")
				previousHook := snapshotRestorePublishHook
				t.Cleanup(func() { snapshotRestorePublishHook = previousHook })
				snapshotRestorePublishHook = func(at string) error {
					if at == "new_snap_live" {
						return errors.New("interrupt completed forward publication before commit")
					}
					return nil
				}
				if err := publishStagedSnapshot(jail, candidate, SnapRefs{Generation: restoreTestGeneration}); err == nil {
					t.Fatal("forward publication unexpectedly committed")
				}
				snapshotRestorePublishHook = func(at string) error {
					if at == phase {
						return errors.New("simulated rollback process interruption")
					}
					return nil
				}
				if err := recoverSnapshotRestoreTransaction("sbx-rollback-test", jail); err == nil {
					t.Fatalf("rollback reached completion instead of interrupting at %s", phase)
				}
				snapshotRestorePublishHook = previousHook
				if err := recoverSnapshotRestoreTransaction("sbx-rollback-test", jail); err != nil {
					t.Fatalf("resume rollback after %s: %v", phase, err)
				}
				if err := recoverSnapshotRestoreTransaction("sbx-rollback-test", jail); err != nil {
					t.Fatalf("idempotent recovery after %s: %v", phase, err)
				}
				root, memory, config := restoreTestContents(t, jail)
				if oldPresent {
					if root != "old-root" || memory != "old-memory" || config != `{"cpus":{"boot_vcpus":1},"memory":{"size":1048576},"generation":"old"}` {
						t.Fatalf("old generation not restored after %s: root=%q memory=%q config=%q", phase, root, memory, config)
					}
				} else if root != "<missing>" || memory != "<missing>" || config != "<missing>" {
					t.Fatalf("rollback invented a generation after %s: root=%q memory=%q config=%q", phase, root, memory, config)
				}
				if _, err := os.Stat(snapshotRestoreJournalPath(jail)); !os.IsNotExist(err) {
					t.Fatalf("journal survived resumed rollback after %s: %v", phase, err)
				}
			})
		}
	}
}

func TestRestoreJournalRejectsEscapingCandidate(t *testing.T) {
	jail := t.TempDir()
	journal := stopSnapRestoreJournal{
		Version: stopSnapRestoreVersion, Generation: restoreTestGeneration,
		CandidateBase: "../outside", Phase: "prepared",
	}
	if err := writeJSONDurable(snapshotRestoreJournalPath(jail), journal); err != nil {
		t.Fatal(err)
	}
	if err := recoverSnapshotRestoreTransaction("sbx-bad-journal", jail); err == nil {
		t.Fatal("escaping restore journal was accepted")
	}
}

func TestAmbiguousRestoreJournalPreservesCandidateBackups(t *testing.T) {
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "old")
	candidate, err := newSnapshotRestoreCandidate(jail, restoreTestGeneration)
	if err != nil {
		t.Fatal(err)
	}
	writeRestoreTestGeneration(t, candidate, "new")
	previousHook := snapshotRestorePublishHook
	t.Cleanup(func() { snapshotRestorePublishHook = previousHook })
	snapshotRestorePublishHook = func(phase string) error {
		if phase == "old_rootfs_moved" {
			return errors.New("simulated interruption")
		}
		return nil
	}
	if err := publishStagedSnapshot(jail, candidate, SnapRefs{Generation: restoreTestGeneration}); err == nil {
		t.Fatal("publication unexpectedly completed")
	}
	writeRestoreTestFile(t, snapshotRestoreJournalPath(jail), "not-json")
	removeRestoreCandidateUnlessJournaled(jail, candidate)
	if _, err := os.Stat(filepath.Join(candidate, "old-rootfs.ext4")); err != nil {
		t.Fatalf("ambiguous journal cleanup removed the old rootfs backup: %v", err)
	}
	if _, err := os.Stat(candidate); err != nil {
		t.Fatalf("ambiguous journal cleanup removed the fenced candidate: %v", err)
	}
}

func TestRestoreRecoveryFailsClosedWhenRecordedBackupIsMissing(t *testing.T) {
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "old")
	candidate, err := newSnapshotRestoreCandidate(jail, restoreTestGeneration)
	if err != nil {
		t.Fatal(err)
	}
	writeRestoreTestGeneration(t, candidate, "new")
	previousHook := snapshotRestorePublishHook
	t.Cleanup(func() { snapshotRestorePublishHook = previousHook })
	snapshotRestorePublishHook = func(phase string) error {
		if phase == "old_rootfs_moved" {
			return errors.New("simulated interruption")
		}
		return nil
	}
	if err := publishStagedSnapshot(jail, candidate, SnapRefs{Generation: restoreTestGeneration}); err == nil {
		t.Fatal("publication unexpectedly completed")
	}
	if err := os.Remove(filepath.Join(candidate, "old-rootfs.ext4")); err != nil {
		t.Fatal(err)
	}
	if err := recoverSnapshotRestoreTransaction("sbx-missing-backup", jail); err == nil {
		t.Fatal("recovery cleared a journal whose recorded old rootfs backup was missing")
	}
	if _, err := os.Stat(snapshotRestoreJournalPath(jail)); err != nil {
		t.Fatalf("failed recovery removed its journal fence: %v", err)
	}
	if _, err := os.Stat(candidate); err != nil {
		t.Fatalf("failed recovery removed its candidate evidence: %v", err)
	}
}

func TestConcurrentStartCommandsLaunchExactlyOneVM(t *testing.T) {
	id := "sbx-concurrent-start-command"
	jail := t.TempDir()
	entered := make(chan struct{})
	release := make(chan struct{})
	var resumeCalls atomic.Int32
	resume := func() (string, error) {
		if resumeCalls.Add(1) != 1 {
			return "", errors.New("second resume callback entered")
		}
		close(entered)
		<-release
		vmsMu.Lock()
		vms[id] = &vmEntry{ip: "10.42.0.9"}
		vmsMu.Unlock()
		return "10.42.0.9", nil
	}
	t.Cleanup(func() {
		vmsMu.Lock()
		delete(vms, id)
		vmsMu.Unlock()
	})

	results := make(chan snapshotStartLifecycleResult, 2)
	errs := make(chan error, 2)
	go func() {
		result, err := runSnapshotStartLifecycle(id, jail, nil, nil, resume)
		results <- result
		errs <- err
	}()
	<-entered
	go func() {
		result, err := runSnapshotStartLifecycle(id, jail, nil, nil, resume)
		results <- result
		errs <- err
	}()
	select {
	case <-results:
		t.Fatal("a concurrent start escaped the lifecycle critical section")
	case <-time.After(25 * time.Millisecond):
	}
	close(release)
	first := <-results
	first.releaseLifecycle()
	second := <-results
	second.releaseLifecycle()
	if err := <-errs; err != nil {
		t.Fatal(err)
	}
	if err := <-errs; err != nil {
		t.Fatal(err)
	}
	if resumeCalls.Load() != 1 {
		t.Fatalf("resume called %d times", resumeCalls.Load())
	}
	if first.IP != "10.42.0.9" || second.IP != "10.42.0.9" || first.AlreadyRunning == second.AlreadyRunning {
		t.Fatalf("unexpected command results: %#v %#v", first, second)
	}
}

func TestDuplicateStartWaitsForFirstReadinessOutcome(t *testing.T) {
	id := "sbx-start-readiness"
	jail := t.TempDir()
	var resumeCalls atomic.Int32
	resume := func() (string, error) {
		resumeCalls.Add(1)
		vmsMu.Lock()
		vms[id] = &vmEntry{ip: "10.42.0.13"}
		vmsMu.Unlock()
		return "10.42.0.13", nil
	}
	t.Cleanup(func() {
		vmsMu.Lock()
		delete(vms, id)
		vmsMu.Unlock()
	})
	first, err := runSnapshotStartLifecycle(id, jail, nil, nil, resume)
	if err != nil {
		t.Fatal(err)
	}
	results := make(chan snapshotStartLifecycleResult, 1)
	errs := make(chan error, 1)
	go func() {
		result, err := runSnapshotStartLifecycle(id, jail, nil, nil, resume)
		results <- result
		errs <- err
	}()
	select {
	case result := <-results:
		result.releaseLifecycle()
		t.Fatal("duplicate start reported success before the first start finished readiness")
	case <-time.After(25 * time.Millisecond):
	}
	// Model the handler's readiness failure cleanup while it still owns the
	// lifecycle lease. The duplicate must then perform a fresh resume.
	vmsMu.Lock()
	delete(vms, id)
	vmsMu.Unlock()
	first.releaseLifecycle()
	second := <-results
	defer second.releaseLifecycle()
	if err := <-errs; err != nil {
		t.Fatal(err)
	}
	if second.AlreadyRunning || resumeCalls.Load() != 2 {
		t.Fatalf("duplicate result=%#v resume calls=%d", second, resumeCalls.Load())
	}
}

func TestStartKeepsCompleteLegacyLocalSnapshotWithoutIdentityMarker(t *testing.T) {
	id := "sbx-legacy-local-start"
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "legacy")
	refs := SnapRefs{
		RootfsManifestKey: "x", RootfsSizeBytes: 1,
		MemManifestKey: "y", MemSizeBytes: 1,
		Generation: restoreTestGeneration, CaptureToken: "cmd_current",
	}
	var fetchCalls atomic.Int32
	result, err := runSnapshotStartLifecycle(id, jail, &refs, func() error {
		fetchCalls.Add(1)
		return nil
	}, func() (string, error) { return "10.42.0.10", nil })
	if err != nil {
		t.Fatal(err)
	}
	defer result.releaseLifecycle()
	if fetchCalls.Load() != 0 {
		t.Fatal("complete rolling-upgrade local snapshot was unnecessarily replaced from remote refs")
	}
	if result.IP != "10.42.0.10" {
		t.Fatalf("unexpected result: %#v", result)
	}
}

func TestStartKeepsCompleteLocalCaptureMarkerBeforeUploadGeneration(t *testing.T) {
	id := "sbx-local-capture-marker"
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "local")
	refs := SnapRefs{
		RootfsManifestKey: "x", RootfsSizeBytes: 1,
		MemManifestKey: "y", MemSizeBytes: 1,
		Generation: restoreTestGeneration, CaptureToken: "cmd_current",
	}
	if err := writeLocalStopCapture(filepath.Join(jail, "stop-snap"), refs.CaptureToken); err != nil {
		t.Fatal(err)
	}
	var fetchCalls atomic.Int32
	result, err := runSnapshotStartLifecycle(id, jail, &refs, func() error {
		fetchCalls.Add(1)
		return nil
	}, func() (string, error) { return "10.42.0.14", nil })
	if err != nil {
		t.Fatal(err)
	}
	defer result.releaseLifecycle()
	if fetchCalls.Load() != 0 {
		t.Fatal("same-capture local snapshot was unnecessarily replaced before generation upload")
	}
}

func TestStartRefusesAmbiguousOrDifferentLocalIdentity(t *testing.T) {
	for _, tc := range []struct {
		name   string
		marker func(t *testing.T, snapDir string)
	}{
		{name: "corrupt marker", marker: func(t *testing.T, snapDir string) {
			writeRestoreTestFile(t, snapshotIncarnationPath(snapDir), "not-json")
		}},
		{name: "non-regular marker", marker: func(t *testing.T, snapDir string) {
			if err := os.Mkdir(snapshotIncarnationPath(snapDir), 0o700); err != nil {
				t.Fatal(err)
			}
		}},
		{name: "different generation", marker: func(t *testing.T, snapDir string) {
			other := SnapRefs{Generation: "1786663000124-ffffffffffffffffffffffffffffffff", CaptureToken: "cmd_current"}
			if err := writeStopSnapIncarnation(snapDir, other); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			id := "sbx-identity-" + tc.name
			jail := t.TempDir()
			writeRestoreTestGeneration(t, jail, "local")
			oldRoot, oldMemory, oldConfig := restoreTestContents(t, jail)
			tc.marker(t, filepath.Join(jail, "stop-snap"))
			refs := SnapRefs{
				RootfsManifestKey: "x", RootfsSizeBytes: 1,
				MemManifestKey: "y", MemSizeBytes: 1,
				Generation: restoreTestGeneration, CaptureToken: "cmd_current",
			}
			var fetchCalls atomic.Int32
			_, err := runSnapshotStartLifecycle(id, jail, &refs, func() error {
				fetchCalls.Add(1)
				return nil
			}, func() (string, error) { return "10.42.0.15", nil })
			if err == nil || fetchCalls.Load() != 0 {
				t.Fatalf("ambiguous identity err=%v fetch calls=%d", err, fetchCalls.Load())
			}
			root, memory, config := restoreTestContents(t, jail)
			if root != oldRoot || memory != oldMemory || config != oldConfig {
				t.Fatalf("refusal changed local snapshot: root=%q memory=%q config=%q", root, memory, config)
			}
		})
	}
}

func TestStartRefetchesIncompleteLocalMemorySnapshot(t *testing.T) {
	id := "sbx-incomplete-local-start"
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "incomplete")
	if err := os.Remove(filepath.Join(jail, "stop-snap", "state.json")); err != nil {
		t.Fatal(err)
	}
	refs := SnapRefs{
		RootfsManifestKey: "x", RootfsSizeBytes: 1,
		MemManifestKey: "y", MemSizeBytes: 1,
		Generation: restoreTestGeneration, CaptureToken: "cmd_current",
	}
	var fetchCalls atomic.Int32
	result, err := runSnapshotStartLifecycle(id, jail, &refs, func() error {
		fetchCalls.Add(1)
		writeRestoreTestGeneration(t, jail, "fetched")
		return writeStopSnapIncarnation(filepath.Join(jail, "stop-snap"), refs)
	}, func() (string, error) { return "10.42.0.11", nil })
	if err != nil {
		t.Fatal(err)
	}
	defer result.releaseLifecycle()
	if fetchCalls.Load() != 1 {
		t.Fatalf("authoritative fetch called %d times", fetchCalls.Load())
	}
}

func TestCaptureMarkerFailureResumesPausedGuest(t *testing.T) {
	snapDir := t.TempDir()
	if err := os.Mkdir(snapshotIncarnationPath(snapDir), 0o700); err != nil {
		t.Fatal(err)
	}
	var resumes atomic.Int32
	err := persistFullStopCapture(snapDir, "capture-1", func() error {
		resumes.Add(1)
		return nil
	})
	if err == nil || resumes.Load() != 1 {
		t.Fatalf("marker failure err=%v resume calls=%d", err, resumes.Load())
	}
}

func TestLocalDiskOnlySnapshotUsesActualStopOutputShape(t *testing.T) {
	refs := SnapRefs{CaptureToken: "capture-1"}
	setupDiskOnly := func(t *testing.T) string {
		t.Helper()
		jail := t.TempDir()
		writeRestoreTestGeneration(t, jail, "disk-only")
		writeRestoreTestFile(t, filepath.Join(jail, "stop-snap", "stop-meta.json"), `{"ip":"10.42.0.2","mac":"02:00:00:00:00:02","tap":"pt-tap-2","rootfs":"/x/rootfs.ext4","disk_only":true}`)
		for _, name := range []string{"config.json", "state.json", "memory-ranges"} {
			if err := os.Remove(filepath.Join(jail, "stop-snap", name)); err != nil {
				t.Fatal(err)
			}
		}
		return jail
	}
	t.Run("actual disk-only output", func(t *testing.T) {
		jail := setupDiskOnly(t)
		usable, err := localStopSnapshotUsableForRefs(jail, refs)
		if err != nil || !usable {
			t.Fatal("valid disk-only stop output was rejected")
		}
	})
	t.Run("corrupt disk-only metadata", func(t *testing.T) {
		jail := setupDiskOnly(t)
		writeRestoreTestFile(t, filepath.Join(jail, "stop-snap", "stop-meta.json"), "not-json")
		usable, _ := localStopSnapshotUsableForRefs(jail, refs)
		if usable {
			t.Fatal("corrupt disk-only metadata was accepted")
		}
	})
	t.Run("incomplete memory snapshot", func(t *testing.T) {
		jail := t.TempDir()
		writeRestoreTestGeneration(t, jail, "memory")
		if err := os.Remove(filepath.Join(jail, "stop-snap", "config.json")); err != nil {
			t.Fatal(err)
		}
		usable, _ := localStopSnapshotUsableForRefs(jail, refs)
		if usable {
			t.Fatal("incomplete memory snapshot was accepted")
		}
	})
}

func TestLocalSnapshotStartBypassesSaturatedHeavyGate(t *testing.T) {
	previousGate := heavyOpsGate
	heavyOpsGate = newHeavyGate(2, 1)
	t.Cleanup(func() { heavyOpsGate = previousGate })
	acquireHeavyOp()
	acquireHeavyOp()
	t.Cleanup(func() {
		inUse, _, _ := heavyOpsGate.stats()
		for i := 0; i < inUse; i++ {
			releaseHeavyOp()
		}
	})

	id := "sbx-local-start-heavy-bypass"
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "local")
	refs := SnapRefs{
		RootfsManifestKey: "x", RootfsSizeBytes: int64(len("local-root")),
		MemManifestKey: "y", MemSizeBytes: int64(len("local-memory")),
		Generation: restoreTestGeneration, CaptureToken: "capture-local",
	}
	if err := writeStopSnapIncarnation(filepath.Join(jail, "stop-snap"), refs); err != nil {
		t.Fatal(err)
	}
	results := make(chan snapshotStartLifecycleResult, 1)
	errs := make(chan error, 1)
	go func() {
		result, err := runSnapshotStartLifecycle(id, jail, &refs, func() error {
			return errors.New("local snapshot unexpectedly fetched")
		}, func() (string, error) {
			return "10.42.0.12", nil
		})
		results <- result
		errs <- err
	}()
	select {
	case result := <-results:
		defer result.releaseLifecycle()
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	case <-time.After(100 * time.Millisecond):
		t.Fatal("local snapshot start waited behind an unrelated saturated transfer gate")
	}
}

func TestDelayedMigrationCleanupCannotDeleteRunningOrNewerIncarnation(t *testing.T) {
	const id = "sbx-delayed-migration-cleanup"
	writeStopped := func(t *testing.T, token string) (string, int64) {
		t.Helper()
		jail := t.TempDir()
		writeRestoreTestGeneration(t, jail, "source")
		if err := writeLocalStopCapture(filepath.Join(jail, "stop-snap"), token); err != nil {
			t.Fatal(err)
		}
		rootfs := filepath.Join(jail, "rootfs.ext4")
		old := time.Now().Add(-time.Minute)
		if err := os.Chtimes(rootfs, old, old); err != nil {
			t.Fatal(err)
		}
		return jail, time.Now().UnixMilli()
	}

	t.Run("exact stopped incarnation is eligible", func(t *testing.T) {
		jail, cutoff := writeStopped(t, "capture-a")
		allowed, reason := migratedSandboxDirCleanupAllowed(id, jail, cutoff, "capture-a")
		if !allowed || reason != "" {
			t.Fatalf("exact stopped incarnation refused: allowed=%t reason=%q", allowed, reason)
		}
	})

	t.Run("missing durable fences fail closed", func(t *testing.T) {
		jail, cutoff := writeStopped(t, "capture-a")
		for _, tc := range []struct {
			cutoff int64
			token  string
		}{
			{0, "capture-a"},
			{cutoff, ""},
			{cutoff, "capture-newer"},
		} {
			if allowed, _ := migratedSandboxDirCleanupAllowed(id, jail, tc.cutoff, tc.token); allowed {
				t.Fatalf("ambiguous cleanup allowed: cutoff=%d token=%q", tc.cutoff, tc.token)
			}
		}
	})

	t.Run("running sandbox is never cleanup eligible", func(t *testing.T) {
		jail, cutoff := writeStopped(t, "capture-a")
		vmsMu.Lock()
		previous := vms[id]
		vms[id] = &vmEntry{jailDir: jail}
		vmsMu.Unlock()
		t.Cleanup(func() {
			vmsMu.Lock()
			if previous == nil {
				delete(vms, id)
			} else {
				vms[id] = previous
			}
			vmsMu.Unlock()
		})
		if allowed, reason := migratedSandboxDirCleanupAllowed(id, jail, cutoff, "capture-a"); allowed || reason != "sandbox-running" {
			t.Fatalf("running cleanup decision: allowed=%t reason=%q", allowed, reason)
		}
	})
}
