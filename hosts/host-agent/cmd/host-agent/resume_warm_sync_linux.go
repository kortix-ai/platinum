//go:build linux

package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"sort"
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

// syncWarmHotReaders read the hot-only plan. Its runs are small and scattered
// (1,400-25,000 runs of a few pages each), so the warm waits on per-request
// latency, not bandwidth, and needs a deeper queue than the 4 MiB sequential
// chunks. Prod 2026-10-30, cold stop-snaps on .121/.122/.124/.125/.126
// (PM9A3 RAID1), the same plan read cold twice per count: 4 readers p50
// 96 ms (max 854 ms at 798 MiB), 16 readers 41 ms (240 ms), 32 readers 39 ms.
// With page-sized runs (hotWarmGap) the queue matters more: prod 2026-10-31,
// 12 GiB images on .121/.124, 64 readers read the 4 KiB-gap plan in 81-89 ms
// against 132-170 ms for the old 64 KiB plan at 16; 128 readers were slower.
const syncWarmHotReaders = 64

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

// residentDataFraction reports the share of the file's DATA bytes that are in
// the page cache (holes are excluded). It returns -1 when residency cannot be
// measured.
//
// cachestat(2) (Linux 6.5+) answers each extent in one syscall. The mincore
// fallback maps every extent, and the hot-only warm asks about one extent per
// hot run: prod .121 2026-10-31, a 12 GiB image's 12,668 runs took 121 ms by
// mmap+mincore+munmap and 13.7 ms by cachestat, all of it on the resume's
// critical path ahead of the first read.
func residentDataFraction(f *os.File, exts []fileExtent, dataBytes int64) float64 {
	if dataBytes <= 0 {
		return -1
	}
	if r, ok := residentByCachestat(f, exts); ok {
		if r > dataBytes {
			r = dataBytes
		}
		return float64(r) / float64(dataBytes)
	}
	return residentByMincore(f, exts, dataBytes)
}

// residentByCachestat sums the cached bytes of each extent. ok is false when
// the kernel has no cachestat (ENOSYS before 6.5) or it refuses the file.
func residentByCachestat(f *os.File, exts []fileExtent) (resident int64, ok bool) {
	page := int64(os.Getpagesize())
	fd := uint(f.Fd())
	for _, e := range exts {
		if e.length <= 0 {
			continue
		}
		var st unix.Cachestat_t
		if err := unix.Cachestat(fd, &unix.CachestatRange{Off: uint64(e.off), Len: uint64(e.length)}, &st, 0); err != nil {
			return 0, false
		}
		resident += int64(st.Cache) * page
	}
	return resident, true
}

// residentByMincore is residentDataFraction by mmap + mincore per extent.
func residentByMincore(f *os.File, exts []fileExtent, dataBytes int64) float64 {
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

// residencySampleAbove: an image with more data than this has its residency
// sampled (residentDataSample) instead of walked page by page. A
// residencySampleWindow is read every residencySampleStride bytes of data.
// Vars for tests.
var (
	residencySampleAbove  int64 = 1 << 30
	residencySampleWindow int64 = 1 << 20
	residencySampleStride int64 = 64 << 20
)

// residentDataSample is residentDataFraction over a 1/64 sample of the data
// extents (a 1 MiB window every 64 MiB) once there is more than 1 GiB of data.
// The answer only decides whether a warm is worth doing (>= syncWarmHotFrac),
// so an estimate is enough. Small images are still measured exactly.
func residentDataSample(f *os.File, exts []fileExtent, dataBytes int64) float64 {
	if dataBytes <= residencySampleAbove {
		return residentDataFraction(f, exts, dataBytes)
	}
	var sample []fileExtent
	var sampled int64
	for _, e := range exts {
		for off, end := e.off, e.off+e.length; off < end; off += residencySampleStride {
			n := residencySampleWindow
			if rem := end - off; n > rem {
				n = rem
			}
			sample = append(sample, fileExtent{off: off, length: n})
			sampled += n
		}
	}
	return residentDataFraction(f, sample, sampled)
}

// HOT-ONLY WARM (PT_RESUME_SYNC_WARM_HOT=1). CH patch 0008 records the pages an
// on-demand restore served first (the guest's wake-up set) in memory-hot, and
// the next restore replays them before anything else. The sync warm above reads
// every data byte so that replay hits the cache; on a 12 GiB guest that is
// ~12 GB at ~10 GB/s, the bulk of a resume (prod 2026-10-30: warm p90 ~1.5 s),
// while its memory-hot names at most 65,536 pages (256 MiB), 2-15% of the data
// on .125's 15 images. With the flag the sync warm reads only those pages'
// file ranges, merged across small gaps; the async WILLNEED still follows for
// the rest. Any doubt (no or bad memory-hot, a memory table that does not add
// up to the file) falls back to the full warm.
func stopSnapHotWarmOn() bool { return os.Getenv("PT_RESUME_SYNC_WARM_HOT") == "1" }

// hotWarmGap: hot pages closer than this are read as one run. Only touching or
// one-page-apart pages merge: at 64 KiB a 12 GiB image's 256 MiB of hot pages
// became 664-738 MiB of reads, and the disk spent most of the warm on pages
// the guest does not want first (prod 2026-10-31, gapprobe: 16 KiB 102 ms,
// 4 KiB 81-89 ms, exact pages 83-95 ms, 64 KiB 132-170 ms).
const hotWarmGap = 4 << 10

// hotResidencySample: at most this many hot runs are asked about before the
// warm decides an image is already hot. A 4 KiB-gap plan has up to ~40,000
// runs; asking about each costs ~1 µs, and the answer only gates the skip.
const hotResidencySample = 4096

// hotWarmMaxPages is CH's own cap on memory-hot (patch 0008 HOT_MAX_PAGES).
const hotWarmMaxPages = 262144

// snapshotMemoryRanges returns the guest RAM ranges of a CH snapshot, in the
// order memory-ranges stores them back to back (memory-manager's memory_ranges).
func snapshotMemoryRanges(statePath string) ([][2]uint64, error) {
	b, err := os.ReadFile(statePath)
	if err != nil {
		return nil, err
	}
	var st struct {
		Snapshots map[string]struct {
			SnapshotData *struct {
				State string `json:"state"`
			} `json:"snapshot_data"`
		} `json:"snapshots"`
	}
	if err := json.Unmarshal(b, &st); err != nil {
		return nil, err
	}
	mm, ok := st.Snapshots["memory-manager"]
	if !ok || mm.SnapshotData == nil {
		return nil, errors.New("no memory-manager state")
	}
	var mms struct {
		MemoryRanges struct {
			Data []struct {
				Gpa    uint64 `json:"gpa"`
				Length uint64 `json:"length"`
			} `json:"data"`
		} `json:"memory_ranges"`
	}
	if err := json.Unmarshal([]byte(mm.SnapshotData.State), &mms); err != nil {
		return nil, err
	}
	out := make([][2]uint64, 0, len(mms.MemoryRanges.Data))
	for _, r := range mms.MemoryRanges.Data {
		out = append(out, [2]uint64{r.Gpa, r.Length})
	}
	return out, nil
}

// hotWarmRuns maps snapDir's memory-hot ("PTHOT001", u64 count, u64 LE
// guest-physical page addresses) onto memory-ranges file offsets and merges
// them into sorted [offset, length] runs. It returns the runs and their bytes.
func hotWarmRuns(snapDir string, fileSize int64) ([][2]int64, int64, error) {
	return hotWarmRunsOf(stopSnapHotList(snapDir), snapDir, fileSize)
}

// stopSnapHotList reads a stop-snap's (or a fetched image's) own list: the
// memory-hot CH wrote beside its memory-ranges.
func stopSnapHotList(snapDir string) func() ([]byte, error) {
	return func() ([]byte, error) { return os.ReadFile(filepath.Join(snapDir, "memory-hot")) }
}

// templateHotList reads a template capture's wake-up list: not a memory-hot
// beside its memory-ranges (its builder was cold-booted, so CH never wrote
// one), but the one its first warm restore on this host recorded,
// memory-hot.<identity> (template_hot.go), refined by later ones
// (template_hot_refine.go). A burst capture (cpu_burst.go) records its own:
// its guest's layout is not its base capture's. Read with no symlink followed,
// as template_hot.go reads it.
func templateHotList(snapDir string) func() ([]byte, error) {
	return func() ([]byte, error) {
		id, err := templateHotIdentity(snapDir)
		if err != nil {
			return nil, err
		}
		return readNoFollow(templateHotListPath(snapDir, id), hotRecordMaxBytes)
	}
}

// hotWarmRunsOf is hotWarmRuns for the list read by hot.
func hotWarmRunsOf(hot func() ([]byte, error), snapDir string, fileSize int64) ([][2]int64, int64, error) {
	data, err := hot()
	if err != nil {
		return nil, 0, err
	}
	if len(data) < 16 || string(data[:8]) != "PTHOT001" {
		return nil, 0, errors.New("not a memory-hot file")
	}
	count := binary.LittleEndian.Uint64(data[8:16])
	if count == 0 || count > hotWarmMaxPages || uint64(len(data)) != 16+8*count {
		return nil, 0, errors.New("memory-hot count does not match its size")
	}
	ranges, err := snapshotMemoryRanges(filepath.Join(snapDir, "state.json"))
	if err != nil {
		return nil, 0, err
	}
	var sum uint64
	for _, r := range ranges {
		sum += r[1]
	}
	if len(ranges) == 0 || int64(sum) != fileSize {
		return nil, 0, errors.New("memory table does not add up to memory-ranges")
	}
	page := int64(os.Getpagesize())
	offs := make([]int64, 0, count)
	for i := uint64(0); i < count; i++ {
		gpa := binary.LittleEndian.Uint64(data[16+8*i:])
		var base uint64
		for _, r := range ranges {
			if gpa >= r[0] && gpa < r[0]+r[1] {
				if off := int64(base + gpa - r[0]); off+page <= fileSize {
					offs = append(offs, off&^(page-1))
				}
				break
			}
			base += r[1]
		}
	}
	if len(offs) == 0 {
		return nil, 0, errors.New("no memory-hot page maps into memory-ranges")
	}
	sort.Slice(offs, func(a, b int) bool { return offs[a] < offs[b] })
	var runs [][2]int64
	var total int64
	start, end := offs[0], offs[0]+page
	flush := func() { runs = append(runs, [2]int64{start, end - start}); total += end - start }
	for _, o := range offs[1:] {
		if o < end {
			continue // a duplicate
		}
		if o <= end+hotWarmGap && o+page-start <= syncWarmChunk {
			end = o + page
			continue
		}
		flush()
		start, end = o, o+page
	}
	flush()
	return runs, total, nil
}

// warmStopSnapMemorySync reads snapDir/memory-ranges' data extents into the page
// cache before the guest starts, when they are mostly cold. It returns the bytes
// read, the resident fraction found before reading (-1 if unmeasured), and a
// short reason when it did nothing. It never fails the resume.
func warmStopSnapMemorySync(sandboxID, snapDir string, budget time.Duration) (read int64, residentBefore float64, skipped string) {
	return warmStopSnapMemorySyncUntil(sandboxID, snapDir, budget, nil)
}

// warmStopSnapMemorySyncUntil is warmStopSnapMemorySync that also stops reading
// once cancel is closed: the resume starts it before deciding whether the memory
// image is used at all, and a resume that turns into a cold boot must not keep
// the disk busy reading an image it discarded.
func warmStopSnapMemorySyncUntil(sandboxID, snapDir string, budget time.Duration, cancel <-chan struct{}) (read int64, residentBefore float64, skipped string) {
	read, residentBefore, skipped, _ = warmMemorySync(sandboxID, snapDir, stopSnapHotList(snapDir), budget, cancel)
	return read, residentBefore, skipped
}

// warmTemplateMemorySync is the sync warm of a template capture's image before
// a restore of it (restoreCloneFrom). With PT_RESUME_SYNC_WARM_HOT=1 its hot
// plan is the template's own wake-up list (templateHotList): a cold image
// reads the pages its guest wakes on, not every data byte, and an async
// WILLNEED (at the idle I/O class) then brings in the rest, as a resume of a
// stop-snap does. Without a list yet (the image's first warm restore on this
// host records it) it reads every data byte, as before.
func warmTemplateMemorySync(sandboxID, snapDir string, budget time.Duration) (read int64, residentBefore float64, skipped string) {
	read, residentBefore, skipped, mode := warmMemorySync(sandboxID, snapDir, templateHotList(snapDir), budget, nil)
	if mode == "hot" && read > 0 {
		templateWarmRest(sandboxID, snapDir)
	}
	return read, residentBefore, skipped
}

// templateWarmRest brings in the rest of a template image after a hot-only warm (a test seam).
var templateWarmRest = warmStopSnapMemoryAsync

// warmMemorySync is the sync warm of snapDir's memory-ranges, its hot plan
// from the list hot reads. mode is the plan it took: "hot" or "data".
func warmMemorySync(sandboxID, snapDir string, hot func() ([]byte, error), budget time.Duration, cancel <-chan struct{}) (read int64, residentBefore float64, skipped, mode string) {
	residentBefore = -1
	if budget <= 0 {
		return 0, residentBefore, "disabled", ""
	}
	f, err := os.Open(filepath.Join(snapDir, "memory-ranges"))
	if err != nil {
		return 0, residentBefore, "no image", ""
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || fi.Size() <= 0 {
		return 0, residentBefore, "empty image", ""
	}
	exts, dataBytes := dataExtents(int(f.Fd()), fi.Size())
	if dataBytes <= 0 {
		return 0, residentBefore, "no data extents", ""
	}
	// The plan: every data extent in syncWarmChunk pieces, or (hot-only) the
	// runs memory-hot names.
	var plan [][2]int64
	mode = "data"
	if stopSnapHotWarmOn() {
		if runs, hb, herr := hotWarmRunsOf(hot, snapDir, fi.Size()); herr == nil && hb < dataBytes/2 {
			plan, mode = runs, "hot"
		} else if herr != nil {
			log.Printf("[host-agent] %s: hot-only warm not used (%v); warming every data byte", sandboxID, herr)
		}
	}
	// Residency of what this warm would read: the hot runs exactly, or a sample
	// of the data. mincore over a whole 12 GiB image walks ~3M page-cache slots
	// and took 211-320 ms on prod (2026-10-30), longer than the hot warm it
	// gated (132-233 ms).
	if mode == "hot" {
		step := (len(plan) + hotResidencySample - 1) / hotResidencySample
		var runExts []fileExtent
		var sampled int64
		for i := 0; i < len(plan); i += step {
			runExts = append(runExts, fileExtent{off: plan[i][0], length: plan[i][1]})
			sampled += plan[i][1]
		}
		residentBefore = residentDataFraction(f, runExts, sampled)
	} else {
		residentBefore = residentDataSample(f, exts, dataBytes)
	}
	if residentBefore >= syncWarmHotFrac {
		return 0, residentBefore, "hot", mode
	}
	// The same memory-pressure guard as the async warm: never pull in more than
	// half of MemAvailable, and nothing on a host already tight.
	limit := readaheadBudget(dataBytes, memAvailableBytes())
	if limit <= 0 {
		return 0, residentBefore, "memory tight", mode
	}
	if plan == nil {
		for _, e := range exts {
			for off, end := e.off, e.off+e.length; off < end; off += syncWarmChunk {
				n := int64(syncWarmChunk)
				if rem := end - off; n > rem {
					n = rem
				}
				plan = append(plan, [2]int64{off, n})
			}
		}
	}

	readers := syncWarmReaders
	if mode == "hot" {
		readers = syncWarmHotReaders
		// Page-sized reads: readahead on this file would only add pages the
		// plan did not ask for. The 81-89 ms above were measured this way.
		// This fd is the warm's own; CH's reads of the image keep theirs.
		_ = unix.Fadvise(int(f.Fd()), 0, 0, unix.FADV_RANDOM)
	}
	type job struct{ off, n int64 }
	jobs := make(chan job, readers*2)
	deadline := time.Now().Add(budget)
	var total atomic.Int64
	var wg sync.WaitGroup
	for i := 0; i < readers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			buf := make([]byte, syncWarmChunk)
			for j := range jobs {
				if time.Now().After(deadline) || isClosed(cancel) {
					continue // drain: the budget is spent, or the image is not wanted
				}
				m, _ := f.ReadAt(buf[:j.n], j.off)
				total.Add(int64(m))
			}
		}()
	}
	t0 := time.Now()
	var queued int64
	for _, r := range plan {
		if queued >= limit || time.Now().After(deadline) || isClosed(cancel) {
			break
		}
		n := r[1]
		if rem := limit - queued; n > rem {
			n = rem
		}
		jobs <- job{r[0], n}
		queued += n
	}
	close(jobs)
	wg.Wait()
	read = total.Load()
	if isClosed(cancel) {
		skipped = "cancelled"
	}
	log.Printf("[perf] %s memWarmSync mode=%s read=%dMiB of data=%dMiB (resident before %.0f%%) in %dms budget=%dms",
		sandboxID, mode, read>>20, dataBytes>>20, 100*residentBefore, time.Since(t0).Milliseconds(), budget.Milliseconds())
	return read, residentBefore, skipped, mode
}

// isClosed reports whether ch is closed; a nil channel never is.
func isClosed(ch <-chan struct{}) bool {
	if ch == nil {
		return false
	}
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

// fetchedHotPlan reports whether a freshly fetched stop-snap can take the
// hot-only warm: the flag is on and its sidecar brought a memory-hot whose
// header is sound (the warm itself re-validates it against the memory table).
func fetchedHotPlan(snapDir string) bool {
	if !stopSnapHotWarmOn() {
		return false
	}
	f, err := os.Open(filepath.Join(snapDir, "memory-hot"))
	if err != nil {
		return false
	}
	defer f.Close()
	var hdr [16]byte
	if _, err := io.ReadFull(f, hdr[:]); err != nil || string(hdr[:8]) != "PTHOT001" {
		return false
	}
	return binary.LittleEndian.Uint64(hdr[8:]) > 0
}
