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
// What the backup still guarantees is unchanged: the guest is flushed
// (prep_snapshot) before the clone, so the image is crash-consistent — what a
// power cut produces, which is what ext4's journal replays. The pause never
// upgraded that, because the guest could hold dirty pages either way.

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
	seg := s[i:min2(i+5000, len(s))]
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
	// the ENTIRE reason it is safe to copy while the guest writes. --reflink=auto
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

func TestCloneIsStillGated(t *testing.T) {
	// The gate outlives the pause it was built for. A reflink is O(extents), and
	// concurrent ones measurably contend on the same disk (the clone path scaled
	// 1612 → 5218 ms as concurrency rose 1→4). It no longer bounds downtime; it
	// bounds an I/O storm that lands on spawn latency instead — which is why, as
	// of 2026-08-14, it is the SHARED cloneGate and not a private semaphore of
	// the backup's own. See backupgate_test.go for that half.
	src := backupSrc(t)
	if !strings.Contains(src, "cloneGate.acquire(true)") {
		t.Fatal("the clone is no longer gated — concurrent reflinks will contend on the disk")
	}
}

func TestGateIsReleasedBeforeTheErrorCheck(t *testing.T) {
	// A gate released only on the success path deadlocks every later backup on
	// the host the first time a clone fails. This exact leak existed in the
	// paused version (the failed-pause branch returned before the release) and
	// was caught by mutation testing, not by review.
	//
	// It is a wider blast radius now that the slot comes from cloneGate: a leaked
	// slot no longer stalls only later backups, it permanently narrows the gate
	// every SPAWN on this host goes through.
	src := backupSrc(t)
	release := strings.Index(src, "cloneGate.release(true)")
	check := strings.Index(src, "if cpErr != nil {")
	if release < 0 || check < 0 {
		t.Fatal("could not locate the gate release and the copy-error check")
	}
	if release > check {
		t.Fatal("the gate is released AFTER the error check — a failed clone strands it and " +
			"every subsequent backup AND spawn on this host blocks for ever")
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
