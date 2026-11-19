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
import "testing"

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
		fakeE2fsck(t, "exit "+tc.code)
		fsck, err := fsckExt4("/tmp/whatever.ext4")
		repaired := fsck.Repaired
		if err != nil {
			t.Fatalf("exit %s must still be accepted: %v", tc.code, err)
		}
		if repaired != tc.wantRepaired {
			t.Fatalf("exit %s reported repaired=%v, want %v — a damaged backup is indistinguishable "+
				"from a sound one", tc.code, repaired, tc.wantRepaired)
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
