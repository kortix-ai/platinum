package main

import (
	"os"
	"strings"
	"testing"
)

func readSrc(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(name)
	if err != nil {
		// Only present under `go test` in the package dir (CI). A standalone test
		// binary run elsewhere has no source tree — skip rather than false-fail.
		t.Skipf("source %s not readable here (%v) — source-drift check runs under `go test`", name, err)
	}
	return string(b)
}

// Fences the 2026-07-23 incident: a systemd-run --scope property the prod systemd
// rejects (MemoryOOMGroup=yes → "Unknown assignment", exit 1) made cloud-hypervisor
// never launch, breaking every create/restore/boot-test. The durable defence is the
// RUNTIME check verifyLaunchScopeAccepted() (validates the real arg set against the
// live systemd, gating host readiness). These checks fence the ways that could rot.

func TestVMScopeArgsNoRejectedProperties(t *testing.T) {
	args := vmScopeArgs("pt-vm-test-1", 2, 1024, false)
	joined := strings.Join(args, " ")
	// The exact property that broke prod — never let it back into the launch scope.
	if strings.Contains(joined, "MemoryOOMGroup") {
		t.Fatalf("MemoryOOMGroup is rejected by systemd-run --scope and breaks ALL VM launches; do not add it: %v", args)
	}
	// Every --property must be KEY=VAL (systemd-run long form). A bare/misformatted
	// property is exactly what systemd reports as "Unknown assignment".
	for _, a := range args {
		if !strings.HasPrefix(a, "--property=") {
			continue
		}
		kv := strings.TrimPrefix(a, "--property=")
		if !strings.Contains(kv, "=") || strings.HasPrefix(kv, "=") {
			t.Fatalf("malformed --property %q (must be KEY=VAL) — systemd would reject the whole scope", a)
		}
	}
	if !strings.Contains(joined, "MemoryMax=") {
		t.Fatal("MemoryMax backstop must remain for ramMb>0 VMs")
	}
	if !strings.Contains(joined, "OOMPolicy=kill") {
		t.Fatal("OOMPolicy=kill must make one VM scope an atomic OOM failure domain")
	}
}

func TestVMScopeMemoryLimitSeparatesColdFromRestoreOverhead(t *testing.T) {
	cold := strings.Join(vmScopeArgs("pt-vm-cold", 1, 1024, false), " ")
	restore := strings.Join(vmScopeArgs("pt-vm-restore", 1, 1024, true), " ")
	if !strings.Contains(cold, "MemoryMax=1280M") {
		t.Fatalf("cold scope must enforce 1x guest RAM plus overhead: %s", cold)
	}
	if !strings.Contains(restore, "MemoryMax=2304M") {
		t.Fatalf("restore scope must retain 2x UFFD prefault allowance: %s", restore)
	}
}

func TestVMScopeArgsIsSingleSourceForLaunchAndSelfTest(t *testing.T) {
	src := readSrc(t, "cgroup.go")
	// launchCH and verifyLaunchScopeAccepted must BOTH build their systemd-run args
	// from vmScopeArgs — otherwise the self-test could pass while real launches die.
	if !strings.Contains(src, "vmScopeArgs(unitName, cpu, ramMb, restore)") {
		t.Fatal("launchCH must build its systemd-run args from vmScopeArgs (single source)")
	}
	if !strings.Contains(src, "append(vmScopeArgs(unit, 1, 512, false)") {
		t.Fatal("verifyLaunchScopeAccepted must validate the SAME vmScopeArgs the launch uses")
	}
}

func TestCHDeathWatcherUsesUnderlyingVMMIdentity(t *testing.T) {
	src := readSrc(t, "main.go")
	if !strings.Contains(src, "waitForCHProcess(apiSock, launcherPID") {
		t.Fatal("CH death watcher must resolve the underlying VMM, not wait only on systemd-run")
	}
	if !strings.Contains(src, "releaseDeadVM(sandboxID, fmt.Sprintf(\"ch pid=") {
		t.Fatal("underlying VMM death must release authoritative state before launcher reap")
	}
	for _, file := range []string{"main.go", "snapshot.go", "pause.go"} {
		body := readSrc(t, file)
		if strings.Contains(body, "watchCHExit(sandboxID, cmd, epoch)") {
			t.Fatalf("%s still launches a wrapper-only CH watcher", file)
		}
	}
}

func TestLaunchScopeCheckIsWiredIntoReadinessGate(t *testing.T) {
	// verifyRuntimeCapabilities gates host readiness; it MUST call the launch-scope
	// self-test, else a launch-breaking property passes the deploy health-gate.
	if !strings.Contains(readSrc(t, "capabilities.go"), "verifyLaunchScopeAccepted()") {
		t.Fatal("verifyRuntimeCapabilities must call verifyLaunchScopeAccepted() so a rejected launch scope refuses readiness")
	}
}
