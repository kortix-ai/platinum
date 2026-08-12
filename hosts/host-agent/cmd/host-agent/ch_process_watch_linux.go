package main

import (
	"errors"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// waitForCHProcess resolves the exact Cloud Hypervisor process behind a launcher.
// The api socket is part of CH's argv and uniquely identifies one boot. A systemd-run
// wrapper carries the same text, so chPidForSock additionally requires argv[0] to be
// cloud-hypervisor. Direct-launch fallback can use launcherPID immediately.
func waitForCHProcess(apiSock string, launcherPID int, timeout time.Duration) (int, bool) {
	deadline := time.Now().Add(timeout)
	for {
		if pid, lookupOK := chPidForSock(apiSock); lookupOK && pid > 0 {
			return pid, true
		}
		if launcherPID > 0 && syscall.Kill(launcherPID, 0) != nil {
			return 0, false
		}
		if time.Now().After(deadline) {
			return 0, false
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// waitForProcessExit blocks on a pidfd so PID reuse cannot manufacture liveness.
// Older kernels may reject pidfd_open; in that compatibility case poll the exact PID.
func waitForProcessExit(pid int) {
	if pid <= 0 {
		return
	}
	fd, err := unix.PidfdOpen(pid, 0)
	if err == nil {
		defer unix.Close(fd)
		poll := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
		for {
			_, err = unix.Poll(poll, -1)
			if err == nil {
				return
			}
			if !errors.Is(err, syscall.EINTR) {
				break
			}
		}
	}
	for syscall.Kill(pid, 0) == nil {
		time.Sleep(100 * time.Millisecond)
	}
}
