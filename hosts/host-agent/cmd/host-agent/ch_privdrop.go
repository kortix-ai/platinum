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
// THE BINARY IT EXECS IS A CAPABILITY-FREE COPY. infra/ch/install.sh gives
// /usr/local/bin/cloud-hypervisor `cap_net_admin+ep` (upstream's recipe for a
// non-root CH; deploy-ch.sh carries it across upgrades). With the bounding set
// empty the kernel refuses to exec a binary whose forced file capabilities it
// cannot grant ("capability-dumb binary" check, capabilities(7)): every launch
// died with `setpriv: failed to execute ...: Operation not permitted`, exit
// 126. Measured on Dev 2026-10-29 the first time the flag was turned on; the
// readiness check passed because it exec'd /bin/true. The agent runs CH as root,
// so that file capability is never what grants CH anything; a plain byte copy
// without extended attributes (chPrivDropBinary) runs the same CH with no file
// capability to refuse. It is refreshed whenever the installed binary changes,
// so a CH upgrade (deploy-ch.sh) reaches the next dropped launch. The copy keeps
// the basename cloud-hypervisor, which is how procread.go and
// recovery_pending.go recognise a running CH.
//
// IT ALSO NEEDS THE platinum GROUP. Without CAP_DAC_OVERRIDE, uid 0 is "other"
// on directories it does not own, and /var/platinum is platinum:platinum 0750 on
// part of the fleet (3 of 5 EU prod hosts and 2 of 3 Dev hosts, 2026-10-29;
// 0755 or root-owned elsewhere). Every jail dir, rootfs, kernel and initramfs
// lives under it, so the first dropped boot on such a host died creating its API
// socket: CreateApiServerSocket ... Permission denied. A supplementary platinum
// group gives exactly the traversal the agent itself has (group r-x), and no
// capability; it is resolved by name per host (the gid differs, 988 or 990) and
// left out where the group does not exist.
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
	"fmt"
	"io"
	"log"
	"os"
	"os/user"
	"path/filepath"
	"strings"
	"sync"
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
	out := []string{setprivBinary}
	if gid, ok := chPrivDropGroup(); ok {
		out = append(out, "--groups="+gid)
	}
	return append(out, "--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set="+bset, "--")
}

// chPrivDropGroup is the numeric gid of the platinum group (see the header), or
// false when this host has none. A var so tests can pin it either way.
var chPrivDropGroup = func() (string, bool) {
	g, err := user.LookupGroup("platinum")
	if err != nil || g.Gid == "" {
		return "", false
	}
	return g.Gid, true
}

// chPrivDropSource is the installed CH a dropped launch copies; a var so tests
// can point it at a stand-in.
var chPrivDropSource = chBinary

// chPrivDropBinary is the capability-free copy a dropped launch execs.
var chPrivDropBinary = "/var/lib/platinum/ch-privdrop/cloud-hypervisor"

var capFreeMu sync.Mutex

// capFreeCH returns chPrivDropBinary, first making it a byte copy of the
// installed CH when it is missing or no longer matches it (size or mtime). A copy
// written byte by byte carries no extended attributes, so no file capability.
func capFreeCH() (string, error) {
	capFreeMu.Lock()
	defer capFreeMu.Unlock()
	src, err := os.Stat(chPrivDropSource)
	if err != nil {
		return "", err
	}
	if dst, err := os.Stat(chPrivDropBinary); err == nil && dst.Size() == src.Size() && dst.ModTime().Equal(src.ModTime()) {
		return chPrivDropBinary, nil
	}
	dir := filepath.Dir(chPrivDropBinary)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	in, err := os.Open(chPrivDropSource)
	if err != nil {
		return "", err
	}
	defer in.Close()
	tmp, err := os.CreateTemp(dir, ".cloud-hypervisor-*")
	if err != nil {
		return "", err
	}
	defer os.Remove(tmp.Name()) // a no-op once renamed
	if _, err := io.Copy(tmp, in); err != nil {
		tmp.Close()
		return "", fmt.Errorf("copy %s: %w", chPrivDropSource, err)
	}
	if err := tmp.Chmod(0o755); err != nil {
		tmp.Close()
		return "", err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return "", err
	}
	if err := tmp.Close(); err != nil {
		return "", err
	}
	if err := os.Chtimes(tmp.Name(), src.ModTime(), src.ModTime()); err != nil {
		return "", err
	}
	if err := os.Rename(tmp.Name(), chPrivDropBinary); err != nil {
		return "", err
	}
	log.Printf("[host-agent] CH privilege drop: refreshed %s from %s (%d bytes, no file capabilities)",
		chPrivDropBinary, chPrivDropSource, src.Size())
	return chPrivDropBinary, nil
}

// chExecArgv is the program part of a CH launch: chBinary, or, when the drop is
// enabled, setpriv in front of the capability-free copy. A copy that cannot be
// made (the readiness check refuses that host first) launches undropped rather
// than failing every VM on the host.
func chExecArgv(chArgs []string) []string {
	drop := chPrivDropPrefix(chArgs)
	if drop == nil {
		return []string{chBinary}
	}
	bin, err := capFreeCH()
	if err != nil {
		log.Printf("[host-agent] CH privilege drop SKIPPED for this launch: no capability-free copy of %s: %v", chPrivDropSource, err)
		return []string{chBinary}
	}
	return append(drop, bin)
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
	log.Printf("[host-agent] CH privilege drop ENABLED (%s=1): %s %s (a capability-free copy of %s; VFIO launches keep ipc_lock)",
		chPrivDropEnv, strings.Join(p, " "), chPrivDropBinary, chPrivDropSource)
}
