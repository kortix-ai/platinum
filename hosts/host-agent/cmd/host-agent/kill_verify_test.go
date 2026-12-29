package main

import (
	"fmt"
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
// from a real VMM to the code under test. ip is the guest address its argv names
// ("": none).
func startJailCH(t *testing.T, jailDir, ip string) int {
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
	if ip != "" {
		cmd.Args = append(cmd.Args, "--cmdline", "console=ttyS0 pt_ip="+ip, "--net", "tap=tap0")
	}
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
	killPid = func(*os.Process) error { return nil }
	t.Cleanup(func() { killPid = old })
}

// decoyKilledByOthers reports whether the decoy died while killPid was a no-op,
// which can only be someone else's SIGKILL. On a developer host that runs a live
// host-agent, its sweepOrphanCH treats every cloud-hypervisor lookalike with an
// untracked --api-socket as an orphan and kills it, once a minute. These tests
// hold their decoy for the whole chKillVerifyTimeout (that is the point of them),
// so a sweep that lands in the window removes the very process whose survival is
// being asserted. A verdict taken from a decoy somebody else killed is void.
func decoyKilledByOthers(pid int) bool {
	return procExiting(strconv.Itoa(pid)) || !procExists(strconv.Itoa(pid))
}

// onSurvivingDecoy runs scenario against a fresh decoy hypervisor with a
// no-op killer, and retries on a fresh decoy when the decoy was killed
// externally (see decoyKilledByOthers). scenario returns what it found wrong,
// "" when all held. The retry is bounded: an external sweeper fires at most
// once a minute and an attempt is ~5s, so a second attempt is clean.
func onSurvivingDecoy(t *testing.T, sandboxID, ip string, scenario func(root, jailDir string, pid int) string) {
	t.Helper()
	var problem string
	for attempt := 0; attempt < 4; attempt++ {
		root := t.TempDir()
		jailDir := filepath.Join(root, "vms", sandboxID)
		if err := os.MkdirAll(jailDir, 0o755); err != nil {
			t.Fatal(err)
		}
		pid := startJailCH(t, jailDir, ip)
		withDeafKill(t)
		problem = scenario(root, jailDir, pid)
		if !decoyKilledByOthers(pid) {
			break
		}
		t.Logf("attempt %d: the decoy hypervisor was killed by another process (a live host-agent's orphan sweep?); retrying on a fresh one", attempt+1)
		problem = "the decoy hypervisor was killed by another process on every attempt"
	}
	if problem != "" {
		t.Fatal(problem)
	}
}

func TestKillCHForJailVerifiedReportsSurvivors(t *testing.T) {
	onSurvivingDecoy(t, "sbx_wedged", "", func(_, jailDir string, pid int) string {
		survivors, alive := killCHForJailVerified(jailDir)
		if decoyKilledByOthers(pid) {
			return ""
		}
		if len(survivors) == 0 || alive == nil {
			return "a hypervisor that outlived SIGKILL was reported as dead — this is the " +
				"unverified kill that frees a live VM's address into the pool"
		}
		if survivors[0] != pid {
			return fmt.Sprintf("survivors = %v, want the live pid %d", survivors, pid)
		}
		return ""
	})
}

// The ordinary case must stay ordinary: a hypervisor that does die is reported
// dead, so the normal teardown still releases the address.
func TestKillCHForJailVerifiedReportsNoSurvivorsWhenItDies(t *testing.T) {
	root := t.TempDir()
	jailDir := filepath.Join(root, "vms", "sbx_normal")
	if err := os.MkdirAll(jailDir, 0o755); err != nil {
		t.Fatal(err)
	}
	startJailCH(t, jailDir, "")

	if survivors, alive := killCHForJailVerified(jailDir); len(survivors) != 0 || alive != nil {
		t.Fatalf("a killable hypervisor was reported as a survivor: %v, %v", survivors, alive)
	}
}

// THE BUG, end to end: force-killing a wedged VMM must not hand its address back
// to the pool while the VMM is still running.
func TestForceKillHoldsTheAddressWhenTheVMMSurvives(t *testing.T) {
	const sandboxID = "sbx_survives"
	const ip = "10.42.1.101" // the prod address, sbx_01KZGZQ6WD…
	onSurvivingDecoy(t, sandboxID, ip, func(root, _ string, pid int) string {
		withPool(t, root)
		oct, ok := recovery.IPOct(ip)
		if !ok {
			return "bad test ip"
		}
		ipMu.Lock()
		usedIPs[oct] = true
		// A stopped sandbox claiming this address is an EXEMPTION from the
		// duplicate-IP refusal. While a live VM holds the address, nobody may be
		// exempt — least of all this sandbox.
		stoppedIPOwner[oct] = map[string]struct{}{sandboxID: {}}
		ipMu.Unlock()

		err := forceKillWedgedCHFromDisk(sandboxID)
		if decoyKilledByOthers(pid) {
			return ""
		}
		if err == nil {
			return "force-kill reported success while the hypervisor was still running; " +
				"pauseAndSave then returns nil and the control plane converges the row to " +
				"'stopped' for a VM that is still up"
		}
		if !isReserved(ip) {
			return fmt.Sprintf("%s was released while a live hypervisor still held it — allocIP can now "+
				"hand it to the next create (duplicate guest IP: DNS resolves, TCP dies)", ip)
		}
		ipMu.Lock()
		_, live := liveHeldIP[oct]
		_, stillOwned := stoppedIPOwner[oct]
		ipMu.Unlock()
		if !live {
			return "address held but not marked live-held: reserveIPsFromStoppedSnaps could " +
				"still record a stopped owner for an address a live VM is on"
		}
		if stillOwned {
			return "a stopped-owner claim survived: reclaimGuestIP's \"held FOR me\" branch " +
				"would let this sandbox's resume take an address a live VM is running on"
		}
		return ""
	})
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
	oct, _ := recovery.IPOct(ip)
	ipMu.Lock()
	usedIPs[oct] = true // reserved for it by the look at the agent's start
	liveHeldIP[oct] = struct{}{}
	ipMu.Unlock()

	startJailCH(t, jailDir, ip)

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
