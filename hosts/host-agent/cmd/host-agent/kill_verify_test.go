package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/recovery"
)

// A SIGKILL cannot be caught, so the old code treated it as proof: it signalled
// every hypervisor on the jail and went straight on to delete the TAP and return
// the guest IP to the pool. SIGKILL is not proof. It is not acted on while the
// task sits in uninterruptible (D) sleep, and this fleet wedges there routinely
// — cp --reflink parked inside XFS AGF buffer-lock contention, measured at
// 16-39 minutes across all three prod hosts. For that whole window the address
// of a LIVE VM sat in the free pool, and allocIP hands it to the next create:
// two VMs on one address, DNS resolves, TCP dies.
//
// D state cannot be manufactured in a unit test, and faking it with a signal
// handler would be a lie (SIGKILL has none). So these tests inject at the
// smallest possible seam — killPid — and assert on the real /proc-driven
// verifier around it.

// startJailCH runs a live decoy hypervisor bound to jailDir. The verifier reads
// /proc and matches on isCHArgv0 + the jail path, so a decoy is indistinguishable
// from a real VMM to the code under test.
func startJailCH(t *testing.T, jailDir string) int {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "cloud-hypervisor")
	src, err := os.ReadFile("/bin/sh")
	if err != nil {
		t.Skipf("no /bin/sh: %v", err)
	}
	if err := os.WriteFile(bin, src, 0o755); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bin, "-c", "sleep 300",
		"--api-socket", filepath.Join(jailDir, "api.sock"), "--seccomp", "true")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _, _ = cmd.Process.Wait() })
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		b, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(cmd.Process.Pid), "cmdline"))
		if err == nil && strings.Contains(string(b), jailDir) {
			return cmd.Process.Pid
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Skip("/proc never carried the decoy argv (not Linux?)")
	return 0
}

// withDeafKill makes SIGKILL a no-op for the duration of a test, which is what a
// task in uninterruptible sleep looks like to the killer: the signal is sent and
// nothing happens.
func withDeafKill(t *testing.T) {
	t.Helper()
	old := killPid
	killPid = func(int) error { return nil }
	t.Cleanup(func() { killPid = old })
}

func TestKillCHForJailVerifiedReportsSurvivors(t *testing.T) {
	root := t.TempDir()
	jailDir := filepath.Join(root, "vms", "sbx_wedged")
	if err := os.MkdirAll(jailDir, 0o755); err != nil {
		t.Fatal(err)
	}
	pid := startJailCH(t, jailDir)
	withDeafKill(t)

	survivors := killCHForJailVerified(jailDir)
	if len(survivors) == 0 {
		t.Fatal("a hypervisor that outlived SIGKILL was reported as dead — this is the " +
			"unverified kill that frees a live VM's address into the pool")
	}
	if survivors[0] != pid {
		t.Fatalf("survivors = %v, want the live pid %d", survivors, pid)
	}
}

// The ordinary case must stay ordinary: a hypervisor that does die is reported
// dead, so the normal teardown still releases the address.
func TestKillCHForJailVerifiedReportsNoSurvivorsWhenItDies(t *testing.T) {
	root := t.TempDir()
	jailDir := filepath.Join(root, "vms", "sbx_normal")
	if err := os.MkdirAll(jailDir, 0o755); err != nil {
		t.Fatal(err)
	}
	startJailCH(t, jailDir)

	if survivors := killCHForJailVerified(jailDir); len(survivors) != 0 {
		t.Fatalf("a killable hypervisor was reported as a survivor: %v", survivors)
	}
}

// THE BUG, end to end: force-killing a wedged VMM must not hand its address back
// to the pool while the VMM is still running.
func TestForceKillHoldsTheAddressWhenTheVMMSurvives(t *testing.T) {
	root := t.TempDir()
	withPool(t, root)

	const sandboxID = "sbx_survives"
	const ip = "10.42.1.101" // the prod address, sbx_01KZGZQ6WD…
	jailDir := filepath.Join(root, "vms", sandboxID)
	if err := os.MkdirAll(jailDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// A stop-meta is how forceKillWedgedCHFromDisk recovers tap/ip when the argv
	// carries neither — the restored-VM case.
	writeStopMeta(t, root, sandboxID, ip)
	oct, ok := recovery.IPOct(ip)
	if !ok {
		t.Fatal("bad test ip")
	}
	ipMu.Lock()
	usedIPs[oct] = true
	// A stopped sandbox claiming this address is an EXEMPTION from the
	// duplicate-IP refusal. While a live VM holds the address, nobody may be
	// exempt — least of all this sandbox.
	stoppedIPOwner[oct] = map[string]struct{}{sandboxID: {}}
	ipMu.Unlock()

	startJailCH(t, jailDir)
	withDeafKill(t)

	err := forceKillWedgedCHFromDisk(sandboxID)
	if err == nil {
		t.Fatal("force-kill reported success while the hypervisor was still running; " +
			"pauseAndSave then returns nil and the control plane converges the row to " +
			"'stopped' for a VM that is still up")
	}
	if !isReserved(ip) {
		t.Fatalf("%s was released while a live hypervisor still held it — allocIP can now "+
			"hand it to the next create (duplicate guest IP: DNS resolves, TCP dies)", ip)
	}
	ipMu.Lock()
	_, live := liveHeldIP[oct]
	_, stillOwned := stoppedIPOwner[oct]
	ipMu.Unlock()
	if !live {
		t.Error("address held but not marked live-held: reserveIPsFromStoppedSnaps could " +
			"still record a stopped owner for an address a live VM is on")
	}
	if stillOwned {
		t.Error("a stopped-owner claim survived: reclaimGuestIP's \"held FOR me\" branch " +
			"would let this sandbox's resume take an address a live VM is running on")
	}
}

// And the ordinary force-kill must still reclaim, or every wedged stop would
// leak an address instead of freeing one.
func TestForceKillStillReleasesWhenTheVMMDies(t *testing.T) {
	root := t.TempDir()
	withPool(t, root)

	const sandboxID = "sbx_dies"
	const ip = "10.42.1.102"
	jailDir := filepath.Join(root, "vms", sandboxID)
	if err := os.MkdirAll(jailDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeStopMeta(t, root, sandboxID, ip)
	oct, _ := recovery.IPOct(ip)
	ipMu.Lock()
	usedIPs[oct] = true
	ipMu.Unlock()

	startJailCH(t, jailDir)

	if err := forceKillWedgedCHFromDisk(sandboxID); err != nil {
		t.Fatalf("force-kill of a killable VMM must succeed: %v", err)
	}
	if isReserved(ip) {
		t.Fatalf("%s stayed reserved after the hypervisor died — a wedged stop would leak "+
			"an address on every occurrence", ip)
	}
}

// The scanner and the killer must share one predicate. They did not: the scanner
// (isCHArgv0) accepts any argv0 whose basename is cloud-hypervisor, while the
// killer matched the literal "/usr/local/bin/cloud-hypervisor" out of pgrep
// output. The scanner's population was a strict superset of the killer's, and
// callers released the addresses of the difference.
func TestKillerAndScannerAgreeOnWhatAHypervisorIs(t *testing.T) {
	// Comments may quote the literal — describing the old behaviour is how the
	// next reader learns why it is gone. Only executable lines are the fault.
	for _, f := range []string{"reaper.go", "pause.go", "recovery_pending.go"} {
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatalf("read %s: %v", f, err)
		}
		for n, line := range strings.Split(string(src), "\n") {
			if strings.HasPrefix(strings.TrimSpace(line), "//") {
				continue
			}
			if strings.Contains(line, `"/usr/local/bin/cloud-hypervisor"`) {
				t.Errorf("%s:%d matches the CH binary by literal path; use isCHArgv0 so the "+
					"killer cannot see fewer hypervisors than the IP-reservation scan does", f, n+1)
			}
		}
	}
	// chBinary itself is that literal and must stay exactly one declaration.
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatalf("read main.go: %v", err)
	}
	if got := strings.Count(string(src), `"/usr/local/bin/cloud-hypervisor"`); got != 1 {
		t.Errorf("main.go names the CH binary %d times; it should appear once, as the chBinary const", got)
	}
}
