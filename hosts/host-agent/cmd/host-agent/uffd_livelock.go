package main

import (
	"os"
	"strconv"
	"strings"
	"sync"
)

// The UFFD-close livelock (prod 2026-10-16, Ubuntu 6.8.0-88: 8 VMMs on 4 hosts).
//
// The hole-aware prefault (infra/ch/patches/0004) ends CH's UFFD handler, and
// with it the descriptor, while every snapshot hole is still a missing page in a
// registered range. On a kernel without fe4cdc2c4e24 ("mm/userfaultfd: fix
// release hang over concurrent GUP", Linux 6.15; Ubuntu noble from 6.8.0-98)
// that close races KVM's async page-fault worker: userfaultfd_release() sets
// ctx->released and waits for mmap_write_lock, while async_pf_execute()'s GUP
// of a hole gets VM_FAULT_NOPAGE and retries inside __get_user_pages() holding
// mmap_read_lock. A kworker never sees a fatal signal, so it spins on a CPU
// forever; the guest hangs on that page, and the VMM can never finish exiting
// (every thread waits in exit_mm, and ps/pgrep reading its cmdline hang too).
// Nothing but a reboot frees it. Each one cost the user the hang, then a
// force-terminated VM (RAM lost) and often a failed start.
//
// infra/ch/patches/0005 unregisters the ranges before the descriptor closes,
// which never sets `released`. These probes tell whether a host is exposed:
// a hole-aware CH without 0005, on a kernel without the fix.

// chUffdUnregisterMark is a format-string fragment only patches/0005 adds to
// the CH binary (its unregister-failure warning), so a byte-scan finds it the
// way chHasHoleAwarePrefault finds "no SEEK_HOLE".
const chUffdUnregisterMark = "UFFD handler: unregister "

// chHasUffdUnregister reports whether the installed cloud-hypervisor
// unregisters its UFFD ranges before closing the descriptor.
var chHasUffdUnregister = sync.OnceValue(func() bool {
	return binaryContains(chBinary, chUffdUnregisterMark)
})

func binaryContains(path, needle string) bool {
	data, err := os.ReadFile(path)
	return err == nil && strings.Contains(string(data), needle)
}

// hostKernelRelease is this host's running kernel, as uname -r prints it.
func hostKernelRelease() string {
	b, err := os.ReadFile("/proc/sys/kernel/osrelease")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// kernelHasUffdReleaseFix reports whether kernel release rel carries
// fe4cdc2c4e24, and whether that is known rather than guessed. Mainline 6.15+
// has it; Ubuntu noble's 6.8.0-N has it from N=98. Anything else is unknown
// (fixed=false, known=false): a stable backport may or may not be there.
func kernelHasUffdReleaseFix(rel string) (fixed, known bool) {
	base, abi, _ := strings.Cut(rel, "-")
	v := strings.SplitN(base, ".", 3)
	if len(v) < 2 {
		return false, false
	}
	major, err1 := strconv.Atoi(v[0])
	minor, err2 := strconv.Atoi(v[1])
	if err1 != nil || err2 != nil {
		return false, false
	}
	if major > 6 || (major == 6 && minor >= 15) {
		return true, true
	}
	if base == "6.8.0" {
		n, _, _ := strings.Cut(abi, "-")
		if num, err := strconv.Atoi(n); err == nil {
			return num >= 98, true
		}
	}
	return false, false
}

// uffdLivelockExposure is the heartbeat/alert verdict for this host: "" when
// not exposed, else a short reason. holeAware: CH leaves holes missing at
// handler exit; unregister: CH carries patches/0005.
func uffdLivelockExposure(holeAware, unregister bool, kernelRelease string) string {
	if !holeAware || unregister {
		return ""
	}
	fixed, known := kernelHasUffdReleaseFix(kernelRelease)
	switch {
	case fixed:
		return ""
	case known:
		return "kernel " + kernelRelease + " lacks fe4cdc2c4e24 and CH lacks infra/ch/patches/0005"
	default:
		return "kernel " + kernelRelease + " not known to carry fe4cdc2c4e24 and CH lacks infra/ch/patches/0005"
	}
}
