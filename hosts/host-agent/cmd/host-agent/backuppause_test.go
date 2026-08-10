package main

// A backup must never freeze a live VM for a full byte copy.
//
// KORTIX INCIDENT 2026-08-10. The backup path paused the VM, copied the live
// rootfs with `cp --reflink=auto`, then resumed. `auto` is permission for GNU cp
// to fall back SILENTLY to a full copy — so the pause became O(size) while the
// code comment still claimed "Reflink keeps the pause window O(1)".
//
//   sbx_01KZPQZQADT50VDZ9N98WYAAVS  paused 345,753 ms
//   → the App served Cloudflare 502s for the entire window
//
// Across 24h: 1,725 backups, 603.7 sandbox-minutes paused, 84 pauses over 60s,
// worst 1,071,752 ms (17m52s). Backups start 3 minutes after create and repeat
// hourly, so every long-lived sandbox could take this outage every hour.
//
// Failing a backup is strictly better than freezing a customer's VM: a missed
// backup is retried, an outage is not.

import (
	"os"
	"strings"
	"testing"
)

func backupSrc(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	i := strings.Index(s, "backup pause:")
	if i < 0 {
		t.Fatal("backup pause path not found")
	}
	// Bound the window to the pause→resume block and drop comments, so the
	// guard reads CODE — the fix's own comment names the flag it replaced.
	seg := s[i:min2(i+3000, len(s))]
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

func TestBackupUsesStrictReflink(t *testing.T) {
	// THE DEFECT. --reflink=auto lets cp do a full copy with the VM paused.
	src := backupSrc(t)
	if strings.Contains(src, `"--reflink=auto"`) {
		t.Fatal("backup copies with --reflink=auto again — a silent full copy freezes the live VM for minutes")
	}
	if !strings.Contains(src, `"--reflink=always"`) {
		t.Fatal("backup no longer demands a strict reflink")
	}
}

func TestBackupResumesBeforeCheckingCopyError(t *testing.T) {
	// The resume must not be gated on the copy succeeding, or a failed copy
	// leaves the VM paused for ever — far worse than the bug being fixed.
	src := backupSrc(t)
	resume := strings.Index(src, `"resume"`)
	check := strings.Index(src, "if cpErr != nil {")
	if resume < 0 || check < 0 {
		t.Fatal("could not locate resume and the copy-error check")
	}
	if resume > check {
		t.Fatal("resume happens AFTER the error check — a failed copy would strand the VM paused")
	}
}

func TestBackupPauseIsReported(t *testing.T) {
	// The 24h data existed all along; nobody was told. A pause is customer
	// downtime and has to reach the alerting path, not just a log line.
	src := backupSrc(t)
	if !strings.Contains(src, "backup.pause.excessive") {
		t.Fatal("an excessive pause is not reported — the outage stays invisible until a customer notices")
	}
}

func TestPauseThresholdIsTightEnoughToCatchTheIncident(t *testing.T) {
	// Calibrated against MEASUREMENT, not intuition: a strict reflink of a real
	// 60 GiB prod rootfs takes ~6s (5,981ms ams-1, 6,106ms ams-2), because XFS
	// reflink is O(extents). My first guess of 2s would have paged on every
	// backup of a large sandbox — the alert-spam failure that mutes a channel.
	// 15s is ~2.5x legitimate cost and still catches the 345,753ms incident 20x
	// over, plus all 84 pauses over 60s in the 24h window.
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), "pausedMs > 15000") {
		t.Fatal("pause threshold changed — it must stay above the ~6s measured reflink cost and far below the 345s incident")
	}
}

func min2(a, b int) int {
	if a < b {
		return a
	}
	return b
}
