package nodefs

import (
	"io"
	"os"
	"syscall"
	"testing"
	"time"
)

// A shared volume's client dies (SIGKILL) under a guest: the hub's session
// still holds a root fd on the dead mount, so every guest op fails. The host
// agent detaches the dead mount, starts the client again at the same path
// (same id and cache: it replays its journal) and reroots the sessions from
// that path onto itself (cmd/host-agent sharedfs.go sharedfsReattach). The
// guest then sees the volume again, through the same mount and the files it
// held open, without a restart.
//
//	NODEFS_SHAREDFS_BIN=/path/to/sharedfs go test ./internal/nodefs -run DeadSharedfsClient
func TestRerootAfterDeadSharedfsClient(t *testing.T) {
	start := sharedfsRig(t)
	a := start("a")
	hub := newTestHub()
	g := mountGuest(t, hub, Options{Root: a.mnt})
	const body = "fsynced before the crash"
	f, err := os.Create(g.path("kept"))
	if err != nil {
		t.Fatal(err)
	}
	f.WriteString(body)
	if err := f.Sync(); err != nil {
		t.Fatal(err)
	}
	f.Close()
	held, err := os.Open(g.path("kept"))
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()

	a.cmd.Process.Kill()
	select {
	case <-a.exited:
	case <-time.After(10 * time.Second):
		t.Fatal("the killed client did not exit")
	}
	if err := writeFile(g.path("during"), []byte("x"), 0o644); err == nil {
		t.Fatal("the guest still creates files through a dead client")
	} else {
		t.Logf("guest op with the client dead: %v", err)
	}

	if err := syscall.Unmount(a.mnt, syscall.MNT_DETACH); err != nil {
		t.Fatal(err)
	}
	start("a") // same path, id and cache
	st, err := hub.Reroot(a.mnt, a.mnt, 10*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("reroot onto the restarted client: %+v", st)
	if st.Sessions != 1 {
		t.Fatalf("reroot moved %d sessions, want 1", st.Sessions)
	}
	if b, err := os.ReadFile(g.path("kept")); err != nil || string(b) != body {
		t.Fatalf("guest read after the restart: %q, %v", b, err)
	}
	if b, err := io.ReadAll(io.NewSectionReader(held, 0, 1<<20)); err != nil || string(b) != body {
		t.Fatalf("guest read through the fd it held across the crash: %q, %v", b, err)
	}
	if err := writeFile(g.path("after"), []byte("x"), 0o644); err != nil {
		t.Fatalf("guest write after the restart: %v", err)
	}
}
