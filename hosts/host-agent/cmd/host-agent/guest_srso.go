package main

// The guest kernel's SRSO mitigation (PT_GUEST_SRSO_MICROCODE, off by default).
//
// On AMD Zen 3 and Zen 4 (CPU family 0x19: the EU general hosts' EPYC 8434P
// and 8534P, the lane's 8324P) the guest kernel defends itself against SRSO
// ("Inception", CVE-2023-20569) with Safe RET: every return in the guest
// kernel goes through a thunk. Each syscall, page fault and context switch
// pays it, and a sandbox's work is made of those: a shell spawning `head` and
// `sync`, a page-cache write, a fork.
//
// Measured 2026-12-11, read only on Prod and in bench-lab sandboxes:
//   - EU guest (node-7, EPYC 8534P): a 512 B read+write pair 882 ns, 2M pairs;
//     the same on a us-east guest on a Ryzen 9950X3D (Zen 5, not affected,
//     no thunk) 132 ns. A pure Python loop is 2.15x slower on the EPYC, so
//     the clock and core explain 284 ns of the 882.
//   - The same Ubuntu 6.8.0-88-generic kernel booted nested on an EPYC 8434P
//     (QEMU/KVM, 2 vCPU), 2 rounds each: getppid 340 -> 86 ns, read+write
//     pair 880 -> 298 ns (the 284 above), fork+exit 163 -> 79-112 us, 256 MiB
//     of 8 KiB writes to tmpfs 164-214 -> 84-98 ms, and the rootfs bench's
//     `head -c 64K > f && sync` loop 2.87 -> 2.14-2.29 ms per file with
//     spec_rstack_overflow=microcode. On a 9950X3D the bench's small-file op
//     is 1.09 ms; on an EU host 4.83 ms, of which ~1.5 ms is the flush and
//     the rest process spawns.
//
// With the flag, a cold boot's command line carries
// spec_rstack_overflow=microcode: the guest keeps the IBPB-extending
// microcode (every IBPB the kernel issues, on a context switch that asks for
// one, also flushes return predictions), and drops the per-return thunk. The
// guest reports "Vulnerable: Microcode, no safe RET".
//
// What that gives up, and why it is a product choice, off by default: an
// unprivileged process in a guest could, in principle, read that guest's own
// kernel memory. In a sandbox whose user runs as root (exec does) that
// boundary guards nothing the tenant does not already own; a template that
// runs untrusted code as an unprivileged guest user and keeps secrets from it
// in the guest does lose a layer. Nothing else changes: the host kernel keeps
// its own SRSO mitigation (it runs rootless builds and must defend against
// them), KVM still issues an IBPB when a CPU switches between VMs, so one
// guest is as isolated from another and from the host as before. It is
// already the state of any guest booted on a CPU the kernel does not consider
// affected (Zen 5, Intel) and restored on a Zen 3/4 host: a kernel picks its
// mitigation once, at boot, and a snapshot keeps that choice.
//
// Only cold boots read it, like every token on the command line: a VM
// restored from a memory snapshot keeps the kernel it was saved with. A
// template restore gets it once the template's snapshot is rebuilt on a host
// with the flag, so turn it on for every host of a region before re-baking.
// On a CPU that is not affected (Intel, Zen 5, and Zen 1/2 guests without
// SMT) the token is ignored. An operator's PT_GUEST_CMDLINE_EXTRA comes later
// on the line, so a spec_rstack_overflow= there still wins.
//
// Unset, empty or anything but "1" is off: the guest's command line is byte
// for byte what it was. Rollback: unset it and restart the agent; guests booted
// with it keep it until their next cold boot.

import (
	"os"
	"strings"
)

const envGuestSRSOMicrocode = "PT_GUEST_SRSO_MICROCODE"

// guestSRSOArg is " spec_rstack_overflow=microcode" with the flag on, else "".
func guestSRSOArg() string {
	if strings.TrimSpace(os.Getenv(envGuestSRSOMicrocode)) == "1" {
		return " spec_rstack_overflow=microcode"
	}
	return ""
}
