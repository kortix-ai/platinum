//go:build linux

package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

// handlerTestCP captures completions like captureJuiceFSCompletions, but safe
// for a handler running on another goroutine.
func handlerTestCP(t *testing.T) func() []map[string]any {
	t.Helper()
	server, completions := captureJuiceFSCompletions(t)
	var mu sync.Mutex
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = server.URL, "host_snapshot_handlers"
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })
	return func() []map[string]any {
		mu.Lock()
		defer mu.Unlock()
		return append([]map[string]any(nil), (*completions)...)
	}
}

func runHandlerWithin(t *testing.T, limit time.Duration, c hostCommand) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		handle(context.Background(), c)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(limit):
		t.Fatalf("%s did not return within %s", c.Op, limit)
	}
}

func TestDeleteDefersWithoutTakingTheLifecycleLock(t *testing.T) {
	withSweepTestDataRoot(t)
	completions := handlerTestCP(t)
	const id = "sbx_delete_defer_unlocked"
	jail := sweepTestJail(t, id)
	writeRestoreTestGeneration(t, jail, "live")

	// A sandbox.start holds the lifecycle lock through a long fetch.
	markSandboxBusy(id)
	defer clearSandboxBusy(id)
	unlock := lockSnapLifecycle(id)
	defer unlock()

	sbx := id
	runHandlerWithin(t, time.Second, hostCommand{ID: "cmd_delete_defer_unlocked", SandboxID: &sbx, Op: "sandbox.delete",
		Payload: json.RawMessage(`{"sandboxId":"` + id + `"}`)})
	got := completions()
	if len(got) != 1 || got[0]["status"] == "done" ||
		!strings.Contains(got[0]["errorMessage"].(string), "sandbox.delete deferred: another command is still executing") {
		t.Fatalf("delete was not deferred at once: %#v", got)
	}
	assertSweepTestExists(t, filepath.Join(jail, "rootfs.ext4"), true)
}

func TestDeleteRechecksInFlightCommandsUnderTheLifecycleLock(t *testing.T) {
	withSweepTestDataRoot(t)
	completions := handlerTestCP(t)
	const id = "sbx_delete_toctou"
	jail := sweepTestJail(t, id)
	writeRestoreTestGeneration(t, jail, "live")

	// The delete passes its first in-flight check while nothing else runs, then
	// queues on the lifecycle lock a start already holds.
	unlock := lockSnapLifecycle(id)
	sbx := id
	done := make(chan struct{})
	go func() {
		handle(context.Background(), hostCommand{ID: "cmd_delete_toctou", SandboxID: &sbx, Op: "sandbox.delete",
			Payload: json.RawMessage(`{"sandboxId":"` + id + `"}`)})
		close(done)
	}()
	time.Sleep(200 * time.Millisecond)
	// The start resumes, releases the lock, and is still in its post-resume
	// steps: in flight, lock free.
	markSandboxBusy(id)
	defer clearSandboxBusy(id)
	unlock()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("delete did not return")
	}
	got := completions()
	if len(got) != 1 || got[0]["status"] == "done" ||
		!strings.Contains(got[0]["errorMessage"].(string), "sandbox.delete deferred") {
		t.Fatalf("delete ran underneath a start in its post-resume steps: %#v", got)
	}
	if root, mem, _ := restoreTestContents(t, jail); root != "live-root" || mem != "live-memory" {
		t.Fatalf("the restored sandbox's files were removed: %q %q", root, mem)
	}
}

func TestDeleteDirSkipsSandboxWithCommandInFlight(t *testing.T) {
	withSweepTestDataRoot(t)
	completions := handlerTestCP(t)
	const id = "sbx_delete_dir_busy"
	jail := sweepTestJail(t, id)
	writeRestoreTestGeneration(t, jail, "live")
	past := time.Now().Add(-time.Hour)
	if err := os.Chtimes(filepath.Join(jail, "rootfs.ext4"), past, past); err != nil {
		t.Fatal(err)
	}
	markSandboxBusy(id)
	sbx := id
	payload := json.RawMessage(`{"sandboxId":"` + id + `","notAfterMs":` + jsonInt(time.Now().UnixMilli()) + `}`)
	runHandlerWithin(t, 5*time.Second, hostCommand{ID: "cmd_delete_dir_busy", SandboxID: &sbx, Op: "sandbox.delete_dir", Payload: payload})
	got := completions()
	result, _ := got[len(got)-1]["result"].(map[string]any)
	if result["skipped"] != "sandbox-busy" {
		t.Fatalf("delete_dir did not skip a busy sandbox: %#v", got)
	}
	assertSweepTestExists(t, jail, true)

	// Once idle, the same cleanup goes through (the mtime guard allows it).
	clearSandboxBusy(id)
	runHandlerWithin(t, 5*time.Second, hostCommand{ID: "cmd_delete_dir_idle", SandboxID: &sbx, Op: "sandbox.delete_dir", Payload: payload})
	assertSweepTestExists(t, jail, false)
}

func jsonInt(n int64) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func listTree(t *testing.T, root string) []string {
	t.Helper()
	var out []string
	_ = filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err == nil && entry.Type().IsRegular() {
			rel, _ := filepath.Rel(root, path)
			out = append(out, rel)
		}
		return nil
	})
	sort.Strings(out)
	return out
}

// copyTestJail lays out a jail with a jail-root candidate to exclude and a
// quarantine directory that holds an entry of the same name, which must travel.
func copyTestJail(t *testing.T, vmsRoot, id string) (candidateName string) {
	t.Helper()
	jail := filepath.Join(vmsRoot, id)
	writeRestoreTestGeneration(t, jail, "live")
	candidateName = ".stop-snap-restore-" + restoreTestGeneration + "-123456"
	writeRestoreTestFile(t, filepath.Join(jail, candidateName, "rootfs.ext4"), "candidate")
	writeRestoreTestFile(t, filepath.Join(jail, ".stop-snap-broken-1", candidateName, "old-rootfs.ext4"), "sole-old-root")
	writeRestoreTestFile(t, filepath.Join(jail, ".stop-snap-broken-1", "reason.txt"), "test")
	return candidateName
}

func assertCopiedJail(t *testing.T, files []string, id, candidateName string) {
	t.Helper()
	joined := "\n" + strings.Join(files, "\n") + "\n"
	for _, want := range []string{
		id + "/rootfs.ext4",
		id + "/stop-snap/memory-ranges",
		id + "/.stop-snap-broken-1/reason.txt",
		id + "/.stop-snap-broken-1/" + candidateName + "/old-rootfs.ext4",
	} {
		if !strings.Contains(joined, "\n"+want+"\n") {
			t.Fatalf("copy is missing %s: %v", want, files)
		}
	}
	if strings.Contains(joined, "\n"+id+"/"+candidateName+"/") {
		t.Fatalf("copy carries the excluded jail-root candidate: %v", files)
	}
}

func TestArchiveTarExcludesOnlyJailRootCandidates(t *testing.T) {
	for _, bin := range []string{"nice", "ionice", "tar", "zstd"} {
		if _, err := exec.LookPath(bin); err != nil {
			t.Skipf("%s not installed", bin)
		}
	}
	vmsRoot := t.TempDir()
	const id = "sbx_archive_excludes"
	candidateName := copyTestJail(t, vmsRoot, id)
	archPath := filepath.Join(t.TempDir(), id+".tar.zst")
	if out, err := exec.Command("nice", archiveTarArgs(archPath, vmsRoot, id, []string{candidateName})...).CombinedOutput(); err != nil {
		t.Fatalf("tar: %v: %s", err, out)
	}
	extract := t.TempDir()
	if out, err := exec.Command("tar", "-I", "zstd", "-xf", archPath, "-C", extract).CombinedOutput(); err != nil {
		t.Fatalf("untar: %v: %s", err, out)
	}
	assertCopiedJail(t, listTree(t, extract), id, candidateName)
}

func TestTransferRsyncExcludesOnlyJailRootCandidates(t *testing.T) {
	if _, err := exec.LookPath("rsync"); err != nil {
		t.Skip("rsync not installed")
	}
	vmsRoot := t.TempDir()
	const id = "sbx_transfer_excludes"
	candidateName := copyTestJail(t, vmsRoot, id)
	target := t.TempDir()
	// A local destination exercises the same filter rules as host:path.
	if out, err := exec.Command("rsync", transferRsyncArgs(filepath.Join(vmsRoot, id), target+"/", id, []string{candidateName})...).CombinedOutput(); err != nil {
		t.Fatalf("rsync: %v: %s", err, out)
	}
	assertCopiedJail(t, listTree(t, target), id, candidateName)
}
