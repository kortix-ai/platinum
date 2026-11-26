package main

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// A client killed outright (SIGKILL, a crash) leaves its FUSE mount in
// mountinfo, answering ENOTCONN. The supervisor must not take that mount
// for a serving client: it detaches it and starts the client again in the
// same slot, which replays the dead process's journal (fsynced data stays).
//
//	SHAREDFS_TEST_BIN=/path/to/sharedfs go test ./cmd/host-agent -run SharedfsDeadClient
func TestSharedfsDeadClientRestarts(t *testing.T) {
	const vol = "vol_deadclient"
	orig := sharedfsTestRig(t, vol)
	if err := os.MkdirAll(filepath.Dir(sharedfsBin), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sharedfsBin, orig, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := sharedfsReady(t.Context(), vol); err != nil {
		t.Fatal(err)
	}
	root := sharedfsRoot(vol)
	pid1 := sharedfsAlive(vol)
	f, err := os.Create(filepath.Join(root, "kept"))
	if err != nil {
		t.Fatal(err)
	}
	f.WriteString("fsynced before the crash")
	if err := f.Sync(); err != nil {
		t.Fatal(err)
	}
	f.Close()

	syscall.Kill(pid1, syscall.SIGKILL)
	for i := 0; sharedfsSlotAlive(vol, sharedfsSlotA) == pid1; i++ {
		if i > 200 {
			t.Fatal("the killed client is still alive")
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !sharedfsMounted(root) || !sharedfsDeadMount(root) {
		t.Fatalf("after the kill: mounted %v dead %v (the test expects the dead mount left behind)", sharedfsMounted(root), sharedfsDeadMount(root))
	}

	t0 := time.Now()
	if err := sharedfsReady(t.Context(), vol); err != nil {
		t.Fatal(err)
	}
	if err := sharedfsWaitServing(vol, sharedfsSlotA); err != nil {
		t.Fatal(err)
	}
	t.Logf("serving again %v after the restart began", time.Since(t0).Round(time.Millisecond))
	pid2 := sharedfsAlive(vol)
	if pid2 == 0 || pid2 == pid1 || sharedfsCurrent(vol) != sharedfsSlotA {
		t.Fatalf("after the restart: slot %s pid %d (was %d)", sharedfsCurrent(vol), pid2, pid1)
	}
	if sharedfsDeadMount(root) {
		t.Fatal("the mount is still dead")
	}
	if b, err := os.ReadFile(filepath.Join(root, "kept")); err != nil || string(b) != "fsynced before the crash" {
		t.Fatalf("the fsynced file after the restart: %q, %v", b, err)
	}
	if err := os.WriteFile(filepath.Join(root, "after"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	sharedfsReattaching.Wait() // the hub has no sessions here: a no-op move
}
