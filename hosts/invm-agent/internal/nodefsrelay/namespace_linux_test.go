package nodefsrelay

import (
	"bytes"
	"os"
	"os/exec"
	"syscall"
	"testing"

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
	cmd := exec.Command(os.Args[0], "-test.run=^"+t.Name()+"$", "-test.v")
	cmd.Env = append(os.Environ(), "NODEFSRELAY_OWN_NS=1")
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Cloneflags:  syscall.CLONE_NEWUSER | syscall.CLONE_NEWNS,
		UidMappings: []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getuid(), Size: 1}},
		GidMappings: []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getgid(), Size: 1}},
	}
	out, err := cmd.CombinedOutput()
	switch {
	case len(out) == 0 && err != nil:
		t.Skipf("no user namespaces here: %v", err)
	case err != nil:
		t.Fatalf("in its own namespace: %v\n%s", err, out)
	case bytes.Contains(out, []byte("--- SKIP: "+t.Name())):
		t.Skipf("in its own namespace:\n%s", out)
	}
	t.Logf("in its own namespace:\n%s", out)
	return true
}
