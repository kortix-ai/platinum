package main

import "testing"

// Who gets paged for an integrity-gate refusal is decided by whether the
// capture was QUIESCED. 2026-08-21/22: every unfrozen-capture refusal
// (zero-dtime, unattached-inode, multiply-claimed shapes alike) healed on its
// next attempt within ~2 minutes, and every one paged as a production error.
// The refusal must keep happening — it is what keeps a torn image out of S3 —
// but its audience is the retry, not the operator. A FROZEN capture tripping
// the gate is real damage and must keep paging.

func TestUnfrozenCaptureRefusalDoesNotPage(t *testing.T) {
	msg := unfrozenCaptureRefusalPrefix + "refusing to upload /x/sbx_A.rootfs.ext4: e2fsck corrected structural damage: Multiply-claimed block(s) in inode 393402"
	if !isSelfHealingCaptureRefusal("sandbox.backup", msg) {
		t.Fatal("an unfrozen-capture refusal was not classified self-healing — every torn-capture retry pages again")
	}
}

func TestFrozenCaptureRefusalStillPages(t *testing.T) {
	msg := "backup rootfs integrity gate (FROZEN capture — this is real): refusing to upload /x/sbx_A.rootfs.ext4: e2fsck corrected structural damage: Multiply-claimed block(s) in inode 5"
	if isSelfHealingCaptureRefusal("sandbox.backup", msg) {
		t.Fatal("a FROZEN capture tripped the gate and was silenced — that is real damage going unreported")
	}
}

func TestOtherOpsNeverMatchTheRefusalClass(t *testing.T) {
	if isSelfHealingCaptureRefusal("sandbox.archive", unfrozenCaptureRefusalPrefix+"x") {
		t.Fatal("a non-backup op matched the backup refusal class")
	}
	if isSelfHealingCaptureRefusal("sandbox.backup", "backup reflink copy: reflink unavailable") {
		t.Fatal("an unrelated backup failure matched the refusal class — reflink breakage must page")
	}
}
