package main

import (
	"log"
	"strings"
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
// loader is invm-agent's pt-modprobe when the host's module disk is mounted (it
// reads the host's zstd-compressed tree, which many images' modprobe cannot,
// or that image lacks entirely), else the kernel's own (kernel.modprobe), else
// `modprobe` on PATH. A guest that already has /dev/kvm, a CPU without either
// flag, or a load that fails is left as it is, silently: the baseline never
// fails on it. /dev/kvm is the kernel's default, root only (0600), as a root
// `modprobe` leaves it.
//
// Cost: a load took 120-185 ms of the guest's CPU in 1 vCPU Dev guests
// (n=22, median 126), once per boot, restore or resume of a guest without the
// module (so every create from a template captured without it), in the
// baseline's background exec beside the create's first commands; with
// /dev/kvm there the step is one test. The modules hold 1.9 MB of guest memory (kvm_intel, kvm
// and irqbypass on Dev). The guest kernel (6.8, no kvm.enable_virt_at_load)
// turns virtualization on in a CPU only while a VM exists, so a loaded module
// with no VM running adds nothing else to a snapshot: a Dev guest stopped and
// started from memory with it loaded still created a VM and a vCPU through
// /dev/kvm. A nested VM that is running still does not survive a stop and
// start or a restore (docs/LIMITATIONS.md), as when a user loads the module.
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

// ptModprobe is the loader invm-agent links and names in kernel.modprobe once
// it has mounted the host's module disk (serial guestKmodSerial) on
// ptKmodMount (invm-agent modprobe.go: modprobeLink, sharedModDir).
const (
	ptModprobe  = "/usr/local/bin/pt-modprobe"
	ptKmodMount = "/lib/modules/.pt-kmod"
)

// On a cold boot invm-agent mounts the module disk beside its listener, then
// links and names pt-modprobe, so a baseline that reaches the guest first
// would find neither the host's modules nor a loader that reads them. While
// the disk is attached and the guest's uptime is under guestKVMWaitUptimeS,
// the step waits for the mount and the pt-modprobe link in 0.1 s ticks, at
// most guestKVMWaitTicks, then runs pt-modprobe itself (the agent names it in
// kernel.modprobe a few ms later). A memory snapshot keeps the uptime, so a
// create from a template captured that soon after its boot whose agent never
// mounts the disk (an agent from before the disk, a failed mount) waits the
// whole second too, in the background baseline, which holds the guest's gate
// meanwhile: an agent upgrade after that boot that finds the guest busy for a
// second is left for the next boot or resume (platform_boot.go). A guest
// without the disk, one that has it ready, or one up for longer never waits.
const (
	guestKVMWaitTicks   = "10" // 1 s
	guestKVMWaitUptimeS = "120"
)

// guestKVMScript is the guest baseline's kvm step: "" with the flag off, else
// a load of the CPU's kvm module when /dev/kvm is missing. One line when it
// made /dev/kvm, nothing otherwise. Paths, the loader named by
// kernel.modprobe included, are under $R so a test can run it on a fake root.
// The loader gets the kernel's own form (-q -- NAME), which kmod, busybox and
// pt-modprobe all take. The flags line is matched in the shell's grep, never
// parsed: "vmx flags" (a separate Intel line) does not start with "flags".
func guestKVMScript() string {
	if !guestKVM.Load() {
		return ""
	}
	// The disk is ready when /proc/mounts' second field is its mount point
	// (/usr/lib/... where /lib is a link; never the overlay's lowerdir= or
	// .pt-kmod-work) and the agent's pt-modprobe link is there.
	ready := `{ grep -Eqs '^[^ ]+ (/usr)?` + strings.ReplaceAll(ptKmodMount, ".", `\.`) + ` ' "$R/proc/mounts" && [ -f "$R` + ptModprobe + `" ] && [ -x "$R` + ptModprobe + `" ]; }`
	return `if [ ! -c "$R/dev/kvm" ]; then
  pt_kvm=
  if grep -Eqs '^flags[[:space:]]*:.* svm( |$)' "$R/proc/cpuinfo"; then pt_kvm=kvm_amd
  elif grep -Eqs '^flags[[:space:]]*:.* vmx( |$)' "$R/proc/cpuinfo"; then pt_kvm=kvm_intel
  fi
  if [ -n "$pt_kvm" ]; then
    pt_mp='' pt_up='' pt_i=0
    read -r pt_up _ 2>/dev/null < "$R/proc/uptime"
    if [ "${pt_up%%.*}" -lt ` + guestKVMWaitUptimeS + ` ] 2>/dev/null && ! ` + ready + ` \
       && grep -qsx ` + guestKmodSerial + ` "$R"/sys/block/*/serial; then
      while [ $pt_i -lt ` + guestKVMWaitTicks + ` ] && ! ` + ready + `; do sleep 0.1; pt_i=$((pt_i + 1)); done
    fi
    if ` + ready + `; then
      pt_mp=$R` + ptModprobe + `
    else
      read -r pt_mp 2>/dev/null < "$R/proc/sys/kernel/modprobe"
      case $pt_mp in /*) [ -f "$R$pt_mp" ] && [ -x "$R$pt_mp" ] && pt_mp=$R$pt_mp || pt_mp=modprobe ;; *) pt_mp=modprobe ;; esac
    fi
    "$pt_mp" -q -- "$pt_kvm" </dev/null >/dev/null 2>&1
    if [ -c "$R/dev/kvm" ]; then echo "kvm on: $pt_kvm"; fi
  fi
fi
`
}
