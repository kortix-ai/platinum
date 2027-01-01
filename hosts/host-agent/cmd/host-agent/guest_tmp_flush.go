package main

import (
	"log"
	"sync/atomic"
)

// /tmp without device flushes (flags.guest_tmp_no_flush, off by default).
//
// A guest's /tmp is an ext4 image on a loop device (pt-init's pt-tmp block:
// /var/lib/pt-tmp.ext4 on the root disk), recreated empty on every boot. An
// fsync there still went all the way down: ext4 flushed the loop device, the
// loop driver fsynced the image file on the root ext4 (a journal commit), and
// that ext4 flushed the virtio disk, which Cloud Hypervisor turns into an
// fsync of the sandbox's disk file on the host. Two device flushes on the
// host's shared disk per /tmp fsync, for data no boot can ever read again.
// A 4 KiB write + fdatasync on /tmp: 3.1 ms on a Prod us-east 1 vCPU guest
// (the root disk's own: 1.65 ms), 17.5 ms on Dev (2026-12-15).
//
// With the flag on, the guest baseline (guest_baseline.go: after every cold
// boot, restore and resume) remounts that /tmp with nobarrier. ext4 then skips
// the flush: an fsync still writes the file's dirty pages to the loop device
// and waits for them, and returns once they are in the image file's page
// cache, from where normal writeback takes them to the root disk. 0.08 ms on
// the same us-east guest, 0.22 ms on Dev. Nothing a boot can see changes: a
// guest crash or host loss reboots the guest, and every boot recreates /tmp
// empty; a memory snapshot (stop, fork, migrate) keeps /tmp's pages with the
// rest of the guest's RAM and its disk as of the same pause, so it never
// depended on the flush either.
//
// Only the pt-tmp mount: the visible /tmp is ext4 on /dev/loopN whose backing
// file is /var/lib/pt-tmp.ext4. A tmpfs /tmp, a volume or disk mounted on
// /tmp, and every other mount are never touched. With the flag off, a pt-tmp
// /tmp that has nobarrier (a guest restored from a template captured with the
// flag on) gets its flushes back. Until the first heartbeat answers, a guest
// is left as it is. A guest running when the flag changes keeps its /tmp
// until its next restore, resume or boot.

// guestTmpNoFlush is flags.guest_tmp_no_flush as the last heartbeat answer
// carried it: 0 not known yet (no answer, or a CP that predates the field),
// 1 off, 2 on.
var guestTmpNoFlush atomic.Int32

const (
	guestTmpFlagUnknown int32 = iota
	guestTmpFlagOff           // /tmp's fsync flushes the device, as before
	guestTmpFlagOn            // /tmp's fsync does not flush the device
)

// noteGuestTmpNoFlush applies the heartbeat's field. nil: the CP did not send
// it, and the setting stays as it was.
func noteGuestTmpNoFlush(v *bool) {
	if v == nil {
		return
	}
	n := guestTmpFlagOff
	if *v {
		n = guestTmpFlagOn
	}
	if old := guestTmpNoFlush.Swap(n); old != n {
		log.Printf("[host-agent] guest /tmp without device flushes = %v (flags.guest_tmp_no_flush); applies at each guest's next boot, restore or resume", *v)
	}
}

// ptTmpImage is pt-init's /tmp image (PT_TMP_IMG's default in the pt-tmp
// block of infra/scripts/template-from-docker.sh).
const ptTmpImage = "/var/lib/pt-tmp.ext4"

// guestTmpFlushScript is the guest baseline's /tmp step: "" until the flag is
// known, else a remount of the pt-tmp /tmp to the flag's barrier mode when it
// is not in it yet. One line per change, nothing in the steady state. Paths
// are under $R and the mount command is $PT_BASELINE_MOUNT (unset in a guest)
// so a test can run it on a fake root.
func guestTmpFlushScript() string {
	want, other, line := "", "", ""
	switch guestTmpNoFlush.Load() {
	case guestTmpFlagOn:
		want, other, line = "nobarrier", "barrier", "tmp flush off"
	case guestTmpFlagOff:
		want, other, line = "barrier", "nobarrier", "tmp flush on"
	default:
		return ""
	}
	// The last /tmp line is the visible mount; awk prints its loop device's
	// name, its barrier mode and its per-mount flags. ext4 lists nobarrier and
	// never barrier (the default), so its absence is barrier. The remount
	// names the mount's own flags (ro/rw, nosuid, nodev, noexec, the atime
	// mode, sync, dirsync, lazytime) so a mount(8) that does not carry them
	// over from /proc/mounts cannot clear them; a /tmp with nosymfollow (which
	// busybox would hand ext4 as an option it refuses) is left as it is. It
	// names the device as well
	// as /tmp so util-linux does not merge in an /etc/fstab line for /tmp
	// (a CIS-style "nosuid,nodev,noexec" one would add noexec to the live
	// mount; tmpfs options like size= would make ext4 refuse the remount).
	return `pt_tmp=$(awk '$2 == "/tmp" {d = $1; t = $3; o = $4} END {
  if (t != "ext4" || d !~ /^\/dev\/loop[0-9]+$/) exit
  n = split(o, a, ","); b = "barrier"; k = ""
  for (i = 1; i <= n; i++) {
    if (a[i] == "nobarrier") b = "nobarrier"
    else if (a[i] == "nosymfollow") exit
    else if (a[i] ~ /^(ro|rw|nosuid|nodev|noexec|relatime|noatime|nodiratime|strictatime|sync|dirsync|lazytime)$/) k = k a[i] ","
  }
  print substr(d, 6), b, k
}' "$R/proc/mounts" 2>/dev/null)
pt_tmp_dev=${pt_tmp%% *} pt_tmp_rest=${pt_tmp#* }
if [ -n "$pt_tmp" ] && [ "${pt_tmp_rest%% *}" = ` + other + ` ] && [ "$(cat "$R/sys/block/$pt_tmp_dev/loop/backing_file" 2>/dev/null)" = ` + ptTmpImage + ` ]; then
  ${PT_BASELINE_MOUNT:-mount} -o "remount,${pt_tmp_rest#* }` + want + `" "/dev/$pt_tmp_dev" /tmp && echo "` + line + `"
fi
`
}
