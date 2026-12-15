package main

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync/atomic"

	"golang.org/x/sys/unix"
)

// The root disk with direct I/O (flags.root_disk_direct, off by default).
//
// A sandbox's root disk is a reflink clone of its template's ext4 image, a
// file on the host's XFS data root, and Cloud Hypervisor opened it buffered:
// every block the guest wrote went into the host page cache first, and stayed
// there until the guest flushed. The host's own writeback starts at 10 % of
// its RAM (tens of GB), so it never ran early. A guest flush became an fsync
// of the file that wrote everything the guest had written since its last
// flush, and only then returned. A 256 MiB write + flush in a Prod us-east
// guest on the Ryzen host (pt-us-east-fast-1, 2x Micron 7450 RAID0) took
// ~300 ms: ~100 ms for the guest to fill its page cache, then ~200 ms of
// sync, ~145 ms of it the host fsync writing the 256 MiB at ~1.8 GB/s
// (2026-12-15).
//
// With the flag on, the root disk file is opened direct=on (O_DIRECT): the
// guest's writes go to the device as it writes them back, overlapping with
// what it is still writing, and the host page cache holds no second copy of
// the guest's disk. A flush is still an fsync of the file, as before: Cloud
// Hypervisor turns every guest flush into one, for either mode, and the fsync
// still forces the XFS log and the device's write cache. What a guest has
// flushed is on the device exactly as durably as before; what it has written
// and not flushed is on the device (or in its cache) instead of in the host's
// page cache, which only ever made it less durable (a host kernel crash lost
// it). A failed write is reported on the write itself instead of on a later
// flush. Dev, the XFS data root's mkfs options on a direct-I/O loop over the
// host's SATA RAID1, the bench's exact commands, 2026-12-15: 256 MiB write +
// sync median 232 -> 289 MB/s (n=5 each); on a RAM-backed one 479 -> 615 MB/s.
//
// What the guest sees does not change. Cloud Hypervisor gives a direct=on
// file the logical block size of its O_DIRECT alignment, so the flag only
// applies where that alignment is at most 512 bytes, the size every root disk
// already has (a 4Kn device would make a cold boot's guest see 4 KiB sectors,
// and a restore's guest, which keeps the snapshot's 512, would issue I/O the
// file then refuses). Elsewhere the disk stays buffered.
//
// It applies at each sandbox's next cold boot (startVM), restore from a
// memory snapshot (patchSnapshotConfig: a create from a stateful template, a
// warm fork) and resume (rewriteSnapConfigForRestore). A running sandbox keeps
// the mode it was started with. With the flag off, a snapshot config that has
// the root disk at direct=on (taken while it was on) is set back to buffered.
// Only the root disk file (rootfs.ext4, a regular file): a root or attached
// volume (already direct=on, a block node), the scratch disk and the kernel
// module disk are never touched. Until the first heartbeat answers, every
// root disk keeps the mode its spec or snapshot config already has.

// rootDiskDirect is flags.root_disk_direct as the last heartbeat answer carried
// it: 0 not known yet (no answer, or a CP that predates the field), 1 off, 2 on.
var rootDiskDirect atomic.Int32

const (
	rootDiskDirectUnknown int32 = iota
	rootDiskDirectOff           // the root disk is opened buffered, as before
	rootDiskDirectOn            // the root disk is opened direct=on where its alignment allows
)

// rootDiskSectorBytes is the logical block size every root disk has shown its
// guest: Cloud Hypervisor's default for a buffered file.
const rootDiskSectorBytes = 512

// noteRootDiskDirect applies the heartbeat's field. nil: the CP did not send
// it, and the setting stays as it was.
func noteRootDiskDirect(v *bool) {
	if v == nil {
		return
	}
	n := rootDiskDirectOff
	if *v {
		n = rootDiskDirectOn
	}
	if old := rootDiskDirect.Swap(n); old != n {
		log.Printf("[host-agent] root disk direct I/O = %v (flags.root_disk_direct); applies at each sandbox's next boot, restore or resume", *v)
	}
}

// rootDiskDIOAlign is the O_DIRECT alignment in bytes the kernel requires for
// path (the larger of its memory and offset alignments, statx STATX_DIOALIGN),
// or 0 when the file cannot do direct I/O or does not say. A variable so tests
// can stand in for a filesystem.
var rootDiskDIOAlign = func(path string) uint32 {
	var st unix.Statx_t
	if err := unix.Statx(unix.AT_FDCWD, path, 0, unix.STATX_DIOALIGN, &st); err != nil {
		return 0
	}
	if st.Mask&unix.STATX_DIOALIGN == 0 || st.Dio_mem_align == 0 || st.Dio_offset_align == 0 {
		return 0
	}
	return max(st.Dio_mem_align, st.Dio_offset_align)
}

// rootDiskDirectRefusedLogged keeps the "alignment too large" line to one per
// agent process.
var rootDiskDirectRefusedLogged atomic.Bool

// rootDiskDirectFor reports whether the root disk file at path is opened
// direct=on: the flag is on and the file takes O_DIRECT at the 512-byte
// alignment its guest already uses.
func rootDiskDirectFor(path string) bool {
	if rootDiskDirect.Load() != rootDiskDirectOn {
		return false
	}
	a := rootDiskDIOAlign(path)
	if a == 0 || a > rootDiskSectorBytes {
		if rootDiskDirectRefusedLogged.CompareAndSwap(false, true) {
			log.Printf("[host-agent] root disk direct I/O: %s needs O_DIRECT alignment %d (0 = none), not <= %d: root disks stay buffered here", path, a, rootDiskSectorBytes)
		}
		return false
	}
	return true
}

// rootDiskSpec is a cold boot's CH --disk spec of the root disk file: the
// historical spec, plus direct=on when rootDiskDirectFor says so.
func rootDiskSpec(path string, queues int) string {
	s := fmt.Sprintf("path=%s,readonly=off,image_type=raw,num_queues=%d,queue_size=256", path, queues)
	if rootDiskDirectFor(path) {
		s += ",direct=on"
	}
	return s
}

// isRootDiskFile reports whether path is a sandbox's root disk file: a regular
// file named rootfs.ext4 (the jail's clone, or the image a template is
// captured from). A volume's device is a block node under the jail's vol/.
func isRootDiskFile(path string) bool {
	if filepath.Base(path) != "rootfs.ext4" {
		return false
	}
	fi, err := os.Stat(path)
	return err == nil && fi.Mode().IsRegular()
}

// applyRootDiskDirectToSnapConfig sets the root disk's direct field in a CH
// snapshot config (the first disk, when it is the root disk file) to what the
// flag says for it. Before the first heartbeat it changes nothing. It reports
// whether it changed the config.
func applyRootDiskDirectToSnapConfig(c map[string]any) bool {
	state := rootDiskDirect.Load()
	if state == rootDiskDirectUnknown {
		return false
	}
	disks, _ := c["disks"].([]any)
	if len(disks) == 0 {
		return false
	}
	d, _ := disks[0].(map[string]any)
	if d == nil || d["vhost_user"] == true {
		return false
	}
	path, _ := d["path"].(string)
	if !isRootDiskFile(path) {
		return false
	}
	want := state == rootDiskDirectOn && rootDiskDirectFor(path)
	if cur, _ := d["direct"].(bool); cur == want {
		return false
	}
	d["direct"] = want
	return true
}
