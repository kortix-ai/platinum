package nodefs

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A program that waits for a lock ends when it is killed, or when its own time
// limit is up, not when the lock is free; and nothing of it stays behind.
func TestAWaitForALockCanBeEnded(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	needFuse(t)
	root := t.TempDir()
	hub := newTestHub()
	a, b := mountGuest(t, hub, Options{Root: root}), mountGuest(t, hub, Options{Root: root})
	if err := os.WriteFile(filepath.Join(root, "lock"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	holder := mustOpen(t, a.path("lock"), unix.O_RDWR)
	defer func() { unix.Close(holder) }()
	if err := unix.Flock(holder, unix.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	for name, g := range map[string]*guest{"same guest": a, "another guest": b} {
		for _, killed := range []bool{true, false} {
			limit := "0.3"
			if killed {
				limit = "60"
			}
			waiter := exec.Command("flock", "-w", limit, g.path("lock"), "true")
			if err := waiter.Start(); err != nil {
				t.Skip(err)
			}
			waitFor(t, "a waiting program", 10*time.Second, func() bool { return g.sess.locksOut() == 1 })
			if killed {
				waiter.Process.Kill()
			}
			ended := make(chan struct{})
			go func() { waiter.Wait(); close(ended) }()
			select {
			case <-ended:
			case <-time.After(5 * time.Second):
				unix.Close(holder)
				holder = -1
				t.Fatalf("%s, killed %v: the program is still there after 5 s", name, killed)
			}
			waitFor(t, "its request to end", 5*time.Second, func() bool { return g.sess.locksOut() == 0 })
		}
	}
	if err := unix.Flock(holder, unix.LOCK_UN); err != nil {
		t.Fatal(err)
	}
	last := mustOpen(t, b.path("lock"), unix.O_RDWR)
	defer unix.Close(last)
	if err := unix.Flock(last, unix.LOCK_EX|unix.LOCK_NB); err != nil {
		t.Fatalf("a program that ended has the lock: %v", err)
	}
}

func (s *Session) locksOut() int {
	s.ch.qmu.Lock()
	defer s.ch.qmu.Unlock()
	return s.ch.locksOut
}
