package main

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
)

// A ROOTFS THE INTEGRITY GATE CALLED DAMAGED, AND WHAT HAPPENS TO IT NEXT.
//
// PROD 2026-09-17, two boxes, same shape. A frozen capture tripped the backup
// integrity gate (template_patch.go: e2fsck corrected STRUCTURAL damage on a
// quiesced clone, so the damage is on the disk itself), the refusal paged once
// per shape per 6 h as designed — and then nothing else happened. The gate
// runs on a throwaway clone, so it repairs nothing; the guest keeps running on
// the damaged filesystem; every hourly backup is refused identically; and the
// box's last off-host copy ages until backup_stale pages, 12 h later, with the
// customer's work unprotected the whole time. A stop→start did not help
// either: the stop took a memory image, and the resume brought the same disk
// back under the same kernel. The only fix is e2fsck with the VM down, which
// this file makes the platform's own next move instead of an operator's.
//
//  1. The FROZEN refusal drops a marker in the jail dir with the findings.
//  2. The next stop sees the marker and goes disk-only (no memory image: a
//     memory image would only carry the damaged disk to the next resume).
//  3. The next start is a cold boot of the kept rootfs; before CH is spawned
//     it runs e2fsck -fy on that file, logs what was corrected, clears the
//     marker on success and keeps it (and pages) when e2fsck could not.
//
// Nothing here forces the stop or the start: the box is a running customer
// VM. The marker makes the NEXT cycle — customer-driven, idle-driven, or an
// operator's — the one that repairs the disk, and the backup gate verifies
// the result at the next backup.

const rootfsRepairMarker = "rootfs-repair-needed"

// rootfsRepairFindingsMax bounds what the marker stores: enough of e2fsck's
// verdict to read in a journal line, never a whole transcript.
const rootfsRepairFindingsMax = 4096

func rootfsRepairMarkerPath(jailDir string) string {
	return filepath.Join(jailDir, rootfsRepairMarker)
}

// noteRootfsDamage records a frozen-capture integrity refusal against the
// sandbox's disk. Best-effort: a marker that could not be written changes
// nothing about today's behaviour, and the refusal itself is already logged
// and paged.
func noteRootfsDamage(jailDir, findings string) {
	if jailDir == "" {
		return
	}
	if len(findings) > rootfsRepairFindingsMax {
		findings = findings[:rootfsRepairFindingsMax]
	}
	if err := os.WriteFile(rootfsRepairMarkerPath(jailDir), []byte(findings), 0o644); err != nil {
		log.Printf("[rootfs-repair] %s: could not record the damage for the next cold boot: %v", filepath.Base(jailDir), err)
		return
	}
	log.Printf("[rootfs-repair] %s: damage recorded; the next stop is disk-only and the next start runs e2fsck on the kept rootfs", filepath.Base(jailDir))
}

// rootfsRepairPending reports whether a repair is owed, with the recorded
// findings (bounded for a log line).
func rootfsRepairPending(jailDir string) (string, bool) {
	b, err := os.ReadFile(rootfsRepairMarkerPath(jailDir))
	if err != nil {
		return "", false
	}
	s := strings.TrimSpace(string(b))
	if len(s) > 240 {
		s = s[:240] + "…"
	}
	return s, true
}

// coldBootRepairVerdict decides what the marker's fate is after one e2fsck
// run, and what to say about it. Pure, so the three outcomes can be pinned
// without a damaged filesystem to hand.
func coldBootRepairVerdict(outcome fsckOutcome, err error) (keepMarker bool, line string) {
	if err != nil {
		return true, fmt.Sprintf("e2fsck could not repair the kept rootfs (%v); booting it anyway, the marker stays and the next backup will say whether it is usable", err)
	}
	if !outcome.Repaired {
		return false, "e2fsck found the kept rootfs clean; the damage the backup gate saw was already gone (a journal replay at cold boot can do that)"
	}
	if len(outcome.Structural) > 0 {
		return false, "e2fsck REPAIRED the kept rootfs: " + strings.Join(outcome.Structural, " ~ ")
	}
	return false, "e2fsck corrected bookkeeping on the kept rootfs (no structural findings): " + outcome.Output
}

// repairRootfsBeforeColdBoot is step 3: with the VM down and before CH is
// spawned, e2fsck the file that is about to be booted. Foreground priority on
// purpose — this is a start the customer is waiting on, and a 50 GB ext4
// checks in tens of seconds on the fleet's NVMe.
func repairRootfsBeforeColdBoot(sandboxID, jailDir, ext4Path string) {
	findings, pending := rootfsRepairPending(jailDir)
	if !pending {
		return
	}
	// The repair changes the disk under the memory image of the last stop, and
	// this start may still be refused after it: the image is used up first.
	if err := retireStopSnapMemory(jailDir); err != nil {
		log.Printf("[rootfs-repair] %s: could not mark the last stop's memory image as used (%v); the rootfs is left as it is", sandboxID, err)
		return
	}
	log.Printf("[rootfs-repair] %s: cold boot of a rootfs the integrity gate called damaged (%s); running e2fsck -fy on %s first", sandboxID, findings, ext4Path)
	outcome, err := fsckExt4Command(ext4Path, "e2fsck", "-fy", "-E", "no_optimize_extents", ext4Path)
	keep, line := coldBootRepairVerdict(outcome, err)
	log.Printf("[rootfs-repair] %s: %s", sandboxID, line)
	if keep {
		captureErr(fmt.Errorf("rootfs repair at cold boot failed for %s: %w", sandboxID, err), "rootfs-repair",
			map[string]string{"sandboxId": sandboxID, "findings": findings})
		return
	}
	if rerr := os.Remove(rootfsRepairMarkerPath(jailDir)); rerr != nil && !os.IsNotExist(rerr) {
		log.Printf("[rootfs-repair] %s: marker not cleared (%v); the next cold boot will check again", sandboxID, rerr)
	}
}
