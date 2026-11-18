package main

import (
	"fmt"
	"os"
)

// clearStaleOverlay removes the overlay a stopped sandbox left in its jail, so
// a fresh clone of the template lands in a NEW file instead of on top of it.
//
// A create for an id whose jail already exists (a cell's POST /recreate, the
// reconciler's host-loss recreate back onto the same host, a boot retry) finds
// the previous rootfs at <jail>/rootfs.ext4. With PT_CH_PRIVDROP/PT_CH_UID the
// launch hands that file to the per-VM CH user (platinum-vmm, mode 0644), and
// `cp --reflink` onto an existing file keeps its owner. The grow step then runs
// resize2fs in the guestfs jail, which is root with NO capabilities (no
// CAP_DAC_OVERRIDE, guestfs_jail.go), and it cannot open someone else's
// read-only file for writing:
//
//	grow rootfs resize2fs 10G: open: Permission denied while opening .../rootfs.ext4
//
// That failed platinum-demo's recreate on prod (2026-11-15 11:34Z, host .121),
// and on Dev never, because Dev hosts run without the per-VM uid. The clone
// path only ever REPLACES this file (an in-place cold boot, whose overlay is
// the user's data, never reaches it: rootfsPath == overlayPath skips the clone),
// so removing it first changes nothing but the new file's owner.
//
// Anything but a regular file is refused rather than removed: a jail is ours to
// write, and a symlink or directory at this path is not something this created.
func clearStaleOverlay(overlayPath string) error {
	fi, err := os.Lstat(overlayPath)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("stat stale overlay %s: %w", overlayPath, err)
	}
	if !fi.Mode().IsRegular() {
		return fmt.Errorf("stale overlay %s is not a regular file (%s): refusing to remove it", overlayPath, fi.Mode().Type())
	}
	if err := os.Remove(overlayPath); err != nil {
		return fmt.Errorf("remove stale overlay %s: %w", overlayPath, err)
	}
	return nil
}
