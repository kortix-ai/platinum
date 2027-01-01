package main

// What a normal Linux VM has and a bare microVM boot does not, for every guest
// whatever its template (platinum#1444, items 13-18).
//
// Kernel limits. systemd and the distribution's sysctl.d raise these on a
// normal VM; a guest kept the kernel's defaults, some scaled to its RAM: 8192
// inotify watches on a 1 GiB guest, 128 instances, 65530 maps, pid_max 32768.
// Next.js, Vite and webpack watchers fail with ENOSPC and Elasticsearch refuses
// to start. The kernel applies `sysctl.<key>=<value>` from its command line
// itself (5.8+), so every cold boot gets them with no template change. The
// image's own sysctl.d, which pt-init applies later in the boot, still wins.
//
// A guest that booted without them (resumed from memory, it may never boot
// again) gets them raised in place after every restore and resume, and once
// when the host agent starts. Only raised, and only in a guest whose boot did
// not carry them, so an image whose sysctl.d lowers one keeps its value.
//
// /dev/fuse. devtmpfs creates it 0600; udev makes it 0666 on every
// distribution, so a non-root user can mount FUSE (sshfs, rclone mount,
// AppImage). pt-init's pt-vm-baseline does it at boot (template-from-docker.sh);
// a guest whose pt-init predates that gets it here, after every boot, restore
// and resume.
//
// /tmp's device flushes follow flags.guest_tmp_no_flush (guest_tmp_flush.go),
// after every boot, restore and resume.
//
// With flags.guest_kvm the CPU's kvm module is loaded, so /dev/kvm exists in a
// guest whose CPU advertises svm or vmx (guest_kvm.go), after every boot,
// restore and resume.

import (
	"fmt"
	"log"
	"strings"
	"time"
)

type guestSysctlFloor struct {
	key string
	min int64
}

var guestSysctlFloors = []guestSysctlFloor{
	{"fs.inotify.max_user_watches", 524288},
	{"fs.inotify.max_user_instances", 8192},
	{"vm.max_map_count", 1048576}, // Ubuntu's own default since 23.04 (10-map-count.conf)
	{"kernel.pid_max", 4194304},   // systemd's 50-pid-max.conf
}

// guestSysctlArgs is appended to every cold boot's kernel command line, for a
// guest disk of lim's rate (the sandbox's own: vmRateLimitsFor). Behaviour
// only: no device or memory-layout change, so a snapshot restores exactly as
// before.
func guestSysctlArgs(lim vmRateLimits) string {
	var b strings.Builder
	for _, f := range guestSysctlFloors {
		fmt.Fprintf(&b, " sysctl.%s=%d", f.key, f.min)
	}
	// The writeback limits (guest_writeback.go), sized to the guest disk's rate.
	b.WriteString(guestWritebackFor(lim).cmdline())
	return b.String()
}

// guestBaselineScript prints one line per change, nothing in the steady state.
// Paths are under $R (empty in a guest) so a test can run it on a fake root.
// Its rates are the sandbox's own (vmRateLimitsFor): a guest restored or
// resumed with an org's disk limits gets writeback limits and a pt-guard
// sized to them, not to the host's flags it may have booted under.
func guestBaselineScript(sandboxID string) string {
	lim := vmRateLimitsFor(sandboxID)
	host := vmRateLimitsFromEnv()
	o, ok := sandboxDiskOverride(sandboxID)
	override := ok && o.hasDisk() // the guard is sized to the disk rate: a NIC-only override keeps the host's install
	var kv []string
	for _, f := range guestSysctlFloors {
		kv = append(kv, fmt.Sprintf("%s=%d", strings.ReplaceAll(f.key, ".", "/"), f.min))
	}
	return `R=${PT_BASELINE_ROOT:-}
if ! grep -q ' sysctl\.' "$R/proc/cmdline" 2>/dev/null; then
  for kv in ` + strings.Join(kv, " ") + `; do
    k=${kv%=*} want=${kv#*=}
    have=$(cat "$R/proc/sys/$k" 2>/dev/null) || continue
    if [ "$have" -lt "$want" ] 2>/dev/null && echo "$want" > "$R/proc/sys/$k"; then echo "raised $k $have -> $want"; fi
  done
fi
if ! grep -q pt-vm-baseline "$R/sbin/pt-init" 2>/dev/null && [ -e "$R/dev/fuse" ] \
   && [ "$(stat -c %a "$R/dev/fuse" 2>/dev/null)" = 600 ] && chmod 0666 "$R/dev/fuse"; then
  echo "opened /dev/fuse"
fi
` + guestWritebackFor(lim).scriptFrom(guestWritebackFor(host)) + guestGuardInstallFor(lim, override) + guestTmpFlushScript() + guestKVMScript() + `exit 0
`
}

const guestBaselineTimeout = 20 * time.Second

// applyGuestBaseline is best-effort: a failure leaves the guest as it was.
func applyGuestBaseline(sandboxID string) {
	gate := guestGateFor(sandboxID)
	gate.enter()
	defer gate.leave()
	conn, err := dialGuestForSandbox(sandboxID, guestPort, 3*time.Second)
	if err != nil {
		log.Printf("[host-agent] %s guest baseline dial: %v", sandboxID, err)
		return
	}
	defer conn.Close()
	req := guestReq{Op: "exec", Cmd: []string{"sh", "-c", guestBaselineScript(sandboxID)}, TimeoutMs: int(guestBaselineTimeout / time.Millisecond)}
	if err := writeJSON(conn, req); err != nil {
		log.Printf("[host-agent] %s guest baseline write: %v", sandboxID, err)
		return
	}
	var r guestResp
	if err := readJSON(conn, &r, guestBaselineTimeout+5*time.Second); err != nil {
		log.Printf("[host-agent] %s guest baseline read: %v", sandboxID, err)
		return
	}
	if out := strings.TrimSpace(r.Stdout); r.ExitCode != 0 || r.Error != "" || out != "" {
		log.Printf("[host-agent] %s guest baseline exit=%d err=%q out=%q", sandboxID, r.ExitCode, r.Error, out)
	}
}
