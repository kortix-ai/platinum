package main

// A template clone's guest RAM mapped from the template's image instead of copied into it
// (host env PT_CH_RESTORE_MMAP, off by default; CH patch 0017, infra/ch/patches).
//
// Every restoreClone today copies the template's memory-ranges into the clone's own memory: CH
// serves the guest's faults through userfaultfd and a background prefault copies every data page
// (0004/0007/0014), ~275 MiB for the base node22 image. In a burst that copy is most of the
// hosts' CPU (prod OVH 2026-12-24 09:02Z, 50 restores at once: restoreClone TOTAL 242 ms for the
// first ten, 784 ms for the last ten, every phase growing with the queue; the prefault ~44% of
// the storm's CPU on an earlier measurement).
//
// With PT_CH_RESTORE_MMAP=1 the agent leaves "restore-mmap" beside the clone's memory-ranges and
// CH maps each guest RAM region from the image MAP_PRIVATE (copy-on-write): the guest reads the
// host's page cache of the image, shared by every clone of it, and a page is copied only when the
// guest writes it. CH logs its "prefault done" line at once (nothing is left to fault in), so the
// snapshot, kill and CPU-headroom gates read the restore as complete, which it is: a snapshot of
// such a VM reads each page from the guest's copy or the image (CH 0017's sparse writer).
// PT_CH_RESTORE_MMAP=populate also maps the image's data pages in at restore (MADV_POPULATE_READ,
// no copy), so the guest's first reads of them take no host page fault.
//
// CH falls back to the copy by itself when the VM has anything that needs shared guest memory
// (vhost-user, virtio-fs, VFIO, vDPA, virtio-mem, hugepages) or the table does not map whole
// regions, and says so in ch.log. The image is never written in place while clones map it: a
// re-bake removes the template and writes a new one, zero-hole passes only turn zero pages into
// holes (the file reads back the same), and a clone's stop writes its own stop-snap.
//
// Never for a restore that records the template's wake-up list or its misses (template_hot.go):
// those need the faults this mode does not take.

import (
	"log"
	"os"
	"strings"

	"golang.org/x/sys/unix"
)

// restoreMmapFile is CH 0017's marker beside the clone's memory-ranges.
const restoreMmapFile = "restore-mmap"

var chHasRestoreMmap = func() bool { return chBinaryHas(chBinary, restoreMmapFile+": populated") }

// restoreMmapWanted is the marker's content for this host's PT_CH_RESTORE_MMAP ("" for 1,
// "populate" for populate), and whether the mode is on at all.
func restoreMmapWanted() (string, bool) {
	switch strings.TrimSpace(os.Getenv("PT_CH_RESTORE_MMAP")) {
	case "1", "on", "true":
		return "", true
	case "populate":
		return "populate\n", true
	}
	return "", false
}

// restoreMmapPrepare leaves the marker in jailDir/snapName when the host asks for it and CH can,
// and removes an earlier session's otherwise. Never fails the restore; logs its decision.
func restoreMmapPrepare(sandboxID, jailDir, snapName string, recording bool) {
	content, on := restoreMmapWanted()
	snap, err := openJailDir(jailDir, snapName)
	if err != nil {
		if on {
			log.Printf("[perf] %s restore-mmap off(snap dir: %v)", sandboxID, err)
		}
		return
	}
	defer unix.Close(snap)
	_ = unix.Unlinkat(snap, restoreMmapFile, 0) // an earlier session's
	if !on {
		return
	}
	why := "on"
	if content != "" {
		why = "on(populate)"
	}
	switch {
	case !chHasRestoreMmap():
		why = "off(ch cannot)"
	case recording:
		why = "off(recording the wake-up list)"
	default:
		if err := writeAtNew(snap, restoreMmapFile, []byte(content)); err != nil {
			why = "off(marker not writable)"
		}
	}
	log.Printf("[perf] %s restore-mmap %s", sandboxID, why)
}
