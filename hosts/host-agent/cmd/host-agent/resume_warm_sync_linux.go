//go:build linux

package main

import (
	"bytes"
	"io"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// A local resume starts the guest against a COLD memory image. Prod .121,
// 2026-10-16: the stop-snap image read 0 % resident (mincore) 91 s and 383 s
// after its stop. CH writes it through the page cache, but the pages are
// charged to the VM's own memcg, which is collected when CH exits. A resume
// within 60 s of the stop then took guest_ready p50 2,354 ms / p90 7,874 ms /
// mean 4,022 ms (n=131 in 3 h), against p50 ~430 ms for a restore after a fetch,
// whose image fetch_snap leaves warm. The async WILLNEED (warmStopSnapMemoryAsync)
// cannot win that race: resume=true starts the vCPUs ~100-300 ms later, and the
// guest then faults its working set 4 KiB at a time through CH's single UFFD
// handler thread (patch 0003), queued behind its own multi-GiB readahead on a
// disk at 50-85 % utilisation (max util vs mean guest_ready, r=0.72).
//
// So before the guest starts, read the image's data extents SEQUENTIALLY, with
// a few parallel readers, as the fetch path already does. It runs only when
// the image is mostly cold, and never for longer than its budget; whatever the
// budget leaves is still covered by the async WILLNEED that follows. Large
// sequential reads run at GB/s even on a busy disk; the random 4 KiB faults
// they replace do not.

// syncWarmHotFrac: an image at least this resident is left alone. The guest's
// faults then hit the cache, and re-reading would only cost disk.
const syncWarmHotFrac = 0.8

// syncWarmReaders read disjoint chunks in parallel, enough to keep an NVMe
// RAID's queue busy without monopolising it.
const syncWarmReaders = 4

// syncWarmChunk is one ReadAt.
const syncWarmChunk = 4 << 20 // 4 MiB

// stopSnapSyncWarmBudget is how long a resume may spend warming before the
// guest starts: PT_RESUME_SYNC_WARM_MS, default 3000. 0 disables (async-only, as
// before). The canary's fetch path warms a ~2.6 GiB image in p50 488 ms.
func stopSnapSyncWarmBudget() time.Duration {
	if v := os.Getenv("PT_RESUME_SYNC_WARM_MS"); v != "" {
		if ms, err := strconv.Atoi(v); err == nil && ms >= 0 {
			return time.Duration(ms) * time.Millisecond
		}
	}
	return 3 * time.Second
}

// chHasHotReplay reports whether the installed cloud-hypervisor replays a
// memory image's wake-up pages before the guest runs (infra/ch/patches/0008).
// Replaced in tests.
var chHasHotReplay = sync.OnceValue(func() bool {
	data, err := os.ReadFile(chBinary)
	return err == nil && bytes.Contains(data, []byte("hot replay stopped at"))
})

// hasHotPages reports whether snapDir carries the wake-up pages a 0008 CH
// wrote when it took the snapshot (memory-hot, magic PTHOT001).
func hasHotPages(snapDir string) bool {
	f, err := os.Open(filepath.Join(snapDir, "memory-hot"))
	if err != nil {
		return false
	}
	defer f.Close()
	magic := make([]byte, 8)
	_, err = io.ReadFull(f, magic)
	return err == nil && string(magic) == "PTHOT001"
}

// resumeSyncWarmBudget is stopSnapSyncWarmBudget, except that an image that
// carries its wake-up pages, on a CH that replays them, gets no pre-spawn read
// unless PT_RESUME_SYNC_WARM_MS asks for one. CH replays those pages before
// the vCPUs run, and its own prefault thread (0007) reads the rest. Dev
// 2026-10-29, cold 3 GB image, CH 0001-0008: guest ready in 17-48 ms either
// way, the resume 129-200 ms without the read against ~1.5 s with it. An
// image from an older CH has no memory-hot and keeps the read: without the
// replay its guest faults its working set in 4 KiB at a time (the 2026-10-16
// regression the read was added for).
func resumeSyncWarmBudget(snapDir string) time.Duration {
	if _, set := os.LookupEnv("PT_RESUME_SYNC_WARM_MS"); !set && chHasHotReplay() && hasHotPages(snapDir) {
		return 0
	}
	return stopSnapSyncWarmBudget()
}

// residentDataFraction reports the share of the file's DATA bytes that are in
// the page cache (mincore over each data extent; holes are excluded). It
// returns -1 when residency cannot be measured.
func residentDataFraction(f *os.File, exts []fileExtent, dataBytes int64) float64 {
	if dataBytes <= 0 {
		return -1
	}
	page := int64(os.Getpagesize())
	var resident int64
	for _, e := range exts {
		start := e.off &^ (page - 1)
		end := e.off + e.length
		length := end - start
		if length <= 0 {
			continue
		}
		m, err := unix.Mmap(int(f.Fd()), start, int(length), unix.PROT_READ, unix.MAP_SHARED)
		if err != nil {
			return -1
		}
		vec := make([]byte, (length+page-1)/page)
		_, _, errno := unix.Syscall(unix.SYS_MINCORE, uintptr(unsafe.Pointer(&m[0])), uintptr(len(m)), uintptr(unsafe.Pointer(&vec[0])))
		_ = unix.Munmap(m)
		if errno != 0 {
			return -1
		}
		for _, b := range vec {
			if b&1 == 1 {
				resident += page
			}
		}
	}
	if resident > dataBytes {
		resident = dataBytes
	}
	return float64(resident) / float64(dataBytes)
}

// warmStopSnapMemorySync reads snapDir/memory-ranges' data extents into the page
// cache before the guest starts, when they are mostly cold. It returns the bytes
// read, the resident fraction found before reading (-1 if unmeasured), and a
// short reason when it did nothing. It never fails the resume.
func warmStopSnapMemorySync(sandboxID, snapDir string, budget time.Duration) (read int64, residentBefore float64, skipped string) {
	residentBefore = -1
	if budget <= 0 {
		return 0, residentBefore, "disabled"
	}
	f, err := os.Open(filepath.Join(snapDir, "memory-ranges"))
	if err != nil {
		return 0, residentBefore, "no image"
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || fi.Size() <= 0 {
		return 0, residentBefore, "empty image"
	}
	exts, dataBytes := dataExtents(int(f.Fd()), fi.Size())
	if dataBytes <= 0 {
		return 0, residentBefore, "no data extents"
	}
	residentBefore = residentDataFraction(f, exts, dataBytes)
	if residentBefore >= syncWarmHotFrac {
		return 0, residentBefore, "hot"
	}
	// The same memory-pressure guard as the async warm: never pull in more than
	// half of MemAvailable, and nothing on a host already tight.
	limit := readaheadBudget(dataBytes, memAvailableBytes())
	if limit <= 0 {
		return 0, residentBefore, "memory tight"
	}

	type job struct{ off, n int64 }
	jobs := make(chan job, syncWarmReaders*2)
	deadline := time.Now().Add(budget)
	var total atomic.Int64
	var wg sync.WaitGroup
	for i := 0; i < syncWarmReaders; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			buf := make([]byte, syncWarmChunk)
			for j := range jobs {
				if time.Now().After(deadline) {
					continue // drain: the budget is spent
				}
				m, _ := f.ReadAt(buf[:j.n], j.off)
				total.Add(int64(m))
			}
		}()
	}
	t0 := time.Now()
	var queued int64
feed:
	for _, e := range exts {
		for off, end := e.off, e.off+e.length; off < end; off += syncWarmChunk {
			if queued >= limit || time.Now().After(deadline) {
				break feed
			}
			n := int64(syncWarmChunk)
			if rem := end - off; n > rem {
				n = rem
			}
			if rem := limit - queued; n > rem {
				n = rem
			}
			jobs <- job{off, n}
			queued += n
		}
	}
	close(jobs)
	wg.Wait()
	read = total.Load()
	log.Printf("[perf] %s memWarmSync read=%dMiB of data=%dMiB (resident before %.0f%%) in %dms budget=%dms",
		sandboxID, read>>20, dataBytes>>20, 100*residentBefore, time.Since(t0).Milliseconds(), budget.Milliseconds())
	return read, residentBefore, ""
}
