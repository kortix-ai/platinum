package main

// Opt-in privilege drop for Cloud Hypervisor: PT_CH_PRIVDROP=1 in
// /etc/platinum/host.env (read when a VM launches; an agent restart applies it).
//
// Without it, CH runs as uid 0 with the full capability set: `systemd-run --scope`
// adds cgroup limits, not privilege limits. A guest that escapes the VMM then
// holds every capability on a multi-tenant host (load a module, rewrite the
// nftables isolation, ptrace a neighbour's VMM).
//
// With it, CH is exec'd through `setpriv --no-new-privs` with an EMPTY capability
// bounding set, inheritable set and ambient set. It stays uid 0, so its exec gets
// exactly the bounding set (nothing), and no_new_privs keeps any setuid binary
// from giving one back. Unset is byte-for-byte today's command line.
//
// CH needs no capability for what Platinum asks of it, apart from the two cases
// below. Proven on a Dev host (6.8.0-88, util-linux 2.39.3) by running each
// operation as uid 0 under this exact setpriv:
//   - /dev/kvm (root:kvm 0660) and /dev/userfaultfd (root 0600, which CH v52
//     prefers for memory_restore_mode=ondemand) open through the owner bits;
//     userfaultfd(2) also works (vm.unprivileged_userfaultfd=1, 01-bootstrap.sh);
//     io_uring_setup works (kernel.io_uring_disabled=0).
//   - TUNSETIFF on the agent's pre-created TAP passes the capability gate: the
//     TAP has no owner or group, and the kernel only asks for CAP_NET_ADMIN when
//     one is set. CH's later SIOCSIFFLAGS (up) is skipped because setupTAP and
//     setupTAPDetached bring the TAP up first, and no --net carries mtu=.
//   - Every path a running CH holds open on all three Dev hosts is root-owned
//     with owner bits that allow its access mode, so CAP_DAC_OVERRIDE is unused.
//
// The two cases:
//   - SIOCSIFHWADDR. A stop snapshot's config.json carries the host_mac CH read
//     from the old TAP; on a stop→start the TAP is recreated with a new kernel
//     MAC, and CH would set the old one back (CAP_NET_ADMIN). With the drop on,
//     rewriteSnapConfigForRestore deletes host_mac, exactly as the clone and
//     restore paths' patchSnapshotConfig always has.
//   - VFIO GPU passthrough pins all guest RAM for DMA, which the 8 MiB
//     RLIMIT_MEMLOCK refuses without CAP_IPC_LOCK. A launch carrying --device
//     keeps that one capability. Dev has no GPU host: this case is untested.

import (
	"log"
	"os"
	"strings"
)

const chPrivDropEnv = "PT_CH_PRIVDROP"

// setprivBinary is util-linux's setpriv on Ubuntu hosts.
var setprivBinary = "/usr/bin/setpriv"

func chPrivDropEnabled() bool { return os.Getenv(chPrivDropEnv) == "1" }

// chKeepCaps is the capability set CH keeps for a launch with these args: none,
// except CAP_IPC_LOCK for VFIO passthrough (see the file header).
func chKeepCaps(chArgs []string) []string {
	for _, a := range chArgs {
		if a == "--device" {
			return []string{"ipc_lock"}
		}
	}
	return nil
}

// chPrivDropPrefix is what goes in front of chBinary in a launch: the setpriv
// argv through its own "--", or nil when PT_CH_PRIVDROP is not 1.
func chPrivDropPrefix(chArgs []string) []string {
	if !chPrivDropEnabled() {
		return nil
	}
	bset := "-all"
	for _, c := range chKeepCaps(chArgs) {
		bset += ",+" + c
	}
	return []string{setprivBinary, "--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=" + bset, "--"}
}

// chExecArgv is the program part of a CH launch: chBinary, behind the setpriv
// drop when it is enabled.
func chExecArgv(chArgs []string) []string {
	return append(chPrivDropPrefix(chArgs), chBinary)
}

// stripNetHostMAC removes host_mac from every net device in a parsed CH config,
// so a restore keeps the recreated TAP's MAC instead of setting the old one.
func stripNetHostMAC(c map[string]any) {
	nets, _ := c["net"].([]any)
	for _, n := range nets {
		if nm, ok := n.(map[string]any); ok {
			delete(nm, "host_mac")
		}
	}
}

func logCHPrivDrop() {
	if !chPrivDropEnabled() {
		log.Printf("[host-agent] CH privilege drop OFF (%s unset): cloud-hypervisor runs as root with every capability", chPrivDropEnv)
		return
	}
	p := chPrivDropPrefix(nil)
	log.Printf("[host-agent] CH privilege drop ENABLED (%s=1): %s %s (VFIO launches keep ipc_lock)",
		chPrivDropEnv, strings.Join(p, " "), chBinary)
}
