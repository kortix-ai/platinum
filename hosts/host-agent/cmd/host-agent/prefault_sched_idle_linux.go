//go:build linux

package main

import (
	"unsafe"

	"golang.org/x/sys/unix"
)

// linuxThreadSched uses sched_setscheduler(2), as the Prod A/B's loop did
// (Python's os.sched_setscheduler): it keeps the thread's nice value, which
// sched_setattr would reset.
type linuxThreadSched struct{}

func (linuxThreadSched) setPolicy(tid, policy int) error {
	var param struct{ priority int32 }
	if _, _, e := unix.Syscall(unix.SYS_SCHED_SETSCHEDULER, uintptr(tid), uintptr(policy), uintptr(unsafe.Pointer(&param))); e != 0 {
		return e
	}
	return nil
}

func (linuxThreadSched) policy(tid int) (int, error) {
	r, _, e := unix.Syscall(unix.SYS_SCHED_GETSCHEDULER, uintptr(tid), 0, 0)
	if e != 0 {
		return 0, e
	}
	return int(r) &^ schedResetOnFork, nil
}

var prefaultSched threadSched = linuxThreadSched{}
