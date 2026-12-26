//go:build linux

package main

import (
	"errors"
	"os"
	"runtime"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"
)

// The real sched_setscheduler/sched_getscheduler on a thread of this test: the
// policy reads back as SCHED_IDLE (5), and the thread's nice value is kept.
// Back to SCHED_OTHER needs CAP_SYS_NICE (the agent is root), so that half runs
// only as root.
func TestLinuxThreadSchedSwitchesARealThread(t *testing.T) {
	type result struct {
		idle, back, niceIdle int
		errIdle, errBack     error
	}
	ch := make(chan result, 1)
	go func() {
		runtime.LockOSThread() // never unlocked: the thread exits with the goroutine
		tid := unix.Gettid()
		var r result
		_ = unix.Setpriority(unix.PRIO_PROCESS, tid, 5)
		s := linuxThreadSched{}
		if r.errIdle = s.setPolicy(tid, schedIdle); r.errIdle == nil {
			r.idle, _ = s.policy(tid)
			if n, err := unix.Getpriority(unix.PRIO_PROCESS, tid); err == nil {
				r.niceIdle = 20 - n // getpriority(2) returns 20 - nice
			}
			r.errBack = s.setPolicy(tid, schedOther)
			r.back, _ = s.policy(tid)
		}
		ch <- r
	}()
	r := <-ch
	if r.errIdle != nil {
		t.Fatalf("sched_setscheduler(SCHED_IDLE) on our own thread: %v", r.errIdle)
	}
	if r.idle != schedIdle || r.niceIdle != 5 {
		t.Fatalf("policy %d nice %d after the switch, want SCHED_IDLE (%d) and nice 5 kept", r.idle, r.niceIdle, schedIdle)
	}
	if os.Geteuid() != 0 {
		if !errors.Is(r.errBack, syscall.EPERM) && r.errBack != nil {
			t.Fatalf("back to SCHED_OTHER unprivileged: %v", r.errBack)
		}
		t.Log("back to SCHED_OTHER needs CAP_SYS_NICE (EPERM here, unprivileged): checked as root only")
		return
	}
	if r.errBack != nil || r.back != schedOther {
		t.Fatalf("back to SCHED_OTHER as root: policy %d err %v", r.back, r.errBack)
	}
}
