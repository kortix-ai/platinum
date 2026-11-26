package main

import (
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// fakeCapture stands in for snapshotVM: it writes what a disk-only capture
// writes (rootfs.ext4 + snap-meta.json) and takes as long as one did on the load
// lane (~40 ms), counting how many times the VM would have been paused.
func fakeCapture(t *testing.T, pauses *int32) func(string, string, []string, bool, bool) (any, error) {
	return func(sandboxID, snapshotID string, scrubEnv []string, clearTmp, clearSSHKeys bool) (any, error) {
		atomic.AddInt32(pauses, 1)
		dir := filepath.Join(dataRoot, "snapshots", sandboxID, snapshotID)
		if err := os.MkdirAll(dir, 0755); err != nil {
			return nil, err
		}
		time.Sleep(40 * time.Millisecond)
		if err := os.WriteFile(filepath.Join(dir, "rootfs.ext4"), []byte("disk at "+snapshotID), 0644); err != nil {
			return nil, err
		}
		if err := os.WriteFile(filepath.Join(dir, "snap-meta.json"), []byte(`{"diskOnly":true,"cpu":1,"ramMb":2048}`), 0644); err != nil {
			return nil, err
		}
		_, _, h, err := snapshotDirSummary(dir)
		return map[string]any{"path": dir, "manifestHash": h}, err
	}
}

func withFakeCapture(t *testing.T) *int32 {
	t.Helper()
	oldRoot, oldCapture := dataRoot, captureSnapshot
	dataRoot = t.TempDir()
	var pauses int32
	captureSnapshot = fakeCapture(t, &pauses)
	sharedCapturesMu.Lock()
	sharedCaptures = map[string]sharedCapture{}
	sharedCapturesMu.Unlock()
	t.Cleanup(func() { dataRoot, captureSnapshot = oldRoot, oldCapture })
	return &pauses
}

// THE FAN-OUT. 20 forks of one parent at once (the lane's L11 storm) used to be
// 20 pauses, one after another, the last child's snapshot ~0.95 s behind the
// first. Commands that waited on the mutex while a capture began now share it:
// the first capture plus at most one more for the commands that arrived during it.
func TestConcurrentForkSnapshotsShareOneCapture(t *testing.T) {
	pauses := withFakeCapture(t)
	const n = 20
	var wg sync.WaitGroup
	res := make([]map[string]any, n)
	errs := make([]error, n)
	start := make(chan struct{})
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			arrived := time.Now()
			r, err := takeSnapshot(snapshotRequest{SandboxID: "sbx_parent", SnapshotID: "snap_" + string(rune('a'+i))}, arrived)
			errs[i] = err
			if m, ok := r.(map[string]any); ok {
				res[i] = m
			}
		}(i)
	}
	t0 := time.Now()
	close(start)
	wg.Wait()
	took := time.Since(t0)
	for i, err := range errs {
		if err != nil {
			t.Fatalf("snapshot %d: %v", i, err)
		}
	}
	if p := atomic.LoadInt32(pauses); p > 2 {
		t.Fatalf("%d forks paused the parent %d times; commands that arrived before a capture began must share it (want <= 2)", n, p)
	}
	if took > 400*time.Millisecond {
		t.Fatalf("%d snapshots took %s; sharing should cost about two captures (~80 ms)", n, took)
	}
	// Every id is its own directory with the same bytes and the same signed hash.
	var hash string
	for i, m := range res {
		dir := m["path"].(string)
		b, err := os.ReadFile(filepath.Join(dir, "rootfs.ext4"))
		if err != nil || len(b) == 0 {
			t.Fatalf("snapshot %d (%s): no rootfs: %v", i, dir, err)
		}
		if hash == "" {
			hash = m["manifestHash"].(string)
		}
		if m["manifestHash"].(string) != hash {
			t.Fatalf("snapshot %d hash %v differs from %s", i, m["manifestHash"], hash)
		}
	}
}

// A capture that began BEFORE a command arrived does not hold what the caller
// wrote just before asking: back-to-back forks each capture.
func TestASnapshotNeverSharesACaptureThatBeganBeforeIt(t *testing.T) {
	pauses := withFakeCapture(t)
	for i, id := range []string{"snap_1", "snap_2", "snap_3"} {
		if _, err := takeSnapshot(snapshotRequest{SandboxID: "sbx_p", SnapshotID: id}, time.Now()); err != nil {
			t.Fatal(err)
		}
		if got := atomic.LoadInt32(pauses); got != int32(i+1) {
			t.Fatalf("sequential snapshot %d shared an older capture (pauses=%d): it would miss the caller's latest writes", i+1, got)
		}
	}
}

// A scrubbed snapshot is never shared in either direction.
func TestScrubbedSnapshotsNeverShare(t *testing.T) {
	pauses := withFakeCapture(t)
	arrived := time.Now()
	rememberCapture("sbx_s", "snap_plain", arrived.Add(time.Millisecond)) // a plain capture that began after arrival
	if err := os.MkdirAll(filepath.Join(dataRoot, "snapshots", "sbx_s", "snap_plain"), 0755); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(dataRoot, "snapshots", "sbx_s", "snap_plain", "rootfs.ext4"), []byte("unscrubbed"), 0644)
	for _, req := range []snapshotRequest{
		{SandboxID: "sbx_s", SnapshotID: "snap_tmp", ClearTmp: true},
		{SandboxID: "sbx_s", SnapshotID: "snap_ssh", ClearSSHKeys: true},
		{SandboxID: "sbx_s", SnapshotID: "snap_env", ScrubEnv: []string{"TOKEN"}},
	} {
		before := atomic.LoadInt32(pauses)
		if _, err := takeSnapshot(req, arrived); err != nil {
			t.Fatal(err)
		}
		if atomic.LoadInt32(pauses) != before+1 {
			t.Fatalf("%s was answered with an unscrubbed shared capture", req.SnapshotID)
		}
	}
	// ...and a scrubbed capture is not remembered for a plain request.
	sharedCapturesMu.Lock()
	c := sharedCaptures["sbx_s"]
	sharedCapturesMu.Unlock()
	if c.snapshotID != "snap_plain" {
		t.Fatalf("a scrubbed capture (%s) became shareable", c.snapshotID)
	}
}

// The shared snapshot is its own directory of hard links: deleting the capture it
// came from (snapshot.delete removes one directory) leaves it whole, and a missing
// base falls back to a real capture instead of failing the fork.
func TestSharedSnapshotSurvivesItsBaseAndAMissingBaseCaptures(t *testing.T) {
	pauses := withFakeCapture(t)
	if _, err := takeSnapshot(snapshotRequest{SandboxID: "sbx_d", SnapshotID: "snap_base"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	arrivedBefore := time.Now().Add(-time.Second)
	r, err := takeSnapshot(snapshotRequest{SandboxID: "sbx_d", SnapshotID: "snap_child"}, arrivedBefore)
	if err != nil || atomic.LoadInt32(pauses) != 1 {
		t.Fatalf("expected a shared snapshot (pauses=%d): %v", atomic.LoadInt32(pauses), err)
	}
	base := filepath.Join(dataRoot, "snapshots", "sbx_d", "snap_base", "rootfs.ext4")
	child := filepath.Join(r.(map[string]any)["path"].(string), "rootfs.ext4")
	bi, _ := os.Stat(base)
	ci, _ := os.Stat(child)
	if bi.Sys().(*syscall.Stat_t).Ino != ci.Sys().(*syscall.Stat_t).Ino {
		t.Fatal("the shared rootfs is not a hard link of the capture's")
	}
	os.RemoveAll(filepath.Join(dataRoot, "snapshots", "sbx_d", "snap_base"))
	if b, err := os.ReadFile(child); err != nil || string(b) != "disk at snap_base" {
		t.Fatalf("deleting the base snapshot broke the shared one: %q %v", b, err)
	}
	// The base is gone: a command that could share it captures instead.
	if _, err := takeSnapshot(snapshotRequest{SandboxID: "sbx_d", SnapshotID: "snap_late"}, arrivedBefore); err != nil {
		t.Fatal(err)
	}
	if atomic.LoadInt32(pauses) != 2 {
		t.Fatalf("a missing base must fall back to a capture (pauses=%d)", atomic.LoadInt32(pauses))
	}
	if _, err := os.Stat(filepath.Join(dataRoot, "snapshots", "sbx_d", "snap_late", "rootfs.ext4")); err != nil {
		t.Fatalf("the fallback capture left no rootfs: %v", err)
	}
}
