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

// PRODUCTION, node-4 (host_SW2ZMSRPPY00DAK4AEHCAM2989), 2026-08-17 14:43:17,
// on an agent that ALREADY carried the #681 fix:
//
//	reserved 36 in-use guest IP(s) from live hypervisors before recovery
//	(0 resolved from stop-meta because the VM was RESUMED and has no pt_ip;
//	 2 live hypervisor(s) UNRESOLVED)
//
// 38 live hypervisors, 36 resolved, and viaMeta ZERO. The stop-meta fallback
// #681 added has never resolved a single VM in production, because it answers
// the wrong question.
//
// #681 reasoned: no pt_ip => the VM was RESUMED from a stop => stop-meta
// exists. There is a second way to have no pt_ip, and on this fleet it is the
// common one: a WARM FORK (restore_clone), which is restored at CREATE time.
// It has never been stopped, so stop-snap/stop-meta.json has never existed and
// will not until its first stop. Its jailDir holds `snap/` instead:
//
//	api.sock  ch.log  rootfs.ext4  snap/  vsock.sock
//
// The two unresolved were sbx_01KZJGZ3WH8ETBBW2AS625E4JS (10.42.1.210) and
// sbx_01KZJGZ7SQWNWT7C357TRNW2YQ (10.42.1.211), both state='running' in the
// control plane, both live since Aug 9. Neither address was in usedIPs, so
// allocIP could hand either to the next create: two VMs, one address, DNS
// resolves and TCP dies.
//
// The address was recoverable the whole time. network.go:50 says the MAC
// convention exists for exactly this: "that mac<->ip is recoverable on
// snapshot restore: 02:42:00:00:HI:LO". Read off the live box, that sandbox's
// snap/config.json carried mac 02:42:00:00:01:d2 -> 0x01=1, 0xd2=210 ->
// 10.42.1.210, matching the control plane's internal_ip exactly.
//
// Every restore in this codebase passes --restore source_url=file://<dir>
// (pause.go:1300 stop-snap resume, snapshot.go:522 restore, snapshot.go:1026
// warm-fork clone), and each of those dirs holds the config.json the VM was
// restored from. So one route covers every restored VM, which is strictly more
// than stop-meta could ever cover.

// startDecoyCH runs a real process whose argv is shaped exactly like a live
// hypervisor's. The scan reads /proc and files and never speaks to the VMM, so
// a decoy is not a weakened stand-in here — reserveIPsFromLiveCH cannot tell the
// difference by construction. The binary is COPIED to a file named
// cloud-hypervisor because isCHArgv0 matches on argv0's basename.
//
// The decoy is a shell: `sh -c 'sleep 300' <ch args...>` keeps the process
// alive for the whole test while publishing the full argv in /proc, whereas a
// bare `sleep` exits immediately on flags it does not understand and the scan
// then races its death.
func startDecoyCH(t *testing.T, chArgs ...string) {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "cloud-hypervisor")
	src, err := os.ReadFile("/bin/sh")
	if err != nil {
		t.Skipf("no /bin/sh to build a decoy from: %v", err)
	}
	if err := os.WriteFile(bin, src, 0o755); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bin, append([]string{"-c", "sleep 300"}, chArgs...)...)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
	})
	own(t, cmd.Process.Pid)
	// The scan reads /proc/<pid>/cmdline; give the kernel a moment to publish it.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		b, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(cmd.Process.Pid), "cmdline"))
		if err == nil && strings.Contains(string(b), "--api-socket") {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Skip("/proc/<pid>/cmdline never carried the decoy argv (not Linux?)")
}

// restoredArgs is the argv every restored VM carries: an --api-socket naming
// its sandbox, and --restore source_url=file://<dir>. Deliberately NO
// --cmdline: a snapshot-restored guest never gets a kernel command line, which
// is why pt_ip is absent (pause.go:1300, snapshot.go:522, snapshot.go:1026).
func restoredArgs(root, sandboxID, restoreDir string) []string {
	return []string{
		"--api-socket", filepath.Join(root, "vms", sandboxID, "api.sock"),
		"--restore", "source_url=file://" + restoreDir + ",memory_restore_mode=ondemand",
		"--seccomp", "true",
	}
}

// writeRestoreConfig writes the CH config.json a restored VM was restored from,
// carrying the guest's MAC in the documented 02:42:00:00:HI:LO form.
func writeRestoreConfig(t *testing.T, dir, mac, tap string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Shape copied from a real prod snap/config.json (node-4, 2026-08-17).
	body := `{"cpus":{"boot_vcpus":2},"memory":{"size":2147483648},"net":[{"fds":null,"id":"_net1",` +
		`"ip":null,"mac":"` + mac + `","mask":null,"mtu":null,"num_queues":2,"tap":"` + tap + `",` +
		`"vhost_mode":"Client","vhost_user":false}],"payload":null}`
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// A WARM FORK is live on this host. Its address must not be allocatable.
//
// This is the node-4 shape exactly: snap/ present, stop-snap absent, no pt_ip
// on the cmdline. Before the fix this VM is invisible and its address stays in
// the free pool.
func TestWarmForkAddressIsReservedFromItsRestoreConfig(t *testing.T) {
	root := t.TempDir()
	withPool(t, root)

	const sandboxID = "sbx_01KZJGZ3WH8ETBBW2AS625E4JS" // the real one, from prod
	jailDir := filepath.Join(root, "vms", sandboxID)
	snapDir := filepath.Join(jailDir, "snap")
	// 02:42:00:00:01:d2 -> 10.42.1.210, the address the control plane recorded.
	writeRestoreConfig(t, snapDir, "02:42:00:00:01:d2", "pt-clo-466")
	// Deliberately NO stop-snap/stop-meta.json: a warm fork has never stopped.
	if _, err := os.Stat(filepath.Join(jailDir, "stop-snap")); !os.IsNotExist(err) {
		t.Fatal("test setup: a warm fork must not have a stop-snap")
	}

	startDecoyCH(t, restoredArgs(root, sandboxID, snapDir)...)
	reserveIPsFromLiveCH()

	if !isReserved("10.42.1.210") {
		t.Fatal("10.42.1.210 is held by a LIVE hypervisor and was left allocatable — " +
			"allocIP will hand it to the next create (duplicate guest IP: DNS resolves, TCP dies). " +
			"This is prod node-4, 2026-08-17: 2 live hypervisors unresolved, both warm forks.")
	}
	// liveHeldIP is what stops reserveIPsFromStoppedSnaps recording a stopped
	// owner for an address a live VM is sitting on. Reserving without it leaves
	// the eviction half of the bug armed.
	ipMu.Lock()
	oct, _ := recovery.IPOct("10.42.1.210")
	_, live := liveHeldIP[oct]
	ipMu.Unlock()
	if !live {
		t.Fatal("address reserved but not marked live-held: a stopped sandbox naming it " +
			"could still be recorded as its owner and evict the running VM")
	}
}

// The same route must also cover the class #681 aimed at — a VM resumed from a
// stop — including when its stop-meta is unreadable. The restore config lives
// in the very directory CH was told to restore from, so it is present whenever
// the VM is running, which stop-meta is not.
func TestResumedVMResolvesEvenWithoutStopMeta(t *testing.T) {
	root := t.TempDir()
	withPool(t, root)

	const sandboxID = "sbx_resumed_no_meta"
	jailDir := filepath.Join(root, "vms", sandboxID)
	snapDir := filepath.Join(jailDir, "stop-snap")
	// 02:42:00:00:01:d3 -> 10.42.1.211
	writeRestoreConfig(t, snapDir, "02:42:00:00:01:d3", "pt-tap-54969")
	// stop-meta.json absent: the wedged-stop path RemoveAll's the dir before
	// writing it (pause.go:709), so there is a real window where a live resumed
	// VM has a stop-snap dir and no meta in it.

	startDecoyCH(t, restoredArgs(root, sandboxID, snapDir)...)
	reserveIPsFromLiveCH()

	if !isReserved("10.42.1.211") {
		t.Fatal("a live RESUMED hypervisor with no readable stop-meta was left unresolved; " +
			"its address stays allocatable")
	}
}

// A cold-booted VM still resolves from pt_ip. Guards against a fix that
// replaces the working route instead of adding to it.
func TestColdBootStillResolvesFromCmdline(t *testing.T) {
	root := t.TempDir()
	withPool(t, root)

	const sandboxID = "sbx_cold"
	if err := os.MkdirAll(filepath.Join(root, "vms", sandboxID), 0o755); err != nil {
		t.Fatal(err)
	}
	startDecoyCH(t,
		"--api-socket", filepath.Join(root, "vms", sandboxID, "api.sock"),
		"--cmdline", "console=ttyS0 pt_ip=10.42.1.77 pt_gw=10.42.0.1",
	)

	reserveIPsFromLiveCH()
	if !isReserved("10.42.1.77") {
		t.Fatal("cold-boot pt_ip route regressed")
	}
}
