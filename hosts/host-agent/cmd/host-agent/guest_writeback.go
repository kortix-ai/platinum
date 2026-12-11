package main

// Bounded dirty memory in the guest (M0, docs/internal/vol-rpo.md "the guest's
// page cache").
//
// A guest kept the kernel's writeback defaults: vm.dirty_ratio=20 and
// dirty_background_ratio=10 of its memory, with dirty data allowed to sit 30 s
// before writeback starts. On a 64 GB guest that is up to 12.6 GB of dirty
// page cache in front of a disk rate-limited to 200 MB/s (PT_VM_DISK_MBPS):
// a minute of write-back. Prod 2026-11-04 19:06-19:09, main2: a write burst
// piled up gigabytes, the guest's syncfs and freeze could not finish inside
// their deadlines, writers hit the hard limit, jbd2 commits stalled behind
// them, and everything touching the filesystem blocked, the in-guest agent's
// exec path included, until the box was restarted by hand. Those gigabytes
// were also invisible to the host: dirty pages the guest never wrote are RPO
// no unsaved_age_s could show, and a restart loses them.
//
// The limits are absolute and sized to the device: the background writeback
// starts at a quarter of a second of the disk's rate and writers are throttled
// (each one, in proportion: balance_dirty_pages) at two seconds of it, so a
// sync or a freeze always has at most about two seconds of the disk to write
// back. Dirty data is written back after 5 s instead of 30, so what the guest
// wrote reaches the host's device, and its RPO, within seconds.
//
// They are also held to the guest's RAM: the hard limit to 15 % of MemTotal,
// the background one to 5 % (guestDirtyHardRAMPct, guestDirtyBgRAMPct), read
// in the guest by the script (a live resize changes it). Sized to the disk
// alone, a 512 MB guest's hard limit was 1 GiB, more than its RAM, so no
// writer was ever throttled: a 170 MB upload's join left ~90 MB dirty or under
// writeback when the guest ran out of memory and the kernel killed the agent
// mid-exec (Dev 2026-12-11). Kept from boot by the baseline exec, which runs
// right after it: the command line (cmdline) stays sized to the disk.

import (
	"fmt"
)

const (
	// guestDirtyAssumeBps is the disk rate assumed when PT_VM_DISK_MBPS is
	// off (unlimited): about what a vold device takes from one guest.
	guestDirtyAssumeBps = 500_000_000
	guestDirtyBgMin     = 32 << 20
	guestDirtyBgMax     = 128 << 20
	guestDirtyHardMin   = 128 << 20
	guestDirtyHardMax   = 1 << 30
	// Dirty data older than this is written back (centiseconds): 5 s, not 30.
	guestDirtyExpireCs = 500
	// How often the flusher wakes (centiseconds): 1 s, not 5.
	guestDirtyWritebackCs = 100
	// The most of the guest's RAM (MemTotal) each limit may be, in percent.
	guestDirtyHardRAMPct = 15
	guestDirtyBgRAMPct   = 5
)

// guestDirtyRAMCap is the script's prologue: mt, the guest's MemTotal in
// bytes (0 unknown), and ramcap, which lowers want (and base, when set) to a
// dirty key's share of it. Read in the shell like guestZram's, never in awk.
var guestDirtyRAMCap = fmt.Sprintf(`mt=0
[ -r "$R/proc/meminfo" ] && while read -r k v _; do [ "$k" = MemTotal: ] && { mt=$((v * 1024)); break; }; done < "$R/proc/meminfo"
ramcap() {
  cap=
  [ "$mt" -gt 0 ] || return 0
  case $k in
  dirty_bytes) cap=$((mt * %d / 100)) ;;
  dirty_background_bytes) cap=$((mt * %d / 100)) ;;
  *) return 0 ;;
  esac
  [ "$want" -gt "$cap" ] && want=$cap
  [ -n "${base:-}" ] && [ "$base" -gt "$cap" ] && base=$cap
  return 0
}
`, guestDirtyHardRAMPct, guestDirtyBgRAMPct)

// guestWriteback is the guest's writeback limits for a disk of lim's rate.
type guestWriteback struct {
	BgBytes, HardBytes int64
	ExpireCs, WakeupCs int64
}

func guestWritebackFor(lim vmRateLimits) guestWriteback {
	bps := int64(lim.diskBytesPerSec())
	if bps <= 0 {
		bps = guestDirtyAssumeBps
	}
	// The package has an int min of its own; spelled out.
	clamp := func(v, lo, hi int64) int64 {
		if v < lo {
			return lo
		}
		if v > hi {
			return hi
		}
		return v
	}
	return guestWriteback{
		BgBytes:   clamp(bps/4, guestDirtyBgMin, guestDirtyBgMax),
		HardBytes: clamp(bps*2, guestDirtyHardMin, guestDirtyHardMax),
		ExpireCs:  guestDirtyExpireCs,
		WakeupCs:  guestDirtyWritebackCs,
	}
}

// scriptFrom is script for a sandbox whose disk rate may differ from the
// host's: its limits are w, the host flags' are host. When they are the same
// it is script exactly. Otherwise a key still at the host's value (what a
// boot or capture on this host set) is also raised to w's: an org given a
// faster disk than the host's is not held to the host's dirty limits after a
// restore. Lowering is as in script, and both values are held to the RAM.
func (w guestWriteback) scriptFrom(host guestWriteback) string {
	if w == host {
		return w.script()
	}
	return guestDirtyRAMCap + fmt.Sprintf(`for kv in dirty_bytes=%d=%d dirty_background_bytes=%d=%d dirty_expire_centisecs=%d=%d dirty_writeback_centisecs=%d=%d; do
  k=${kv%%%%=*} rest=${kv#*=} want=${rest%%%%=*} base=${rest#*=}
  ramcap
  have=$(cat "$R/proc/sys/vm/$k" 2>/dev/null) || continue
  [ -n "$have" ] || continue
  if [ "$have" = 0 ] || [ "$have" -gt "$want" ] 2>/dev/null || { [ "$have" = "$base" ] && [ "$want" -gt "$have" ] 2>/dev/null; }; then
    echo "$want" > "$R/proc/sys/vm/$k" 2>/dev/null && echo "writeback $k $have -> $want"
  fi
done
`, w.HardBytes, host.HardBytes, w.BgBytes, host.BgBytes, w.ExpireCs, host.ExpireCs, w.WakeupCs, host.WakeupCs)
}

// cmdline is the kernel command line form, applied by the kernel at every
// cold boot (the image's own sysctl.d, applied later, still wins). The hard
// limit first: writing a *_bytes key zeroes its *_ratio twin.
func (w guestWriteback) cmdline() string {
	return fmt.Sprintf(" sysctl.vm.dirty_bytes=%d sysctl.vm.dirty_background_bytes=%d sysctl.vm.dirty_expire_centisecs=%d sysctl.vm.dirty_writeback_centisecs=%d",
		w.HardBytes, w.BgBytes, w.ExpireCs, w.WakeupCs)
}

// script brings a running guest to the limits in place: a guest restored or
// resumed from memory never boots again, and one booted before this kept the
// defaults. Each key is only ever lowered (an image that sets a tighter one
// keeps it), a ratio-based limit (its *_bytes key 0) counts as unbounded, and
// it prints one line per change, nothing in the steady state. The two dirty
// limits are held to their share of the guest's RAM (guestDirtyRAMCap), as it
// is when the script runs: a guest whose RAM grows later (a live resize, or a
// boot whose hotplugged memory is not online yet) keeps the lower value until
// its next boot, which only throttles its writers sooner. Paths are under
// $R so a test can run it on a fake root.
func (w guestWriteback) script() string {
	return guestDirtyRAMCap + fmt.Sprintf(`for kv in dirty_bytes=%d dirty_background_bytes=%d dirty_expire_centisecs=%d dirty_writeback_centisecs=%d; do
  k=${kv%%=*} want=${kv#*=} base=
  ramcap
  # cat, not read: dash reads a byte at a time, and a /proc/sys file answers
  # any read past offset 0 with end of file (3000 read as "3").
  have=$(cat "$R/proc/sys/vm/$k" 2>/dev/null) || continue
  [ -n "$have" ] || continue
  if [ "$have" = 0 ] || [ "$have" -gt "$want" ] 2>/dev/null; then
    echo "$want" > "$R/proc/sys/vm/$k" 2>/dev/null && echo "writeback $k $have -> $want"
  fi
done
`, w.HardBytes, w.BgBytes, w.ExpireCs, w.WakeupCs)
}
