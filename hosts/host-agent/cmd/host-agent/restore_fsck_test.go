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
import (
	"os"
	"path/filepath"
	"testing"
)

// fakeE2fsck supplies controlled subprocess output to the result classifier.
// The image is intentionally absent: this is not a parser/isolation fixture.
// Actual root-tool confinement and real-image repair have separate Linux tests.
func fakeE2fsck(t *testing.T, script string) {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "e2fsck")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	stubJail(t, func(tool guestFSTool, _ string) ([]byte, error) {
		return tool.direct()
	})
}

func TestTheImageThatCausedTheIncidentIsRejected(t *testing.T) {
	// 4 = errors left UNCORRECTED. This is the one that matters: a rootfs
	// e2fsck could not repair must never reach startVM, or we boot exactly the
	// 2026-08-15 image again. 8 = operational error, 16 = usage error — both
	// mean we do not know the filesystem is sound, and not knowing is a reject.
	for _, code := range []string{"4", "8", "16"} {
		fakeE2fsck(t, "exit "+code)
		_, err := fsckExt4("/tmp/whatever.ext4")
		if err == nil {
			t.Fatalf("e2fsck exit %s was accepted — a damaged rootfs would boot", code)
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
	if _, err := fsckExt4("/tmp/whatever.ext4"); err == nil {
		t.Fatal("a KILLED e2fsck was treated as a pass")
	}

	// Empty PATH: exec cannot find the binary at all.
	t.Setenv("PATH", t.TempDir())
	if _, err := fsckExt4("/tmp/whatever.ext4"); err == nil {
		t.Fatal("a MISSING e2fsck was treated as a pass")
	}
}
