package main

// Template-presence reporter. The host-agent reports which template rootfs
// files exist locally, which snapshot templates are usable, how big the local
// CAS chunk cache is, and a per-category storage breakdown. Sent in the
// heartbeat metadata so placement and the admin dashboard can answer "which
// hosts have which templates materialized?" without having to SSH and ls.
//
// None of it is scanned on the heartbeat path. presenceRefreshLoop keeps the
// latest snapshot of each in an atomic pointer and the beat sends whatever is
// there. The chunk cache holds millions of files (4M+ per prod host), and
// lstat-ing all of them inside the beat stalled every sixth heartbeat by
// 13-30 s (max 114 s), against a 5-minute lost threshold. With the scans off
// the path, a saturated disk or a 10M-chunk cache makes the numbers older,
// never the beat later.

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// presenceEntry mirrors one row of the topology matrix: a template
// directory name and whether its rootfs.ext4 is present locally + size.
type presenceEntry struct {
	Name      string `json:"name"`      // dir name under /var/platinum/data/templates/
	HasRootfs bool   `json:"hasRootfs"` // rootfs.ext4 exists at the expected path
	SizeBytes int64  `json:"sizeBytes"` // physical disk usage (sparse), 0 if absent
}

// presenceSnapshot is what we ship in the heartbeat. Kept tight so the
// per-tick body stays under a few KB even on hosts with hundreds of
// templates.
type presenceSnapshot struct {
	Templates      []presenceEntry `json:"templates"`
	CasChunksCount int             `json:"casChunksCount"` // file count in cas-chunks/, recursive
	CasChunksBytes int64           `json:"casChunksBytes"` // total bytes in cas-chunks/
	KernelPresent  bool            `json:"kernelPresent"`  // /var/platinum/data/templates/_kernel/vmlinux exists
}

// diskBreakdownCategory is one row in the per-host storage panel. `bytes`
// is the apparent (du-like) size — XFS-reflinked files (e.g. per-sandbox
// disks reflinked from a template rootfs) report their full nominal size
// even though they share blocks with the source. These are logical bytes,
// not reclaimable space; statfs supplies the physical filesystem total.
type diskBreakdownCategory struct {
	Name  string `json:"name"`
	Bytes int64  `json:"bytes"`
	Count int    `json:"count"`
}

// diskUsageSnapshot is the per-host storage panel shipped on every
// heartbeat alongside templatePresence. The dashboard renders this as a
// macOS-style stacked bar + breakdown list. Total disk + free come from
// statfs(dataRoot); category sizes are recursive du walks of each
// subdir.
type diskUsageSnapshot struct {
	DataRoot     string                  `json:"dataRoot"`     // /var/platinum/data
	FsTotalBytes int64                   `json:"fsTotalBytes"` // statfs.Blocks * statfs.Bsize
	FsAvailBytes int64                   `json:"fsAvailBytes"` // statfs.Bavail * statfs.Bsize
	Categories   []diskBreakdownCategory `json:"categories"`
}

// walkSize sums file sizes under root, recursive. Returns (bytes, file count).
// Best-effort: any I/O error in a single entry skips that entry but keeps
// walking — better an under-report than a missing category entirely.
func walkSize(root string) (int64, int) {
	var bytes int64
	var count int
	_ = filepath.Walk(root, func(_ string, info os.FileInfo, err error) error {
		if err != nil || info == nil {
			return nil
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		// A template's per-org image (restore_mmap.go) is a reflink of its memory-ranges: the same
		// blocks, counted once.
		if strings.HasPrefix(info.Name(), orgImagePrefix) {
			return nil
		}
		bytes += info.Size()
		count++
		return nil
	})
	return bytes, count
}

// Cache per-category result keyed on (path mtime + dirEntryCount). A
// recursive walk of /var/platinum/data/cas-chunks (which can hold 50k+ files
// when warm pools spread across many templates) was the dominant cost in
// the heartbeat — 30-100 ms per category × 7 categories on a busy host.
// Now we short-circuit when nothing has changed at the immediate-children
// level. False negative (cached result drifts a few seconds when a deep
// inner file changes but the top dir's mtime stays the same) is fine for
// a dashboard panel — exactness isn't the contract.
type diskCategoryCacheEntry struct {
	mtime    int64
	count    int   // shallow entry count
	bytes    int64 // cached recursive sum
	files    int   // cached recursive file count
	stampSec int64 // wall-clock seconds when cached (TTL ceiling)
}

var diskCategoryCache sync.Map // string (category name) → diskCategoryCacheEntry

// scanDiskUsage builds the per-host storage panel snapshot. The category
// list is fixed (matches the on-disk layout 01-bootstrap.sh provisions)
// rather than dynamically enumerated, so the dashboard renderer can
// assign each one a stable colour without having to handle new arbitrary
// subdirs that some operator's manual debugging left behind.
//
// presenceRefreshLoop runs this every 30 s, off the heartbeat path; each
// run checks per-category mtimes + entry counts and reuses cached numbers
// when nothing's changed, so most runs are a statfs and a few readdirs.
func scanDiskUsage() diskUsageSnapshot {
	out := diskUsageSnapshot{DataRoot: dataRoot}

	if total, avail, ok := dataDiskReal(); ok {
		out.FsTotalBytes, out.FsAvailBytes = total, avail
	}

	now := time.Now().Unix()
	// Stable order — dashboard relies on this for colour assignment.
	for _, name := range []string{"templates", "cas-chunks", "vms", "snapshots", "volumes", "builds", "logs", "snapshot-templates", "scratch"} {
		if name == "cas-chunks" {
			// Never walked here: the chunk store is the one category with
			// millions of files. currentDiskUsage fills it from the chunk
			// totals at read time.
			out.Categories = append(out.Categories, diskBreakdownCategory{Name: name})
			continue
		}
		if name == "scratch" {
			// Sparse files: walkSize's apparent size would report every
			// scratch disk at its full cap. What they hold is st_blocks.
			files, _ := scratchReport()
			var held int64
			for _, f := range files {
				held += f.AllocatedBytes
			}
			out.Categories = append(out.Categories, diskBreakdownCategory{Name: name, Bytes: held, Count: len(files)})
			continue
		}
		p := filepath.Join(dataRoot, name)
		fi, err := os.Stat(p)
		if err != nil {
			out.Categories = append(out.Categories, diskBreakdownCategory{Name: name})
			continue
		}
		mtime := fi.ModTime().UnixNano()
		// Cheap fingerprint: parent mtime + number of immediate children.
		// Detects "something added or removed at this level" without
		// walking the subtree. Inner changes don't invalidate the cache
		// unless they bubble up via mtime, but for storage-panel UX that's
		// acceptable (next heartbeat tick picks it up within 5 min).
		entries, _ := os.ReadDir(p)
		count := len(entries)
		if v, ok := diskCategoryCache.Load(name); ok {
			e := v.(diskCategoryCacheEntry)
			// 1 h hard ceiling so the cache eventually re-walks even if
			// mtimes happen to hold steady (defensive against fs quirks).
			if e.mtime == mtime && e.count == count && now-e.stampSec < 3600 {
				out.Categories = append(out.Categories, diskBreakdownCategory{
					Name: name, Bytes: e.bytes, Count: e.files,
				})
				continue
			}
		}
		b, c := walkSize(p)
		diskCategoryCache.Store(name, diskCategoryCacheEntry{
			mtime: mtime, count: count, bytes: b, files: c, stampSec: now,
		})
		out.Categories = append(out.Categories, diskBreakdownCategory{Name: name, Bytes: b, Count: c})
	}
	return out
}

// scanSnapshotTemplates lists snapshot-template directory names. These
// are warm-pool CH-snapshot artefacts (config.json + state.json + rootfs.ext4
// per snapshot). The CP's warmPool.provisionPoolVM uses this list to only
// enqueue restore_clone on a host that actually has the snapshot — without
// it, a freshly-installed host gets restore_clone commands targeting a
// snapshot it hasn't built yet and the sandbox fails-start with
// "snapshot-template warm-base-256 missing meta".
type snapshotTemplateEntry struct {
	Name string `json:"name"`
	// PageCacheKept: baked with the guest page cache kept (pageCacheKeptFile).
	PageCacheKept bool `json:"pageCacheKept,omitempty"`
	// GuestSRSO: "microcode" when captured from a guest booted with
	// spec_rstack_overflow=microcode (guestSRSOMarkFile, guest_srso.go).
	GuestSRSO string `json:"guestSrso,omitempty"`
}

func scanSnapshotTemplates() []snapshotTemplateEntry {
	dir := filepath.Join(dataRoot, "snapshot-templates")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return []snapshotTemplateEntry{}
	}
	out := make([]snapshotTemplateEntry, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		// Treat a dir as a valid snapshot-template only if its meta.json
		// exists — the host-agent writes meta.json AT THE END of the
		// snapshot-build pipeline, so its presence is a reliable
		// "snapshot is usable" signal even mid-build.
		if _, err := os.Stat(filepath.Join(dir, e.Name(), "meta.json")); err != nil {
			continue
		}
		// And every file a restore opens (restoreClone checks the same list): a
		// dir that lost one is not listed, so the control plane neither routes
		// restores to it (each would end in a cold boot) nor counts it as baked.
		if checkSnapshotTemplateFiles(filepath.Join(dir, e.Name()), e.Name()) != nil {
			continue
		}
		_, kerr := os.Stat(filepath.Join(dir, e.Name(), pageCacheKeptFile))
		entry := snapshotTemplateEntry{Name: e.Name(), PageCacheKept: kerr == nil}
		if _, serr := os.Stat(filepath.Join(dir, e.Name(), guestSRSOMarkFile)); serr == nil {
			entry.GuestSRSO = "microcode"
		}
		out = append(out, entry)
	}
	return out
}

// scanPresence lists the templates dir: one readdir plus one stat per
// template. The chunk totals come from currentChunkTotals, never from a walk.
// We skip the kernel subdir from the template list (it's not a template).
func scanPresence() presenceSnapshot {
	templatesRoot := filepath.Join(dataRoot, "templates")

	out := presenceSnapshot{Templates: []presenceEntry{}}

	entries, err := os.ReadDir(templatesRoot)
	if err == nil {
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			name := e.Name()
			if name == "_kernel" {
				// Track kernel separately.
				if fi, kerr := os.Stat(filepath.Join(templatesRoot, "_kernel", "vmlinux")); kerr == nil && !fi.IsDir() {
					out.KernelPresent = true
				}
				continue
			}
			rootfsPath := filepath.Join(templatesRoot, name, "rootfs.ext4")
			fi, serr := os.Stat(rootfsPath)
			if serr == nil && !fi.IsDir() {
				out.Templates = append(out.Templates, presenceEntry{
					Name: name, HasRootfs: true, SizeBytes: fi.Size(),
				})
			} else {
				// Dir present but rootfs missing — e.g. half-created during
				// materialize-in-progress or after a manual rm. Surface it so
				// the dashboard can show the "partial" state.
				out.Templates = append(out.Templates, presenceEntry{Name: name})
			}
		}
	}

	c := currentChunkTotals()
	out.CasChunksCount = c.count
	out.CasChunksBytes = c.bytes
	return out
}

// chunkTotals is the size of the local chunk cache as of `at`.
type chunkTotals struct {
	count int
	bytes int64
	at    time.Time
}

var latestChunkTotals atomic.Pointer[chunkTotals]

func currentChunkTotals() chunkTotals {
	if c := latestChunkTotals.Load(); c != nil {
		return *c
	}
	return chunkTotals{}
}

// publishChunkTotals records a fresh count of the chunk cache. casGCRun calls
// it after every sweep, since its walk already stats every chunk; walking the
// cache a second time just to count it doubled the metadata I/O.
func publishChunkTotals(count int, bytes int64) {
	latestChunkTotals.Store(&chunkTotals{count: count, bytes: bytes, at: time.Now()})
}

// chunkTotalsMaxAge is how stale the chunk totals may get before the refresher
// walks the cache itself. A host whose GC runs (every 6 h at most, and far more
// often under disk pressure) mostly never needs to.
const chunkTotalsMaxAge = 30 * time.Minute

// walkChunkTotals counts cas-chunks/<2>/<sha>. Slow on a big cache (one lstat
// per chunk), so it only ever runs in presenceRefreshLoop's chunk goroutine.
func walkChunkTotals() (int, int64) {
	chunksRoot := filepath.Join(dataRoot, "cas-chunks")
	var count int
	var bytes int64
	shardEntries, err := os.ReadDir(chunksRoot)
	if err != nil {
		return 0, 0
	}
	for _, shard := range shardEntries {
		if !shard.IsDir() {
			continue
		}
		files, ferr := os.ReadDir(filepath.Join(chunksRoot, shard.Name()))
		if ferr != nil {
			continue
		}
		for _, f := range files {
			if !f.Type().IsRegular() {
				continue
			}
			count++
			if info, ierr := f.Info(); ierr == nil {
				bytes += info.Size()
			}
		}
	}
	return count, bytes
}

// The latest inventory snapshots, read by the heartbeat. nil until the first
// scan lands, and the beat then omits the field: the CP merges metadata, so an
// omitted key keeps the last reported value rather than reading as empty.
var (
	latestPresence      atomic.Pointer[presenceSnapshot]
	latestSnapTemplates atomic.Pointer[[]snapshotTemplateEntry]
	latestDiskUsage     atomic.Pointer[diskUsageSnapshot]
)

// currentDiskUsage is the latest storage panel with its cas-chunks category
// taken from the current chunk totals, which refresh on their own schedule.
func currentDiskUsage() *diskUsageSnapshot {
	du := latestDiskUsage.Load()
	if du == nil {
		return nil
	}
	out := *du
	out.Categories = append([]diskBreakdownCategory(nil), du.Categories...)
	c := currentChunkTotals()
	for i := range out.Categories {
		if out.Categories[i].Name == "cas-chunks" {
			out.Categories[i].Bytes, out.Categories[i].Count = c.bytes, c.count
		}
	}
	return &out
}

// presenceRefreshLoop keeps the snapshots above current. Three independent
// goroutines, so a chunk walk that takes minutes on a saturated disk delays
// neither the shallow template scans (which placement reads) nor the statfs
// numbers (which the disk-pressure gates read).
func presenceRefreshLoop(ctx context.Context) {
	// Returns only after all three loops have stopped, so a caller that
	// cancels ctx and waits knows no scan is still reading dataRoot.
	var wg sync.WaitGroup
	defer wg.Wait()
	every := func(d time.Duration, fn func()) {
		for {
			fn()
			select {
			case <-ctx.Done():
				return
			case <-time.After(d):
			}
		}
	}
	wg.Add(2)
	go func() {
		defer wg.Done()
		every(time.Minute, func() {
			if c := latestChunkTotals.Load(); c == nil || time.Since(c.at) >= chunkTotalsMaxAge {
				publishChunkTotals(walkChunkTotals())
			}
		})
	}()
	go func() {
		defer wg.Done()
		every(30*time.Second, func() {
			du := scanDiskUsage()
			latestDiskUsage.Store(&du)
		})
	}()
	// Shallow scans at the heartbeat's own 5 s period, so the beat sends a
	// template list at most one period old (a freshly baked snapshot template
	// is visible to placement as soon as it was before).
	every(5*time.Second, func() {
		p := scanPresence()
		latestPresence.Store(&p)
		st := scanSnapshotTemplates()
		latestSnapTemplates.Store(&st)
	})
}
