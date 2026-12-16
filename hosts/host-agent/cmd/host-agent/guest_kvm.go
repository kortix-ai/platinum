package main

import (
	"log"
	"sync/atomic"
)

// /dev/kvm in every guest whose CPU can nest (flags.guest_kvm, off by default).
//
// A guest's CPU advertises virtualization (svm on the AMD hosts, vmx on the
// Intel ones), but nothing in a microVM boot loads the kvm module, so there is
// no /dev/kvm. Sandbox preflight scripts report exactly that ("no /dev/kvm
// although cpu has vmx/svm: kvm module not loaded"), and anything that starts
// its own VMs (a nested microVM, QEMU with KVM, an Android emulator) fails or
// falls back to emulation. Any root in a guest can load it today: Prod us-east
// 2026-12-16, `modprobe kvm_amd` rc 0 on both hosts (EPYC 7452, Ryzen 9950X3D),
// /dev/kvm appeared and dmesg said "Nested Virtualization enabled"; Dev,
// `modprobe kvm_intel` rc 0 on an E5-2640 v3. Loading it for every guest adds
// no attack surface.
//
// With the flag on, the guest baseline (guest_baseline.go: after every cold
// boot, restore and resume) loads kvm_amd when /proc/cpuinfo's flags name svm,
// kvm_intel when they name vmx, and prints one line once /dev/kvm exists. The
// loader is the kernel's own (kernel.modprobe: invm-agent's pt-modprobe when
// the host's module disk is attached, which reads the host's zstd-compressed
// tree that many images' modprobe cannot, or that image lacks entirely), else
// `modprobe` on PATH. A guest that already has /dev/kvm, a CPU without either
// flag, or a load that fails is left as it is, silently: the baseline never
// fails on it. /dev/kvm is the kernel's default, root only (0600), as a root
// `modprobe` leaves it.
//
// Cost: a load took 126-162 ms in a 1 vCPU Dev guest (n=5), once per boot,
// restore or resume of a guest without the module, in the baseline's
// background exec; with /dev/kvm there the step is one test. The modules hold
// 1.9 MB of guest memory (kvm_intel, kvm and irqbypass on Dev). The guest
// kernel (6.8, no kvm.enable_virt_at_load) turns virtualization on in a CPU
// only while a VM exists, so a loaded module with no VM running adds nothing
// else to a snapshot: a Dev guest stopped and started from memory with it
// loaded still created a VM and a vCPU through /dev/kvm.
//
// Off (or before the first heartbeat) nothing is loaded, and nothing is ever
// unloaded: a guest that has the module keeps it until its next cold boot, and
// a template captured while it was loaded carries it in its memory image, so
// each create from that template has /dev/kvm until it is recaptured.

// guestKVM is flags.guest_kvm as the last heartbeat answer carried it; false
// until one does.
var guestKVM atomic.Bool

// noteGuestKVM applies the heartbeat's field. nil: the CP did not send it, and
// the setting stays as it was.
func noteGuestKVM(v *bool) {
	if v == nil {
		return
	}
	if old := guestKVM.Swap(*v); old != *v {
		log.Printf("[host-agent] guest kvm module = %v (flags.guest_kvm); applies at each guest's next boot, restore or resume", *v)
	}
}

// guestKVMScript is the guest baseline's kvm step: "" with the flag off, else
// a load of the CPU's kvm module when /dev/kvm is missing. One line when it
// made /dev/kvm, nothing otherwise. Paths, the loader named by
// kernel.modprobe included, are under $R so a test can run it on a fake root.
// The flags line is matched in the shell's grep, never parsed: "vmx flags" (a
// separate Intel line) does not start with "flags".
func guestKVMScript() string {
	if !guestKVM.Load() {
		return ""
	}
	return `if [ ! -c "$R/dev/kvm" ]; then
  pt_kvm=
  if grep -Eqs '^flags[[:space:]]*:.* svm( |$)' "$R/proc/cpuinfo"; then pt_kvm=kvm_amd
  elif grep -Eqs '^flags[[:space:]]*:.* vmx( |$)' "$R/proc/cpuinfo"; then pt_kvm=kvm_intel
  fi
  if [ -n "$pt_kvm" ]; then
    pt_mp=
    read -r pt_mp 2>/dev/null < "$R/proc/sys/kernel/modprobe"
    case $pt_mp in /*) [ -f "$R$pt_mp" ] && [ -x "$R$pt_mp" ] && pt_mp=$R$pt_mp || pt_mp=modprobe ;; *) pt_mp=modprobe ;; esac
    "$pt_mp" "$pt_kvm" </dev/null >/dev/null 2>&1
    if [ -c "$R/dev/kvm" ]; then echo "kvm on: $pt_kvm"; fi
  fi
fi
`
}
