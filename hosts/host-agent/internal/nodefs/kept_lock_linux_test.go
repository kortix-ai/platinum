package nodefs

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A guest is away when one of its programs is granted the lock it waits for,
// and stays away until its locks are freed. Back again, the program must not
// be told that it has the lock: another writer has it.
func TestALockFreedWhileTheGuestIsAwayIsNotGranted(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	needFuse(t)
	root := t.TempDir()
	g := mountGuest(t, newTestHub(Config{Linger: 300 * time.Millisecond}), Options{Root: root})
	p := filepath.Join(root, "f")
	if err := os.WriteFile(p, []byte("A"), 0o644); err != nil {
		t.Fatal(err)
	}
	open := func(p string) int {
		t.Helper()
		fd, err := openFd(p, unix.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { unix.Close(fd) })
		return fd
	}
	lock := func(fd, cmd int, typ int16) error {
		return unix.FcntlFlock(uintptr(fd), cmd, &unix.Flock_t{Type: typ, Len: 1})
	}
	host, other, fd := open(p), open(p), open(g.path("f"))
	if err := lock(host, unix.F_OFD_SETLK, unix.F_WRLCK); err != nil {
		t.Fatal(err)
	}
	got := make(chan error, 1)
	go func() { got <- lock(fd, unix.F_OFD_SETLKW, unix.F_WRLCK) }()
	const opSetlkw = 33
	waitFor(t, "the lock request", 5*time.Second, func() bool { return g.sess.Requests(opSetlkw) > 0 })

	g.link.down.Store(true)
	g.link.kill(false)
	waitFor(t, "the cut", 5*time.Second, func() bool { return !g.sess.Attached() })
	if err := lock(host, unix.F_OFD_SETLK, unix.F_UNLCK); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the grant on the host", 5*time.Second, func() bool {
		if lock(other, unix.F_OFD_SETLK, unix.F_WRLCK) == unix.EAGAIN {
			return true
		}
		lock(other, unix.F_OFD_SETLK, unix.F_UNLCK) // it was too early
		return false
	})
	waitFor(t, "dormancy", 5*time.Second, g.sess.Dormant)
	waitFor(t, "the other writer's lock", 5*time.Second, func() bool { return lock(other, unix.F_OFD_SETLK, unix.F_WRLCK) == nil })

	g.link.down.Store(false)
	select {
	case err := <-got:
		if err != unix.ENOLCK {
			t.Fatalf("the lock another writer has: %v, want ENOLCK", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("no answer after 20 s")
	}
	// Free again, the guest gets it.
	if err := lock(other, unix.F_OFD_SETLK, unix.F_UNLCK); err != nil {
		t.Fatal(err)
	}
	if err := lock(fd, unix.F_OFD_SETLKW, unix.F_WRLCK); err != nil {
		t.Fatal(err)
	}
	if err := lock(other, unix.F_OFD_SETLK, unix.F_WRLCK); err != unix.EAGAIN {
		t.Errorf("a second lock beside the guest's: %v, want EAGAIN", err)
	}
}
