package main

// The data-disk reserve: the last slice of the data filesystem belongs to the
// guests that are already running on it.
//
// A guest's root disk is a sparse reflinked file on the data filesystem, so a
// running guest allocates host blocks every time it writes somewhere new. When
// the filesystem reaches 0 bytes free those writes fail: on the rig
// (2026-10-07) both sandboxes logged "ext4: failed to convert unwritten extents
// -- potential data loss", aborted their journals and remounted / read-only,
// and on prod node-6 (2026-09-16) the same state left a guest that could never
// be backed up again. Before this file only backups respected a floor. The
// caches (CAS chunk L1, the volume block cache, stop-snapshot memory images,
// upload staging) kept writing until nothing was left.
//
// One reserve, used by every writer the host can defer:
//
//   - CAS chunk cache writes (cas.CacheAdmit): materialize, upload priming and
//     the warmer stop caching; the bytes still reach the rootfs being built.
//   - The volume daemon's block cache (vold Config.CacheAdmit) yields FIRST, at
//     half again the reserve (volumeCacheReserveBytes): reads are served from
//     the fetched bytes without being kept, prefetch stops, and the guard drops
//     the whole cache. Core lifecycle (create, start, stop, backups) comes
//     before volumes, so no volume cache can take the room it needs.
//   - Stop snapshots: a memory image that would land in the reserve becomes a
//     disk-only stop (the guest cold-boots on its next start).
//   - Upload staging for stop snapshots, and backups (dataDiskHeadroomErr).
//   - Entering the reserve, the guard below runs the reclaim valve at once
//     instead of waiting for its tick (the valve also evicts volume cache
//     before templates or chunks).
//
// Guest writes are never refused: the point of the reserve is that they have
// somewhere to go.
//
// PLACEMENT. The control plane's hostHealthGate refuses new sandboxes (and
// template pre-materialization) on a host above 90% used, and its reconciler
// cordons such a host. The reserve is capped at 10% so its line is never below
// that 90% line: a host is out of placement before, or exactly when, it enters
// the reserve. The heartbeat now carries a fresh statfs on every beat (see
// heartbeatDiskUsage) instead of every 5 minutes, which is what made the
// cordon lag about 2 minutes behind the disk.
//
// No knob, by project rule; the numbers are derived from the disk:
//
//   - 6% of the filesystem. Guest copy-on-write growth scales with the number of
//     guests, which scales with the disk. On a 6.8 TiB prod host that is about
//     418 GiB, a little above the 5% backups used before.
//   - at least 16 GiB, so a small disk still has room for a burst of guest
//     writes (a few guests each rewriting a GiB or two).
//   - at most 10%, so the reserve line never sits below the CP's 90% placement
//     line (see above). On disks under 160 GiB the cap wins.

import (
	"context"
	"fmt"
	"log"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
)

const (
	dataDiskReservePct      = 6
	dataDiskReserveMinBytes = 16 << 30
	dataDiskReserveMaxPct   = 10
)

// dataDiskReserveBytes is the reserve for a data filesystem of totalBytes.
func dataDiskReserveBytes(totalBytes int64) int64 {
	r := totalBytes * dataDiskReservePct / 100
	if r < dataDiskReserveMinBytes {
		r = dataDiskReserveMinBytes
	}
	if max := totalBytes * dataDiskReserveMaxPct / 100; r > max {
		r = max
	}
	return r
}

// dataDiskStatfs returns (avail, total) of the data filesystem, Bavail like
// dataDiskUsedPct. ok is false when statfs fails.
func dataDiskStatfs() (avail, total int64, ok bool) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dataRoot, &st); err != nil {
		return 0, 0, false
	}
	total = int64(st.Blocks) * int64(st.Bsize)
	if total <= 0 {
		return 0, 0, false
	}
	return int64(st.Bavail) * int64(st.Bsize), total, true
}

// volumeCacheReserveBytes is where the VOLUME caches stop: half again the
// reserve, so on a filling disk the volume block cache yields first, then the
// core caches (CAS chunks, templates, stop snapshots, backups) at the reserve
// itself. Core sandbox lifecycle comes before volumes: a volume cache must
// never be what takes the room a create, start, stop or backup needs.
func volumeCacheReserveBytes(totalBytes int64) int64 {
	return dataDiskReserveBytes(totalBytes) * 3 / 2
}

// reserveGauge caches "is the data disk inside this line" for the per-block
// and per-chunk callers. A stale answer is bounded by reserveGaugeTTL; the
// writers it gates are 1 MiB each, so the overshoot is a few hundred MiB at
// worst against a reserve of 16 GiB or more.
type reserveGauge struct {
	name    string
	line    func(totalBytes int64) int64
	mu      sync.Mutex
	checked atomic.Int64 // unix nanos of the last statfs
	inside  atomic.Bool
	refused atomic.Int64 // cache writes refused while inside
}

const reserveGaugeTTL = time.Second

var (
	dataReserve = &reserveGauge{name: "reserve", line: dataDiskReserveBytes}
	volumeYield = &reserveGauge{name: "volume-cache line", line: volumeCacheReserveBytes}
)

// insideLine reports whether the data disk's free space is at or below the
// gauge's line. An unreadable disk reads as outside: refusing every cache
// write on a statfs hiccup would be an outage of its own.
func (g *reserveGauge) insideLine() bool {
	if time.Now().UnixNano()-g.checked.Load() < int64(reserveGaugeTTL) {
		return g.inside.Load()
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now().UnixNano()
	if now-g.checked.Load() < int64(reserveGaugeTTL) {
		return g.inside.Load()
	}
	avail, total, ok := dataDiskStatfs()
	inside := ok && avail <= g.line(total)
	if was := g.inside.Swap(inside); was != inside {
		const gib = 1 << 30
		if inside {
			log.Printf("[disk-reserve] data disk crossed the %s: %d GiB free, line %d GiB of %d GiB — those cache writes stop, running guests keep the rest", g.name, avail/gib, g.line(total)/gib, total/gib)
		} else {
			log.Printf("[disk-reserve] data disk back above the %s: %d GiB free, line %d GiB — cache writes resume (%d refused meanwhile)", g.name, avail/gib, g.line(total)/gib, g.refused.Swap(0))
		}
	}
	g.checked.Store(now)
	return inside
}

func (g *reserveGauge) admit() bool {
	if g.insideLine() {
		g.refused.Add(1)
		return false
	}
	return true
}

// dataDiskInReserve reports whether the data disk is inside the core reserve.
func dataDiskInReserve() bool { return dataReserve.insideLine() }

// cacheWriteAllowed is the admit hook for the CAS chunk cache (core).
func cacheWriteAllowed() bool { return dataReserve.admit() }

// volumeCacheWriteAllowed is the admit hook for the volume block cache. It
// yields at the higher volume-cache line, before any core cache does.
func volumeCacheWriteAllowed() bool { return volumeYield.admit() }

func init() { cas.CacheAdmit = cacheWriteAllowed }

// dataDiskReserveShortfall is how many bytes into the reserve writing needBytes
// would take the disk (0 when it fits, or when the disk cannot be read).
func dataDiskReserveShortfall(needBytes int64) int64 {
	avail, total, ok := dataDiskStatfs()
	if !ok {
		return 0
	}
	return dataDiskHeadroomShortfall(avail, total, needBytes)
}

// stopSnapshotReserveRefusal returns the disk-only reason when a memory image
// of ramMb would land in the reserve, or "" when it fits.
func stopSnapshotReserveRefusal(ramMb int) string {
	need := int64(ramMb) << 20
	short := dataDiskReserveShortfall(need)
	if short == 0 {
		return ""
	}
	avail, total, _ := dataDiskStatfs()
	const gib = 1 << 30
	return fmt.Sprintf("memory image of %d MB would take the data disk %d MiB into its reserve (%d GiB free, reserve %d GiB of %d GiB) — GUEST RAM DISCARDED to keep the space for running guests, next start cold-boots",
		ramMb, short>>20, avail/gib, dataDiskReserveBytes(total)/gib, total/gib)
}

// reserveGuardLoop runs in the agent (not vold). Past the volume-cache line it
// evicts the volume block cache, coldest first, by just enough to put the disk
// back above that line plus 1% of the disk (the hysteresis that keeps it from
// re-crossing on the next block). Volumes yield first: this runs before the
// core reserve is reached. Entering the core reserve also starts the reclaim
// valve at once instead of on its 90 s tick; the valve has its own TryLock, so
// this never piles a second reclaim on a running one.
func reserveGuardLoop() {
	t := time.NewTicker(10 * time.Second)
	defer t.Stop()
	wasInside := false
	for range t.C {
		inside := dataDiskInReserve()
		entered := inside && !wasInside
		wasInside = inside
		if volumeYield.insideLine() {
			volYieldToLine()
		}
		// Once per entry: the valve then keeps its own 90 s cadence, and a
		// back-to-back cas-gc walk every 10 s would cost more than it frees.
		if entered {
			reclaimUnderDiskPressure()
		}
	}
}

// volYieldToLine shrinks the volume block cache so the disk is back above the
// volume-cache line with a 1% margin.
func volYieldToLine() {
	c := volClient()
	if c == nil {
		return
	}
	avail, total, ok := dataDiskStatfs()
	if !ok {
		return
	}
	need := volumeCacheReserveBytes(total) + total/100 - avail
	if need <= 0 {
		return
	}
	target := max(volL1Bytes.Load()-need, 0)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	freed, err := c.EvictL1(ctx, target)
	if err != nil {
		log.Printf("[disk-reserve] volume block cache eviction: %v", err)
		return
	}
	if freed > 0 {
		volL1Bytes.Add(-freed)
		log.Printf("[disk-reserve] past the volume-cache line: evicted %d MiB of volume block cache (needed %d MiB, cache now ~%d MiB)", freed>>20, need>>20, target>>20)
	}
}

// heartbeat disk usage: the category walk is expensive and stays on its own
// cadence; total and free are one statfs and go out on every beat, because the
// control plane's placement gate and disk cordon read them.
var lastDiskUsage struct {
	sync.Mutex
	snap *diskUsageSnapshot
}

func heartbeatDiskUsage(rescan bool) diskUsageSnapshot {
	lastDiskUsage.Lock()
	defer lastDiskUsage.Unlock()
	if rescan || lastDiskUsage.snap == nil {
		s := scanDiskUsage()
		lastDiskUsage.snap = &s
		return s
	}
	s := *lastDiskUsage.snap
	if avail, total, ok := dataDiskStatfs(); ok {
		s.FsTotalBytes, s.FsAvailBytes = total, avail
	}
	return s
}
