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
// COMPACT, for a rootfs over those caps (densifyMaxApparent, densifyMaxExtra),
// which dense mode skipped. Prod us-node1 2026-12-12 (EPYC, XFS on md RAID): a
// 100-restore burst from one stateful template, 20 GiB apparent, 1.6 GiB
// written, ~1,800 extents, spent clone= p50 1,320 ms / p95 3,106 ms. In log
// order the clones took 93, 186, 283, … 3,208 ms: one after another, ~100 ms
// each, ~55 µs an extent. A reflink walks extents, not holes, so the compact
// copy keeps every hole and gives each data run (SEEK_DATA/SEEK_HOLE) one
// allocation of its own: about one extent per run, and no disk beyond the data.
// A browser capture (pt-host-ams-4, 2026-12-11) had ~2,350 extents in ~37 data
// runs; a holes-kept copy of it had 54 extents and reflinked in 7-8 ms. On a
// loop XFS (reflink=1, 2026-12-12), a capture-shaped rootfs (20 GiB apparent,
// 1,597 MiB in 37 runs, CoW-fragmented to 1,734 extents) compacted to 37 extents
// in a 7.9 s copy: one FICLONE p50 172 → 2.6 ms, 32 at once p95 3,191 → 53 ms.
//
// COMPACT ONLY (compactWantedMarker: flags.template_compact or the org's
// templateCompact) asks for the compact copy at every size and never the dense
// one. It writes only the data and takes about no disk beyond it, where the
// dense copy fills up to 12 GiB of holes per capture per host, so it can be on
// for every org without that disk.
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
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	densifyTmpName = ".rootfs-template.densify.tmp"
	// A private reflink of the rootfs the dense copy reads (densifySnapshot).
	densifySrcName = ".rootfs-template.densify.src"
	// The data root keeps at least this fraction free after the dense copy.
	densifyMinFreeFrac = 0.20
	// A compact copy (allocated data only, about 1.6 GiB for a node template) keeps at least this fraction free.
	// Prod us-east OVH 2026-12-25 04:23Z: the page-cache re-bake of node22-us left the data root 83% used, the 20%
	// floor skipped all three compactions, the new images kept 1,810 extents, and the 09:00Z burst of 50 restores
	// queued on their extent maps: restoreClone p90 850 -> 1,576 ms (clone 2 -> 471 ms). The host cordons at 90%
	// used (disk_pressure), so 10% still leaves the host's own floor intact.
	densifyCompactMinFreeFrac = 0.10
	// A compact copy may have one extent per data run, plus one per 32 MiB of
	// data (the mean extent the dense copy's lane check allows, extent_limit in
	// checks_browsers_dense_template.py: fragmented free space can split a run),
	// plus one. A rootfs already within that is left alone, so the boot sweep
	// never rewrites a compacted capture again (densifyCompactLimit).
	densifyCompactExtentBytes = 32 << 20
)

var (
	// The largest rootfs densified: a 25 GiB capture exists in the fleet
	// (reaper.go), and writing that much on every host for one template is
	// not a trade this makes blindly. Over it a rootfs is compacted instead, and
	// it caps the data a compact copy writes. Vars only so tests can go over them.
	densifyMaxApparent int64 = 16 << 30
	// The most new disk one densify may take: the holes it fills. A browser
	// template's disk is 10 GiB with about 2.2 GiB written, 7.8 GiB of holes, so
	// 8 GiB skipped any browser capture with less than 2 GiB written.
	densifyMaxExtra int64 = 12 << 30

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
	// densifyCompactCopy writes src's data runs into dst at the same offsets and
	// leaves every hole a hole (compact mode), a seam for tests. Each run is
	// allocated whole first (densifyAllocateRuns), then the dense copy's dd fills
	// it: O_DIRECT both ways, at idle priority, one dd per run in one shell that
	// reads the runs on stdin (a capture's run list can outgrow one argv string).
	// Never cp or copy_file_range: on XFS either may share src's extents, which
	// is the fragmentation this removes.
	densifyCompactCopy = func(src, dst string, size int64, runs [][2]int64) ([]byte, error) {
		if err := densifyAllocateRuns(dst, size, runs); err != nil {
			return nil, err
		}
		var in strings.Builder
		for _, r := range runs {
			// An O_DIRECT read needs a block-aligned length. Only a run that ends
			// at an unaligned EOF lacks one, and dd stops at EOF.
			fmt.Fprintf(&in, "%d %d\n", r[0], (r[1]-r[0]+4095)&^4095)
		}
		cmd := lowPrioBuildCommand("sh", "-c", densifyCompactScript, "sh", src, dst)
		cmd.Stdin = strings.NewReader(in.String())
		return cmd.CombinedOutput()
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

// densifyCompactScript copies each "<offset> <length>" line of stdin from $1 to
// $2 at that offset, with the dense copy's dd flags plus byte offsets. GNU dd
// writes a run's last block, when shorter than bs, without O_DIRECT, then drops
// it from the page cache and fsyncs: never more than 16 MiB of page cache.
const densifyCompactScript = `while read -r off len; do ` +
	`dd if="$1" of="$2" bs=16M iflag=direct,skip_bytes,count_bytes oflag=direct,seek_bytes ` +
	`skip="$off" seek="$off" count="$len" conv=notrunc status=none || exit 1; done`

// densifyAllocateRuns creates dst at size, all hole, and allocates each data run
// in one fallocate (mode 0): XFS gives the run the longest free extent it has,
// where a dd allocating as it writes interleaves with every other writer (the
// dense copy's 540 extents, 2026-12-11). A filesystem without fallocate leaves
// the allocation to dd (the copy still works, only in more extents).
func densifyAllocateRuns(dst string, size int64, runs [][2]int64) error {
	f, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := f.Truncate(size); err != nil {
		return err
	}
	for _, r := range runs {
		if err := syscall.Fallocate(int(f.Fd()), 0, r[0], r[1]-r[0]); err == syscall.EOPNOTSUPP {
			return nil
		} else if err != nil {
			return fmt.Errorf("allocating %d bytes at %d for %s: %w", r[1]-r[0], r[0], filepath.Base(dst), err)
		}
	}
	return nil
}

// densifyDataRuns lists path's data as [start, end) runs (SEEK_DATA/SEEK_HOLE)
// and their total bytes. A filesystem without holes reports one run, the file.
func densifyDataRuns(path string) (runs [][2]int64, data int64, err error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, 0, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, 0, err
	}
	fd := int(f.Fd())
	for off := int64(0); off < fi.Size(); {
		start, err := unix.Seek(fd, off, unix.SEEK_DATA)
		if errors.Is(err, unix.ENXIO) {
			break // a hole from off to the end
		}
		if err != nil {
			return nil, 0, err
		}
		end, err := unix.Seek(fd, start, unix.SEEK_HOLE)
		if err != nil {
			return nil, 0, err
		}
		if end <= start {
			return nil, 0, fmt.Errorf("SEEK_HOLE from %d answered %d", start, end)
		}
		runs = append(runs, [2]int64{start, end})
		data += end - start
		off = end
	}
	return runs, data, nil
}

// densifyExtents counts path's extents with FIEMAP: what a fork's reflink of it
// walks, ~55 µs each on the hosts. An extent count of 0 asks the kernel only to
// count; FIEMAP_FLAG_SYNC (1) maps data still in the page cache too.
func densifyExtents(path string) (int, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	// struct fiemap without its extent array.
	hdr := struct {
		start, length                  uint64
		flags, mapped, count, reserved uint32
	}{length: ^uint64(0), flags: 1}
	const fsIocFiemap = 0xc020660b // FS_IOC_FIEMAP: x/sys/unix has no wrapper
	if _, _, errno := unix.Syscall(unix.SYS_IOCTL, f.Fd(), fsIocFiemap, uintptr(unsafe.Pointer(&hdr))); errno != 0 {
		return 0, errno
	}
	return int(hdr.mapped), nil
}

// densifyCompactLimit is the most extents a compact copy of runs data runs
// holding data bytes may have (densifyCompactExtentBytes).
func densifyCompactLimit(runs int, data int64) int {
	return runs + int(data/densifyCompactExtentBytes) + 1
}

// densifyTemplateRootfsAsync densifies a capture's rootfs in the background, as
// its marker asks (densifyCapture).
func densifyTemplateRootfsAsync(templateName, snapDir string) {
	go func() {
		defer guard("densifyTemplateRootfs")
		if _, err := densifyCapture(templateName, snapDir); err != nil {
			log.Printf("[host-agent] densify %s: %v (restores keep the sparse rootfs)", templateName, err)
		}
	}()
}

// densifyCapture rewrites a capture's rootfs as its marker asks: densify-wanted
// is dense under the caps and compact over them, compact-wanted is compact at
// every size and never dense. densify-wanted wins where both are; neither is no
// work.
func densifyCapture(templateName, snapDir string) (bool, error) {
	path := filepath.Join(snapDir, "rootfs-template.ext4")
	switch {
	case densifyWanted(snapDir):
		return densifyTemplateRootfs(templateName, path)
	case compactWanted(snapDir):
		return compactTemplateRootfs(templateName, path)
	}
	return false, nil
}

// densifyTemplateRootfs replaces path with a dense copy of itself, or a compact
// one over the dense caps. It reports whether it swapped; (false, nil) is a
// deliberate skip (already dense or compact, too much data, not enough disk, or
// the file is gone).
func densifyTemplateRootfs(templateName, path string) (bool, error) {
	return densifyRootfs(templateName, path, false)
}

// compactTemplateRootfs replaces path with a compact copy of itself at any size:
// holes kept, never dense, so it costs about no disk beyond the data it writes
// (compact-wanted: flags.template_compact, the org's templateCompact).
func compactTemplateRootfs(templateName, path string) (bool, error) {
	return densifyRootfs(templateName, path, true)
}

func densifyRootfs(templateName, path string, compactOnly bool) (bool, error) {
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
	// Over the caps, or when only compact was asked for, the holes stay and
	// only the data is rewritten.
	compact := compactOnly || apparent > densifyMaxApparent || extra > densifyMaxExtra
	var runs [][2]int64
	var data int64
	extentsBefore := -1 // -1: no FIEMAP here
	if compact {
		if runs, data, err = densifyDataRuns(path); err != nil {
			return false, fmt.Errorf("densify: data runs: %w", err)
		}
		// More data than blocks is a filesystem that reports no holes: the
		// copy would be dense.
		if data > allocated || data > densifyMaxApparent {
			log.Printf("[host-agent] densify %s skipped: %d MiB apparent, %d MiB of data, %d MiB allocated (compact writes the data, at most %d MiB)",
				templateName, apparent>>20, data>>20, allocated>>20, densifyMaxApparent>>20)
			return false, nil
		}
		if len(runs) == 0 {
			return false, nil // all hole: nothing to rewrite
		}
		if n, err := densifyExtents(path); err == nil {
			if limit := densifyCompactLimit(len(runs), data); n <= limit {
				// A rewrite gains nothing. Said, so a capture that needed no
				// rewrite reads differently from one never looked at.
				log.Printf("[host-agent] densify %s already compact: %d extents for %d data runs (at most %d)",
					templateName, n, len(runs), limit)
				return false, nil
			}
			extentsBefore = n
		}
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
	// share the old extents, so they are not freed by the swap. A compact copy
	// allocates only what the rootfs has allocated.
	need, floor := apparent, densifyMinFreeFrac
	if compact {
		need, floor = allocated, densifyCompactMinFreeFrac
	}
	if float64(free)-float64(need) < floor*float64(total) {
		log.Printf("[host-agent] densify %s skipped: %d MiB more would leave the data root under %.0f%% free (%d of %d MiB free)",
			templateName, need>>20, floor*100, free>>20, total>>20)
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
		// A private reflink has path's data runs; were path replaced since
		// they were read, the swap below refuses the copy.
		if compact {
			if out, err := densifyCompactCopy(from, tmp, apparent, runs); err != nil {
				return fmt.Errorf("densify: compact copy: %w: %s", err, out)
			}
			return nil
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
	extentsAfter := -1
	if compact {
		// The same data runs, or a run was not written whole: an allocated,
		// unwritten range reads as a hole. Then the extents the copy is for.
		got, _, err := densifyDataRuns(tmp)
		if err != nil {
			return false, fmt.Errorf("densify: data runs of the copy: %w", err)
		}
		if !slices.Equal(got, runs) {
			return false, fmt.Errorf("densify: the compact copy has %d data runs, the rootfs %d: not the same data", len(got), len(runs))
		}
		if n, err := densifyExtents(tmp); err == nil {
			if limit := densifyCompactLimit(len(runs), data); n > limit {
				return false, fmt.Errorf("densify: the compact copy has %d extents for %d data runs (at most %d): the data root's free space is too fragmented",
					n, len(runs), limit)
			}
			extentsAfter = n
		}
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
	if compact {
		log.Printf("[perf] densify %s mode=compact apparent=%dMiB data=%dMiB runs=%d extents=%d->%d copy=%dms",
			templateName, apparent>>20, data>>20, len(runs), extentsBefore, extentsAfter, copyMs)
		return true, nil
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

// compactWantedMarker sits there instead when the control plane asked for a
// compact rootfs only (payload compact, flags.template_compact or the org's
// templateCompact): every hole kept at any size, never dense, so about no disk
// beyond the data. A file of its own, not densify-wanted with other contents: an
// agent older than it reads densify-wanted by its presence and would fill the
// holes, where it never looks at this one.
const compactWantedMarker = "compact-wanted"

func markDensifyWanted(snapDir string) error { return markSnapDir(snapDir, densifyWantedMarker) }

func markCompactWanted(snapDir string) error { return markSnapDir(snapDir, compactWantedMarker) }

func markSnapDir(snapDir, marker string) error {
	f, err := os.OpenFile(filepath.Join(snapDir, marker), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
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

func compactWanted(snapDir string) bool {
	_, err := os.Stat(filepath.Join(snapDir, compactWantedMarker))
	return err == nil
}

// densifyAllTemplateRootfs densifies, one at a time, every capture on the host
// that asked for it (densifyWantedMarker or compactWantedMarker): a copy a
// restart cut short is finished; one already dense or compact is left alone.
// Run once at boot after the page-cache warm.
func densifyAllTemplateRootfs() {
	root := filepath.Join(dataRoot, "snapshot-templates")
	dirs, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, d := range dirs {
		if !d.IsDir() {
			continue
		}
		if _, err := densifyCapture(d.Name(), filepath.Join(root, d.Name())); err != nil {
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
