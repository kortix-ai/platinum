package main

// Template-presence reporter. Once every ~30s the host-agent scans
// /var/platinum/data/templates/ to figure out which template rootfs files
// exist locally + how big the local CAS chunk cache is. Sent in the
// heartbeat metadata so the admin dashboard's topology view can
// answer "which hosts have which templates materialized?" without
// having to SSH and ls.

import (
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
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
// even though they share blocks with the source, because the dashboard
// uses these numbers to answer "if I delete X, how much do I reclaim?"
// which (modulo unique blocks) is roughly the apparent size.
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
	Categories   []diskBreakdownCategory `json:"categories"`   // templates / cas-chunks / vms / snapshots / volumes / builds / logs
}

var diskBreakdownMu sync.RWMutex
var lastDiskBreakdown []diskBreakdownCategory

// scanDiskCapacity is the admission-safety half of scanDiskUsage. statfs is a
// microsecond-scale syscall and must ride EVERY heartbeat: the scheduler's
// >90%-used refusal is only as current as fsAvailBytes. The recursive category
// walks are dashboard telemetry and stay on their slower cadence below.
func scanDiskCapacity() diskUsageSnapshot {
	// Categories is required to be a JSON array by the control-plane heartbeat
	// contract. A nil slice encodes as `null`, which makes zod reject the whole
	// heartbeat before last_heartbeat advances. This snapshot is sent before the
	// first slow breakdown walk, so initialize it explicitly even when the cache
	// is empty.
	out := diskUsageSnapshot{DataRoot: dataRoot, Categories: []diskBreakdownCategory{}}
	var st syscall.Statfs_t
	if err := syscall.Statfs(dataRoot, &st); err == nil {
		out.FsTotalBytes = int64(st.Blocks) * int64(st.Bsize)
		out.FsAvailBytes = int64(st.Bavail) * int64(st.Bsize)
	}
	diskBreakdownMu.RLock()
	out.Categories = append([]diskBreakdownCategory{}, lastDiskBreakdown...)
	diskBreakdownMu.RUnlock()
	return out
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
// The heartbeat caller only invokes this every 60th tick (5 min); each
// invocation additionally checks per-category mtimes + entry counts and
// returns cached numbers when nothing's changed.
func scanDiskUsage() diskUsageSnapshot {
	out := scanDiskCapacity()
	out.Categories = nil

	now := time.Now().Unix()
	// Stable order — dashboard relies on this for colour assignment.
	for _, name := range []string{"templates", "cas-chunks", "vms", "snapshots", "volumes", "builds", "logs"} {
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
	diskBreakdownMu.Lock()
	lastDiskBreakdown = append([]diskBreakdownCategory(nil), out.Categories...)
	diskBreakdownMu.Unlock()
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
		out = append(out, snapshotTemplateEntry{Name: e.Name()})
	}
	return out
}

// scanPresence walks the templates dir + cas-chunks dir. Cheap (one
// stat per template + recursive du-like walk of the chunk shards).
// We skip the kernel subdir from the template list (it's not a template).
func scanPresence() presenceSnapshot {
	templatesRoot := filepath.Join(dataRoot, "templates")
	chunksRoot := filepath.Join(dataRoot, "cas-chunks")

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

	// cas-chunks/<2>/<sha> — walk both levels.
	var chunkCount int64
	var chunkBytes int64
	shardEntries, err := os.ReadDir(chunksRoot)
	if err == nil {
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
				atomic.AddInt64(&chunkCount, 1)
				if info, ierr := f.Info(); ierr == nil {
					atomic.AddInt64(&chunkBytes, info.Size())
				}
			}
		}
	}
	out.CasChunksCount = int(chunkCount)
	out.CasChunksBytes = chunkBytes
	return out
}
