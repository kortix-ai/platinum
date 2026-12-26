package main

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync/atomic"
	"syscall"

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
// what it is still writing, and the host page cache keeps no second copy of
// them (XFS still sends a write smaller than its 4 KiB block to a reflinked
// file through the page cache). A flush is still an fsync of the file, as
// before: Cloud Hypervisor turns every guest flush into one, for either mode,
// and the fsync still forces the XFS log and the device's write cache. What a
// guest has flushed is on the device exactly as durably as before; what it has
// written and not flushed is on the device (or in its cache) instead of in the
// host's page cache, which only ever made it less durable (a host kernel crash
// lost it). A failed write is reported on the write itself instead of on a
// later flush.
//
// Measured on a Dev host with hot-plugged clones, the rootfs bench's exact
// commands, 2026-12-15: 256 MiB write + sync 232 -> 289 MB/s (n=5) with the
// data root's XFS on a direct-I/O loop over the host's SATA RAID1, and
// 479 -> 615 MB/s on a RAM-backed one; unchanged (168 -> 166) on Dev's own data
// root, a buffered loop whose every flush syncs its backing file. Small files
// (100 x 64 KiB write + sync) 49 -> 44 ops/s over the SATA drives, which make a
// direct write wait for the drive, and 128 -> 141 on RAM.
//
// What the guest sees does not change. Cloud Hypervisor gives a direct=on
// file the logical block size of its O_DIRECT alignment, so direct I/O is only
// used where that alignment is at most 512 bytes, the size every root disk
// already has (a 4Kn device would make a cold boot's guest see 4 KiB sectors,
// and a restore's guest, which keeps the snapshot's 512, would issue I/O the
// file then refuses). Elsewhere the disk stays buffered.
//
// It applies at each sandbox's next cold boot (startVM), restore from a
// memory snapshot (patchSnapshotConfig: a create from a stateful template, a
// warm fork) and resume (rewriteSnapConfigForRestore). A running sandbox keeps
// the mode it was started with. A snapshot never stores direct I/O: every
// capture (a stop, a template) writes its root disk back as buffered
// (bufferRootDiskInSnapshot), so the mode is decided at restore only, and a
// stopped sandbox or template outlives neither the flag nor this code. Only
// the root disk file (rootfs.ext4, a regular file): a root or attached volume
// (already direct=on, a block node), the scratch disk and the kernel module
// disk are never touched. Until the first heartbeat answers, a root disk keeps
// the mode its spec or snapshot config already has, unless the file cannot
// take direct I/O at 512 bytes.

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

// rootDiskDirectFits reports whether the root disk file at path takes O_DIRECT
// at the 512-byte alignment its guest already uses.
func rootDiskDirectFits(path string) bool {
	a := rootDiskDIOAlign(path)
	if a == 0 || a > rootDiskSectorBytes {
		if rootDiskDirectRefusedLogged.CompareAndSwap(false, true) {
			log.Printf("[host-agent] root disk direct I/O: %s needs O_DIRECT alignment %d (0 = none), not <= %d: root disks stay buffered here", path, a, rootDiskSectorBytes)
		}
		return false
	}
	return true
}

// rootDiskDirectFor reports whether the root disk file at path is opened
// direct=on: the flag is on and the file fits (rootDiskDirectFits).
func rootDiskDirectFor(path string) bool {
	return rootDiskDirect.Load() == rootDiskDirectOn && rootDiskDirectFits(path)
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

// snapRootDisk is the root disk entry of a CH snapshot config (its first disk)
// and its path, or nil when that disk is not a root disk file by name.
func snapRootDisk(c map[string]any) (map[string]any, string) {
	disks, _ := c["disks"].([]any)
	if len(disks) == 0 {
		return nil, ""
	}
	d, _ := disks[0].(map[string]any)
	if d == nil || d["vhost_user"] == true {
		return nil, ""
	}
	path, _ := d["path"].(string)
	if filepath.Base(path) != "rootfs.ext4" {
		return nil, ""
	}
	return d, path
}

// applyRootDiskDirectToSnapConfig sets the root disk's direct field in a CH
// snapshot config (the first disk, when it is the root disk file) to what the
// flag says for it. Before the first heartbeat it only takes direct I/O away
// from a file that cannot do it at 512 bytes. It reports whether it changed
// the config, and logs the change.
func applyRootDiskDirectToSnapConfig(c map[string]any) bool {
	d, path := snapRootDisk(c)
	if d == nil || !isRootDiskFile(path) {
		return false
	}
	cur, _ := d["direct"].(bool)
	var want bool
	switch rootDiskDirect.Load() {
	case rootDiskDirectOn:
		want = rootDiskDirectFits(path)
	case rootDiskDirectOff:
		want = false
	default:
		want = cur && rootDiskDirectFits(path)
	}
	if cur == want {
		return false
	}
	d["direct"] = want
	log.Printf("[host-agent] restore config: root disk %s direct I/O = %v (flags.root_disk_direct)", path, want)
	return true
}

// bufferRootDiskInSnapshot writes a just-captured snapshot's root disk back as
// buffered (direct false) in its config.json, so no stored snapshot, template
// or memory-clone source carries direct I/O: only the restore that reads it
// decides (applyRootDiskDirectToSnapConfig). A config already buffered is not
// rewritten. Atomic via tmp + rename.
func bufferRootDiskInSnapshot(cfgPath string) error {
	dir, base := filepath.Dir(cfgPath), filepath.Base(cfgPath)
	b, err := readFileInJailCapped(dir, base, 4<<20)
	if err != nil {
		return fmt.Errorf("read snapshot config: %w", err)
	}
	var c map[string]any
	if err := json.Unmarshal(b, &c); err != nil {
		return fmt.Errorf("parse snapshot config: %w", err)
	}
	d, _ := snapRootDisk(c)
	if d == nil || d["direct"] != true {
		return nil
	}
	d["direct"] = false
	out, err := json.Marshal(c)
	if err != nil {
		return fmt.Errorf("encode snapshot config: %w", err)
	}
	// The same mode and owner as the file Cloud Hypervisor wrote: a resume's
	// CH may run as another user than this agent (ch_pervm_uid.go).
	// Open without following symlinks and stage via O_CREAT|O_EXCL + fchown/fchmod
	// on the descriptor so a symlink planted inside stop-snap/ cannot redirect
	// host-root writes or chowns outside the snapshot directory.
	srcF, err := openRegularInJail(dir, base, uint64(os.O_RDONLY), 0)
	if err != nil {
		return fmt.Errorf("stat snapshot config: %w", err)
	}
	fi, err := srcF.Stat()
	srcF.Close()
	if err != nil {
		return fmt.Errorf("stat snapshot config: %w", err)
	}
	tmpName := base + ".rootdisk.new"
	tmp := filepath.Join(dir, tmpName)
	_ = os.Remove(tmp)
	tmpF, err := openRegularInJail(dir, tmpName, uint64(os.O_WRONLY|os.O_CREATE|os.O_EXCL), uint32(fi.Mode().Perm()))
	if err != nil {
		return fmt.Errorf("write snapshot config: %w", err)
	}
	if _, err := tmpF.Write(out); err != nil {
		tmpF.Close()
		_ = os.Remove(tmp)
		return fmt.Errorf("write snapshot config: %w", err)
	}
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		_ = tmpF.Chown(int(st.Uid), int(st.Gid))
	}
	if err := tmpF.Chmod(fi.Mode().Perm()); err != nil {
		tmpF.Close()
		_ = os.Remove(tmp)
		return fmt.Errorf("chmod snapshot config: %w", err)
	}
	if err := tmpF.Close(); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("write snapshot config: %w", err)
	}
	if err := os.Rename(tmp, cfgPath); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("install snapshot config: %w", err)
	}
	return nil
}
