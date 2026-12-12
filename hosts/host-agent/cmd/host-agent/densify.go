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
//     background heavy-op gate, one densify at a time per host, with O_DIRECT so
//     it never fills the page cache (densifyCopy).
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
	"sync"
	"syscall"
	"time"
)

const (
	densifyTmpName = ".rootfs-template.densify.tmp"
	// A private reflink of the rootfs the dense copy reads (densifySnapshot).
	densifySrcName = ".rootfs-template.densify.src"
	// The largest rootfs densified: a 25 GiB capture exists in the fleet
	// (reaper.go), and writing that much on every host for one template is
	// not a trade this makes blindly.
	densifyMaxApparent = 16 << 30
	// The most new disk one densify may take: the holes it fills. A browser
	// template's disk is 10 GiB with about 2.2 GiB written, 7.8 GiB of holes, so
	// 8 GiB skipped any browser capture with less than 2 GiB written.
	densifyMaxExtra = 12 << 30
	// The data root keeps at least this fraction free after the dense copy.
	densifyMinFreeFrac = 0.20
)

var (
	errDensifySuperseded = errors.New("densify: the rootfs changed during the copy; a newer capture wins")
	// One densify at a time per host: each is a sequential write of GiBs.
	densifyMu sync.Mutex
	// The copy, a seam for tests: a dense, non-reflinked byte copy at idle
	// I/O priority (lowPrioBuildCommand: nice 10, ionice -c 3, pt-builds.slice).
	// O_DIRECT both ways: ionice -c 3 does not reach page-cache writeback, so a
	// buffered copy of a 10 GiB image would push GiBs of dirty pages at normal
	// priority and evict the warmed memory images (warmSnapshotPageCache) the
	// next forks fault from. GNU dd reads holes as zeros (the copy is dense) and
	// drops O_DIRECT for a final block shorter than bs.
	//
	// The destination is allocated whole first (densifyPreallocate), and dd writes
	// into it without truncating: a bare O_DIRECT dd allocates one bs-sized extent
	// per write, and with other writers on the host those interleave. The lane's
	// gate (2026-12-11) found a densified browser rootfs of ~8.6 GiB in 540
	// extents, one per 16 MiB block, where one allocation takes the longest runs
	// the free space has.
	densifyCopy = func(src, dst string) ([]byte, error) {
		if err := densifyPreallocate(src, dst); err != nil {
			return nil, err
		}
		return lowPrioBuildCommand(append([]string{"dd"}, densifyDDArgs(src, dst)...)...).CombinedOutput()
	}
	// densifySnapshot reflinks the rootfs to a private file for the copy to read,
	// a seam for tests.
	// Through runReflink, like every reflink on the host (reflinkGate), as a
	// background one.
	densifySnapshot = func(src, dst string) ([]byte, error) {
		out, _, _, err := runReflink("densify-src "+filepath.Base(filepath.Dir(src)), true, "cp", "--reflink=always", "--", src, dst)
		return out, err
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

// densifyDDArgs is the dense copy's dd command line: notrunc keeps the allocation
// densifyPreallocate made, fsync makes it durable before the swap.
func densifyDDArgs(src, dst string) []string {
	return []string{"if=" + src, "of=" + dst, "bs=16M", "iflag=direct", "oflag=direct", "conv=notrunc,fsync", "status=none"}
}

// densifyPreallocate creates dst (empty) and allocates src's whole size for it
// in one fallocate, so the dense copy lands in as few extents as the data root's
// free space allows. A filesystem without fallocate leaves dst as dd would have
// made it (the copy still works, only in more extents).
func densifyPreallocate(src, dst string) error {
	st, err := os.Stat(src)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	if st.Size() == 0 {
		return nil
	}
	if err := syscall.Fallocate(int(f.Fd()), 0, 0, st.Size()); err != nil && err != syscall.EOPNOTSUPP {
		return fmt.Errorf("preallocating %d bytes for %s: %w", st.Size(), filepath.Base(dst), err)
	}
	return nil
}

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
	// Leftovers of a crashed run first: a preallocated copy holds the rootfs's
	// whole size, and the floor below must not count it (nor skip forever on it).
	tmp := filepath.Join(dir, densifyTmpName)
	_ = os.Remove(tmp)
	defer os.Remove(tmp)
	snap := filepath.Join(dir, densifySrcName)
	_ = os.Remove(snap)
	defer os.Remove(snap)
	free, total, err := densifyStatfs(dir)
	if err != nil {
		return false, fmt.Errorf("densify: statfs %s: %w", dir, err)
	}
	// The whole copy counts against the floor, not just the holes: clones still
	// share the old extents, so they are not freed by the swap.
	if float64(free)-float64(apparent) < densifyMinFreeFrac*float64(total) {
		log.Printf("[host-agent] densify %s skipped: %d MiB more would leave the data root under %.0f%% free (%d of %d MiB free)",
			templateName, apparent>>20, densifyMinFreeFrac*100, free>>20, total>>20)
		return false, nil
	}
	// The original's times, read before the copy reads the file and may bump them.
	atime := time.Unix(0, st.Atim.Nano())
	mtime := orig.ModTime()

	start := time.Now()
	if err := heavyOpBackground(func() error {
		// The dense copy reads a private reflink, never the live rootfs: a fork's
		// reflink of the rootfs takes its inode lock exclusively and would wait
		// out every in-flight idle-priority read of it (kernel 6.8). One reflink
		// here costs what one fork's clone does. Where the filesystem has no
		// reflink, the copy reads the rootfs itself, as before.
		from := path
		if _, err := densifySnapshot(path, snap); err == nil {
			from = snap
		} else {
			_ = os.Remove(snap)
		}
		if out, err := densifyCopy(from, tmp); err != nil {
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

// densifyAllTemplateRootfs densifies, one at a time, every capture on the host
// that asked for it (densifyWantedMarker): a copy a restart cut short is
// finished; one already dense is left alone. Run once at boot after the
// page-cache warm.
func densifyAllTemplateRootfs() {
	root := filepath.Join(dataRoot, "snapshot-templates")
	dirs, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, d := range dirs {
		if !d.IsDir() || !densifyWanted(filepath.Join(root, d.Name())) {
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
