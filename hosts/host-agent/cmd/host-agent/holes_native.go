package main

import (
	"log"

	"golang.org/x/sys/unix"
)

// HOLES SERVED NATIVELY (restore_clone's holesNative; the control plane's
// flags.restore_holes_native, or the org's restoreHolesNative; off by default).
//
// An on-demand restore registers all of guest RAM with CH's userfaultfd, so the
// first touch of any page not installed yet is a fault the single uffd-handler
// thread answers, a hole of the snapshot (a page the guest never touched before
// it was taken: zero) included: the handler reads 4 KiB of zeros from the hole
// and copies them in. A restored guest takes its fresh memory from those holes.
// Prod us-node1 (EPYC 7452, 2026-12-15, bpftrace on handle_userfault and
// kvm_page_fault, four bench-lab browser restores replaying a 24,043-page
// wake-up list): 4,115-4,576 hole faults each while Chromium started, all in
// the same ~10 2 MiB blocks above the image's data, beside 76k 4 KiB nested
// page faults per restore (20k in that 128 MiB). On the OVH host (Ryzen 9
// 9950X3D) 5.2-5.8k of its 5.9-6.5k faults per restore were holes.
//
// CH patch 0013 registers only the 2 MiB blocks of memory-ranges that hold data
// when the file uffdHolesNativeFile is beside it, so a block that is a hole from
// end to end is an ordinary shmem fault: no handler round trip, and with the
// region's MADV_HUGEPAGE one 2 MiB folio where the host allows huge shmem pages
// (guestram_thp.go, PT_GUEST_RAM_THP), which KVM maps as one nested page. The
// data is installed exactly as before (wake-up list, sweep, faults); a guest
// sees the same memory: a hole reads zero either way.
//
// The agent writes the marker into the clone's snap dir before CH starts, only
// when the command asks, only for a CH that carries 0013 (a CH without it
// ignores the file), and not for the restore that records its template's
// wake-up list (template_hot.go): that list is every restore's, flag on or off,
// and with holes served natively it would lack the hole pages a restore without
// the flag faults on. Every restore first removes a marker a reused jail may
// hold. The jail is the CH user's, so nothing here follows a symlink below it
// (openJailSnap). Never fails the restore.

// uffdHolesNativeFile is CH patch 0013's HOLES_NATIVE_FILENAME. The same bytes
// are the marker chHasHolesNative looks for in the binary.
const uffdHolesNativeFile = "uffd-holes-native"

var chHasHolesNative = func() bool { return chBinaryHas(chBinary, uffdHolesNativeFile) }

// holesNativePrepare leaves the marker in jailDir's snap dir exactly when want,
// the host's CH reads it and this restore is not recording its template's list
// (recording), and logs what it did for a restore that asked.
func holesNativePrepare(sandboxID, jailDir string, want, recording bool) {
	snap, err := openJailSnap(jailDir)
	if err != nil {
		if want {
			log.Printf("[perf] %s holes-native off(snap dir: %v)", sandboxID, err)
		}
		return
	}
	defer unix.Close(snap)
	_ = unix.Unlinkat(snap, uffdHolesNativeFile, 0) // a reused jail's, from an earlier restore
	if !want {
		return
	}
	why := "on"
	switch {
	case !chHasHolesNative():
		why = "off(ch cannot)"
	case recording:
		why = "off(recording the wake-up list)"
	default:
		fd, err := unix.Openat(snap, uffdHolesNativeFile, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o644)
		if err != nil {
			why = "off(marker not writable)"
		} else {
			unix.Close(fd)
		}
	}
	log.Printf("[perf] %s holes-native %s", sandboxID, why)
}
