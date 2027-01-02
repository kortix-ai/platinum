package nodefsrelay

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// ownNamespace runs the calling test again, in a user and a mount namespace of
// its own, where this process may not mount a file system (CI's runner is not
// root). It reports whether it did: the caller is then done.
func ownNamespace(t *testing.T) bool {
	t.Helper()
	if os.Getenv("NODEFSRELAY_OWN_NS") != "" {
		dir := t.TempDir()
		if err := unix.Mount("none", dir, "tmpfs", 0, ""); err != nil {
			t.Skipf("no mounts in a user namespace here: %v", err)
		}
		unix.Unmount(dir, unix.MNT_DETACH)
		return false
	}
	if os.Geteuid() == 0 {
		return false
	}
	log, err := os.Create(filepath.Join(t.TempDir(), "log"))
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	cmd := exec.Command(os.Args[0], "-test.run=^"+t.Name()+"$", "-test.v")
	cmd.Env = append(os.Environ(), "NODEFSRELAY_OWN_NS=1")
	cmd.Stdout, cmd.Stderr = log, log
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Cloneflags:  syscall.CLONE_NEWUSER | syscall.CLONE_NEWNS,
		UidMappings: []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getuid(), Size: 1}},
		GidMappings: []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getgid(), Size: 1}},
	}
	ended := make(chan error, 1)
	go func() { ended <- cmd.Run() }()
	select {
	case err = <-ended:
	case <-time.After(3 * time.Minute):
		// A test that failed with a request unanswered: its process waits for
		// the answer, and a kill does not end that.
		cmd.Process.Kill()
		out, _ := os.ReadFile(log.Name())
		t.Fatalf("in its own namespace it does not end:\n%s", out)
	}
	out, _ := os.ReadFile(log.Name())
	switch {
	case len(out) == 0 && err != nil:
		t.Skipf("no user namespaces here: %v", err)
	case err != nil:
		t.Fatalf("in its own namespace: %v\n%s", err, out)
	case bytes.Contains(out, []byte("--- SKIP: "+t.Name()+" (")):
		t.Skipf("in its own namespace:\n%s", out)
	}
	t.Logf("in its own namespace:\n%s", out)
	return true
}

// needAbort is for what ends a connection with a request in it unanswered: that
// takes fusectl, which only root can mount.
func needAbort(t *testing.T) {
	t.Helper()
	if os.Getenv("NODEFSRELAY_OWN_NS") == "" {
		return
	}
	var st unix.Statfs_t
	if err := unix.Statfs("/sys/fs/fuse/connections", &st); err != nil || st.Type != 0x65735543 /* its magic */ {
		t.Skip("fusectl is not mounted here")
	}
}
