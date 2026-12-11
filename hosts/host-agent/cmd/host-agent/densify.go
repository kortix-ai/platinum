package main

// densify.go: a stateful template's rootfs made one extent, so a burst of
// restores stops queueing inside XFS.
//
// THE MEASUREMENT (Dev host h3, 2026-12-04, kernel 6.8, XFS reflink=1).
// restoreClone's clone= phase is cloneForkRootfs: `cp --reflink=always
// rootfs-template.ext4 <jail>/rootfs.ext4`. A capture's rootfs is a reflink of
// the capture VM's sparse ext4 image, so it keeps every hole: the node:22
// capture was 2 GiB apparent, 1.2 GiB allocated, 1,187 extents.
//   - One reflink of it took 56 ms. Eight at once took 591 ms of wall time, the
//     same as eight in a row (553 ms): reflinks of one source run one at a time
//     in the kernel, however many cloneGate admits.
//   - A 20-create burst on one host: clone= grew 50 → 1,290 ms with each
//     sandbox's place in line, and create p50 went from 468 ms (one at a time)
//     to 1,187 ms.
//   - A dense copy of the same bytes is 1 extent: one reflink 5 ms, twenty at
//     once 15 ms of wall time.
//
// So after a capture, and at boot for the captures already on the host, the
// agent writes a dense copy beside the rootfs and swaps it in. The bytes are the
// same; only the allocation changes.
//
// Costs and bounds:
//   - The holes become real blocks: (apparent − allocated) more disk per
//     capture, capped at densifyMaxExtra, and skipped when the data root would
//     fall under densifyMinFreeFrac free.
//   - One sequential write of the apparent size, at idle I/O priority under the
//     background heavy-op gate, one densify at a time per host.
//
// The swap is the only step that touches the live path, and it takes the same
// per-template lock a capture holds (snapTemplateLock "tplsnap:<name>"). It
// renames only when the rootfs is still the inode the copy read: a capture that
// replaced it meanwhile wins and the dense copy is dropped. A restore that
// opened the old inode keeps reading it; rename never disturbs an open file.
//
// The reaper ages captures by the rootfs's atime (snapshotLastTouched), so the
// dense file gets the original's atime and mtime back: a densify at boot must
// not make a capture nobody uses look used. The temporary name does not end in
// .ext4, so the reaper never reads it as a rootfs either.

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	densifyTmpName = ".rootfs-template.densify.tmp"
	// The largest rootfs densified: a 25 GiB capture exists in the fleet
	// (reaper.go), and writing that much on every host for one template is
	// not a trade this makes blindly.
	densifyMaxApparent = 16 << 30
	// The most new disk one densify may take: the holes it fills.
	densifyMaxExtra = 8 << 30
	// The data root keeps at least this fraction free after the dense copy.
	densifyMinFreeFrac = 0.20
)

var (
	errDensifySuperseded = errors.New("densify: the rootfs changed during the copy; a newer capture wins")
	// One densify at a time per host: each is a sequential write of GiBs.
	densifyMu sync.Mutex
	// The copy, a seam for tests: a dense, non-reflinked byte copy at idle
	// I/O priority (lowPrioBuildCommand: nice 10, ionice -c 3, pt-builds.slice).
	densifyCopy = func(src, dst string) ([]byte, error) {
		return lowPrioBuildCommand("cp", "--sparse=never", "--reflink=never", "--", src, dst).CombinedOutput()
	}
	// densifyStatfs reports the data root's free and total bytes, a seam for tests.
	densifyStatfs = func(dir string) (free, total uint64, err error) {
		var s syscall.Statfs_t
		if err := syscall.Statfs(dir, &s); err != nil {
			return 0, 0, err
		}
		return s.Bavail * uint64(s.Bsize), s.Blocks * uint64(s.Bsize), nil
	}
	// densifyBeforeSwap runs between the copy and the swap: a test seam for a
	// capture that lands mid-copy. nil in production.
	densifyBeforeSwap func()
)

// densifyTemplateRootfsAsync densifies a capture's rootfs in the background.
func densifyTemplateRootfsAsync(templateName, snapDir string) {
	go func() {
		defer guard("densifyTemplateRootfs")
		if _, err := densifyTemplateRootfs(templateName, filepath.Join(snapDir, "rootfs-template.ext4")); err != nil {
			log.Printf("[host-agent] densify %s: %v (restores keep the sparse rootfs)", templateName, err)
		}
	}()
}

// densifyTemplateRootfs replaces path with a dense copy of itself. It reports
// whether it swapped; (false, nil) is a deliberate skip (already dense, too big,
// not enough disk, or the file is gone).
func densifyTemplateRootfs(templateName, path string) (bool, error) {
	densifyMu.Lock()
	defer densifyMu.Unlock()

	orig, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, err
	}
	st, ok := orig.Sys().(*syscall.Stat_t)
	if !ok {
		return false, fmt.Errorf("densify: no stat_t for %s", path)
	}
	apparent := orig.Size()
	allocated := st.Blocks * 512
	if allocated >= apparent {
		return false, nil // no holes: nothing to fill
	}
	extra := apparent - allocated
	if apparent > densifyMaxApparent || extra > densifyMaxExtra {
		log.Printf("[host-agent] densify %s skipped: %d MiB apparent, %d MiB of holes (caps %d / %d MiB)",
			templateName, apparent>>20, extra>>20, densifyMaxApparent>>20, densifyMaxExtra>>20)
		return false, nil
	}
	dir := filepath.Dir(path)
	free, total, err := densifyStatfs(dir)
	if err != nil {
		return false, fmt.Errorf("densify: statfs %s: %w", dir, err)
	}
	if float64(free)-float64(extra) < densifyMinFreeFrac*float64(total) {
		log.Printf("[host-agent] densify %s skipped: %d MiB more would leave the data root under %.0f%% free (%d of %d MiB free)",
			templateName, extra>>20, densifyMinFreeFrac*100, free>>20, total>>20)
		return false, nil
	}
	// The original's times, read before the copy reads the file and may bump them.
	atime := time.Unix(0, st.Atim.Nano())
	mtime := orig.ModTime()

	tmp := filepath.Join(dir, densifyTmpName)
	_ = os.Remove(tmp) // a copy a crash left behind
	defer os.Remove(tmp)

	start := time.Now()
	if err := heavyOpBackground(func() error {
		if out, err := densifyCopy(path, tmp); err != nil {
			return fmt.Errorf("densify: copy: %w: %s", err, out)
		}
		return nil
	}); err != nil {
		return false, err
	}
	copyMs := time.Since(start).Milliseconds()

	dense, err := os.Stat(tmp)
	if err != nil {
		return false, fmt.Errorf("densify: stat copy: %w", err)
	}
	if dense.Size() != apparent {
		return false, fmt.Errorf("densify: copy is %d bytes, the rootfs %d", dense.Size(), apparent)
	}
	if err := fsyncPath(tmp); err != nil {
		return false, fmt.Errorf("densify: fsync copy: %w", err)
	}
	if err := os.Chmod(tmp, orig.Mode().Perm()); err != nil {
		return false, fmt.Errorf("densify: chmod: %w", err)
	}
	if err := os.Chown(tmp, int(st.Uid), int(st.Gid)); err != nil {
		return false, fmt.Errorf("densify: chown: %w", err)
	}
	if err := os.Chtimes(tmp, atime, mtime); err != nil {
		return false, fmt.Errorf("densify: chtimes: %w", err)
	}

	if densifyBeforeSwap != nil {
		densifyBeforeSwap()
	}
	mu, release := snapTemplateLock("tplsnap:" + templateName)
	mu.Lock()
	defer release()
	cur, err := os.Stat(path)
	if err != nil || !os.SameFile(cur, orig) || cur.Size() != orig.Size() || !cur.ModTime().Equal(mtime) {
		return false, errDensifySuperseded
	}
	if err := os.Rename(tmp, path); err != nil {
		return false, fmt.Errorf("densify: rename: %w", err)
	}
	if err := fsyncPath(dir); err != nil {
		log.Printf("[host-agent] densify %s: fsync %s after the rename: %v", templateName, dir, err)
	}
	log.Printf("[perf] densify %s apparent=%dMiB was_allocated=%dMiB copy=%dms",
		templateName, apparent>>20, allocated>>20, copyMs)
	return true, nil
}

// densifyWantedMarker sits in a capture's directory when its control plane asked
// for a dense rootfs (template.snapshot payload densify, the org's
// templateDensify). A capture without it is never rewritten: densify is off by
// default. A recapture recreates the directory, so the marker goes with it.
const densifyWantedMarker = "densify-wanted"

func markDensifyWanted(snapDir string) error {
	f, err := os.OpenFile(filepath.Join(snapDir, densifyWantedMarker), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return fsyncPath(snapDir)
}

func densifyWanted(snapDir string) bool {
	_, err := os.Stat(filepath.Join(snapDir, densifyWantedMarker))
	return err == nil
}

// browserTemplateDensifyOn reports whether a platform browser template's
// capture is densified whatever its org's flag says. Browser templates are
// platform templates (no org), so the control plane's templateDensify, per org
// or the platform's flags.template_densify, never reached them. Yet every
// browser create of every org restores from one, and their rootfs is the
// fragmented kind densify exists for. Prod 2026-12-11: a headless template of
// 2,338 extents took 144 ms per reflink (a dense one 4 ms), and during a burst
// on one us-east host the restores' clone= reached p95 1,727 ms, because the
// kernel runs the reflinks of one source one at a time.
//
// A capture made with the guest page cache kept (pageCacheKeptFile) is exactly
// such a template: the control plane keeps it only for platform browser
// templates (seedBaker keepsPageCache). The caps and the free-space floor of
// densifyTemplateRootfs still apply. PT_BROWSER_TEMPLATE_DENSIFY=off turns it off.
func browserTemplateDensifyOn() bool {
	return strings.TrimSpace(os.Getenv("PT_BROWSER_TEMPLATE_DENSIFY")) != "off"
}

// densifyDue reports whether the boot sweep densifies this capture: it asked
// (densifyWantedMarker), or it is a platform browser template
// (browserTemplateDensifyOn).
func densifyDue(snapDir string) bool {
	if densifyWanted(snapDir) {
		return true
	}
	if !browserTemplateDensifyOn() {
		return false
	}
	_, err := os.Stat(filepath.Join(snapDir, pageCacheKeptFile))
	return err == nil
}

// densifyAllTemplateRootfs densifies, one at a time, every capture on the host
// that is due (densifyDue): a copy a restart cut short is finished, a browser
// template captured before browserTemplateDensifyOn existed is densified, and
// one already dense is left alone. Run once at boot after the page-cache warm.
func densifyAllTemplateRootfs() {
	root := filepath.Join(dataRoot, "snapshot-templates")
	dirs, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, d := range dirs {
		if !d.IsDir() || !densifyDue(filepath.Join(root, d.Name())) {
			continue
		}
		if _, err := densifyTemplateRootfs(d.Name(), filepath.Join(root, d.Name(), "rootfs-template.ext4")); err != nil {
			log.Printf("[host-agent] densify %s at boot: %v", d.Name(), err)
		}
	}
}

// fsyncPath fsyncs a file or a directory by path.
func fsyncPath(p string) error {
	f, err := os.Open(p)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}
