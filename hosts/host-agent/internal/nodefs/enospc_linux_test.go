package nodefs

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A replica whose filesystem is full answers a guest's write with ENOSPC at
// once: no request blocks, no session breaks, and the share works again as
// soon as space is freed, for both guests.
func TestAFullReplicaAnswersENOSPCAndRecovers(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	if err := unix.Mount("tmpfs", root, "tmpfs", unix.MS_NOSUID|unix.MS_NODEV, "size=4m"); err != nil {
		t.Skipf("cannot mount a small tmpfs (%v)", err)
	}
	t.Cleanup(func() { _ = unix.Unmount(root, unix.MNT_DETACH) })
	hub := newTestHub()
	a := mountGuest(t, hub, Options{Root: root})
	b := mountGuest(t, hub, Options{Root: root})

	done := make(chan error, 1)
	go func() {
		fd, err := openFd(a.path("big"), unix.O_CREAT|unix.O_WRONLY, 0o644)
		if err != nil {
			done <- err
			return
		}
		defer unix.Close(fd)
		chunk := make([]byte, 64<<10)
		for i := 0; i < 1024; i++ { // 64 MiB at most, far past the 4 MiB disk
			if err := writeAllFd(fd, chunk); err != nil {
				done <- err
				return
			}
		}
		done <- unix.Fsync(fd)
	}()
	select {
	case err := <-done:
		if !errors.Is(err, syscall.ENOSPC) {
			t.Fatalf("a write past a full disk: %v, want ENOSPC", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatalf("a write to a full disk blocked\n%s", stacks())
	}
	// Small ops still answer while it is full, from both guests.
	if _, err := os.Stat(b.path("big")); err != nil {
		t.Fatalf("stat on a full share: %v", err)
	}
	if err := writeFile(b.path("small"), []byte("x"), 0o644); err != nil && !errors.Is(err, syscall.ENOSPC) {
		t.Fatalf("a small write on a full share: %v", err)
	}
	// Free the space: both guests write and read again.
	if err := os.Remove(a.path("big")); err != nil {
		t.Fatal(err)
	}
	if err := writeFile(b.path("after"), []byte("ok"), 0o644); err != nil {
		t.Fatalf("a write after freeing space: %v", err)
	}
	if got, err := readFile(a.path("after")); err != nil || string(got) != "ok" {
		t.Fatalf("read across guests after freeing space: %q %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(root, "after")); err != nil {
		t.Fatalf("host side: %v", err)
	}
}
