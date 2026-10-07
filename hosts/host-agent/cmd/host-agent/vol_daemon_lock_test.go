package main

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// Two daemons serving the same mounts corrupt them, so a daemon of the new
// layout must refuse to start while one of the old layout holds its lock.
func TestVolLockDaemonHonorsLegacyLock(t *testing.T) {
	prevRoot, prevBase, prevLocks := dataRoot, volRunBase, volDaemonLocks
	dataRoot, volRunBase, volDaemonLocks = t.TempDir(), t.TempDir(), nil
	t.Cleanup(func() {
		for _, f := range volDaemonLocks {
			f.Close()
		}
		dataRoot, volRunBase, volDaemonLocks = prevRoot, prevBase, prevLocks
	})
	if err := os.MkdirAll(volDataDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	old, err := os.OpenFile(volLegacyLockPath(), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Flock(int(old.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	if err := volLockDaemon(); err == nil {
		t.Fatal("started next to a daemon holding the legacy lock")
	}
	old.Close() // the old daemon exits (handoff)
	for _, f := range volDaemonLocks {
		f.Close()
	}
	volDaemonLocks = nil
	if err := volLockDaemon(); err != nil {
		t.Fatalf("after the old daemon exited: %v", err)
	}
	if filepath.Dir(volSocketPath()) == volDataDir() {
		t.Fatal("socket still on the data disk")
	}
}
