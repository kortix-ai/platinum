package main

import (
	"fmt"
	"os"
	"strings"
)

// Resume memory-image warming. See resume_prefault_linux.go for the mechanism.
//
// Measured motivation (prod 2026-10-14): a stop-snap resume whose memory image
// is already hot in the host page cache answers vsock in ~511 ms (p50), while a
// resume of the SAME image after it has been evicted answers in ~2704 ms (p50)
// / ~11.3 s (p90). The difference is UFFD demand-paging the guest's working set
// page-by-page off a cold, often contended disk. Relocation resumes are fast
// for exactly one reason: the preceding fetch_snap wrote the image and left it
// hot — so the fix is to reproduce that warm cache locally, with one bulk
// sequential readahead issued in parallel with the CH spawn/resume. The warming
// is best-effort and never on the resume critical path; it only ever changes
// WHERE the pages are read from (cache vs disk), never whether the resume
// succeeds.

// warmMemoryImageChunk is how much of the memory image a single FADV_WILLNEED
// covers. Chunking keeps each call inside the kernel's readahead window (a lone
// WILLNEED over multi-GiB is silently clamped and under-warms) while keeping the
// call count small — an 8 GiB image is ~128 calls, each returning at once.
const warmMemoryImageChunk int64 = 64 << 20 // 64 MiB

// minReadaheadAvailBytes is the MemAvailable floor below which warming is
// skipped entirely. Page cache is reclaimable, so a WILLNEED cannot by itself
// OOM a host — but on a host already near the line it would churn other guests'
// warm pages for no net win, so under this much headroom the resume simply
// demand-pages as before.
const minReadaheadAvailBytes int64 = 2 << 30 // 2 GiB

// readaheadBudget decides how many bytes of a memory image to pull into page
// cache, given the image's real (hole-excluded) data size and the host's
// current MemAvailable. It never asks the kernel to warm more than half of
// MemAvailable, and returns 0 ("skip, demand-page as before") when memory is
// tight or unknown. The half-of-available cap is the memory-pressure guard the
// resume path owes the rest of the fleet: it bounds the cache the warm may
// displace, so a burst of concurrent resumes on one host cannot evict each
// other's (or a running guest's) warm pages wholesale.
func readaheadBudget(dataBytes, memAvailBytes int64) int64 {
	if dataBytes <= 0 {
		return 0
	}
	if memAvailBytes <= 0 {
		return 0 // unknown (unreadable /proc/meminfo, pre-3.14 kernel) → conservative skip
	}
	if memAvailBytes < minReadaheadAvailBytes {
		return 0 // too tight → leave the page cache alone
	}
	budget := dataBytes
	if half := memAvailBytes / 2; budget > half {
		budget = half
	}
	return budget
}

// memAvailableBytes reads the host's MemAvailable in bytes, or 0 when it cannot
// be determined. Shares meminfoPath with readMemUsedPct so a test can point it
// at captured /proc/meminfo text.
func memAvailableBytes() int64 {
	b, err := os.ReadFile(meminfoPath)
	if err != nil {
		return 0
	}
	return memAvailableBytesFrom(string(b))
}

// memTotalBytes reads the host's MemTotal in bytes, or 0 when it cannot be
// determined.
func memTotalBytes() int64 {
	b, err := os.ReadFile(meminfoPath)
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(b), "\n") {
		var kb int64
		if n, _ := fmt.Sscanf(line, "MemTotal: %d kB", &kb); n == 1 && kb > 0 {
			return kb * 1024
		}
	}
	return 0
}

// memAvailableBytesFrom parses MemAvailable (reported in kB) from /proc/meminfo
// text into bytes. Returns 0 when the field is absent or unparseable — callers
// treat 0 as "unknown" and skip warming rather than guess from MemFree (the
// same reasoning as memUsedPctFrom: an approximated available number is the bug
// this metric exists to avoid).
func memAvailableBytesFrom(meminfo string) int64 {
	for _, line := range strings.Split(meminfo, "\n") {
		if strings.HasPrefix(line, "MemAvailable:") {
			var kb int64
			if n, _ := fmt.Sscanf(line, "MemAvailable: %d kB", &kb); n == 1 && kb >= 0 {
				return kb * 1024
			}
		}
	}
	return 0
}
