//go:build linux

package main

import (
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

// Memory secretMemAlloc could not pin is an error, never a slice handed back
// as if it were pinned: the arena would keep credentials in pages that can be
// swapped to disk while logging "pinned". Until 2026-11-15 a shadowed err
// dropped the retry's verdict, so a host whose memlock limit could not be
// raised got exactly that.
//
// The refusal needs a memlock limit the process cannot raise, and lowering a
// hard limit cannot be undone without privilege, so it runs in a child.
func TestSecretMemAllocRefusesMemoryItCouldNotPin(t *testing.T) {
	if os.Getenv("PT_TEST_SECRETMEM_CHILD") == "1" {
		secretMemUnpinnableChild(t)
		return
	}
	if hasCapIPCLock(t) {
		t.Skip("CAP_IPC_LOCK: mlock ignores RLIMIT_MEMLOCK, so the refusal cannot be provoked")
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestSecretMemAllocRefusesMemoryItCouldNotPin$", "-test.count=1", "-test.v")
	cmd.Env = append(os.Environ(), "PT_TEST_SECRETMEM_CHILD=1")
	out, err := cmd.CombinedOutput()
	if err != nil || !strings.Contains(string(out), "refused:") {
		t.Fatalf("child: %v\n%s", err, out)
	}
}

func secretMemUnpinnableChild(t *testing.T) {
	const limit = 64 << 10
	if err := unix.Setrlimit(unix.RLIMIT_MEMLOCK, &unix.Rlimit{Cur: limit, Max: limit}); err != nil {
		t.Fatalf("lower RLIMIT_MEMLOCK: %v", err)
	}
	b, err := secretMemAlloc(16 * limit)
	if err == nil {
		status, _ := os.ReadFile("/proc/self/status")
		var locked string
		for _, l := range strings.Split(string(status), "\n") {
			if strings.HasPrefix(l, "VmLck:") {
				locked = strings.TrimSpace(strings.TrimPrefix(l, "VmLck:"))
			}
		}
		_ = unix.Munlock(b)
		_ = unix.Munmap(b)
		t.Fatalf("secretMemAlloc(%d) under a %d-byte memlock limit returned memory and no error (VmLck %s)", 16*limit, limit, locked)
	}
	t.Logf("refused: %v", err)
}

func hasCapIPCLock(t *testing.T) bool {
	status, err := os.ReadFile("/proc/self/status")
	if err != nil {
		t.Fatal(err)
	}
	for _, l := range strings.Split(string(status), "\n") {
		if hex, ok := strings.CutPrefix(l, "CapEff:"); ok {
			caps, err := strconv.ParseUint(strings.TrimSpace(hex), 16, 64)
			if err != nil {
				t.Fatal(err)
			}
			return caps&(1<<unix.CAP_IPC_LOCK) != 0
		}
	}
	t.Fatal("no CapEff in /proc/self/status")
	return false
}
