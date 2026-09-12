package main

// What the restore gate FINDS has to leave the host.
//
// #667 wired e2fsck into sandbox.restore_from_backup, which stopped the
// 2026-08-15 image from booting. It left two things unfinished, and both are
// the same shape as the bug it fixed — a mechanism whose success and whose
// failure look identical from outside.
//
// 1. THE PASS WAS SILENT. fsckExt4 returned nil and logged nothing, so a host
//    that ran the gate 99 times and a host where the gate could not run at all
//    produced byte-identical journals. That is exactly how the original defect
//    survived 14 days: `if diskGb > 0` meant restore never reached e2fsck, and
//    99 unvalidated boots looked like 99 validated ones. Re-shipping the gate
//    without a positive signal re-ships the thing that hid it.
//
// 2. THE REPAIR WAS DISCARDED. e2fsck's exit is a bitmask: 1 and 2 mean errors
//    were CORRECTED. The restored image came out of S3 and should have been
//    byte-identical to what was written — a correction means THE BACKUP CAME
//    BACK DAMAGED. fsckExt4 folded 0, 1 and 2 into "no error", so the gate
//    would quietly repair a corrupt backup, boot it, and report nothing. The
//    boot is protected; the pipeline producing corrupt images is not. That is
//    the 2026-08-15 incident's leading indicator being thrown away by the fix
//    for 2026-08-15.
//
// WHY EXIT 1 IS SAFE TO PAGE ON — measured on ams-3 (e2fsck 1.47.0) before
// relying on it, because an alert that fires on healthy input is the thing that
// gets alerting switched off:
//
//	clean unmount ................................. exit 0
//	image copied while mounted and DIRTY .......... exit 0 ("recovering journal")
//	fsfreeze then copy ............................ exit 0
//	scribbled inode table (the incident's shape) .. exit 1, 200 corrections
//	copied while ACTIVELY allocating/freeing ...... exit 1, free-count fixups
//
// Journal replay was the one benign path that could have made exit 1 routine.
// It exits 0 — still true, and reproduced.
//
// TWO THINGS WERE WRONG WITH THAT CONCLUSION anyway, and prod found both:
// the fsfreeze row was labelled "what prep_snapshot does", and prep_snapshot
// does NOT fsfreeze (it syncs — see doPrepSnapshot in the in-VM agent; fsfreeze
// appears nowhere in this repo). ext4_freeze folds the free counters into the
// superblock; sync does not. And "mounted and DIRTY" was measured on a
// QUIESCENT filesystem. A capture taken while the guest is still allocating —
// which, after #596 removed the backup pause, is every backup — exits 1 with
// free-count fixups. On prod node-2-replacement: 20 restores, 20 distinct
// sandboxes, 20 pages, ZERO clean.
//
// The boot still proceeds on a repair: a corrected image is bootable, and
// refusing it would turn a recoverable restore into a failed-start — the
// failure mode that makes an operator delete the gate.
//
// Run this file on its own (CI: go test -run).

import (
	"os"
	"strings"
	"testing"
)

func TestARepairIsReportedAndACleanCheckIsNot(t *testing.T) {
	// The distinction the old signature could not express. Exit 0 and exit 1
	// both returned nil, so no caller could tell "the backup was sound" from
	// "the backup was damaged and we fixed it".
	for _, tc := range []struct {
		code         string
		wantRepaired bool
	}{
		{"0", false},
		{"1", true},
		{"2", true},
	} {
		fakeE2fsck(t, "echo 'Inode 393672 ref count is 2, should be 1.  Fix? yes'; exit "+tc.code)
		fsck, err := fsckExt4("/tmp/whatever.ext4")
		repaired, out := fsck.Repaired, fsck.Output
		if err != nil {
			t.Fatalf("exit %s must still be accepted: %v", tc.code, err)
		}
		if repaired != tc.wantRepaired {
			t.Fatalf("exit %s reported repaired=%v, want %v — a damaged backup is indistinguishable "+
				"from a sound one", tc.code, repaired, tc.wantRepaired)
		}
		if !strings.Contains(out, "393672") {
			t.Fatalf("exit %s dropped e2fsck's output; an operator gets an alert that names no damage: %q",
				tc.code, out)
		}
	}
}

func TestTheOutputIsBoundedSoOneAlertCannotCarryAWholeFsckLog(t *testing.T) {
	// e2fsck on a badly damaged image emits thousands of lines. That belongs in
	// the host journal, not in an alert payload or an errorMessage column.
	fakeE2fsck(t, "head -c 200000 /dev/zero | tr '\\0' 'x'; exit 1")
	fsck, err := fsckExt4("/tmp/whatever.ext4")
	out := fsck.Output
	if err != nil {
		t.Fatal(err)
	}
	if len(out) > 512 {
		t.Fatalf("e2fsck output travels unbounded (%d bytes) — one damaged image would ship a "+
			"multi-megabyte alert", len(out))
	}
}

func TestARejectStillCarriesNoRepairClaim(t *testing.T) {
	// A rejected image was NOT repaired, whatever e2fsck printed on its way out.
	// Returning repaired=true here would page "we fixed it" about an image that
	// is about to fail the restore.
	fakeE2fsck(t, "echo 'Inode 12 is in use but has dtime set.  Fix? no'; exit 4")
	fsck, err := fsckExt4("/tmp/whatever.ext4")
	repaired, out := fsck.Repaired, fsck.Output
	if err == nil {
		t.Fatal("exit 4 was accepted")
	}
	if repaired {
		t.Fatal("a REJECTED image claims it was repaired")
	}
	if out != "" {
		t.Fatalf("the reject path returned output %q — the detail belongs in the error, which is what "+
			"reaches errorMessage", out)
	}
}

func TestSourceGuardARepairPagesAndACleanCheckOnlyLogs(t *testing.T) {
	// The behavioural tests above call fsckExt4 directly, so they all pass even
	// if the restore path ignores what it returns — which is precisely what the
	// old code did. This asserts the wiring, and it is the test that fails if
	// someone reverts to `if err := fsckExt4(...)`.
	src := restoreCaseSource(t)

	if !strings.Contains(src, "fsck, ferr := fsckExt4(stagedRootfs)") ||
		!strings.Contains(src, "fsck.Repaired") {
		t.Fatal("the restore path no longer reads whether the rootfs was REPAIRED — a backup that came " +
			"back damaged is silently corrected and booted, and nobody learns the backup pipeline is " +
			"producing corrupt images")
	}
	if !strings.Contains(src, `"restore-fsck-repaired"`) {
		t.Fatal("a repaired restore no longer raises an alert — the 2026-08-15 leading indicator is " +
			"discarded by the fix for 2026-08-15")
	}
	if !strings.Contains(src, "captureErr(") {
		t.Fatal("the repair is not reported through captureErr, so it never leaves the host journal")
	}
	if !strings.Contains(src, `log.Printf("[restore] %s: rootfs fsck clean"`) {
		t.Fatal("a clean check logs nothing — a host running the gate and a host where the gate cannot " +
			"run produce identical journals, which is how #667 hid for 99 restores")
	}
}

func TestSourceGuardACleanCheckDoesNotPage(t *testing.T) {
	// The other half, and the user-facing rule: a guard that works is not an
	// incident. If the clean branch ever starts alerting, every restore pages.
	src := restoreCaseSource(t)
	i := strings.Index(src, `log.Printf("[restore] %s: rootfs fsck clean"`)
	if i < 0 {
		t.Fatal("clean-path log line missing")
	}
	// The else-branch runs from that log line to the closing brace.
	end := strings.Index(src[i:], "\n\t\t}")
	if end < 0 {
		t.Fatal("could not bound the clean branch")
	}
	if strings.Contains(src[i:i+end], "captureErr(") {
		t.Fatal("a CLEAN fsck raises an alert — every restore would page")
	}
}

func TestSourceGuardTheRepairDoesNotBlockTheBoot(t *testing.T) {
	// Deliberate: a corrected image is bootable. Turning a recoverable restore
	// into a failed-start would be a self-inflicted outage on exactly the path a
	// tenant reaches for when something has already gone wrong.
	src := restoreCaseSource(t)
	i := strings.Index(src, `"restore-fsck-repaired"`)
	if i < 0 {
		t.Fatal("repair alert missing")
	}
	// Bound the repair branch at the else that follows it.
	end := strings.Index(src[i:], "} else {")
	if end < 0 {
		t.Fatal("could not bound the repair branch")
	}
	block := src[i : i+end]
	if strings.Contains(block, "failed-start") || strings.Contains(block, "break") {
		t.Fatal("a REPAIRED image now fails the restore — e2fsck fixed it and it would have booted; " +
			"this converts a recoverable restore into an outage")
	}
}

func TestTemplatePatchDoesNotPageOnItsOwnRepair(t *testing.T) {
	// The same helper, the opposite meaning. template.patch rewrites inodes in
	// place with debugfs and then runs e2fsck precisely TO repair that; alerting
	// there would fire on every patched template. The asymmetry is the point,
	// so pin it — a future edit that "consistently" reports both callers would
	// bury the restore signal in template noise.
	raw, err := os.ReadFile("template_patch.go")
	if err != nil {
		t.Fatal(err)
	}
	var code strings.Builder
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		code.WriteString(line)
		code.WriteByte('\n')
	}
	src := code.String()
	if !strings.Contains(src, "if _, err := fsckExt4(rootfs); err != nil {") {
		t.Fatal("template.patch no longer drops the repaired flag explicitly — if it started reporting, " +
			"every patched template would page on a repair it asked for")
	}
	if strings.Contains(src, `"restore-fsck-repaired"`) {
		t.Fatal("template.patch raises the restore alert — the two call sites mean opposite things by " +
			"a correction")
	}
}
