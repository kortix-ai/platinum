package main

// A backup must never freeze a live VM. Not for a full copy, not for a reflink,
// not at all.
//
// KORTIX INCIDENT 2026-08-10. The backup path paused the VM, copied the live
// rootfs, then resumed:
//
//   sbx_01KZPQZQADT50VDZ9N98WYAAVS  paused 345,753 ms
//   → the App served Cloudflare 502s for the entire window
//
// Across 24h: 1,725 backups, 603.7 sandbox-minutes paused, 84 pauses over 60s,
// worst 1,071,752 ms (17m52s). Backups start 3 minutes after create and repeat
// hourly, so every long-lived sandbox took this outage every hour.
//
// Two fixes narrowed it and neither reached zero, because both accepted the
// premise that a pause was needed at all:
//   #593  --reflink=auto → =always     killed the silent full copy
//   #595  serialized the pause window  killed the 4-way contention
//   post-#595 ams-1 still: 14,316ms · 22,624ms · 25,397ms
//
// THE PREMISE WAS WRONG. The pause existed to stop the guest writing mid-copy
// and tearing the image. It never had to: cp --reflink=always issues FICLONE,
// which XFS performs under the inode lock, so the clone is atomic — a
// concurrent guest write lands wholly before or wholly after it. The freeze was
// guarding against something the ioctl already prevents. Removing it takes
// customer downtime per backup from 6-345s to ZERO.
//
// …AND THE REPLACEMENT WAS HALF A GUARANTEE (2026-08-20). "The guest is flushed
// before the clone, so the image is crash-consistent" was written here, and it
// does not follow. The flush settles the filesystem at time T; the clone runs at
// T+Δ, after a vsock round trip and two gates, with the guest writing the whole
// time. Atomicity is a property of the BLOCKS — it promises the image is not
// TORN, not that ext4's metadata is self-consistent at the instant taken, and
// mid-update it is not:
//
//	Unattached inode 393742 ~ Connect to /lost+found? yes
//	Inode 393742 ref count is 2, should be 1
//
// came back from a restore whose backup recorded "noFlush": false. The flush had
// run and succeeded. So the guest is now FROZEN across the copy (fs_freeze /
// fs_thaw) — bounded, because a freeze held across a 345,753 ms clone would be
// this very outage again, and recorded when the bound is hit.
//
// The no-pause property below is untouched: freezing a FILESYSTEM blocks writes
// to it, it does not stop the vCPUs. The VM keeps running and answering.

import (
	"os"
	"strings"
	"testing"
)

// backupSrc returns the backup path's CODE with comments stripped — the guards
// below must read what executes, not the prose that explains it. (Matching
// prose has burned this suite three times: a fix's own comment names the very
// thing it removed, so an un-stripped guard passes on the explanation.)
func backupSrc(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	i := strings.Index(s, `"op": "prep_snapshot"`)
	if i < 0 {
		t.Fatal("backup path not found — the prep_snapshot anchor is gone")
	}
	// Bounded by the handler's own end, never by a byte count. A fixed span is
	// the same failure in a different coat: on 2026-08-20 the freeze fix added
	// ~2 kB of comment between this anchor and the clone, and a 5000-byte window
	// silently stopped short of `--reflink=always` — so the guard reported that
	// the backup had abandoned strict reflink when nothing of the sort happened.
	// A test that measures in bytes reports on its own window, not on the code.
	end := strings.Index(s[i:], `case "sandbox.restore_from_backup":`)
	if end < 0 {
		t.Fatal("cannot bound the backup handler — its trailing case is gone")
	}
	seg := s[i : i+end]
	var out strings.Builder
	for _, line := range strings.Split(seg, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		out.WriteString(line)
		out.WriteByte('\n')
	}
	return out.String()
}

func TestBackupNeverPausesTheVM(t *testing.T) {
	// THE FIX. A live customer VM must keep answering through its own backup.
	src := backupSrc(t)
	if strings.Contains(src, `"pause"`) {
		t.Fatal("the backup pauses the VM again — this is the 2026-08-10 Kortix outage, " +
			"where a live sandbox froze for 345s and the App served 502s throughout")
	}
	if strings.Contains(src, `"resume"`) {
		t.Fatal("a resume is back in the backup path, so something must have paused first")
	}
}

func TestBackupStillUsesStrictReflink(t *testing.T) {
	// Load-bearing for the fix above, not just for speed. FICLONE's atomicity is
	// what makes the copy untearable while the guest writes — necessary, and (see
	// the 2026-08-20 note in the header) not on its own sufficient. --reflink=auto
	// lets GNU cp fall back silently to a byte copy, which has no such guarantee:
	// it would read a moving target and produce a genuinely torn image. Strict
	// reflink or fail — a missed backup is retried, a corrupt one is trusted.
	src := backupSrc(t)
	if strings.Contains(src, `"--reflink=auto"`) {
		t.Fatal("backup copies with --reflink=auto — a silent full copy of a LIVE rootfs is torn, " +
			"and nothing pauses the guest now")
	}
	if !strings.Contains(src, `"--reflink=always"`) {
		t.Fatal("backup no longer demands a strict reflink — atomicity is what makes the no-pause copy safe")
	}
}

func TestGuestIsFlushedBeforeTheClone(t *testing.T) {
	// prep_snapshot IS the consistency point now that no pause follows it. If it
	// moves after the clone, or goes away, the backup silently degrades from
	// crash-consistent to arbitrary — and nothing about the backup looks broken
	// until someone restores one.
	src := backupSrc(t)
	flush := strings.Index(src, "prep_snapshot")
	clone := strings.Index(src, `"--reflink=always"`)
	if flush < 0 || clone < 0 {
		t.Fatal("could not locate the guest flush and the clone")
	}
	if flush > clone {
		t.Fatal("the guest flush no longer precedes the clone — the backup is no longer crash-consistent")
	}
}

func TestCloneIsStillSerialized(t *testing.T) {
	// The gate outlives the pause it was built for. A reflink is O(extents), and
	// four concurrent ones measurably contend on the same disk (the clone path
	// scaled 1612 → 5218 ms as concurrency rose 1→4). It no longer bounds
	// downtime; it bounds an I/O storm that lands on spawn latency instead.
	src := backupSrc(t)
	if !strings.Contains(src, "backupPauseGate <- struct{}{}") {
		t.Fatal("the clone is no longer serialized — concurrent reflinks will contend on the disk")
	}
}

func TestGateIsReleasedBeforeTheErrorCheck(t *testing.T) {
	// A gate released only on the success path deadlocks every later backup on
	// the host the first time a clone fails. This exact leak existed in the
	// paused version (the failed-pause branch returned before the release) and
	// was caught by mutation testing, not by review.
	src := backupSrc(t)
	release := strings.Index(src, "<-backupPauseGate")
	check := strings.Index(src, "if cpErr != nil {")
	if release < 0 || check < 0 {
		t.Fatal("could not locate the gate release and the copy-error check")
	}
	if release > check {
		t.Fatal("the gate is released AFTER the error check — a failed clone strands it and " +
			"every subsequent backup on this host blocks for ever")
	}
}

func TestASlowCloneDoesNotPage(t *testing.T) {
	// IT PAGED ON HEALTHY BACKUPS. When the clone held the VM paused, 60s was an
	// outage and captureErr was right. #596 removed the pause, so the same event
	// is now a backup that SUCCEEDS with the guest running — and it paged three
	// times on 2026-08-11 (107,082ms / 154,027ms / 158,389ms), mostly during a
	// host roll, when an agent restart re-adopts 20-30 VMs and triggers catch-up
	// backups plus CAS traffic on one disk.
	//
	// That is the alert-spam this suite already warns about elsewhere, and a
	// muted channel is how the next real outage goes unnoticed. The
	// customer-meaningful failure is a backup that does not COMPLETE, which
	// reports through errMsg on every failure path.
	src := backupSrc(t)
	if strings.Contains(src, "captureErr") {
		t.Fatal("a slow clone pages again — with the VM live this is disk contention, not downtime, " +
			"and it fires on backups that succeed")
	}
	if !strings.Contains(src, "slow backup reflink") {
		t.Fatal("the slow-clone diagnostic is gone entirely — contention must stay greppable on the host")
	}
}

func min2(a, b int) int {
	if a < b {
		return a
	}
	return b
}
