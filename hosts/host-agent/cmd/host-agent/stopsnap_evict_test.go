package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func stagedStopped(t *testing.T, id string, mem bool) string {
	t.Helper()
	snap := filepath.Join(dataRoot, "vms", id, "stop-snap")
	if err := os.MkdirAll(snap, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(snap, "stop-meta.json"), []byte(`{"ip":"10.0.0.1"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if mem {
		if err := os.WriteFile(filepath.Join(snap, "memory-ranges"), make([]byte, 1<<20), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return snap
}

func TestEvictsOnlyWhatTheControlPlaneOffersAndNothingRunning(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	prevFn := evictableStopSnaps
	defer func() { evictableStopSnaps = prevFn }()

	pushed := stagedStopped(t, "sbx_ev_pushed", true)
	notOffered := stagedStopped(t, "sbx_ev_not_offered", true)
	diskOnly := stagedStopped(t, "sbx_ev_diskonly", false)
	running := stagedStopped(t, "sbx_ev_running", true)
	vmsMu.Lock()
	vms["sbx_ev_running"] = &vmEntry{}
	vmsMu.Unlock()
	defer func() { vmsMu.Lock(); delete(vms, "sbx_ev_running"); vmsMu.Unlock() }()
	// A staging corpse for the pushed one goes with it.
	staging := snapUploadStagingDir("sbx_ev_pushed")
	if err := os.MkdirAll(staging, 0o755); err != nil {
		t.Fatal(err)
	}

	evictableStopSnaps = func(time.Duration, int, bool) ([]string, error) {
		return []string{"sbx_ev_pushed", "sbx_ev_diskonly", "sbx_ev_running", "sbx_ev_missing"}, nil
	}
	n, freed := evictPushedStopSnaps(time.Hour, "test")
	if n != 1 || freed != 1<<20 {
		t.Fatalf("evicted %d / %d bytes, want 1 / 1 MiB", n, freed)
	}
	if _, err := os.Stat(pushed); !os.IsNotExist(err) {
		t.Fatal("the pushed image was not removed")
	}
	if _, err := os.Stat(staging); !os.IsNotExist(err) {
		t.Fatal("the staging corpse of the evicted sandbox survived")
	}
	if _, err := os.Stat(notOffered); err != nil {
		t.Fatal("a sandbox the control plane did not offer was touched")
	}
	if _, err := os.Stat(filepath.Join(diskOnly, "stop-meta.json")); err != nil {
		t.Fatal("a disk-only stop lost its stop-meta")
	}
	if _, err := os.Stat(running); err != nil {
		t.Fatal("a RUNNING sandbox's snapshot was removed — that is the one thing this must never do")
	}
	if _, err := os.Stat(filepath.Join(dataRoot, "vms", "sbx_ev_pushed", "stop-snap")); !os.IsNotExist(err) {
		t.Fatal("stop-snap dir remains")
	}
}

func TestAStopInFlightIsNeverEvictedUnderneath(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	prevFn := evictableStopSnaps
	defer func() { evictableStopSnaps = prevFn }()
	snap := stagedStopped(t, "sbx_ev_locked", true)
	mu := getSnapUploadLock("sbx_ev_locked")
	mu.Lock() // a stop or its push owns the sandbox
	defer mu.Unlock()
	evictableStopSnaps = func(time.Duration, int, bool) ([]string, error) { return []string{"sbx_ev_locked"}, nil }
	if n, _ := evictPushedStopSnaps(time.Hour, "test"); n != 0 {
		t.Fatalf("evicted %d while the upload lock was held", n)
	}
	if _, err := os.Stat(snap); err != nil {
		t.Fatal("the locked sandbox's snapshot was removed")
	}
}

func TestARestoreLifecycleCriticalSectionIsNeverEvictedUnderneath(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	prevFn := evictableStopSnaps
	defer func() { evictableStopSnaps = prevFn }()
	id := "sbx_ev_restore_locked"
	snap := stagedStopped(t, id, true)
	lifecycle := getSnapStagingLock(id)
	lifecycle.Lock()
	defer lifecycle.Unlock()
	evictableStopSnaps = func(time.Duration, int, bool) ([]string, error) { return []string{id}, nil }
	if n, _ := evictPushedStopSnaps(time.Hour, "test"); n != 0 {
		t.Fatalf("evicted %d while restore/start owned the lifecycle lock", n)
	}
	if _, err := os.Stat(snap); err != nil {
		t.Fatal("the restore-owned snapshot was removed")
	}
}

func TestNoControlPlaneAnswerEvictsNothing(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	prevFn := evictableStopSnaps
	defer func() { evictableStopSnaps = prevFn }()
	snap := stagedStopped(t, "sbx_ev_cpdown", true)
	evictableStopSnaps = func(time.Duration, int, bool) ([]string, error) { return nil, os.ErrDeadlineExceeded }
	if n, _ := evictPushedStopSnaps(time.Hour, "test"); n != 0 {
		t.Fatalf("evicted %d with no authoritative answer", n)
	}
	if _, err := os.Stat(snap); err != nil {
		t.Fatal("snapshot removed without the control plane's say-so")
	}
}

func TestOrphanStagingIsSweptOnlyWhenOldAndUnowned(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	old := snapUploadStagingDir("sbx_st_old")
	fresh := snapUploadStagingDir("sbx_st_fresh")
	owned := snapUploadStagingDir("sbx_st_owned")
	for _, d := range []string{old, fresh, owned} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	past := time.Now().Add(-2 * time.Hour)
	_ = os.Chtimes(old, past, past)
	_ = os.Chtimes(owned, past, past)
	mu := getSnapUploadLock("sbx_st_owned")
	mu.Lock()
	defer mu.Unlock()
	if n := sweepOrphanSnapStaging(); n != 1 {
		t.Fatalf("swept %d, want 1", n)
	}
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Fatal("the old unowned corpse survived")
	}
	if _, err := os.Stat(fresh); err != nil {
		t.Fatal("a fresh staging dir was removed — a push may be about to use it")
	}
	if _, err := os.Stat(owned); err != nil {
		t.Fatal("an owned staging dir was removed under a live push")
	}
}
