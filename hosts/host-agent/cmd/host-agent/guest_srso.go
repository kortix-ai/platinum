package main

// The guest kernel's SRSO mitigation (PT_GUEST_SRSO_MICROCODE, off by default).
//
// On SRSO-affected AMD CPUs (Zen 3 and Zen 4; measured on the Zen 4c EPYC
// 8434P and 8534P of the EU general hosts) the guest kernel defends itself
// against SRSO ("Inception", CVE-2023-20569) with Safe RET: every return in the
// guest kernel goes through a thunk, and kernel entries untrain the return
// predictor. Each syscall, page fault and context switch pays it, and a
// sandbox's work is made of those: a shell spawning `head` and `sync`, a
// page-cache write, a fork.
//
// Measured 2026-12-11, read only on Prod and in bench-lab sandboxes:
//   - EU guest (node-7, EPYC 8534P): a 512 B read+write pair 882 ns, 1M pairs;
//     the same on a us-east guest on a Ryzen 9950X3D (Zen 5, not affected,
//     no thunk) 132 ns. A pure Python loop is 2.15x slower on the EPYC, so
//     the clock and core explain 284 ns of the 882.
//   - The same Ubuntu 6.8.0-88-generic kernel booted nested under QEMU/KVM on
//     an EPYC 8434P (2 vCPU; not Cloud Hypervisor), 2 rounds each: getppid
//     340 -> 86 ns, read+write pair 880 -> 298 ns (the 284 above), fork+exit
//     163 -> 79-112 us, 256 MiB of 8 KiB writes to tmpfs 164-214 -> 84-98 ms,
//     and the rootfs bench's `head -c 64K > f && sync` loop 2.87 -> 2.14-2.29
//     ms per file with spec_rstack_overflow=microcode. On a 9950X3D the bench's
//     small-file op is 1.09 ms; on an EU host 4.83 ms, of which ~1.5 ms is the
//     flush and the rest process spawns.
//
// With the flag, a cold boot's command line carries
// spec_rstack_overflow=microcode: the guest keeps the IBPB-extending
// microcode (an IBPB the kernel issues, on a context switch that asks for
// one, also flushes return predictions) and drops Safe RET. The guest reports
// "Vulnerable: Microcode, no safe RET". Only when this host itself runs a
// "Mitigation: ..." SRSO state, which in Linux 6.8 means it is affected AND
// has that microcode: without it the token would leave the guest with no SRSO
// defence at all ("Vulnerable: No microcode"), and KVM's IBPB between VMs
// would not flush return predictions either. A host that is not affected, or
// runs without the microcode, gets no token (logged once).
//
// What that gives up, and why it is a product choice, off by default: an
// unprivileged process in a guest could, in principle, read all of that
// guest's memory through the kernel's direct map. Where the sandbox's user is
// root (exec runs as root) that guards nothing the tenant does not own. But
// Platinum's own browser image relies on the guest's user/root boundary:
// Chromium runs as the unprivileged `kernel` user, and the per-browser captcha
// token and the restricted-CDP filter are root-owned, out of its reach. With
// the flag, a Chromium compromise plus SRSO could reach them. Org secrets are
// not in the guest (secretlease.go). Unchanged: the host kernel keeps its own
// SRSO mitigation (it runs rootless builds and must defend against them), and
// KVM still issues an IBPB when a CPU switches between VMs, so guests stay
// isolated from each other and from the host.
//
// Not per host in effect: a kernel picks its mitigation once, at boot, and a
// snapshot keeps that choice. Templates are chunked to S3 and restored on
// every host, and stopped sandboxes resume from their snapshots, so a template
// baked on a flagged host (a tenant's included) carries the mode to unflagged
// hosts, and a guest booted here and resumed on a host without the microcode
// keeps it. The same already holds the other way: a guest booted on a CPU the
// kernel does not consider affected (Zen 5, Intel) and restored on a Zen 3/4
// host runs without Safe RET today. A guest's own /proc/cmdline records the
// token (giga guest.srso_follows_cmdline reads it), and that is the way to
// find the templates and stopped sandboxes to re-bake or cold-boot on undo.
// Turn it on for every host of a region, then re-bake, or not at all.
//
// Only cold boots read it, like every token on the command line. An
// operator's PT_GUEST_CMDLINE_EXTRA comes later on the line, so a
// spec_rstack_overflow= there still wins. Unset, empty or anything but "1" is
// off: the guest's command line is byte for byte what it was. Rollback: unset
// it and restart the agent; guests booted with it keep it until their next
// cold boot, templates baked with it until they are re-baked.

import (
	"log"
	"os"
	"strings"
	"sync"
)

const envGuestSRSOMicrocode = "PT_GUEST_SRSO_MICROCODE"

// hostSRSOStatePath is this host's own SRSO state (a test seam).
var hostSRSOStatePath = "/sys/devices/system/cpu/vulnerabilities/spec_rstack_overflow"

var guestSRSORefusedOnce sync.Once

// guestSRSOArg is " spec_rstack_overflow=microcode" with the flag on and a
// host whose own SRSO state is a mitigation (affected, microcode present);
// else "".
func guestSRSOArg() string {
	if strings.TrimSpace(os.Getenv(envGuestSRSOMicrocode)) != "1" {
		return ""
	}
	b, err := os.ReadFile(hostSRSOStatePath)
	state := strings.TrimSpace(string(b))
	if err != nil || !strings.HasPrefix(state, "Mitigation:") {
		guestSRSORefusedOnce.Do(func() {
			log.Printf("[host-agent] %s=1 ignored: this host's SRSO state is %q (%v); guests keep their kernel's default", envGuestSRSOMicrocode, state, err)
		})
		return ""
	}
	return " spec_rstack_overflow=microcode"
}
