package main

// A restored rootfs is untrusted input, and must not boot before it is checked.
//
// PROD 2026-08-15. sandbox.restore_from_backup extracted a backup carrying ext4
// metadata corruption and cold-booted it. The restored guest recorded:
//
//	/sys/fs/ext4/vda/errors_count   173
//	first error function            ext4_lookup
//	first error inode               393672
//	damaged entry                   opencode-audit-spool.json.123.172.tmp
//	damaged entry link count        0
//
// A directory entry with link count 0 makes rename(2) return EUCLEAN, which
// surfaced in the tenant's runtime as a write failure on every audit event. The
// guest readiness probe passed throughout: it asks the in-VM agent whether it is
// alive, never whether the filesystem beneath it is sound.
//
// The admission test was `tar` exited 0 and the rootfs file exists. Neither is
// filesystem integrity.
//
// THE PART THAT MAKES THIS A CLASS, not a one-off: startVM already calls e2fsck.
// It sits inside `if diskGb > 0`, the disk-GROWTH path, and restore passes
// diskGb=0 by design — so the only check in the codebase could never fire on the
// only genuinely foreign input. A stricter helper, fsckExt4, already existed in
// template_patch.go and went unused here. Same shape as the layer-cache gate
// measuring the data root instead of the graphroot: a guard that cannot run
// where it is needed reads exactly like a guard that passed.
//
// Exposure was not one restore. sandbox.restore_from_backup completed 99 times
// in the 14 days before the incident — every one of them an unvalidated boot.
//
// Run this file on its own (CI: xargs -n1 bun test / go test -run).

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fakeE2fsck puts an `e2fsck` on PATH that exits with the given code, so the
// gate's real decision boundary is exercised rather than a re-implementation of
// it. body is appended before the exit, for the killed-process case.
func fakeE2fsck(t *testing.T, script string) {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "e2fsck")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
}

func TestRepairableImagesStillBoot(t *testing.T) {
	// 0 = clean, 1 = errors CORRECTED, 2 = corrected and reboot wanted. All
	// three mean the image on disk is now sound, and rejecting them would turn
	// every routine unclean shutdown into a failed restore — the failure mode
	// that makes operators delete the gate.
	for _, code := range []string{"0", "1", "2"} {
		fakeE2fsck(t, "exit "+code)
		if _, _, err := fsckExt4("/tmp/whatever.ext4"); err != nil {
			t.Fatalf("e2fsck exit %s must be accepted, got: %v", code, err)
		}
	}
}

func TestTheImageThatCausedTheIncidentIsRejected(t *testing.T) {
	// 4 = errors left UNCORRECTED. This is the one that matters: a rootfs
	// e2fsck could not repair must never reach startVM, or we boot exactly the
	// 2026-08-15 image again. 8 = operational error, 16 = usage error — both
	// mean we do not know the filesystem is sound, and not knowing is a reject.
	for _, code := range []string{"4", "8", "16"} {
		fakeE2fsck(t, "exit "+code)
		_, _, err := fsckExt4("/tmp/whatever.ext4")
		if err == nil {
			t.Fatalf("e2fsck exit %s was accepted — a damaged rootfs would boot", code)
		}
		if !strings.Contains(err.Error(), "exit="+code) {
			t.Fatalf("exit %s not reported in the error (operators need the code): %v", code, err)
		}
	}
}

func TestABrokenToolIsNotAPass(t *testing.T) {
	// Silence is not evidence of health. If e2fsck cannot run — absent, or
	// killed mid-check — we have learned nothing about the filesystem, and the
	// safe default when blind is to refuse the boot.
	//
	// This is deliberately fail-CLOSED, the opposite of hostHealthGate's
	// fail-open on missing metrics, because the costs are not symmetric: a
	// missing metric there would paint a fleet-wide outage on the status page,
	// while here a missing tool would silently restore corrupt images. e2fsck
	// 1.47.0 is present on all three prod hosts; verified before shipping,
	// because fail-closed on a host without it means no restores at all.
	fakeE2fsck(t, "kill -9 $$")
	if _, _, err := fsckExt4("/tmp/whatever.ext4"); err == nil {
		t.Fatal("a KILLED e2fsck was treated as a pass")
	}

	// Empty PATH: exec cannot find the binary at all.
	t.Setenv("PATH", t.TempDir())
	if _, _, err := fsckExt4("/tmp/whatever.ext4"); err == nil {
		t.Fatal("a MISSING e2fsck was treated as a pass")
	}
}

// restoreCaseSource returns the sandbox.restore_from_backup case body with
// comments stripped. The comments name what the fix replaced, so matching
// against them would pass on prose alone.
func restoreCaseSource(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile("main.go")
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
	start := strings.Index(src, `case "sandbox.restore_from_backup":`)
	if start < 0 {
		t.Fatal("sandbox.restore_from_backup case not found in main.go")
	}
	end := strings.Index(src[start:], `case "sandbox.transfer":`)
	if end < 0 {
		t.Fatal("could not bound the restore case")
	}
	return src[start : start+end]
}

func TestSourceGuardTheRestoreIsActuallyGated(t *testing.T) {
	// Every behavioural test above calls fsckExt4 directly, so all of them pass
	// even if the restore path never calls it — which was the bug. Assert the
	// wiring.
	if !strings.Contains(restoreCaseSource(t), "fsckExt4(stagedRootfs)") {
		t.Fatal("sandbox.restore_from_backup no longer checks the staged rootfs — " +
			"it boots whatever came out of the tar, which is the 2026-08-15 incident")
	}
}

func TestSourceGuardTheCheckRunsBeforeAnythingBoots(t *testing.T) {
	// Order is the whole property. A check placed after stopVM has already torn
	// down a working VM before deciding the replacement is unusable, and one
	// placed after startVM has booted the damaged image it was meant to stop.
	src := restoreCaseSource(t)
	fsck := strings.Index(src, "fsckExt4(stagedRootfs)")
	stop := strings.Index(src, "stopVM(p.SandboxID)")
	start := strings.Index(src, "startVM(p.SandboxID")
	if fsck < 0 || stop < 0 || start < 0 {
		t.Fatalf("landmarks missing (fsck=%d stop=%d start=%d)", fsck, stop, start)
	}
	if fsck > stop {
		t.Fatal("the rootfs check runs AFTER stopVM — the running VM is destroyed before " +
			"we know the restored image is usable")
	}
	if fsck > start {
		t.Fatal("the rootfs check runs AFTER startVM — the damaged image has already booted")
	}
}

func TestSourceGuardARejectedImageFailsTheSandbox(t *testing.T) {
	// The reject path must mark the sandbox failed-start, not just log. A
	// restore that returns success while never booting leaves the control plane
	// believing the sandbox is fine — the 2026-08-13 restore_clone shape, where
	// the host succeeded and the CP's own bookkeeping was the thing that lied.
	src := restoreCaseSource(t)
	fsck := strings.Index(src, "fsckExt4(stagedRootfs)")
	if fsck < 0 {
		t.Fatal("gate missing")
	}
	// The reject block is the code between the gate and the stopVM that follows.
	stop := strings.Index(src, "stopVM(p.SandboxID)")
	block := src[fsck:stop]
	if !strings.Contains(block, `"state": "failed-start"`) {
		t.Fatal("a rejected rootfs does not set failed-start — the CP will not learn the restore refused")
	}
	if !strings.Contains(block, "os.RemoveAll(stageDir)") {
		t.Fatal("the rejected staged image is not cleaned up — multi-GB rejects would accumulate " +
			"on the data disk with no reaper")
	}
}
