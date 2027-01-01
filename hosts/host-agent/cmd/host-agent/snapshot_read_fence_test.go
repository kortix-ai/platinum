package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// A clone is addressed to its destination, but consumes its source's snapshot.
// Source deletion must not unlink that disk while the cold boot is opening it.
func TestCloneSnapshotSurvivesConcurrentSourceCleanup(t *testing.T) {
	oldFence := snapshotReadFence.Load()
	snapshotReadFence.Store(true)
	t.Cleanup(func() { snapshotReadFence.Store(oldFence) })
	oldRoot, oldLaunch := dataRoot, restoreVMLaunch
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot, restoreVMLaunch = oldRoot, oldLaunch })
	const source, child, snap = "sbx_fence_source", "sbx_fence_child", "snap_fence"
	dir := writeSnap(t, source, snap, false)
	entered, release, deleted := make(chan struct{}), make(chan struct{}), make(chan struct{})
	restoreVMLaunch.bootDisk = func(id string, cpu, ram, _, _ int, kernel, disk string, cid uint32, _ *egresspolicy.Wire) (string, error) {
		if id != child || cid != 23 || disk != filepath.Join(dir, "rootfs.ext4") {
			t.Errorf("wrong clone boundary: %s %d %s", id, cid, disk)
		}
		close(entered)
		<-release
		_, err := os.ReadFile(disk)
		return "10.0.0.23", err
	}
	restored := make(chan error, 1)
	go func() {
		_, err := restoreVM(child, snap, 23, true, source, "kernel", "template", 1024, nil)
		restored <- err
	}()
	<-entered
	go func() { removeSnapshotsKeepingDurable(source); close(deleted) }()
	early := false
	select {
	case <-deleted:
		early = true
	case <-time.After(100 * time.Millisecond):
	}
	close(release)
	err := <-restored
	<-deleted
	if early || err != nil {
		t.Fatalf("source cleanup removed an active clone snapshot: cleanup_completed=%v restore=%v", early, err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("cleanup did not run after clone: %v", err)
	}
}

func TestSnapshotReadFenceHeartbeat(t *testing.T) {
	old := snapshotReadFence.Load()
	t.Cleanup(func() { snapshotReadFence.Store(old) })
	snapshotReadFence.Store(false)
	noteSnapshotReadFence(nil)
	if snapshotReadFence.Load() {
		t.Fatal("absent field enabled fence")
	}
	on, off := true, false
	noteSnapshotReadFence(&on)
	noteSnapshotReadFence(nil)
	if !snapshotReadFence.Load() {
		t.Fatal("absent field lost enabled fence")
	}
	noteSnapshotReadFence(&off)
	if snapshotReadFence.Load() {
		t.Fatal("false field retained fence")
	}
}

func TestDelayedWarmCleanupWaitsForSnapshotReader(t *testing.T) {
	r := newWarmRig(t)
	warmQuiesceWait = time.Millisecond
	_, cancel := context.WithCancel(context.Background())
	run := newWarmRun(cancel)
	warmMu.Lock()
	warmRuns[r.snapDir] = run
	warmMu.Unlock()
	done := quiesceWarm(r.snapDir)
	release := lockSnapshotFiles(r.src)
	done()
	warmMu.Lock()
	delete(warmRuns, r.snapDir)
	warmMu.Unlock()
	close(run.done)
	time.Sleep(100 * time.Millisecond)
	if _, err := os.Stat(r.snapDir); err != nil {
		release()
		t.Fatalf("delayed cleanup removed held snapshot: %v", err)
	}
	release()
	deadline := time.Now().Add(time.Second)
	for {
		if _, err := os.Stat(r.snapDir); os.IsNotExist(err) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("delayed cleanup never completed")
		}
		time.Sleep(time.Millisecond)
	}
}
