package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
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
	root := t.TempDir()
	jail := filepath.Join(root, "jail")
	outside := filepath.Join(root, "outside")
	writeRestoreTestFile(t, filepath.Join(outside, "keep"), "outside")
	writeRestoreTestGeneration(t, jail, "old")
	journal := stopSnapRestoreJournal{
		Version: stopSnapRestoreVersion, Generation: restoreTestGeneration,
		CandidateBase: "../outside", Phase: "prepared",
	}
	if err := writeJSONDurable(snapshotRestoreJournalPath(jail), journal); err != nil {
		t.Fatal(err)
	}
	if err := recoverSnapshotRestoreTransaction("sbx-bad-journal", jail); err != nil {
		t.Fatalf("escaping journal fenced recovery instead of quarantining: %v", err)
	}
	if b, err := os.ReadFile(filepath.Join(outside, "keep")); err != nil || string(b) != "outside" {
		t.Fatalf("escaping journal reached outside the jail: %q %v", b, err)
	}
	broken := onlyBrokenDir(t, jail)
	if _, err := os.Stat(filepath.Join(broken, "journal.json")); err != nil {
		t.Fatalf("escaping journal was not quarantined: %v", err)
	}
	if b, _ := os.ReadFile(filepath.Join(broken, "rootfs.ext4")); string(b) != "old-root" {
		t.Fatalf("quarantine did not keep the live rootfs: %q", b)
	}
	if _, err := os.Stat(snapshotRestoreJournalPath(jail)); !os.IsNotExist(err) {
		t.Fatalf("journal still fences the jail: %v", err)
	}
}

func onlyBrokenDir(t *testing.T, jail string) string {
	t.Helper()
	matches, err := filepath.Glob(filepath.Join(jail, snapshotBrokenStatePrefix+"*"))
	if err != nil || len(matches) != 1 {
		t.Fatalf("want exactly one quarantine dir, got %v (%v)", matches, err)
	}
	return matches[0]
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

func TestMissingBackupQuarantinesInsteadOfFencingForever(t *testing.T) {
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
	snapshotRestorePublishHook = previousHook
	if err := os.Remove(filepath.Join(candidate, "old-rootfs.ext4")); err != nil {
		t.Fatal(err)
	}
	if err := recoverSnapshotRestoreTransaction("sbx-missing-backup", jail); err != nil {
		t.Fatalf("missing backup fenced recovery: %v", err)
	}
	if _, err := os.Stat(snapshotRestoreJournalPath(jail)); !os.IsNotExist(err) {
		t.Fatalf("journal survived quarantine: %v", err)
	}
	root, memory, config := restoreTestContents(t, jail)
	if root != "<missing>" || memory != "<missing>" || config != "<missing>" {
		t.Fatalf("quarantine left a live generation: root=%q memory=%q config=%q", root, memory, config)
	}
	broken := onlyBrokenDir(t, jail)
	for _, path := range []string{
		filepath.Join(broken, "journal.json"),
		filepath.Join(broken, "reason.txt"),
		filepath.Join(broken, filepath.Base(candidate), "rootfs.ext4"),
		filepath.Join(broken, "stop-snap", "memory-ranges"),
	} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("quarantine lost %s: %v", path, err)
		}
	}
	if err := recoverSnapshotRestoreTransaction("sbx-missing-backup", jail); err != nil {
		t.Fatalf("recovery after quarantine is not idempotent: %v", err)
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
		usable, _, err := chooseSnapshotSource(jail, refs)
		if err != nil || !usable {
			t.Fatal("valid disk-only stop output was rejected")
		}
	})
	t.Run("corrupt disk-only metadata", func(t *testing.T) {
		jail := setupDiskOnly(t)
		writeRestoreTestFile(t, filepath.Join(jail, "stop-snap", "stop-meta.json"), "not-json")
		usable, _, _ := chooseSnapshotSource(jail, refs)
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
		usable, _, _ := chooseSnapshotSource(jail, refs)
		if usable {
			t.Fatal("incomplete memory snapshot was accepted")
		}
	})
}

func TestLocalSnapshotStartNeverQueuesForHeavyAdmission(t *testing.T) {
	previousGate := heavyOpsGate
	gate := newHeavyGate(2, 1)
	heavyOpsGate = gate
	t.Cleanup(func() { heavyOpsGate = previousGate })
	gate.acquire(false)
	gate.acquire(false)
	held := true
	releaseHeld := func() {
		if held {
			gate.release(false)
			gate.release(false)
			held = false
		}
	}
	t.Cleanup(releaseHeld)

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
	done := make(chan struct{})
	var result snapshotStartLifecycleResult
	var err error
	// Join before TempDir cleanup and global gate restoration, including failure.
	t.Cleanup(func() {
		releaseHeld()
		<-done
		result.releaseLifecycle()
	})
	go func() {
		result, err = runSnapshotStartLifecycle(id, jail, &refs, func() error {
			return errors.New("local snapshot unexpectedly fetched")
		}, func() (string, error) {
			return "10.42.0.12", nil
		})
		close(done)
	}()
	// Slow local inspection is not transfer admission. Observe the real queue,
	// using the existing gate-test deadlock guard rather than a latency SLO.
	awaitGate(t, "local snapshot start neither completed nor queued", func() bool {
		select {
		case <-done:
			return true
		default:
		}
		_, _, waiting := gate.stats()
		return waiting != 0
	})
	select {
	case <-done:
	default:
		t.Fatal("local snapshot start queued for an unrelated saturated transfer gate")
	}
	if err != nil {
		t.Fatal(err)
	}
	if result.IP != "10.42.0.12" || result.ResumedFrom != resumedFromLocal ||
		result.ResumedCaptureToken != refs.CaptureToken || result.ResumedGeneration != refs.Generation {
		t.Fatalf("local snapshot identity/result changed: %+v", result)
	}
	if inUse, background, waiting := gate.stats(); inUse != 2 || background != 0 || waiting != 0 {
		t.Fatalf("local start changed transfer admission: in-use=%d background=%d waiting=%d", inUse, background, waiting)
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

	t.Run("missing cutoff and changed capture fail closed", func(t *testing.T) {
		jail, cutoff := writeStopped(t, "capture-a")
		for _, tc := range []struct {
			cutoff int64
			token  string
			reason string
		}{
			{0, "capture-a", "missing-cutoff"},
			{cutoff, "capture-newer", "capture-changed"},
		} {
			if allowed, reason := migratedSandboxDirCleanupAllowed(id, jail, tc.cutoff, tc.token); allowed || reason != tc.reason {
				t.Fatalf("cleanup cutoff=%d token=%q: allowed=%t reason=%q want %q", tc.cutoff, tc.token, allowed, reason, tc.reason)
			}
		}
	})

	t.Run("older control plane without a token uses the mtime guard", func(t *testing.T) {
		jail, cutoff := writeStopped(t, "capture-a")
		if allowed, reason := migratedSandboxDirCleanupAllowed(id, jail, cutoff, ""); !allowed {
			t.Fatalf("tokenless cleanup of an older rootfs refused: %q", reason)
		}
		if allowed, reason := migratedSandboxDirCleanupAllowed(id, jail, cutoff-5*time.Minute.Milliseconds(), ""); allowed || reason != "round-trip-guard" {
			t.Fatalf("tokenless cleanup of a re-materialized rootfs: allowed=%t reason=%q", allowed, reason)
		}
	})

	t.Run("dir stopped before capture markers uses the mtime guard", func(t *testing.T) {
		jail, cutoff := writeStopped(t, "")
		if allowed, reason := migratedSandboxDirCleanupAllowed(id, jail, cutoff, "capture-a"); !allowed {
			t.Fatalf("pre-marker dir refused: %q", reason)
		}
		if allowed, reason := migratedSandboxDirCleanupAllowed(id, jail, cutoff-5*time.Minute.Milliseconds(), "capture-a"); allowed || reason != "round-trip-guard" {
			t.Fatalf("pre-marker re-materialized dir: allowed=%t reason=%q", allowed, reason)
		}
	})

	t.Run("token mismatch refuses even with an old rootfs", func(t *testing.T) {
		jail, cutoff := writeStopped(t, "capture-b")
		if allowed, reason := migratedSandboxDirCleanupAllowed(id, jail, cutoff, "capture-a"); allowed || reason != "capture-changed" {
			t.Fatalf("token mismatch: allowed=%t reason=%q", allowed, reason)
		}
	})

	t.Run("corrupt marker with a token refuses", func(t *testing.T) {
		jail, cutoff := writeStopped(t, "capture-a")
		writeRestoreTestFile(t, snapshotIncarnationPath(filepath.Join(jail, "stop-snap")), "not-json")
		if allowed, reason := migratedSandboxDirCleanupAllowed(id, jail, cutoff, "capture-a"); allowed || reason != "capture-ambiguous" {
			t.Fatalf("corrupt marker: allowed=%t reason=%q", allowed, reason)
		}
	})

	t.Run("no rootfs has nothing to protect", func(t *testing.T) {
		jail, cutoff := writeStopped(t, "capture-a")
		if err := os.Remove(filepath.Join(jail, "rootfs.ext4")); err != nil {
			t.Fatal(err)
		}
		if allowed, reason := migratedSandboxDirCleanupAllowed(id, jail, cutoff, "capture-a"); !allowed {
			t.Fatalf("rootfs-less dir refused: %q", reason)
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

const (
	restoreTestGenerationOlder = "1786663000100-11111111111111111111111111111111"
	restoreTestGenerationNewer = "1786663000999-22222222222222222222222222222222"
	restoreTestGenerationTie   = "1786663000123-33333333333333333333333333333333"
)

// restoreTestToken returns a well-formed stop command id; a higher n sorts later.
func restoreTestToken(n int) string {
	return "cmd_01J8" + strings.Repeat("0", 21) + string(rune('0'+n))
}

func writeRestoreTestMarker(t *testing.T, jail, token, generation string) {
	t.Helper()
	if err := writeJSONDurable(snapshotIncarnationPath(filepath.Join(jail, "stop-snap")), stopSnapIncarnation{
		Version: stopSnapRestoreVersion, CaptureToken: token, Generation: generation,
	}); err != nil {
		t.Fatal(err)
	}
}

func makeRestoreTestDiskOnly(t *testing.T, jail string) {
	t.Helper()
	writeRestoreTestFile(t, filepath.Join(jail, "stop-snap", "stop-meta.json"), `{"ip":"10.42.0.2","mac":"02:00:00:00:00:02","tap":"pt-tap-2","rootfs":"/x/rootfs.ext4","disk_only":true}`)
	for _, name := range []string{"config.json", "state.json", "memory-ranges"} {
		if err := os.Remove(filepath.Join(jail, "stop-snap", name)); err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
	}
}

// localRestoreTestRefs names refs whose sizes match writeRestoreTestGeneration(.., "local").
func localRestoreTestRefs(token, generation string) SnapRefs {
	return SnapRefs{
		RootfsManifestKey: "x", RootfsSizeBytes: int64(len("local-root")),
		MemManifestKey: "y", MemSizeBytes: int64(len("local-memory")),
		Generation: generation, CaptureToken: token,
	}
}

func TestChooseSnapshotSourceDecisionTable(t *testing.T) {
	t1, t2 := restoreTestToken(1), restoreTestToken(2)
	for _, tc := range []struct {
		name     string
		setup    func(t *testing.T, jail string)
		refs     SnapRefs
		useLocal bool
		reason   string
		wantErr  bool
	}{
		{name: "no marker is legacy local", refs: localRestoreTestRefs(t2, restoreTestGenerationNewer), useLocal: true, reason: snapshotSourceLegacyLocal},
		{name: "corrupt marker with a valid local fails closed", setup: func(t *testing.T, jail string) {
			writeRestoreTestFile(t, snapshotIncarnationPath(filepath.Join(jail, "stop-snap")), "not-json")
		}, refs: localRestoreTestRefs(t2, restoreTestGenerationNewer), wantErr: true},
		{name: "corrupt marker with nothing valid to protect fetches", setup: func(t *testing.T, jail string) {
			writeRestoreTestFile(t, snapshotIncarnationPath(filepath.Join(jail, "stop-snap")), "not-json")
			_ = os.Remove(filepath.Join(jail, "stop-snap", "state.json"))
		}, refs: localRestoreTestRefs(t2, restoreTestGenerationNewer), reason: snapshotSourceLocalInvalid},
		{name: "missing local fetches", setup: func(t *testing.T, jail string) {
			_ = os.RemoveAll(filepath.Join(jail, "stop-snap"))
		}, refs: localRestoreTestRefs(t2, restoreTestGenerationNewer), reason: snapshotSourceLocalInvalid},
		{name: "same token unpublished", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, t2, "")
		}, refs: localRestoreTestRefs(t2, restoreTestGenerationOlder), useLocal: true, reason: snapshotSourceSameCapture},
		{name: "same token same generation sizes match", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, t2, restoreTestGeneration)
		}, refs: localRestoreTestRefs(t2, restoreTestGeneration), useLocal: true, reason: snapshotSourceSameCapture},
		{name: "same token same generation size mismatch", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, t2, restoreTestGeneration)
		}, refs: func() SnapRefs { r := localRestoreTestRefs(t2, restoreTestGeneration); r.MemSizeBytes++; return r }(), reason: snapshotSourceSameGenerationMismatch},
		{name: "same token same generation disk-only downgrade", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, t2, restoreTestGeneration)
			makeRestoreTestDiskOnly(t, jail)
		}, refs: localRestoreTestRefs(t2, restoreTestGeneration), useLocal: true, reason: snapshotSourceSameCapture},
		{name: "same token refs name an older generation", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, t2, restoreTestGenerationNewer)
		}, refs: localRestoreTestRefs(t2, restoreTestGenerationOlder), useLocal: true, reason: snapshotSourceSameCapture},
		{name: "same token refs name a newer generation of the same capture", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, t2, restoreTestGenerationOlder)
		}, refs: localRestoreTestRefs(t2, restoreTestGenerationNewer), useLocal: true, reason: snapshotSourceSameCapture},
		{name: "local capture token newer", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, t2, "")
		}, refs: localRestoreTestRefs(t1, restoreTestGenerationNewer), useLocal: true, reason: snapshotSourceLocalNewerCapture},
		{name: "authoritative capture token newer wins over a newer-looking local generation", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, t1, restoreTestGenerationNewer)
		}, refs: localRestoreTestRefs(t2, restoreTestGenerationOlder), reason: snapshotSourceAuthoritativeNewer},
		{name: "unparseable different tokens fetch", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, "capture-local", "")
		}, refs: localRestoreTestRefs("capture-remote", restoreTestGenerationNewer), reason: snapshotSourceUnparseableToken},
		{name: "old control plane with an unpublished local capture", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, t2, "")
		}, refs: localRestoreTestRefs("", restoreTestGenerationOlder), useLocal: true, reason: snapshotSourceUnpublishedLocal},
		{name: "old control plane same generation", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, t2, restoreTestGeneration)
		}, refs: localRestoreTestRefs("", restoreTestGeneration), useLocal: true, reason: snapshotSourceSameCapture},
		{name: "old control plane same generation size mismatch", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, t2, restoreTestGeneration)
		}, refs: func() SnapRefs { r := localRestoreTestRefs("", restoreTestGeneration); r.RootfsSizeBytes++; return r }(), reason: snapshotSourceSameGenerationMismatch},
		{name: "old control plane newer authoritative generation", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, t1, restoreTestGenerationOlder)
		}, refs: localRestoreTestRefs("", restoreTestGenerationNewer), reason: snapshotSourceAuthoritativeNewerGen},
		{name: "old control plane older refs generation", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, t2, restoreTestGenerationNewer)
		}, refs: localRestoreTestRefs("", restoreTestGenerationOlder), useLocal: true, reason: snapshotSourceLocalNewerGeneration},
		{name: "old control plane refs without a generation", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, t2, restoreTestGenerationOlder)
		}, refs: localRestoreTestRefs("", ""), useLocal: true, reason: snapshotSourceUnpublishedLocal},
		{name: "tokenless warm marker same generation", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, "", restoreTestGeneration)
		}, refs: localRestoreTestRefs(t2, restoreTestGeneration), useLocal: true, reason: snapshotSourceSameCapture},
		{name: "tokenless warm marker older generation", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, "", restoreTestGenerationOlder)
		}, refs: localRestoreTestRefs(t2, restoreTestGenerationNewer), reason: snapshotSourceAuthoritativeNewerGen},
		{name: "generation millisecond tie keeps local", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, "", restoreTestGeneration)
		}, refs: localRestoreTestRefs("", restoreTestGenerationTie), useLocal: true, reason: snapshotSourceLocalNewerGeneration},
		{name: "unparseable local generation fetches", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, "", "bogus")
		}, refs: localRestoreTestRefs("", restoreTestGenerationNewer), reason: snapshotSourceUnparseableGeneration},
		{name: "marker with neither token nor generation is unpublished local", setup: func(t *testing.T, jail string) {
			writeRestoreTestMarker(t, jail, "", "")
		}, refs: localRestoreTestRefs(t2, restoreTestGenerationNewer), useLocal: true, reason: snapshotSourceUnpublishedLocal},
	} {
		t.Run(tc.name, func(t *testing.T) {
			jail := t.TempDir()
			writeRestoreTestGeneration(t, jail, "local")
			if tc.setup != nil {
				tc.setup(t, jail)
			}
			useLocal, reason, err := chooseSnapshotSource(jail, tc.refs)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("want error, got useLocal=%t reason=%q", useLocal, reason)
				}
				return
			}
			if err != nil || useLocal != tc.useLocal || reason != tc.reason {
				t.Fatalf("got useLocal=%t reason=%q err=%v; want useLocal=%t reason=%q", useLocal, reason, err, tc.useLocal, tc.reason)
			}
		})
	}
}

func runRestoreTestStart(t *testing.T, id, jail string, refs *SnapRefs, fetch func() error) (snapshotStartLifecycleResult, int32) {
	t.Helper()
	var fetchCalls atomic.Int32
	result, err := runSnapshotStartLifecycle(id, jail, refs, func() error {
		fetchCalls.Add(1)
		if fetch == nil {
			return errors.New("unexpected fetch")
		}
		return fetch()
	}, func() (string, error) { return "10.42.0.20", nil })
	if err != nil {
		t.Fatal(err)
	}
	result.releaseLifecycle()
	return result, fetchCalls.Load()
}

func TestStartResumesSameCaptureWhenRefsNameAnotherGeneration(t *testing.T) {
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "local")
	token := restoreTestToken(2)
	writeRestoreTestMarker(t, jail, token, "1786663000124-ffffffffffffffffffffffffffffffff")
	refs := localRestoreTestRefs(token, restoreTestGeneration)
	result, fetches := runRestoreTestStart(t, "sbx-same-capture-other-generation", jail, &refs, nil)
	if fetches != 0 || result.ResumedFrom != resumedFromLocal {
		t.Fatalf("same capture was refetched: fetches=%d result=%#v", fetches, result)
	}
	if root, _, _ := restoreTestContents(t, jail); root != "local-root" {
		t.Fatalf("local capture changed: %q", root)
	}
}

func TestStartWithoutCaptureTokenUsesValidLocalSnapshot(t *testing.T) {
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "local")
	// The stop wrote the marker with its command id; the older control plane
	// sends refs for the previous upload without any token.
	writeRestoreTestMarker(t, jail, restoreTestToken(2), "")
	refs := localRestoreTestRefs("", restoreTestGenerationOlder)
	result, fetches := runRestoreTestStart(t, "sbx-old-cp-local", jail, &refs, nil)
	if fetches != 0 {
		t.Fatalf("old control plane start refetched a valid local capture %d times", fetches)
	}
	if result.IP != "10.42.0.20" || result.ResumedFrom != resumedFromLocal || result.ResumedCaptureToken != restoreTestToken(2) {
		t.Fatalf("unexpected result: %#v", result)
	}
}

func TestStartWithoutCaptureTokenFetchesNewerGeneration(t *testing.T) {
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "local")
	writeRestoreTestMarker(t, jail, restoreTestToken(1), restoreTestGenerationOlder)
	refs := localRestoreTestRefs("", restoreTestGenerationNewer)
	result, fetches := runRestoreTestStart(t, "sbx-old-cp-fetch", jail, &refs, func() error {
		writeRestoreTestGeneration(t, jail, "fetched")
		return writeStopSnapIncarnation(filepath.Join(jail, "stop-snap"), refs)
	})
	if fetches != 1 {
		t.Fatalf("newer authoritative generation fetched %d times", fetches)
	}
	if result.ResumedFrom != resumedFromFetched || result.ResumedGeneration != restoreTestGenerationNewer || result.ResumedCaptureToken != "" {
		t.Fatalf("unexpected result: %#v", result)
	}
}

func TestStartNeverResumesAnOlderCaptureThanTheAuthoritativeOne(t *testing.T) {
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "stale")
	writeRestoreTestMarker(t, jail, restoreTestToken(1), restoreTestGenerationNewer)
	refs := localRestoreTestRefs(restoreTestToken(2), restoreTestGenerationOlder)
	result, fetches := runRestoreTestStart(t, "sbx-round-trip-stale", jail, &refs, func() error {
		writeRestoreTestGeneration(t, jail, "fetched")
		return writeStopSnapIncarnation(filepath.Join(jail, "stop-snap"), refs)
	})
	if fetches != 1 || result.ResumedFrom != resumedFromFetched || result.ResumedCaptureToken != restoreTestToken(2) {
		t.Fatalf("stale local capture was resumed: fetches=%d result=%#v", fetches, result)
	}
}

func TestStartPrefersLocalDiskOnlyDowngradeOverPublishedMemoryImage(t *testing.T) {
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "local")
	token := restoreTestToken(2)
	writeRestoreTestMarker(t, jail, token, restoreTestGeneration)
	makeRestoreTestDiskOnly(t, jail)
	refs := localRestoreTestRefs(token, restoreTestGeneration)
	result, fetches := runRestoreTestStart(t, "sbx-disk-only-downgrade", jail, &refs, nil)
	if fetches != 0 {
		t.Fatalf("poisoned memory image was refetched over the disk-only downgrade %d times", fetches)
	}
	if result.ResumedFrom != resumedFromLocal || result.ResumedGeneration != restoreTestGeneration {
		t.Fatalf("unexpected result: %#v", result)
	}
}

func TestStartResultReportsResumedIdentity(t *testing.T) {
	t.Run("legacy local without marker", func(t *testing.T) {
		jail := t.TempDir()
		writeRestoreTestGeneration(t, jail, "local")
		result, _ := runRestoreTestStart(t, "sbx-identity-legacy", jail, nil, nil)
		if result.ResumedFrom != resumedFromLegacy || result.ResumedCaptureToken != "" || result.ResumedGeneration != "" {
			t.Fatalf("unexpected result: %#v", result)
		}
	})
	t.Run("local marker without refs", func(t *testing.T) {
		jail := t.TempDir()
		writeRestoreTestGeneration(t, jail, "local")
		writeRestoreTestMarker(t, jail, restoreTestToken(3), restoreTestGeneration)
		result, _ := runRestoreTestStart(t, "sbx-identity-local", jail, nil, nil)
		if result.ResumedFrom != resumedFromLocal || result.ResumedCaptureToken != restoreTestToken(3) || result.ResumedGeneration != restoreTestGeneration {
			t.Fatalf("unexpected result: %#v", result)
		}
	})
	t.Run("already running makes no claim", func(t *testing.T) {
		const id = "sbx-identity-running"
		jail := t.TempDir()
		writeRestoreTestGeneration(t, jail, "local")
		writeRestoreTestMarker(t, jail, restoreTestToken(3), restoreTestGeneration)
		vmsMu.Lock()
		vms[id] = &vmEntry{ip: "10.42.0.21"}
		vmsMu.Unlock()
		t.Cleanup(func() {
			vmsMu.Lock()
			delete(vms, id)
			vmsMu.Unlock()
		})
		result, _ := runRestoreTestStart(t, id, jail, nil, nil)
		if !result.AlreadyRunning || result.ResumedFrom != "" || result.ResumedCaptureToken != "" {
			t.Fatalf("unexpected result: %#v", result)
		}
	})
}

func TestStopSnapshotMatchesRefsComparesTokenOnlyWhenBothPresent(t *testing.T) {
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "local")
	writeRestoreTestMarker(t, jail, "", restoreTestGeneration)
	if !stopSnapshotMatchesRefs(jail, localRestoreTestRefs(restoreTestToken(1), restoreTestGeneration)) {
		t.Fatal("tokenless warm marker did not match tokened refs of the same generation")
	}
	writeRestoreTestMarker(t, jail, restoreTestToken(1), restoreTestGeneration)
	if !stopSnapshotMatchesRefs(jail, localRestoreTestRefs("", restoreTestGeneration)) {
		t.Fatal("tokened marker did not match tokenless refs of the same generation")
	}
	if stopSnapshotMatchesRefs(jail, localRestoreTestRefs(restoreTestToken(2), restoreTestGeneration)) {
		t.Fatal("different known tokens matched")
	}
	if stopSnapshotMatchesRefs(jail, localRestoreTestRefs(restoreTestToken(1), restoreTestGenerationNewer)) {
		t.Fatal("different generation matched")
	}
}

func TestPoisonedJournalIsQuarantinedAndStartProceeds(t *testing.T) {
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "old")
	writeRestoreTestMarker(t, jail, restoreTestToken(1), restoreTestGenerationOlder)
	writeRestoreTestFile(t, snapshotRestoreJournalPath(jail), "not-json")
	refs := localRestoreTestRefs(restoreTestToken(2), restoreTestGenerationNewer)
	result, fetches := runRestoreTestStart(t, "sbx-poisoned-journal", jail, &refs, func() error {
		writeRestoreTestGeneration(t, jail, "fetched")
		return writeStopSnapIncarnation(filepath.Join(jail, "stop-snap"), refs)
	})
	if fetches != 1 || result.ResumedFrom != resumedFromFetched {
		t.Fatalf("start after a poisoned journal: fetches=%d result=%#v", fetches, result)
	}
	broken := onlyBrokenDir(t, jail)
	if b, _ := os.ReadFile(filepath.Join(broken, "rootfs.ext4")); string(b) != "old-root" {
		t.Fatalf("quarantine lost the old rootfs: %q", b)
	}
	if b, _ := os.ReadFile(filepath.Join(broken, "journal.json")); string(b) != "not-json" {
		t.Fatalf("quarantine lost the journal: %q", b)
	}
}

func TestRecoveryNeverQuarantinesARunningSandbox(t *testing.T) {
	const id = "sbx-quarantine-running"
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "live")
	writeRestoreTestFile(t, snapshotRestoreJournalPath(jail), "not-json")
	vmsMu.Lock()
	vms[id] = &vmEntry{jailDir: jail}
	vmsMu.Unlock()
	t.Cleanup(func() {
		vmsMu.Lock()
		delete(vms, id)
		vmsMu.Unlock()
	})
	if err := recoverSnapshotRestoreTransaction(id, jail); err == nil {
		t.Fatal("recovery ran while the sandbox was running")
	}
	if root, _, _ := restoreTestContents(t, jail); root != "live-root" {
		t.Fatalf("running sandbox rootfs moved: %q", root)
	}
	if matches, _ := filepath.Glob(filepath.Join(jail, snapshotBrokenStatePrefix+"*")); len(matches) != 0 {
		t.Fatalf("running sandbox quarantined: %v", matches)
	}
}

// findRestoreTestContent reports how many regular files under root hold body.
func findRestoreTestContent(t *testing.T, root, body string) int {
	t.Helper()
	count := 0
	_ = filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err == nil && entry.Type().IsRegular() {
			if b, readErr := os.ReadFile(path); readErr == nil && string(b) == body {
				count++
			}
		}
		return nil
	})
	return count
}

// Red team: at every forward crash point, a journal that can no longer be
// trusted (or a quarantine that itself crashes part-way) must move the old
// generation aside, never delete it.
func TestQuarantineNeverDiscardsTheOldGeneration(t *testing.T) {
	phases := []string{
		"prepared", "old_rootfs_moved", "old_rootfs_etag_moved", "old_rootfs_sha_moved",
		"new_rootfs_live", "new_rootfs_etag_live", "new_rootfs_sha_live", "old_snap_moved", "new_snap_live",
	}
	for _, phase := range phases {
		for _, mode := range []string{"poisoned-journal", "quarantine-crashed-after-moving-candidate"} {
			t.Run(mode+"/"+phase, func(t *testing.T) {
				jail := t.TempDir()
				writeRestoreTestGeneration(t, jail, "old")
				candidate, err := newSnapshotRestoreCandidate(jail, restoreTestGeneration)
				if err != nil {
					t.Fatal(err)
				}
				writeRestoreTestGeneration(t, candidate, "new")
				previousHook := snapshotRestorePublishHook
				t.Cleanup(func() { snapshotRestorePublishHook = previousHook })
				snapshotRestorePublishHook = func(at string) error {
					if at == phase {
						return errors.New("simulated process interruption")
					}
					return nil
				}
				if err := publishStagedSnapshot(jail, candidate, SnapRefs{Generation: restoreTestGeneration}); err == nil {
					t.Fatal("publication unexpectedly completed")
				}
				snapshotRestorePublishHook = previousHook
				switch mode {
				case "poisoned-journal":
					writeRestoreTestFile(t, snapshotRestoreJournalPath(jail), "not-json")
				default:
					broken, err := newBrokenSnapshotStateDir(jail)
					if err != nil {
						t.Fatal(err)
					}
					if err := os.Rename(candidate, filepath.Join(broken, filepath.Base(candidate))); err != nil {
						t.Fatal(err)
					}
				}
				for i := 0; i < 2; i++ {
					if err := recoverSnapshotRestoreTransaction("sbx-quarantine-matrix", jail); err != nil {
						t.Fatalf("recovery pass %d: %v", i, err)
					}
				}
				if _, err := os.Stat(snapshotRestoreJournalPath(jail)); !os.IsNotExist(err) {
					t.Fatalf("journal survived: %v", err)
				}
				for _, body := range []string{"old-root", "old-memory", "old-etag", "old-sha"} {
					if n := findRestoreTestContent(t, jail, body); n != 1 {
						t.Fatalf("%s present %d times after recovery", body, n)
					}
				}
				root, memory, _ := restoreTestContents(t, jail)
				mixed := (root == "old-root") != (memory == "old-memory") && !(root == "<missing>" && memory == "<missing>")
				if mixed || root == "new-root" && memory != "new-memory" || memory == "new-memory" && root != "new-root" {
					t.Fatalf("mixed live generation: root=%q memory=%q", root, memory)
				}
			})
		}
	}
}

// A guest resumed from a local stop snapshot may write its disk before any new
// stop capture exists: it can be reaped as stale (a start that outlived the
// control plane's stuck-start reaper), crash, or fail readiness. The resume
// itself consumes the memory image, so no later start pairs that RAM with the
// newer disk.
func TestResumedMemoryImageIsNeverRestoredAgain(t *testing.T) {
	token := restoreTestToken(2)
	consumed := func(t *testing.T) (string, func() error) {
		t.Helper()
		jail := t.TempDir()
		writeRestoreTestGeneration(t, jail, "local")
		writeRestoreTestMarker(t, jail, token, restoreTestGeneration)
		undo, err := consumeStopSnapMemoryImage(filepath.Join(jail, "stop-snap"))
		if err != nil {
			t.Fatal(err)
		}
		return jail, undo
	}

	t.Run("the downgrade keeps what a cold boot needs", func(t *testing.T) {
		jail, _ := consumed(t)
		snapDir := filepath.Join(jail, "stop-snap")
		if valid, diskOnly := localStopSnapshotValid(jail); !valid || !diskOnly {
			t.Fatalf("consumed snapshot valid=%t diskOnly=%t, want a valid disk-only pair", valid, diskOnly)
		}
		if err := validateDiskOnlyStopSnapshot(snapDir); err != nil {
			t.Fatal(err)
		}
		if validateResumeSidecarDir(snapDir) == nil {
			t.Fatal("a consumed memory image still validates for a memory restore")
		}
		if marker, err := readStopSnapIncarnation(snapDir); err != nil || marker.CaptureToken != token {
			t.Fatalf("capture identity lost: %#v %v", marker, err)
		}
	})

	t.Run("the same capture cold-boots the local disk instead of refetching", func(t *testing.T) {
		jail, _ := consumed(t)
		refs := localRestoreTestRefs(token, restoreTestGeneration)
		if stopSnapshotMatchesRefs(jail, refs) {
			t.Fatal("a consumed memory image still matches its refs as a restorable pair")
		}
		result, fetches := runRestoreTestStart(t, "sbx-consumed-same-capture", jail, &refs, nil)
		if fetches != 0 || result.ResumedFrom != resumedFromLocal {
			t.Fatalf("fetches=%d result=%#v", fetches, result)
		}
		if _, diskOnly := localStopSnapshotValid(jail); !diskOnly {
			t.Fatal("the start handed the consumed memory image back to the resume")
		}
	})

	t.Run("without refs the local disk-only pair is used", func(t *testing.T) {
		jail, _ := consumed(t)
		runRestoreTestStart(t, "sbx-consumed-no-refs", jail, nil, nil)
		if _, diskOnly := localStopSnapshotValid(jail); !diskOnly {
			t.Fatal("the consumed memory image became restorable again")
		}
	})

	t.Run("a strictly newer capture is fetched", func(t *testing.T) {
		jail, _ := consumed(t)
		refs := localRestoreTestRefs(restoreTestToken(3), restoreTestGenerationNewer)
		result, fetches := runRestoreTestStart(t, "sbx-consumed-newer", jail, &refs, func() error {
			writeRestoreTestGeneration(t, jail, "fetched")
			return writeStopSnapIncarnation(filepath.Join(jail, "stop-snap"), refs)
		})
		if fetches != 1 || result.ResumedFrom != resumedFromFetched {
			t.Fatalf("fetches=%d result=%#v", fetches, result)
		}
	})

	t.Run("undo restores the image when the hypervisor never started", func(t *testing.T) {
		jail, undo := consumed(t)
		if err := undo(); err != nil {
			t.Fatal(err)
		}
		if valid, diskOnly := localStopSnapshotValid(jail); !valid || diskOnly {
			t.Fatalf("after undo valid=%t diskOnly=%t, want the memory snapshot back", valid, diskOnly)
		}
		if b, _ := os.ReadFile(filepath.Join(jail, "stop-snap", "stop-meta.json")); !strings.Contains(string(b), `"tap":"pt-tap-2"`) || strings.Contains(string(b), "disk_only") {
			t.Fatalf("undo did not restore the original stop-meta: %s", b)
		}
	})

	t.Run("a fresh stop capture is restorable again", func(t *testing.T) {
		jail, _ := consumed(t)
		writeRestoreTestGeneration(t, jail, "local")
		if valid, diskOnly := localStopSnapshotValid(jail); !valid || diskOnly {
			t.Fatalf("fresh capture valid=%t diskOnly=%t", valid, diskOnly)
		}
	})
}

// The resume must consume the image before cloud-hypervisor exists (resume=true
// runs the vCPUs without waiting for our ch-remote call), and may undo it only
// when CH never ran: startCH's error means the exec failed or systemd refused the
// scope on every attempt, and both happen before CH could read the image.
func TestResumeConsumesTheMemoryImageBeforeTheHypervisorStarts(t *testing.T) {
	body := funcBody(t, readSource(t, "pause.go"), "func loadAndResumeLocked(")
	diskOnly := strings.Index(body, "if meta.DiskOnly {")
	consume := strings.Index(body, "pendingConsume.publish()")
	launch := strings.Index(body, "startCH(")
	undo := strings.Index(body, "undoConsume()")
	if diskOnly < 0 || consume < 0 || launch < 0 || undo < 0 {
		t.Fatalf("anchors moved: diskOnly=%d consume=%d launch=%d undo=%d", diskOnly, consume, launch, undo)
	}
	if !(diskOnly < consume && consume < launch && launch < undo) {
		t.Fatalf("memory image is not consumed before CH starts: diskOnly=%d consume=%d launch=%d undo=%d", diskOnly, consume, launch, undo)
	}
	if strings.Count(body, "undoConsume()") != 1 {
		t.Fatal("the consumed image may only be restored on the exec-failure branch")
	}
}

// A start that cannot resume the memory image boots the kept disk without it,
// and so do a resize and a restore from a backup. The boot changes the disk and
// its VM may end without a stop, so it uses the image up as a resume does: no
// later start, upload or clone pairs the old memory with the newer disk.
func TestAColdBootUsesUpTheMemoryImage(t *testing.T) {
	const id = "sbx_cold_boot_image"
	token := restoreTestToken(2)
	refs := localRestoreTestRefs(token, restoreTestGeneration)
	// A sandbox whose stop saved its memory, on a host without the module disk of
	// that image: a start gives the memory up. Its boots end where they wait for
	// their volumes: past all they do to the disk, before there is a VM.
	stopped := func(t *testing.T) (jail, kernel string) {
		t.Helper()
		resetIPState(t)
		setVoldClient(t, nil)
		jail = withStopMemoryJail(t, id)
		writeRestoreTestGeneration(t, jail, "local")
		writeRestoreTestMarker(t, jail, token, restoreTestGeneration)
		writeRestoreTestFile(t, filepath.Join(jail, "stop-snap", "config.json"),
			`{"cpus":{"boot_vcpus":1},"memory":{"size":1048576},"disks":[{"path":"`+filepath.Join(guestKmodDir(), "gone.img")+`"}]}`)
		kernel = filepath.Join(guestKmodDir(), "vmlinux")
		writeRestoreTestFile(t, kernel, "kernel")
		p := &volBootPrep{done: make(chan struct{}), err: errors.New("stop here")}
		close(p.done)
		volBootMu.Lock()
		volBootPreps[id] = p
		volBootMu.Unlock()
		t.Cleanup(func() { volDropBootPrepare(id) })
		return jail, kernel
	}
	start := func(string, string) error { _, err := loadAndResume(id, nil); return err }
	fromBackup := func(jail, kernel string) error {
		backup := filepath.Join(dataRoot, "backup.ext4")
		if err := os.WriteFile(backup, []byte("backup-root"), 0o644); err != nil {
			return err
		}
		_, err := startVM(id, 1, 512, 0, 0, kernel, backup, 4242, nil)
		return err
	}
	for _, c := range []struct {
		name, ends string
		boot       func(jail, kernel string) error
	}{
		{"a start", "stop here", start},
		{"a resize that fails while the disk grows", "grow rootfs", func(jail, kernel string) error {
			_, err := startVM(id, 1, 512, 0, 1, kernel, filepath.Join(jail, "rootfs.ext4"), 4242, nil)
			return err
		}},
		{"a restore from a backup", "stop here", fromBackup},
	} {
		t.Run(c.name, func(t *testing.T) {
			jail, kernel := stopped(t)
			if err := c.boot(jail, kernel); err == nil || !strings.Contains(err.Error(), c.ends) {
				t.Fatalf("the boot ended elsewhere: %v", err)
			}
			if _, fetches := runRestoreTestStart(t, id, jail, &refs, nil); fetches != 0 {
				t.Fatal("the next start took the last stop's snapshot in place of the newer disk")
			}
			if valid, diskOnly := localStopSnapshotValid(jail); !valid || !diskOnly {
				t.Fatalf("valid=%t diskOnly=%t: the next start would resume the old memory over the newer disk", valid, diskOnly)
			}
			if ok, _ := localCaptureStillPushable(jail, token); ok {
				t.Fatal("the old memory would be uploaded as a pair with the newer disk")
			}
		})
	}

	// Refused before its boot, the disk is as the stop left it: the next try has
	// the memory again.
	t.Run("a start refused for a volume keeps the image", func(t *testing.T) {
		jail, kernel := stopped(t)
		volStashStart(id, []vold.VolMount{{MountID: "vm_excl", MountPath: "/work", Generation: 2, Exclusive: true}})
		if err := start(jail, kernel); !errors.Is(err, errVolUnavailable) {
			t.Fatalf("a start without its exclusive volume: %v", err)
		}
		if valid, diskOnly := localStopSnapshotValid(jail); !valid || diskOnly {
			t.Fatalf("valid=%t diskOnly=%t: the refused start threw the memory away", valid, diskOnly)
		}
	})

	// Unless the disk was owed a repair, which ran before the refusal.
	t.Run("a start refused after it repaired the disk does not", func(t *testing.T) {
		jail, kernel := stopped(t)
		noteRootfsDamage(jail, "bitmap differences")
		volStashStart(id, []vold.VolMount{{MountID: "vm_excl", MountPath: "/work", Generation: 2, Exclusive: true}})
		if err := start(jail, kernel); !errors.Is(err, errVolUnavailable) {
			t.Fatalf("a start without its exclusive volume: %v", err)
		}
		if valid, diskOnly := localStopSnapshotValid(jail); !valid || !diskOnly {
			t.Fatalf("valid=%t diskOnly=%t: the next start would resume the old memory over the repaired disk", valid, diskOnly)
		}
	})

	// No start can read such a record, so it stands in nobody's way.
	t.Run("a record that does not parse does not stop a restore from a backup", func(t *testing.T) {
		jail, kernel := stopped(t)
		writeRestoreTestFile(t, filepath.Join(jail, "stop-snap", "stop-meta.json"), "not-json")
		if err := fromBackup(jail, kernel); err == nil || !strings.Contains(err.Error(), "stop here") {
			t.Fatalf("the boot ended elsewhere: %v", err)
		}
	})

	t.Run("an image that cannot be marked keeps its disk", func(t *testing.T) {
		jail, kernel := stopped(t)
		record := filepath.Join(jail, "stop-snap", "stop-meta.json")
		before, _, _ := restoreTestContents(t, jail)
		if err := errors.Join(os.Remove(record), os.Mkdir(record, 0o755)); err != nil {
			t.Fatal(err)
		}
		if err := fromBackup(jail, kernel); err == nil || !strings.Contains(err.Error(), "memory image as used") {
			t.Fatalf("the boot went on without the mark: %v", err)
		}
		if after, _, _ := restoreTestContents(t, jail); after != before {
			t.Fatalf("the disk was replaced all the same: %q", after)
		}
	})
}

// A stop that force-terminates a wedged hypervisor writes no snapshot but still
// becomes the row's capture epoch. The next start cold-boots the kept disk and
// must report that stop, not the earlier capture whose marker was left behind
// (prod 2026-09-23: snapshot_epoch_mismatch on a disk-only start).
func TestForceTerminatedStopRestampsTheLocalCapture(t *testing.T) {
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "local")
	writeRestoreTestMarker(t, jail, restoreTestToken(2), restoreTestGeneration)
	// The guest that wedged was resumed from that capture, which consumed it.
	if _, err := consumeStopSnapMemoryImage(filepath.Join(jail, "stop-snap")); err != nil {
		t.Fatal(err)
	}
	if err := stampForceTerminatedStop(jail, restoreTestToken(3)); err != nil {
		t.Fatal(err)
	}
	// The control plane withholds refs uploaded before the current stop.
	result, fetches := runRestoreTestStart(t, "sbx-force-terminated-stop", jail, nil, nil)
	if fetches != 0 || result.ResumedCaptureToken != restoreTestToken(3) || result.ResumedGeneration != "" {
		t.Fatalf("fetches=%d result=%#v, want the force-terminated stop's capture", fetches, result)
	}
}

// A redelivered create (agent restart, or past inflightCmds' 30 s grace) for a
// sandbox already running here must report it running and build nothing: a
// second startVM would re-clone over the live rootfs and delete the live TAP.
// A create still in flight keeps every other create and start of the sandbox
// out until its VM is installed.
func TestCreateIsIdempotentForATrackedOrInFlightSandbox(t *testing.T) {
	id := "sbx-create-redelivered"
	t.Cleanup(func() {
		vmsMu.Lock()
		delete(vms, id)
		vmsMu.Unlock()
		dropPending(id)
	})

	first := admitCreate(id)
	if first.verdict != createProceed {
		t.Fatalf("first create: verdict %d (%s)", first.verdict, first.reason)
	}
	if dup := admitCreate(id); dup.verdict != createRefused {
		t.Fatalf("create while another is in flight: verdict %d", dup.verdict)
	}
	resumed := false
	if _, err := runSnapshotStartLifecycle(id, t.TempDir(), nil, nil, func() (string, error) {
		resumed = true
		return "10.42.0.77", nil
	}); err == nil || resumed {
		t.Fatalf("start during an in-flight create: err=%v resumed=%v", err, resumed)
	}

	// The first create installs its VM, its guest answers, and it finishes.
	vmsMu.Lock()
	vms[id] = &vmEntry{ip: "10.42.0.21", bootReady: true}
	vmsMu.Unlock()
	first.release()

	again := admitCreate(id)
	defer again.release()
	if again.verdict != createTracked {
		t.Fatalf("redelivered create of a running sandbox: verdict %d (%s)", again.verdict, again.reason)
	}
	_, su, errMsg := trackedCreateOutcome(id, again)
	if errMsg != "" || su["state"] != "running" || su["internalIp"] != "10.42.0.21" {
		t.Fatalf("redelivered create outcome: state=%v err=%q", su, errMsg)
	}

	// A tracked VM whose guest never answers is neither re-created nor reported running.
	vmsMu.Lock()
	vms[id].bootReady = false
	vmsMu.Unlock()
	oldWait, oldFn := createTrackedReadyWait, waitForGuestReadyFn
	createTrackedReadyWait = time.Millisecond
	waitForGuestReadyFn = func(string, time.Duration) bool { return false }
	t.Cleanup(func() { createTrackedReadyWait, waitForGuestReadyFn = oldWait, oldFn })
	if _, su, errMsg := trackedCreateOutcome(id, admitCreate(id)); errMsg == "" || su != nil {
		t.Fatalf("unready tracked VM: state=%v err=%q", su, errMsg)
	}

	// A hypervisor held for recovery adoption is not re-created over.
	vmsMu.Lock()
	delete(vms, id)
	vmsMu.Unlock()
	addPending(id, &pendingVM{})
	if a := admitCreate(id); a.verdict != createRefused {
		t.Fatalf("create of a pending-recovery sandbox: verdict %d", a.verdict)
	}
}
