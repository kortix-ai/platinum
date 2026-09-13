package main

import (
	"errors"
	"fmt"
	"log"
	"os"
	"strconv"
	"strings"
	"time"
)

// Repairing a guest that came back bound to a device that is gone.
//
// The stop-side unplug (juicefsUnplugForPause) stops this being produced. It
// does nothing for an image that already carries one: every memory snapshot
// taken before that change holds a fully initialised virtio_fs instance in
// guest RAM, and so does every sidecar already in object storage that a
// cross-host start might fetch. Those images exist, they restore exactly once
// each, and the only place that can see "the device I am bound to is not there"
// is the guest.
//
// WHAT THE HARDWARE ACTUALLY SHOWED, because it is the whole basis for the
// repair being possible at all. Inside a deliberately wedged guest:
//
//	BEFORE restore:  virtio4 devid=0x001a status=0x0000000f pci=0000:00:05.0 tag=ptsv-6ae2bda2…
//	AFTER  restore:  virtio4 devid=0x001a status=0x0000000f pci=0000:00:05.0 tag=ptsv-6ae2bda2…
//	config bytes 0-3 at 0000:00:05.0 = f4 1a 5a 10  -> vendor 0x1af4 device 0x105a
//	PCI functions present: 6, unchanged
//
// A REAL, LIVE virtio-fs device answers at the slot the guest's dead instance
// is bound to -- Cloud Hypervisor does not reserve a ghost's slot, so the
// replacement lands on it. The guest never re-probed because from its side
// nothing changed: same slot, same vendor/device, driver status still
// DRIVER_OK, while the BAR underneath moved. That is the good case. Unbinding
// and rebinding that one PCI function makes the driver re-initialise against
// the registers actually at that BAR, and the tag resolves to a live instance
// again.
//
// THE HAZARD, stated before the code that lives with it. Unbinding a virtio-fs
// instance runs virtio_fs_remove -> virtio_fs_drain_all_queues, which waits for
// in_flight == 0 while holding the driver's global mutex. If a request is
// outstanding it never returns, and from then on EVERY virtio-fs mount in that
// guest blocks, including healthy unrelated tags. The guest cannot read
// in_flight. It can only prove that nothing could have queued a request: no
// mount anywhere references the tag. So the script refuses to unbind whenever
// a mount does reference it, and refuses whenever it cannot establish that --
// an unreadable /proc, no sysfs, no timeout(1). Refusing costs a failed
// attachment that is visible. Guessing costs a guest that can never mount
// anything again.
//
// The precondition is not a hope: the pre-snapshot quiesce is a STRICT
// `sync; umount`, which cannot return 0 without virtio_fs_conn_destroy having
// drained the queues, and nothing in the guest mounts a ptsv-* tag on its own --
// the host's publish script is the only mounter. So on the path this runs (after
// the restore, before the publish) the instance is unreferenced by construction,
// and the mountinfo scan is the check on that reasoning rather than a wish.

// Guest rebind verdicts. Each is a determinate answer: none is retried, and
// none of them may lead to a mount.
const (
	guestRebindExitInventoryUnavailable = 94 // sysfs/procfs/timeout(1) missing: nothing can be established
	guestRebindExitGhostBusy            = 95 // a mount still references the dead instance -- unbinding would wedge the guest
	guestRebindExitNotRepairable        = 96 // no live virtio-fs device answers at the dead instance's PCI slot
	guestRebindExitStillDead            = 97 // the rebind ran and the tag still has no live instance
)

// juicefsGhostRepairEnabled gates the guest-side repair.
//
// Default on: the unbind/rebind is against the one case the hardware diagnostic
// confirmed, it is fenced on "nothing references this instance", and it fails
// closed. The switch exists so an operator who sees it behave otherwise on a
// kernel this was not measured against can turn it off in
// /etc/platinum/juicefs.env without waiting for a binary, at the cost of every
// legacy image becoming a visible failed attachment instead of a repair.
func juicefsGhostRepairEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("PT_JUICEFS_GHOST_REPAIR"))) {
	case "off", "0", "false", "no", "refuse":
		return false
	}
	return true
}

// guestVirtiofsRebindScript inventories the guest's own virtio-fs instances and
// repairs the one whose device died under it.
//
// It is a function of its argument alone so the ordering it depends on -- the
// mountinfo fence BEFORE any write to a driver's bind/unbind file -- is
// assertable without a guest. It never stats, lists or enters the mount path:
// any path lookup against a degraded FUSE session blocks for ever, which is the
// hazard this whole file exists to avoid.
func guestVirtiofsRebindScript(tag string) string {
	quoted := shellQuote(tag)
	return strings.Join([]string{
		"tag=" + quoted + "; ",
		// timeout(1) bounds the two driver writes. Without it nothing below can
		// be attempted safely, so say so rather than run unbounded.
		"command -v timeout >/dev/null 2>&1 || exit " + strconv.Itoa(guestRebindExitInventoryUnavailable) + "; ",
		"[ -d /sys/fs/virtiofs ] || exit " + strconv.Itoa(guestRebindExitInventoryUnavailable) + "; ",
		"[ -d /sys/bus/pci/drivers/virtio-pci ] || exit " + strconv.Itoa(guestRebindExitInventoryUnavailable) + "; ",
		// THE FENCE. Every mount namespace this guest can see, not just our own:
		// a mount in another namespace is just as capable of having queued a
		// FUSE request. A process that exits mid-scan takes its mountinfo with
		// it and is unreachable, so a vanished file is not evidence of anything
		// and is skipped; a file that exists and cannot be read is.
		"scanned=0; busy=0; ",
		"for mi in /proc/[0-9]*/mountinfo; do ",
		"  [ -e \"$mi\" ] || continue; ",
		"  out=$(awk -v tag=\"$tag\" '{ sep=0; for (i=1; i<=NF; i++) if ($i == \"-\") { sep=i; break } ",
		"    if (sep > 0 && sep + 2 <= NF && $(sep+1) == \"virtiofs\" && $(sep+2) == tag) { print \"busy\"; exit } } ",
		"    END { print \"clear\" }' \"$mi\" 2>/dev/null); ",
		"  if [ -z \"$out\" ]; then if [ -e \"$mi\" ]; then exit " + strconv.Itoa(guestRebindExitInventoryUnavailable) + "; fi; continue; fi; ",
		"  scanned=$((scanned + 1)); ",
		"  case \"$out\" in busy*) busy=1; break;; esac; ",
		"done; ",
		"[ \"$scanned\" -gt 0 ] || exit " + strconv.Itoa(guestRebindExitInventoryUnavailable) + "; ",
		"[ \"$busy\" -eq 0 ] || exit " + strconv.Itoa(guestRebindExitGhostBusy) + "; ",
		// Inventory. `status` is a LIVE read of the device_status register, not
		// a cached attribute: a driver-bound healthy device reads 0x0000000f, a
		// ghost's slot reads back whatever is there now, which is not that.
		"inventory() { live=0; dead=''; ",
		"  for d in /sys/fs/virtiofs/*; do ",
		"    [ -r \"$d/tag\" ] || continue; ",
		"    t=$(cat \"$d/tag\" 2>/dev/null) || continue; ",
		"    [ \"$t\" = \"$tag\" ] || continue; ",
		"    dev=$(readlink -f \"$d/device\" 2>/dev/null) || continue; ",
		"    [ -n \"$dev\" ] && [ -r \"$dev/status\" ] || continue; ",
		"    st=$(cat \"$dev/status\" 2>/dev/null) || continue; ",
		"    case \"$st\" in 0x0000000f|0xf|15) live=$((live + 1)); continue;; esac; ",
		"    bdf=$(basename \"$(readlink -f \"$dev/..\" 2>/dev/null)\" 2>/dev/null); ",
		"    case \"$bdf\" in ????:??:??.?) dead=\"$dead $bdf\";; esac; ",
		"  done; }; ",
		"inventory; ",
		"if [ \"$live\" -gt 0 ] && [ -z \"$dead\" ]; then echo live; exit 0; fi; ",
		"[ -n \"$dead\" ] || exit " + strconv.Itoa(guestRebindExitStillDead) + "; ",
		"repaired=0; ",
		"for bdf in $dead; do ",
		// The live config-space read. The `vendor`/`device` attributes are
		// cached at probe time and would still describe the corpse; bytes 0-3 of
		// `config` are read from the device that is there NOW. 1af4:105a is
		// virtio-fs, little-endian: f4 1a 5a 10. Anything else (a hole reads
		// ffff:ffff) means there is nothing to re-probe and the slot must not be
		// touched -- its BAR is unmapped and vp_reset would spin on it.
		"  cfg=$(timeout 5 od -An -tx1 -N4 \"/sys/bus/pci/devices/$bdf/config\" 2>/dev/null | tr -d ' \\n'); ",
		"  [ \"$cfg\" = \"f41a5a10\" ] || continue; ",
		"  timeout 20 sh -c 'echo \"$1\" > /sys/bus/pci/drivers/virtio-pci/unbind' _ \"$bdf\" 2>/dev/null || continue; ",
		"  timeout 20 sh -c 'echo \"$1\" > /sys/bus/pci/drivers/virtio-pci/bind' _ \"$bdf\" 2>/dev/null || continue; ",
		"  repaired=$((repaired + 1)); ",
		"done; ",
		"[ \"$repaired\" -gt 0 ] || exit " + strconv.Itoa(guestRebindExitNotRepairable) + "; ",
		"inventory; ",
		"[ \"$live\" -gt 0 ] || exit " + strconv.Itoa(guestRebindExitStillDead) + "; ",
		"echo rebound",
	}, "")
}

func juicefsGhostRepairVerdictError(tag string, exit int) error {
	switch exit {
	case guestRebindExitInventoryUnavailable:
		return fmt.Errorf("%w: the guest cannot inventory its virtio-fs devices (no sysfs, unreadable /proc, or no timeout(1)), so it cannot be proven safe to rebind %s", errJuiceFSTransportPoisoned, tag)
	case guestRebindExitGhostBusy:
		return fmt.Errorf("%w: a mount in this guest still references %s, and unbinding an instance with requests outstanding blocks every later virtio-fs mount in the guest; cold-boot it instead", errJuiceFSTransportPoisoned, tag)
	case guestRebindExitNotRepairable:
		return fmt.Errorf("%w: no live virtio-fs device answers at the PCI slot the guest's dead %s instance is bound to", errJuiceFSTransportPoisoned, tag)
	case guestRebindExitStillDead:
		return fmt.Errorf("%w: the guest re-probed the PCI function and %s still resolves to no live instance", errJuiceFSTransportPoisoned, tag)
	}
	return fmt.Errorf("%w: the guest rebind for %s exited %d", errJuiceFSTransportPoisoned, tag, exit)
}

func juicefsRepairGuestVirtiofsBinding(sandboxID, tag string) (string, error) {
	return juicefsRepairGuestVirtiofsBindingWith(guestExec, sandboxID, tag)
}

// juicefsRepairGuestVirtiofsBindingWith returns the verdict word the guest
// printed ("live" or "rebound") or an error wrapping errJuiceFSTransportPoisoned.
//
// The exec's own failure, and the in-VM agent's "wait failed, status genuinely
// unknown" sentinel, are both treated as REFUSALS. This step's whole purpose is
// to establish a fact before a mount is attempted; an answer that does not
// establish it is not an answer to retry, it is a reason to stop.
func juicefsRepairGuestVirtiofsBindingWith(execFn func(string, []string, time.Duration) (any, error), sandboxID, tag string) (string, error) {
	r, err := execFn(sandboxID, []string{"sh", "-c", guestVirtiofsRebindScript(tag)}, 60*time.Second)
	if err != nil {
		return "", fmt.Errorf("%w: the guest gave no rebind verdict for %s: %v", errJuiceFSTransportPoisoned, tag, err)
	}
	rm, _ := r.(map[string]any)
	exit := exitCodeOf(rm)
	if exit != 0 {
		return "", juicefsGhostRepairVerdictError(tag, exit)
	}
	verdict := strings.TrimSpace(asString(rm["stdout"]))
	if verdict != "live" && verdict != "rebound" {
		return "", fmt.Errorf("%w: the guest rebind for %s reported %q", errJuiceFSTransportPoisoned, tag, verdict)
	}
	return verdict, nil
}

// juicefsPublishDeviceIdentity chooses the Cloud Hypervisor identifier the next
// add-fs may use, and says whether publishing it commits the caller to a guest
// repair.
//
// Ordinary case: the family is clear, the identifier is the attachment's tag,
// no repair. Ghost case: the identifier is a repair id, and the caller MUST run
// juicefsRepairGuestVirtiofsBinding after add-fs and before any mount -- because
// the device it is about to plug lands on the slot the guest's dead instance
// still occupies, and without the rebind the guest will not look at it.
func juicefsPublishDeviceIdentity(api, attachmentID string) (deviceID string, repairing bool, err error) {
	id, idErr := juicefsCHAddFSDeviceID(api, attachmentID)
	if idErr == nil {
		return id, false, nil
	}
	if !errors.Is(idErr, errJuiceFSTransportPoisoned) {
		return "", false, idErr
	}
	if !juicefsGhostRepairEnabled() {
		return "", false, idErr
	}
	taken, takenErr := juicefsCHTakenDeviceIdentifiers(api)
	if takenErr != nil {
		return "", false, idErr
	}
	repairID := juicefsCHGhostRepairDeviceID(taken, sharedVolumeTag(attachmentID))
	if repairID == "" {
		return "", false, idErr
	}
	log.Printf("[host-agent] JuiceFS attachment %s: the restored guest holds a dead virtio-fs binding; publishing at %s and requiring the guest to re-probe it before any mount", attachmentID, repairID)
	return repairID, true, nil
}
