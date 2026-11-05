package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"

	"golang.org/x/sys/unix"
)

// A host's data dir may be a loop-mounted sparse image the size of the whole
// SSD. Its filesystem then reports the image's apparent size as free long
// after the SSD underneath it is full (prod: the SSD at 97% while the image's
// XFS still saw 447 GB free). The free space that matters is the smaller of
// the data filesystem's and that of the filesystem holding the image file.

// diskUsage is a filesystem's size and the space an unprivileged writer can use.
type diskUsage struct{ total, avail int64 }

// diskProbe is what realDisk reads from the system; tests fake it.
type diskProbe struct {
	statfs func(path string) (diskUsage, error)
	// backing returns the file backing the loop device that holds path.
	backing func(path string) (string, bool)
}

var sysDiskProbe = diskProbe{
	statfs: func(path string) (diskUsage, error) {
		var st syscall.Statfs_t
		if err := syscall.Statfs(path, &st); err != nil {
			return diskUsage{}, err
		}
		return diskUsage{total: int64(st.Blocks) * int64(st.Bsize), avail: int64(st.Bavail) * int64(st.Bsize)}, nil
	},
	backing: loopBackingFile,
}

// loopBackingFile names the file behind the loop device path lives on.
func loopBackingFile(path string) (string, bool) {
	var st syscall.Stat_t
	if err := syscall.Stat(path, &st); err != nil {
		return "", false
	}
	dev := uint64(st.Dev)
	const loopMajor = 7
	if unix.Major(dev) != loopMajor {
		return "", false
	}
	b, err := os.ReadFile(fmt.Sprintf("/sys/dev/block/%d:%d/loop/backing_file", unix.Major(dev), unix.Minor(dev)))
	if err != nil {
		return "", false
	}
	f := strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(string(b)), "(deleted)"))
	if !filepath.IsAbs(f) {
		return "", false
	}
	return f, true
}

// realDisk is the size and free space of the filesystem holding path, each the
// smaller of that filesystem's and, when it sits on a loop device backed by a
// file, of the filesystem holding that file. ok is false when path itself
// cannot be measured; an unmeasurable backing filesystem is left out.
func realDisk(p diskProbe, path string) (total, avail int64, ok bool) {
	u, err := p.statfs(path)
	if err != nil || u.total <= 0 || u.avail < 0 {
		return 0, 0, false
	}
	total, avail = u.total, u.avail
	if f, loop := p.backing(path); loop {
		if b, err := p.statfs(filepath.Dir(f)); err == nil && b.total > 0 && b.avail >= 0 {
			total, avail = min64(total, b.total), min64(avail, b.avail)
		}
	}
	return total, avail, true
}

// dataDiskReal is the one measurement of the data disk every guard uses.
func dataDiskReal() (total, avail int64, ok bool) { return realDisk(sysDiskProbe, dataRoot) }

// l1MinBytes keeps a nearly full disk from yielding 0, which means unbounded.
const l1MinBytes = 1 << 30

// l1DeriveMax is the block cache limit when none is configured: the cache may
// grow by half of the real free space above the data-disk reserve, up to a
// fifth of the real capacity.
//
//   - first (the first answer after start): never below what the cache holds,
//     so a deploy evicts nothing it did not before.
//   - later: never below the previous limit. A disk that is only tight for a
//     moment does not shrink the cache; shrinking under pressure belongs to
//     the pressure valve and volYieldToLine. Only the capacity share
//     (total/5) can lower it.
//   - never 0, which means unbounded.
func l1DeriveMax(total, avail, l1Bytes, prev int64, first bool) int64 {
	ceiling := total / 5
	if first {
		ceiling = max64(ceiling, l1Bytes)
	}
	c := l1Bytes + max64(avail-dataDiskReserveBytes(total), 0)/2
	c = max64(c, prev)
	return max64(min64(c, ceiling), l1MinBytes)
}

// l1PassBytes bounds one size-triggered L1 eviction, like the pressure valve's pass.
func l1PassBytes() int64 {
	total, _, ok := dataDiskReal()
	if !ok {
		return 8 << 30
	}
	return evictPassMaxBytes(total)
}

var l1DerivedMax atomic.Int64

// volL1Limits is the daemon's L1 configuration: PT_VOL_L1_MAX_BYTES when set,
// else a limit re-derived from the real disk (l1DeriveMax) as the daemon asks.
func volL1Limits() (fixed int64, derive func(l1Bytes int64, first bool) int64) {
	if v := os.Getenv("PT_VOL_L1_MAX_BYTES"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n > 0 {
			return n, nil
		}
	}
	return 0, func(l1Bytes int64, first bool) int64 { return deriveL1Max(dataDiskReal, l1Bytes, first) }
}

// deriveL1Max answers the daemon's periodic ask. 0 when the disk cannot be
// measured: the daemon keeps the limit it has, so one failed statfs never
// shrinks the cache.
func deriveL1Max(disk func() (total, avail int64, ok bool), l1Bytes int64, first bool) int64 {
	total, avail, ok := disk()
	if !ok {
		return 0
	}
	n := l1DeriveMax(total, avail, l1Bytes, l1DerivedMax.Load(), first)
	l1DerivedMax.Store(n)
	return n
}

// The package tests shadow the builtins min and max with int-only versions.
func min64(a, b int64) int64 {
	if b < a {
		return b
	}
	return a
}

func max64(a, b int64) int64 {
	if b > a {
		return b
	}
	return a
}
