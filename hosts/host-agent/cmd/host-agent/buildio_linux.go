//go:build linux

package main

import (
	"runtime"
	"syscall"
)

// In-process I/O-priority lowering for the CAS chunk upload/write path.
//
// The template-from-docker.sh + podman build subprocesses are ioniced via
// lowPrioBuildCommand (a subprocess we can prefix). But maybeChunkUpload's chunk
// reads (ReadAt over the whole 6-20 GB rootfs) and primeLocalCache writes (the
// local chunk cache) run IN THIS PROCESS, on host-agent goroutines — there is no
// subprocess to wrap. Left at the default best-effort I/O class they compete
// head-to-head with a co-resident guest boot's reads, exactly the starvation we
// are eliminating. So we lower the CALLING OS THREAD's I/O priority to the idle
// class with the ioprio_set(2) syscall, matching the subprocess ionice -c 3.
//
// ioprio_set/ioprio_get numbers (stable Linux ABI, all live host arches):
//
//	amd64=251/252, arm64=30/31. The class lives in the high 3 bits of the value.
const (
	sysIoprioSetAMD64 = 251
	sysIoprioSetARM64 = 30
	sysIoprioGetAMD64 = 252
	sysIoprioGetARM64 = 31

	ioprioWhoProcess = 1 // IOPRIO_WHO_PROCESS
	ioprioClassIdle  = 3 // IOPRIO_CLASS_IDLE
	ioprioClassShift = 13
)

func ioprioSetNr() uintptr {
	switch runtime.GOARCH {
	case "arm64":
		return sysIoprioSetARM64
	default: // amd64 — the prod host arch
		return sysIoprioSetAMD64
	}
}

func ioprioGetNr() uintptr {
	switch runtime.GOARCH {
	case "arm64":
		return sysIoprioGetARM64
	default: // amd64 — the prod host arch
		return sysIoprioGetAMD64
	}
}

func ioprioGetSelf() (uintptr, syscall.Errno) {
	val, _, errno := syscall.Syscall(ioprioGetNr(), uintptr(ioprioWhoProcess), 0, 0)
	return val, errno
}

// ioprioSetIdleSelf lowers the CURRENT OS thread's I/O priority to the idle class.
// It pins the goroutine to its OS thread first: ioprio_set(WHO_PROCESS, 0) targets
// the calling thread (tid), and Go can otherwise reschedule the goroutine onto a
// different thread mid-flight. The caller must run its I/O on this same thread; the
// CAS uploader calls this at the top of each worker goroutine (which does its
// reads/writes inline) so the idle class covers that goroutine's disk work.
//
// Restoring before unpinning is critical: production inspection found 89-98% of
// agent threads stuck at IDLE because unlocked threads kept the class, then passed
// it to unrelated goroutines and subprocesses. If restoration fails, the closure
// deliberately leaves the goroutine pinned; Go discards that OS thread when the
// goroutine exits instead of returning a tainted thread to the scheduler pool.
//
// Best-effort: a failure to read or set the priority leaves the thread unchanged.
// Returns whether the idle class took, and an unlock func the caller defers to
// restore the previous priority and release the OS-thread pin.
func ioprioSetIdleSelf() (ok bool, unlock func()) {
	runtime.LockOSThread()
	previous, errno := ioprioGetSelf()
	if errno != 0 {
		return false, runtime.UnlockOSThread
	}
	// value = (class << 13) | prio;  idle class ignores the prio field → 0.
	val := uintptr(ioprioClassIdle<<ioprioClassShift) | 0
	_, _, errno = syscall.Syscall(ioprioSetNr(), uintptr(ioprioWhoProcess), 0, val)
	if errno != 0 {
		return false, runtime.UnlockOSThread
	}
	return true, func() {
		_, _, errno := syscall.Syscall(ioprioSetNr(), uintptr(ioprioWhoProcess), 0, previous)
		if errno == 0 {
			runtime.UnlockOSThread()
		}
	}
}
