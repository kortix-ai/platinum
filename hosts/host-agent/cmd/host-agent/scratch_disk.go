package main

// Scratch disks (PTXP v2 P1, docs/internal/ptxp-v2.md §2-§3, §8 row C).
//
// A root-volume sandbox created with scratch_gb gets a sparse file on this
// host's data root, <data root>/scratch/<sandbox id>.img, attached to its VM
// as one more virtio-blk disk (serial pt-scratch, after the volume disks) and
// mounted in the guest at /scratch. It holds what can be rebuilt (caches,
// package stores, node_modules, build output, Docker, dev databases) so the
// root volume, which is saved and replicated, holds only what cannot.
//
// The file is NEVER versioned, replicated or part of a save. It lives outside
// vms/<id> on purpose: a root-volume stop wipes the jail (vol_root.go), and
// archive and transfer copy the whole jail; neither may touch scratch.
//
// Lifecycle, all decided by the control plane (apps/api/src/scratchDisk.ts):
//   - sandbox.create carries `scratch: {sizeGb[, from]}`: the file is made
//     (sparse), kept (a restart on this host), grown (a larger size) or, on a
//     same-host fork, reflink-copied from `from` (instant, copy-on-write);
//   - every boot attaches the file when it exists (startVMAt), and after the
//     guest answers the host formats it once and mounts it (scratch-mount.sh);
//   - a stop keeps it; sandbox.delete deletes it;
//   - every ~30 s the heartbeat reports each file with its allocated bytes
//     (billed by those) and the CP answers which to drop (scratchDrop): a
//     deleted sandbox, one that now boots elsewhere, 7 days stopped;
//   - under disk pressure this host asks which stopped sandboxes' files it may
//     evict (oldest stop first) and deletes them.

import (
	_ "embed"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	scratchDirName      = "scratch"
	scratchTrashDirName = "scratch-trash"
	scratchSerial       = "pt-scratch"
	scratchCHID         = "ptscratch"
	scratchMaxGb        = 400
	// scratchMountTimeout bounds one mount script run: a first-boot mkfs of a
	// sparse device with lazy init is about a second; a preen of a dirty
	// filesystem can take longer.
	scratchMountTimeout = 120 * time.Second
)

// scratchMountScript formats (once) and mounts the scratch disk in the guest.
//
//go:embed scratch-mount.sh
var scratchMountScript string

var scratchIDRe = regexp.MustCompile(`^sbx_[A-Za-z0-9]+$`)

// scratchMu serializes file operations on one host's scratch files (create,
// copy, grow, delete); they are rare and none is on a hot path.
var scratchMu sync.Mutex

func scratchDir() string { return filepath.Join(dataRoot, scratchDirName) }

func scratchPath(sandboxID string) string {
	return filepath.Join(scratchDir(), sandboxID+".img")
}

// scratchSpec is the create payload's `scratch` field.
type scratchSpec struct {
	SizeGb int    `json:"sizeGb"`
	From   string `json:"from,omitempty"`
}

// scratchPrepare makes sure the sandbox's scratch file exists at sizeGb before
// its VM boots. Never shrinks a file (the guest filesystem fills it); grows a
// smaller one (the mount script resizes the filesystem). A failure leaves the
// sandbox without scratch rather than failing its boot: scratch is by
// definition rebuildable, and the box works without it.
func scratchPrepare(sandboxID string, spec *scratchSpec) error {
	if spec == nil || spec.SizeGb <= 0 {
		return nil
	}
	if !scratchIDRe.MatchString(sandboxID) {
		return fmt.Errorf("scratch: refusing sandbox id %q", sandboxID)
	}
	size := spec.SizeGb
	if size > scratchMaxGb {
		size = scratchMaxGb
	}
	want := int64(size) << 30
	scratchMu.Lock()
	defer scratchMu.Unlock()
	if err := os.MkdirAll(scratchDir(), 0o700); err != nil {
		return err
	}
	path := scratchPath(sandboxID)
	if fi, err := os.Stat(path); err == nil {
		if fi.Size() < want {
			return os.Truncate(path, want)
		}
		return nil
	} else if !os.IsNotExist(err) {
		return err
	}
	// A sparse file costs nothing until written; the headroom floor still
	// refuses a NEW disk on a host that is already short, where the next
	// writes would land under running guests. 1 GiB stands for "what a fresh
	// scratch disk takes in its first minutes".
	if err := dataDiskHeadroomErr(1<<30, "scratch disk "+sandboxID); err != nil {
		return err
	}
	tmp := path + ".tmp"
	_ = os.Remove(tmp)
	if spec.From != "" && spec.From != sandboxID && scratchIDRe.MatchString(spec.From) {
		src := scratchPath(spec.From)
		if _, err := os.Stat(src); err == nil {
			scratchSyncGuest(spec.From)
			if out, _, _, err := runReflink("scratch fork "+spec.From+"→"+sandboxID, false, "cp", "--reflink=always", "--sparse=always", src, tmp); err != nil {
				log.Printf("[scratch] %s: reflink copy of %s failed, starting empty: %v %s", sandboxID, spec.From, err, strings.TrimSpace(string(out)))
				_ = os.Remove(tmp)
			} else {
				if fi, err := os.Stat(tmp); err == nil && fi.Size() < want {
					_ = os.Truncate(tmp, want)
				}
				log.Printf("[scratch] %s: copied from %s (reflink)", sandboxID, spec.From)
				return os.Rename(tmp, path)
			}
		}
	}
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if err := f.Truncate(want); err != nil {
		f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}

// scratchSyncGuest asks a running source guest to flush /scratch before its
// file is copied, so the copy is as fresh as the page cache allows. Best
// effort: a copy of a live ext4 is crash-consistent either way (its journal
// recovers), and everything on it is rebuildable.
func scratchSyncGuest(sandboxID string) {
	vmsMu.Lock()
	_, running := vms[sandboxID]
	vmsMu.Unlock()
	if !running {
		return
	}
	if _, err := guestExec(sandboxID, []string{"sync", "-f", "/scratch"}, 20*time.Second); err != nil {
		log.Printf("[scratch] %s: sync before copy: %v", sandboxID, err)
	}
}

// scratchDiskSpec is the CH --disk spec of the sandbox's scratch file, or ""
// when it has none on this host. The same queue shape as the rootfs; no
// direct I/O, like the rootfs file (the host page cache is shared and
// reclaimable).
func scratchDiskSpec(sandboxID string, queues int) string {
	if !scratchIDRe.MatchString(sandboxID) {
		return ""
	}
	path := scratchPath(sandboxID)
	if _, err := os.Stat(path); err != nil {
		return ""
	}
	if queues < 1 {
		queues = 1
	}
	return fmt.Sprintf("path=%s,readonly=off,image_type=raw,num_queues=%d,queue_size=256,id=%s,serial=%s",
		path, queues, scratchCHID, scratchSerial)
}

// scratchAfterBoot formats (first boot) and mounts the scratch disk at
// /scratch, once the guest answers. Run on every boot that attached one.
// Never fails the boot: a box without /scratch still works, slower.
func scratchAfterBoot(sandboxID string) {
	if scratchDiskSpec(sandboxID, 1) == "" {
		return
	}
	res, err := guestExec(sandboxID, []string{"sh", "-c", scratchMountScript}, scratchMountTimeout)
	if err != nil {
		log.Printf("[scratch] %s: mount: %v", sandboxID, err)
		captureErr(err, "scratch.mount", map[string]string{"sandbox": sandboxID})
		return
	}
	m, _ := res.(map[string]any)
	code := fmt.Sprint(m["exit_code"])
	out := strings.TrimSpace(fmt.Sprint(m["stdout"]))
	if guestErr, _ := m["error"].(string); code != "0" || guestErr != "" {
		err := fmt.Errorf("scratch mount exit %s: %s %s %v", code, out, strings.TrimSpace(fmt.Sprint(m["stderr"])), m["error"])
		log.Printf("[scratch] %s: %v", sandboxID, err)
		captureErr(err, "scratch.mount", map[string]string{"sandbox": sandboxID})
		return
	}
	log.Printf("[scratch] %s: %s", sandboxID, out)
}

// scratchDelete moves the sandbox's scratch file to scratch-trash and frees
// it in the background (freeing a large file's extents takes time; see
// jail_trash.go). Refuses while the sandbox runs here.
func scratchDelete(sandboxID string) error {
	if !scratchIDRe.MatchString(sandboxID) {
		return fmt.Errorf("scratch: refusing sandbox id %q", sandboxID)
	}
	vmsMu.Lock()
	_, running := vms[sandboxID]
	vmsMu.Unlock()
	if running {
		return fmt.Errorf("scratch: %s runs on this host; not deleting its disk", sandboxID)
	}
	scratchMu.Lock()
	defer scratchMu.Unlock()
	path := scratchPath(sandboxID)
	if _, err := os.Lstat(path); err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	trash := filepath.Join(dataRoot, scratchTrashDirName)
	if err := os.MkdirAll(trash, 0o700); err != nil {
		return err
	}
	dst := filepath.Join(trash, sandboxID+"."+strconv.FormatInt(time.Now().UnixNano(), 10)+".img")
	if err := os.Rename(path, dst); err != nil {
		if errors.Is(err, syscall.EXDEV) {
			return os.Remove(path)
		}
		return err
	}
	kickScratchTrash()
	return nil
}

var scratchTrashKick = make(chan struct{}, 1)

func kickScratchTrash() {
	select {
	case scratchTrashKick <- struct{}{}:
	default:
	}
}

// scratchTrashLoop deletes trashed scratch files one at a time, off every
// request path. The trash directory is the queue, so a crash mid-delete is
// finished on the next start.
func scratchTrashLoop() {
	kickScratchTrash()
	for range scratchTrashKick {
		entries, err := os.ReadDir(filepath.Join(dataRoot, scratchTrashDirName))
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".img") {
				continue
			}
			p := filepath.Join(dataRoot, scratchTrashDirName, e.Name())
			if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
				log.Printf("[scratch] trash %s: %v", e.Name(), err)
			}
		}
	}
}

// scratchFileReport is one heartbeat `scratchDisks` entry.
type scratchFileReport struct {
	SandboxID      string `json:"sandboxId"`
	AllocatedBytes int64  `json:"allocatedBytes"`
	SizeBytes      int64  `json:"sizeBytes"`
}

// scratchReport lists every scratch file on this host. ok is false when the
// directory exists but cannot be read: the caller then sends nothing, because
// an empty list tells the control plane this host holds none.
func scratchReport() (files []scratchFileReport, ok bool) {
	entries, err := os.ReadDir(scratchDir())
	if err != nil {
		if os.IsNotExist(err) {
			return []scratchFileReport{}, true
		}
		return nil, false
	}
	files = []scratchFileReport{}
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".img") {
			continue
		}
		id := strings.TrimSuffix(name, ".img")
		if !scratchIDRe.MatchString(id) {
			continue
		}
		p := filepath.Join(scratchDir(), name)
		fi, err := os.Stat(p)
		if err != nil {
			continue
		}
		files = append(files, scratchFileReport{SandboxID: id, AllocatedBytes: allocatedBytes(p), SizeBytes: fi.Size()})
	}
	sort.Slice(files, func(i, j int) bool { return files[i].SandboxID < files[j].SandboxID })
	return files, true
}

// scratchApplyDrops deletes the files the control plane says are no longer
// any sandbox's here. Never one this host runs or is working on.
func scratchApplyDrops(ids []string) {
	for _, id := range ids {
		if sandboxBusy(id) {
			continue
		}
		if err := scratchDelete(id); err != nil {
			log.Printf("[scratch] drop %s: %v", id, err)
			continue
		}
		log.Printf("[scratch] dropped %s's scratch disk (control plane: no longer needed here)", id)
	}
}

// evictableScratch asks the control plane which stopped sandboxes' scratch
// files this host may delete, oldest stop first. A var so tests can answer.
var evictableScratch = func(limit int) ([]string, error) {
	var out struct {
		Scratch []struct {
			SandboxID string `json:"sandboxId"`
		} `json:"scratch"`
	}
	if err := postJSON(fmt.Sprintf("/internal/hosts/%s/evictable-scratch", hostID), map[string]any{"limit": limit}, &out); err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(out.Scratch))
	for _, s := range out.Scratch {
		ids = append(ids, s.SandboxID)
	}
	return ids, nil
}

// reportScratchEvicted tells the control plane which files were evicted, so
// they stop billing now. A var so tests can observe it.
var reportScratchEvicted = func(ids []string) error {
	return postJSON(fmt.Sprintf("/internal/hosts/%s/scratch/evicted", hostID), map[string]any{"sandboxIds": ids}, nil)
}

// scratchDiskUsedPct is dataDiskUsedPct; a var so tests can set the pressure.
var scratchDiskUsedPct = dataDiskUsedPct

// evictScratchUnderPressure deletes stopped sandboxes' scratch files, oldest
// stop first, until the data disk is back under the target or none is left.
// Scratch is rebuildable by definition; a running sandbox's is never touched.
func evictScratchUnderPressure() (n int, freed int64) {
	ids, err := evictableScratch(50)
	if err != nil {
		log.Printf("[scratch] evictable query failed: %v", err)
		return 0, 0
	}
	var evicted []string
	for _, id := range ids {
		if pct, ok := scratchDiskUsedPct(); ok && pct < diskPressureTargetPct {
			break
		}
		if sandboxBusy(id) {
			continue
		}
		b := allocatedBytes(scratchPath(id))
		if err := scratchDelete(id); err != nil {
			log.Printf("[scratch] evict %s: %v", id, err)
			continue
		}
		evicted = append(evicted, id)
		n++
		freed += b
	}
	if len(evicted) > 0 {
		if err := reportScratchEvicted(evicted); err != nil {
			log.Printf("[scratch] report evicted: %v (the next heartbeat reports them missing)", err)
		}
	}
	return n, freed
}
