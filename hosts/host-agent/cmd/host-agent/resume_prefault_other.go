//go:build !linux

package main

import (
	"os"
	"time"
)

// warmStopSnapMemoryAsync is a no-op off Linux: the host-agent only ever
// resumes guests on Linux hosts (SEEK_DATA/SEEK_HOLE + posix_fadvise), and this
// stub keeps the package building for local development on other platforms.
func warmStopSnapMemoryAsync(sandboxID, snapDir string) {}

// warmDataExtents reports false off Linux: no SEEK_DATA/SEEK_HOLE here, so the
// caller reads the whole file.
func warmDataExtents(f *os.File, size int64) (int64, bool) { return 0, false }

// warmStopSnapMemorySync is a no-op off Linux (no mincore / SEEK_DATA here).
func warmStopSnapMemorySync(sandboxID, snapDir string, budget time.Duration) (int64, float64, string) {
	return 0, -1, "unsupported"
}

// warmStopSnapMemorySyncUntil is a no-op off Linux, like warmStopSnapMemorySync.
func warmStopSnapMemorySyncUntil(sandboxID, snapDir string, budget time.Duration, cancel <-chan struct{}) (int64, float64, string) {
	return 0, -1, "unsupported"
}

// warmTemplateMemorySync is a no-op off Linux, like warmStopSnapMemorySync.
func warmTemplateMemorySync(sandboxID, snapDir string, budget time.Duration) (int64, float64, string) {
	return 0, -1, "unsupported"
}

// stopSnapSyncWarmBudget mirrors the Linux knob so callers build everywhere.
func stopSnapSyncWarmBudget() time.Duration { return 0 }

// fetchedHotPlan mirrors the Linux helper; there is no hot-only warm off Linux.
func fetchedHotPlan(snapDir string) bool { return false }
