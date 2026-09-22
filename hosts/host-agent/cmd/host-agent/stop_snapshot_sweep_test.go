package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func withSweepTestDataRoot(t *testing.T) string {
	t.Helper()
	previous := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = previous })
	return dataRoot
}

func sweepTestJail(t *testing.T, id string) string {
	t.Helper()
	jail := filepath.Join(dataRoot, "vms", id)
	if err := os.MkdirAll(jail, 0o755); err != nil {
		t.Fatal(err)
	}
	return jail
}

func ageSweepTestPath(t *testing.T, path string, age time.Duration) {
	t.Helper()
	when := time.Now().Add(-age)
	if err := os.Chtimes(path, when, when); err != nil {
		t.Fatal(err)
	}
}

func sweepTestCandidate(t *testing.T, jail string, age time.Duration, withBackup bool) string {
	t.Helper()
	candidate, err := newSnapshotRestoreCandidate(jail, restoreTestGeneration)
	if err != nil {
		t.Fatal(err)
	}
	writeRestoreTestGeneration(t, candidate, "orphan")
	if withBackup {
		writeRestoreTestFile(t, filepath.Join(candidate, "old-rootfs.ext4"), "sole-old-root")
	}
	ageSweepTestPath(t, candidate, age)
	return candidate
}

func sweepTestBroken(t *testing.T, jail string, age time.Duration) string {
	t.Helper()
	broken, err := newBrokenSnapshotStateDir(jail)
	if err != nil {
		t.Fatal(err)
	}
	writeRestoreTestFile(t, filepath.Join(broken, "reason.txt"), "test")
	ageSweepTestPath(t, broken, age)
	return broken
}

func assertSweepTestExists(t *testing.T, path string, want bool) {
	t.Helper()
	_, err := os.Lstat(path)
	if exists := err == nil; exists != want {
		t.Fatalf("%s exists=%t want %t (%v)", path, exists, want, err)
	}
}

func TestBootSweepRemovesOrphanCandidates(t *testing.T) {
	withSweepTestDataRoot(t)

	// An orphan left by a crash mid-materialize, young or not, is removed.
	orphanJail := sweepTestJail(t, "sbx-boot-orphan")
	writeRestoreTestGeneration(t, orphanJail, "live")
	orphan := sweepTestCandidate(t, orphanJail, time.Minute, false)
	writeRestoreTestFile(t, filepath.Join(orphanJail, snapshotRestoreJournalTmpPrefix+"123"), "{")

	// A journaled publication is rolled back first, which consumes its candidate.
	journaledJail := sweepTestJail(t, "sbx-boot-journaled")
	writeRestoreTestGeneration(t, journaledJail, "old")
	journaled, err := newSnapshotRestoreCandidate(journaledJail, restoreTestGeneration)
	if err != nil {
		t.Fatal(err)
	}
	writeRestoreTestGeneration(t, journaled, "new")
	previousHook := snapshotRestorePublishHook
	t.Cleanup(func() { snapshotRestorePublishHook = previousHook })
	snapshotRestorePublishHook = func(at string) error {
		if at == "new_rootfs_live" {
			return errors.New("simulated host crash")
		}
		return nil
	}
	if err := publishStagedSnapshot(journaledJail, journaled, SnapRefs{Generation: restoreTestGeneration}); err == nil {
		t.Fatal("publication unexpectedly completed")
	}
	snapshotRestorePublishHook = previousHook
	extra := sweepTestCandidate(t, journaledJail, time.Minute, false)

	// An orphan that somehow still holds an old generation is moved, not deleted.
	backupJail := sweepTestJail(t, "sbx-boot-backup")
	withBackup := sweepTestCandidate(t, backupJail, time.Minute, true)

	// Quarantine dirs expire after the retention window only.
	brokenJail := sweepTestJail(t, "sbx-boot-broken")
	expired := sweepTestBroken(t, brokenJail, 25*time.Hour)
	recent := sweepTestBroken(t, brokenJail, time.Hour)

	// A running sandbox's journal is left alone, and so are its candidates.
	const runningID = "sbx-boot-running"
	runningJail := sweepTestJail(t, runningID)
	writeRestoreTestFile(t, snapshotRestoreJournalPath(runningJail), "not-json")
	runningCandidate := sweepTestCandidate(t, runningJail, 5*time.Hour, false)
	vmsMu.Lock()
	vms[runningID] = &vmEntry{jailDir: runningJail}
	vmsMu.Unlock()
	t.Cleanup(func() {
		vmsMu.Lock()
		delete(vms, runningID)
		vmsMu.Unlock()
	})

	sweepInterruptedSnapshotRestores()

	assertSweepTestExists(t, orphan, false)
	assertSweepTestExists(t, filepath.Join(orphanJail, snapshotRestoreJournalTmpPrefix+"123"), false)
	if root, _, _ := restoreTestContents(t, orphanJail); root != "live-root" {
		t.Fatalf("boot sweep touched the live generation: %q", root)
	}

	assertSweepTestExists(t, journaled, false)
	assertSweepTestExists(t, extra, false)
	assertSweepTestExists(t, snapshotRestoreJournalPath(journaledJail), false)
	if root, memory, _ := restoreTestContents(t, journaledJail); root != "old-root" || memory != "old-memory" {
		t.Fatalf("journaled publication not rolled back: root=%q memory=%q", root, memory)
	}

	assertSweepTestExists(t, withBackup, false)
	moved := onlyBrokenDir(t, backupJail)
	if b, err := os.ReadFile(filepath.Join(moved, filepath.Base(withBackup), "old-rootfs.ext4")); err != nil || string(b) != "sole-old-root" {
		t.Fatalf("orphan backup was not preserved: %q %v", b, err)
	}

	assertSweepTestExists(t, expired, false)
	assertSweepTestExists(t, recent, true)

	assertSweepTestExists(t, snapshotRestoreJournalPath(runningJail), true)
	assertSweepTestExists(t, runningCandidate, true)
}

func TestPeriodicSweepSkipsBusyOrLockedOrYoungCandidates(t *testing.T) {
	withSweepTestDataRoot(t)
	const old = 4 * time.Hour

	idleJail := sweepTestJail(t, "sbx-sweep-idle")
	stale := sweepTestCandidate(t, idleJail, old, false)
	young := sweepTestCandidate(t, idleJail, time.Hour, false)
	staleBackup := sweepTestCandidate(t, idleJail, old, true)
	expired := sweepTestBroken(t, idleJail, 25*time.Hour)
	recent := sweepTestBroken(t, idleJail, time.Hour)

	const busyID = "sbx-sweep-busy"
	busyJail := sweepTestJail(t, busyID)
	busyCandidate := sweepTestCandidate(t, busyJail, old, false)
	busyBroken := sweepTestBroken(t, busyJail, 25*time.Hour)
	markSandboxBusy(busyID)

	const lockedID = "sbx-sweep-locked"
	lockedJail := sweepTestJail(t, lockedID)
	lockedCandidate := sweepTestCandidate(t, lockedJail, old, false)
	unlock := lockSnapLifecycle(lockedID)

	journalJail := sweepTestJail(t, "sbx-sweep-journal")
	named := sweepTestCandidate(t, journalJail, old, false)
	unnamed := sweepTestCandidate(t, journalJail, old, false)
	if err := writeJSONDurable(snapshotRestoreJournalPath(journalJail), stopSnapRestoreJournal{
		Version: stopSnapRestoreVersion, Generation: restoreTestGeneration,
		CandidateBase: filepath.Base(named), Phase: "prepared",
	}); err != nil {
		t.Fatal(err)
	}
	ageSweepTestPath(t, named, old)
	ageSweepTestPath(t, unnamed, old)

	poisonedJail := sweepTestJail(t, "sbx-sweep-poisoned")
	poisonedCandidate := sweepTestCandidate(t, poisonedJail, old, false)
	writeRestoreTestFile(t, snapshotRestoreJournalPath(poisonedJail), "not-json")
	ageSweepTestPath(t, poisonedCandidate, old)

	removed := sweepStaleSnapshotRestoreCandidates()
	unlock()

	// stale + staleBackup (moved) + expired + unnamed.
	if removed != 4 {
		t.Fatalf("removed=%d want 4", removed)
	}
	assertSweepTestExists(t, stale, false)
	assertSweepTestExists(t, young, true)
	assertSweepTestExists(t, staleBackup, false)
	assertSweepTestExists(t, expired, false)
	assertSweepTestExists(t, recent, true)
	var preserved bool
	matches, _ := filepath.Glob(filepath.Join(idleJail, snapshotBrokenStatePrefix+"*", filepath.Base(staleBackup), "old-rootfs.ext4"))
	for _, match := range matches {
		if b, err := os.ReadFile(match); err == nil && string(b) == "sole-old-root" {
			preserved = true
		}
	}
	if !preserved {
		t.Fatal("stale candidate holding a backup was deleted instead of moved")
	}

	assertSweepTestExists(t, busyCandidate, true)
	assertSweepTestExists(t, busyBroken, true)
	assertSweepTestExists(t, lockedCandidate, true)
	assertSweepTestExists(t, named, true)
	assertSweepTestExists(t, unnamed, false)
	assertSweepTestExists(t, poisonedCandidate, true)

	// Once idle and unlocked, the held candidates go too.
	clearSandboxBusy(busyID)
	if removed := sweepStaleSnapshotRestoreCandidates(); removed != 2 {
		t.Fatalf("second sweep removed=%d want 2 (busy candidate, locked candidate)", removed)
	}
	// The busy jail's only quarantine dir is its newest: never timed out.
	assertSweepTestExists(t, busyBroken, true)
	assertSweepTestExists(t, busyCandidate, false)
	assertSweepTestExists(t, lockedCandidate, false)
	assertSweepTestExists(t, named, true)
}

func TestNewestQuarantineDirIsNeverRemovedOnATimer(t *testing.T) {
	withSweepTestDataRoot(t)

	soleJail := sweepTestJail(t, "sbx-quarantine-sole")
	sole := sweepTestBroken(t, soleJail, 30*24*time.Hour)

	// Newest by creation, even though its mtime reads older than its sibling's.
	pairJail := sweepTestJail(t, "sbx-quarantine-pair")
	older := sweepTestBroken(t, pairJail, 25*time.Hour)
	newest := sweepTestBroken(t, pairJail, 48*time.Hour)

	if removed := sweepStaleSnapshotRestoreCandidates(); removed != 1 {
		t.Fatalf("periodic sweep removed=%d want 1", removed)
	}
	assertSweepTestExists(t, sole, true)
	assertSweepTestExists(t, older, false)
	assertSweepTestExists(t, newest, true)

	sweepInterruptedSnapshotRestores()
	assertSweepTestExists(t, sole, true)
	assertSweepTestExists(t, newest, true)
	if removed := sweepStaleSnapshotRestoreCandidates(); removed != 0 {
		t.Fatalf("repeat sweep removed=%d want 0", removed)
	}
}

type quarantineEventRequest struct {
	path string
	body map[string]any
}

// quarantineEventCP points the agent at a recording control plane. The
// report is sent on its own goroutine, so requests are collected under a lock.
func quarantineEventCP(t *testing.T) func(time.Duration) []quarantineEventRequest {
	t.Helper()
	var mu sync.Mutex
	var got []quarantineEventRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		got = append(got, quarantineEventRequest{path: r.URL.Path, body: body})
		mu.Unlock()
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = server.URL, "host_quarantine_event"
	t.Cleanup(func() {
		cpURL, hostID = oldURL, oldHost
		server.Close()
	})
	return func(wait time.Duration) []quarantineEventRequest {
		deadline := time.Now().Add(wait)
		for {
			mu.Lock()
			n := len(got)
			out := append([]quarantineEventRequest(nil), got...)
			mu.Unlock()
			if n > 0 || time.Now().After(deadline) {
				return out
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
}

func assertOneQuarantineEvent(t *testing.T, requests []quarantineEventRequest, id, detailPart string) {
	t.Helper()
	if len(requests) != 1 {
		t.Fatalf("want one quarantine event, got %d: %#v", len(requests), requests)
	}
	wantPath := "/internal/hosts/host_quarantine_event/sandboxes/" + id + "/prefault-ram-discarded"
	if requests[0].path != wantPath {
		t.Fatalf("event path = %q, want %q", requests[0].path, wantPath)
	}
	if requests[0].body["cause"] != snapshotStateQuarantinedCause {
		t.Fatalf("event cause = %#v", requests[0].body["cause"])
	}
	detail, _ := requests[0].body["detail"].(string)
	if !strings.Contains(detail, snapshotBrokenStatePrefix) || !strings.Contains(detail, detailPart) || !strings.Contains(detail, " bytes in ") {
		t.Fatalf("event detail = %q", detail)
	}
}

func TestQuarantineReportsSnapshotStateToControlPlane(t *testing.T) {
	withSweepTestDataRoot(t)
	events := quarantineEventCP(t)
	const id = "sbx_quarantine_event"
	jail := sweepTestJail(t, id)
	writeRestoreTestGeneration(t, jail, "old")
	writeRestoreTestFile(t, snapshotRestoreJournalPath(jail), "not-json")

	if err := recoverSnapshotRestoreTransaction(id, jail); err != nil {
		t.Fatalf("recovery of a poisoned journal: %v", err)
	}
	onlyBrokenDir(t, jail)
	assertOneQuarantineEvent(t, events(time.Second), id, "unreadable or invalid restore journal")
}

func TestOrphanCandidateQuarantineReportsToControlPlane(t *testing.T) {
	withSweepTestDataRoot(t)
	events := quarantineEventCP(t)
	const id = "sbx_orphan_quarantine_event"
	jail := sweepTestJail(t, id)
	candidate := filepath.Join(jail, snapshotRestoreCandidatePrefix+"orphan")
	writeRestoreTestFile(t, filepath.Join(candidate, "old-rootfs.ext4"), "sole-old-root")

	if err := removeOrphanRestoreCandidate(jail, candidate); err != nil {
		t.Fatalf("remove orphan candidate: %v", err)
	}
	onlyBrokenDir(t, jail)
	assertOneQuarantineEvent(t, events(time.Second), id, "orphan restore candidate")

	// A candidate with no backup is removed outright and reports nothing.
	plain := filepath.Join(jail, snapshotRestoreCandidatePrefix+"plain")
	writeRestoreTestFile(t, filepath.Join(plain, "rootfs.ext4"), "partial")
	if err := removeOrphanRestoreCandidate(jail, plain); err != nil {
		t.Fatalf("remove plain candidate: %v", err)
	}
	time.Sleep(200 * time.Millisecond)
	if n := len(events(0)); n != 1 {
		t.Fatalf("a removed candidate reported a quarantine: %d events", n)
	}
}
