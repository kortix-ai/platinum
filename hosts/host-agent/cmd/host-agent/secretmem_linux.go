//go:build linux

package main

// The kernel-side memory hygiene for the credential arena (design v2 §2).
//
// Split out from secretlease.go so the arena's allocator and lifetime logic
// stay testable on any platform, in the same shape as buildio_linux.go /
// buildio_other.go. Nothing here makes a POLICY decision; secretlease.go
// decides what a failure means.

import (
	"fmt"

	"golang.org/x/sys/unix"
)

// The kernel calls secretMemAlloc makes, as seams for its failure paths' tests.
// Written as calls: TestProductionArenaIsThePinnedOne reads this file for unix.Mlock(.
var (
	secretMlock     = func(b []byte) error { return unix.Mlock(b) }
	secretGetrlimit = func(r int, l *unix.Rlimit) error { return unix.Getrlimit(r, l) }
	secretSetrlimit = func(r int, l *unix.Rlimit) error { return unix.Setrlimit(r, l) }
)

// secretMemAlloc maps n bytes of anonymous memory and pins it into RAM.
//
// mlock, not a plain make([]byte): a Go heap allocation holding a live
// credential can be paged to swap, and swap is a plaintext copy of the
// credential on a disk nothing in this design controls the lifetime of. It also
// makes the pages ineligible for the hibernation image.
//
// A first failure is retried after raising RLIMIT_MEMLOCK, because the process
// is root and the default limit (often 8 MiB, sometimes 64 KiB in a container)
// is a configuration accident rather than a decision anyone made about
// credential handling.
//
// The error is the pinning's, both tries: until 2026-11-15 the first try's err
// was declared in the if statement and the check below read mmap's (nil) err,
// so an mlock that failed twice returned unpinned memory as success, and
// arenaInit logged "pinned" for an arena that could be swapped.
func secretMemAlloc(n int) ([]byte, error) {
	b, err := unix.Mmap(-1, 0, n, unix.PROT_READ|unix.PROT_WRITE, unix.MAP_PRIVATE|unix.MAP_ANONYMOUS)
	if err != nil {
		return nil, fmt.Errorf("mmap %d bytes: %w", n, err)
	}
	if err = secretMlock(b); err != nil {
		var lim unix.Rlimit
		if secretGetrlimit(unix.RLIMIT_MEMLOCK, &lim) == nil && lim.Cur < uint64(n)*4 {
			raised := unix.Rlimit{Cur: lim.Max, Max: lim.Max}
			if lim.Max < uint64(n)*4 {
				raised = unix.Rlimit{Cur: unix.RLIM_INFINITY, Max: unix.RLIM_INFINITY}
			}
			if secretSetrlimit(unix.RLIMIT_MEMLOCK, &raised) == nil {
				err = secretMlock(b)
			}
		}
	}
	if err != nil {
		_ = unix.Munmap(b)
		return nil, fmt.Errorf("mlock %d bytes: %w", n, err)
	}
	return b, nil
}

// secretMemAdvise applies the three advices that keep a credential page out of
// places it would otherwise reach. Returns a description of each one that did
// NOT take, for the caller to log — none of them is fatal on its own, and
// refusing to run on a kernel built without one of them would trade a real
// outage for a hypothetical leak.
//
//	MADV_DONTFORK     the agent forks constantly (nft, ch-remote, buildah,
//	                  rsync). Without this every one of those children carries a
//	                  copy of the arena between fork and exec.
//	MADV_DONTDUMP     belt to PR_SET_DUMPABLE's braces: keeps the arena out of
//	                  any core image that is somehow still produced.
//	MADV_UNMERGEABLE  THE important one here. ksm.go turns KSM on host-wide and
//	                  tunes it aggressively (2000 pages/scan, 20 ms sleep) —
//	                  that is the whole reason the warm pool fits. A merged
//	                  credential page is a memory-deduplication side channel: a
//	                  co-resident guest that can measure write-fault latency can
//	                  test candidate credential pages for a match. Excluding the
//	                  arena costs nothing (it is ~1 MiB) and removes the class.
func secretMemAdvise(b []byte) []string {
	var failed []string
	for _, a := range []struct {
		name string
		adv  int
	}{
		{"MADV_DONTFORK", unix.MADV_DONTFORK},
		{"MADV_DONTDUMP", unix.MADV_DONTDUMP},
		{"MADV_UNMERGEABLE", unix.MADV_UNMERGEABLE},
	} {
		if err := unix.Madvise(b, a.adv); err != nil {
			failed = append(failed, fmt.Sprintf("%s(%v)", a.name, err))
		}
	}
	return failed
}

// secretMemFree unpins and unmaps. The caller zeroes first — munmap returns the
// pages to the kernel, which zeroes them before any other process sees them,
// but the explicit wipe is what covers the window before that and any future
// change to this function.
func secretMemFree(b []byte) {
	_ = unix.Munlock(b)
	_ = unix.Munmap(b)
}

// setNotDumpable clears PR_SET_DUMPABLE.
//
// A dumpable process can be core-dumped (into whatever /proc/sys/kernel/
// core_pattern names — on many hosts a pipe to a collector that ships it off
// the box) and its /proc/PID/mem is readable by the real uid. Both are a
// complete read of the credential arena. Cleared once, at agent start, before
// any credential exists.
func setNotDumpable() error {
	return unix.Prctl(unix.PR_SET_DUMPABLE, 0, 0, 0, 0)
}
