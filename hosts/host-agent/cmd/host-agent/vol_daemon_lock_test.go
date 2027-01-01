package main

import (
	"bufio"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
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

// volLockChild is the running daemon of TestVolDaemonNeverStartsBesideALiveOne:
// a separate process that takes the daemon's locks, says so, and holds them
// until its stdin closes or it is killed.
func volLockChild() bool {
	if os.Getenv("PT_TEST_VOLD_LOCK_CHILD") != "1" {
		return false
	}
	dataRoot, volRunBase = os.Getenv("PT_TEST_DATA_ROOT"), os.Getenv("PT_TEST_RUN_BASE")
	if err := volLockDaemon(); err != nil {
		os.Stdout.WriteString("error: " + err.Error() + "\n")
		os.Exit(1)
	}
	os.Stdout.WriteString("locked\n")
	_, _ = io.Copy(io.Discard, os.Stdin)
	os.Exit(0)
	return true
}

// An agent restart while the daemon is mid-commit: the old daemon, still
// alive (settling its commit before it exits, or not dead yet), holds its
// lock, and a new daemon refuses to start, before it recovers any mount, and
// names the holder. Once the old one has exited the new one starts. The
// holder is a separate process, as on a host: the lock must hold across
// processes, not only within one.
func TestVolDaemonNeverStartsBesideALiveOne(t *testing.T) {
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
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	old := exec.Command(exe, "-test.run=^$")
	old.Env = append(os.Environ(), "PT_TEST_VOLD_LOCK_CHILD=1", "PT_TEST_DATA_ROOT="+dataRoot, "PT_TEST_RUN_BASE="+volRunBase)
	stdin, err := old.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := old.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := old.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = old.Process.Kill(); _ = old.Wait() })
	line, err := bufio.NewReader(out).ReadString('\n')
	if err != nil || strings.TrimSpace(line) != "locked" {
		t.Fatalf("the old daemon did not take its lock: %q %v", line, err)
	}

	err = volLockDaemon()
	if err == nil {
		t.Fatal("a second daemon took the lock while the first was alive")
	}
	if want := "pid " + strconv.Itoa(old.Process.Pid); !strings.Contains(err.Error(), want) {
		t.Fatalf("refusal %q does not name the holder (%s)", err, want)
	}
	for _, f := range volDaemonLocks {
		f.Close()
	}
	volDaemonLocks = nil

	stdin.Close() // the old daemon exits
	if err := old.Wait(); err != nil {
		t.Fatalf("old daemon: %v", err)
	}
	if err := volLockDaemon(); err != nil {
		t.Fatalf("after the old daemon exited: %v", err)
	}
	pid, start := volLockHolder()
	if pid != os.Getpid() || start == 0 || start != volStartTime(os.Getpid()) {
		t.Fatalf("lock holder %d %d does not identify the current daemon", pid, start)
	}
}
