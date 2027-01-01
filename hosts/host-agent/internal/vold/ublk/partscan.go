//go:build linux

package ublk

import (
	"fmt"

	"golang.org/x/sys/unix"
)

// The host never scans a ublk disk for partitions.
//
// Every disk here is a tenant's volume, and its first sectors are whatever
// the tenant wrote. On a device whose queue daemons are all privileged, the
// kernel scans the disk for partitions when it is started (add_disk), so the
// host kernel parses a partition table the tenant controls and makes
// ublkbNpM nodes for it. Nothing on the host uses those: Cloud Hypervisor,
// the replica mounts and every vold path open the whole disk, /dev/ublkbN.
//
// Kernel 6.8 (ublk_ctrl_start_dev) suppresses the scan (GD_SUPPRESS_PART_SCAN)
// when any queue's daemon was not privileged, that is when the task that
// sent the queue's FETCH commands lacked CAP_SYS_ADMIN (ublk_mark_io_ready
// checks capable() then). UBLK_F_UNPRIVILEGED_DEV does not fit: the kernel
// clears it for a CAP_SYS_ADMIN creator, and an unprivileged device loses
// UBLK_F_USER_RECOVERY, which the daemon handoff needs.
//
// So each queue thread drops CAP_SYS_ADMIN from its effective set before
// its first FETCH. Capabilities are per thread, and the queue goroutine is
// locked to its thread for its whole life (the thread exits with it), so no
// other goroutine ever runs on it. Nor does a new runtime thread inherit the
// drop: the Go runtime starts threads wanted from a locked thread through
// its template thread (runtime.newm). The queue thread needs nothing the
// capability grants: its io_uring, the descriptor mmap and the I/O commands
// on /dev/ublkcN check none.
//
// Only the effective set changes: the permitted set keeps the capability, so
// nothing is lost for good, and no other thread's credentials change.
func dropQueueThreadAdmin() error {
	hdr := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	var data [2]unix.CapUserData
	if err := unix.Capget(&hdr, &data[0]); err != nil {
		return fmt.Errorf("capget: %w", err)
	}
	const bit = uint32(1) << (unix.CAP_SYS_ADMIN % 32)
	i := unix.CAP_SYS_ADMIN / 32
	if data[i].Effective&bit == 0 {
		return nil
	}
	data[i].Effective &^= bit
	if err := unix.Capset(&hdr, &data[0]); err != nil {
		return fmt.Errorf("capset: %w", err)
	}
	return nil
}

// threadHasAdmin reports whether the calling thread has CAP_SYS_ADMIN in
// its effective set (tests).
func threadHasAdmin() (bool, error) {
	hdr := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	var data [2]unix.CapUserData
	if err := unix.Capget(&hdr, &data[0]); err != nil {
		return false, err
	}
	return data[unix.CAP_SYS_ADMIN/32].Effective&(uint32(1)<<(unix.CAP_SYS_ADMIN%32)) != 0, nil
}
