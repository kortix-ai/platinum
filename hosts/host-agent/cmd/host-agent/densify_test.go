package main

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// A sparse "rootfs": data at three places, holes between. Returns its bytes.
func writeSparseRootfs(t *testing.T, path string, size int64) []byte {
	t.Helper()
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := f.Truncate(size); err != nil {
		t.Fatal(err)
	}
	for _, off := range []int64{0, size / 2, size - 128<<10} {
		if _, err := f.WriteAt(bytes.Repeat([]byte{byte(off>>16) | 1}, 128<<10), off); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.Sync(); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func densifyAllocated(t *testing.T, path string) (apparent, allocated int64) {
	t.Helper()
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return fi.Size(), fi.Sys().(*syscall.Stat_t).Blocks * 512
}

// Plain cp for the tests: no nice/ionice/systemd-run around it.
func useTestDensifySeams(t *testing.T, free uint64) {
	t.Helper()
	oc, os_, ob, osn := densifyCopy, densifyStatfs, densifyBeforeSwap, densifySnapshot
	densifyCopy = func(src, dst string) ([]byte, error) {
		// As production: the destination is preallocated (0600) before the copy writes it.
		if err := densifyPreallocate(src, dst); err != nil {
			return nil, err
		}
		return exec.Command("cp", "--sparse=never", "--reflink=never", "--", src, dst).CombinedOutput()
	}
	densifyStatfs = func(string) (uint64, uint64, error) { return free, 100 << 30, nil }
	t.Cleanup(func() { densifyCopy, densifyStatfs, densifyBeforeSwap, densifySnapshot = oc, os_, ob, osn })
}

func TestDensifyFillsTheHolesKeepsTheBytesModeAndTimes(t *testing.T) {
	useTestDensifySeams(t, 90<<30)
	dir := t.TempDir()
	path := filepath.Join(dir, "rootfs-template.ext4")
	want := writeSparseRootfs(t, path, 16<<20)
	if app, alloc := densifyAllocated(t, path); alloc >= app {
		t.Skipf("this filesystem does not keep holes (%d of %d bytes allocated)", alloc, app)
	}
	// Explicit, so the check does not depend on the umask the test runs under.
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-30 * 24 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(path, old, old); err != nil {
		t.Fatal(err)
	}

	swapped, err := densifyTemplateRootfs("stateful-tpl_test", path)
	if err != nil || !swapped {
		t.Fatalf("densify = %v, %v; want a swap", swapped, err)
	}
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	// Times first: reading the bytes below may move the atime.
	st := fi.Sys().(*syscall.Stat_t)
	if !fi.ModTime().Equal(old) || !time.Unix(0, st.Atim.Nano()).Equal(old) {
		t.Fatalf("times mtime=%v atime=%v, want both %v: the reaper ages captures by atime", fi.ModTime(), time.Unix(0, st.Atim.Nano()), old)
	}
	if fi.Mode().Perm() != 0o644 {
		t.Fatalf("mode %v, want 0644", fi.Mode().Perm())
	}
	if app, alloc := densifyAllocated(t, path); alloc < app {
		t.Fatalf("still sparse after densify: %d of %d bytes allocated", alloc, app)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatal("densify changed the rootfs's bytes")
	}
	if _, err := os.Stat(filepath.Join(dir, densifyTmpName)); !os.IsNotExist(err) {
		t.Fatalf("the temporary copy is still there: %v", err)
	}
}

func TestDensifyNeverReplacesACaptureThatLandedDuringTheCopy(t *testing.T) {
	useTestDensifySeams(t, 90<<30)
	dir := t.TempDir()
	path := filepath.Join(dir, "rootfs-template.ext4")
	writeSparseRootfs(t, path, 16<<20)
	if app, alloc := densifyAllocated(t, path); alloc >= app {
		t.Skip("this filesystem does not keep holes")
	}
	newer := []byte("a newer capture")
	densifyBeforeSwap = func() {
		// What snapshotTemplate does: a new file at the same path.
		tmp := filepath.Join(dir, "newer")
		if err := os.WriteFile(tmp, newer, 0o644); err != nil {
			t.Error(err)
		}
		if err := os.Rename(tmp, path); err != nil {
			t.Error(err)
		}
	}

	swapped, err := densifyTemplateRootfs("stateful-tpl_test", path)
	if swapped || err != errDensifySuperseded {
		t.Fatalf("densify = %v, %v; want no swap and errDensifySuperseded", swapped, err)
	}
	if got, _ := os.ReadFile(path); !bytes.Equal(got, newer) {
		t.Fatalf("the newer capture was overwritten: %q", got)
	}
	if _, err := os.Stat(filepath.Join(dir, densifyTmpName)); !os.IsNotExist(err) {
		t.Fatalf("the temporary copy is still there: %v", err)
	}
}

func TestDensifySkipsWhenTheDataRootWouldRunLow(t *testing.T) {
	// 100 GiB disk, 20 GiB free: 16 MiB more leaves it just under the 20% floor.
	useTestDensifySeams(t, 20<<30)
	dir := t.TempDir()
	path := filepath.Join(dir, "rootfs-template.ext4")
	writeSparseRootfs(t, path, 16<<20)
	before, _ := os.Stat(path)
	if swapped, err := densifyTemplateRootfs("stateful-tpl_test", path); swapped || err != nil {
		t.Fatalf("densify = %v, %v; want a skip", swapped, err)
	}
	after, _ := os.Stat(path)
	if !os.SameFile(before, after) {
		t.Fatal("a skipped densify replaced the rootfs")
	}
}

// Over the caps the holes are never filled; an all-hole rootfs has no data to
// compact either.
func TestDensifyNeverFillsTheHolesOfARootfsOverTheCaps(t *testing.T) {
	useTestDensifySeams(t, 90<<30)
	path := filepath.Join(t.TempDir(), "rootfs-template.ext4")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	// All hole: 17 GiB apparent, nothing written, nothing allocated.
	if err := f.Truncate(densifyMaxApparent + 1<<30); err != nil {
		t.Fatal(err)
	}
	f.Close()
	if swapped, err := densifyTemplateRootfs("stateful-tpl_test", path); swapped || err != nil {
		t.Fatalf("densify = %v, %v; want a skip", swapped, err)
	}
	if app, alloc := densifyAllocated(t, path); alloc >= app {
		t.Fatal("a skipped densify filled the holes")
	}
}

func TestDensifyLeavesADenseRootfsAlone(t *testing.T) {
	useTestDensifySeams(t, 90<<30)
	path := filepath.Join(t.TempDir(), "rootfs-template.ext4")
	if err := os.WriteFile(path, bytes.Repeat([]byte{7}, 1<<20), 0o644); err != nil {
		t.Fatal(err)
	}
	before, _ := os.Stat(path)
	if swapped, err := densifyTemplateRootfs("stateful-tpl_test", path); swapped || err != nil {
		t.Fatalf("densify = %v, %v; want no work", swapped, err)
	}
	after, _ := os.Stat(path)
	if !os.SameFile(before, after) {
		t.Fatal("a dense rootfs was rewritten")
	}
}

// Densify is off by default: the boot sweep rewrites only a capture whose
// control plane asked for it (densifyWantedMarker, compactWantedMarker), and
// leaves every other capture byte for byte and extent for extent as it was. A
// compact-only capture keeps its holes.
func TestDensifyBootSweepTouchesOnlyCapturesThatAskedForIt(t *testing.T) {
	useTestDensifySeams(t, 50<<30)
	old := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = old })
	root := filepath.Join(dataRoot, "snapshot-templates")
	asked, plain, compact := filepath.Join(root, "tpl-asked"), filepath.Join(root, "tpl-plain"), filepath.Join(root, "tpl-compact")
	for _, d := range []string{asked, plain, compact} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	const size = 64 << 20
	wantAsked := writeSparseRootfs(t, filepath.Join(asked, "rootfs-template.ext4"), size)
	wantPlain := writeSparseRootfs(t, filepath.Join(plain, "rootfs-template.ext4"), size)
	wantCompact := writeSparseRootfs(t, filepath.Join(compact, "rootfs-template.ext4"), size)
	_, plainAllocBefore := densifyAllocated(t, filepath.Join(plain, "rootfs-template.ext4"))
	if plainAllocBefore >= size {
		t.Skip("this filesystem does not keep holes")
	}
	if err := markDensifyWanted(asked); err != nil {
		t.Fatal(err)
	}
	if err := markCompactWanted(compact); err != nil {
		t.Fatal(err)
	}

	densifyAllTemplateRootfs()

	if _, alloc := densifyAllocated(t, filepath.Join(asked, "rootfs-template.ext4")); alloc < size {
		t.Fatalf("the capture that asked was not densified: %d of %d bytes allocated", alloc, size)
	}
	if _, alloc := densifyAllocated(t, filepath.Join(plain, "rootfs-template.ext4")); alloc != plainAllocBefore {
		t.Fatalf("a capture that did not ask was rewritten: allocated %d, was %d", alloc, plainAllocBefore)
	}
	if _, alloc := densifyAllocated(t, filepath.Join(compact, "rootfs-template.ext4")); alloc >= size {
		t.Fatalf("a compact-only capture was made dense: %d of %d bytes allocated", alloc, size)
	}
	for path, want := range map[string][]byte{filepath.Join(asked, "rootfs-template.ext4"): wantAsked, filepath.Join(plain, "rootfs-template.ext4"): wantPlain,
		filepath.Join(compact, "rootfs-template.ext4"): wantCompact} {
		got, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("%s: bytes changed (err %v)", path, err)
		}
	}
}

// residentPages counts the pages of path that sit in the page cache (mincore on
// a read-only mapping, which faults nothing in).
func residentPages(t *testing.T, path string) (resident, total int) {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		t.Fatal(err)
	}
	m, err := unix.Mmap(int(f.Fd()), 0, int(fi.Size()), unix.PROT_READ, unix.MAP_SHARED)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Munmap(m)
	page := os.Getpagesize()
	vec := make([]byte, (len(m)+page-1)/page)
	if _, _, errno := unix.Syscall(unix.SYS_MINCORE, uintptr(unsafe.Pointer(&m[0])), uintptr(len(m)), uintptr(unsafe.Pointer(&vec[0]))); errno != 0 {
		t.Fatal(errno)
	}
	for _, v := range vec {
		if v&1 != 0 {
			resident++
		}
	}
	return resident, len(vec)
}

// The dense copy bypasses the page cache: ionice -c 3 does not reach writeback,
// so a buffered copy of a 10 GiB template would evict the warmed memory images
// the next forks fault from. The copy is still dense and byte-identical.
func TestDensifyCopyLeavesThePageCacheAlone(t *testing.T) {
	dir := t.TempDir()
	src, dst := filepath.Join(dir, "rootfs-template.ext4"), filepath.Join(dir, densifyTmpName)
	const size = 64 << 20
	want := writeSparseRootfs(t, src, size)
	if out, err := densifyCopy(src, dst); err != nil {
		if bytes.Contains(out, []byte("Invalid argument")) {
			t.Skipf("this filesystem refuses O_DIRECT: %s", out)
		}
		t.Fatalf("densifyCopy: %v: %s", err, out)
	}
	if res, total := residentPages(t, dst); res > total/8 {
		t.Fatalf("the copy left %d of its %d pages in the page cache: it did not bypass it", res, total)
	}
	if apparent, allocated := densifyAllocated(t, dst); allocated < apparent {
		t.Fatalf("the copy is not dense: %d of %d bytes allocated", allocated, apparent)
	}
	if got, err := os.ReadFile(dst); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("the copy's bytes differ (err %v)", err)
	}
}

// A browser template's disk (10 GiB apparent, about 2 GiB written) is within the
// caps: under 8 GiB of holes it was skipped every time with only a log line.
func TestDensifyTakesABrowserSizedRootfs(t *testing.T) {
	useTestDensifySeams(t, 500<<30)
	dir := t.TempDir()
	path := filepath.Join(dir, "rootfs-template.ext4")
	// 10 GiB apparent, 1 MiB written (not writeSparseRootfs: it reads the file back).
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(10 << 30); err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt(bytes.Repeat([]byte{7}, 1<<20), 0); err != nil {
		t.Fatal(err)
	}
	f.Close()
	if _, allocated := densifyAllocated(t, path); allocated >= 10<<30 {
		t.Skip("this filesystem does not keep holes")
	}
	copied := false
	densifyCopy = func(src, dst string) ([]byte, error) {
		copied = true
		return []byte("stub"), errors.New("stub copy")
	}
	swapped, err := densifyTemplateRootfs("stateful-tpl_browser", path)
	if !copied || swapped || err == nil {
		t.Fatalf("a 10 GiB browser rootfs was skipped before the copy (copied=%v swapped=%v err=%v)", copied, swapped, err)
	}
}

// The free-space floor counts the whole dense copy: right after the swap the
// clones still share the old extents, so the holes alone understate the cost.
func TestDensifyFloorCountsTheWholeCopy(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "rootfs-template.ext4")
	const size = 256 << 20 // 256 MiB apparent, 384 KiB written: holes 255.6 MiB
	writeSparseRootfs(t, path, size)
	if _, allocated := densifyAllocated(t, path); allocated >= size {
		t.Skip("this filesystem does not keep holes")
	}
	// 100 GiB total, floor 20 GiB, free 200 KiB short of floor + 256 MiB: taking
	// only the holes off would stay above the floor, taking the copy falls under.
	useTestDensifySeams(t, (20<<30)+(256<<20)-(200<<10))
	copied := false
	densifyCopy = func(src, dst string) ([]byte, error) { copied = true; return nil, errors.New("stub copy") }
	if swapped, err := densifyTemplateRootfs("stateful-tpl_test", path); swapped || err != nil || copied {
		t.Fatalf("a copy that would leave the data root under the floor went ahead (copied=%v swapped=%v err=%v)", copied, swapped, err)
	}
}

// A compact copy goes ahead where the dense floor (20%) would refuse it, down to its own 10% floor: prod OVH
// 2026-12-25 skipped every node22-us compaction at 83% used, and the burst queued on 1,810-extent images.
func TestCompactUsesItsOwnLowerFloor(t *testing.T) {
	if densifyCompactMinFreeFrac >= densifyMinFreeFrac {
		t.Fatalf("the compact floor (%v) must be below the dense floor (%v)", densifyCompactMinFreeFrac, densifyMinFreeFrac)
	}
	useTestDensifySeams(t, 15<<30) // 15 GiB free of 100 GiB: under the dense floor, over the compact one
	checkCompacts(t, compactTemplateRootfs)
}

func TestCompactStillStopsAtItsFloor(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "rootfs-template.ext4")
	writeFragmentedRootfs(t, path, 64<<20)
	useTestDensifySeams(t, (10<<30)-(1<<20)) // just under 10% of 100 GiB before the copy
	copied := false
	densifyCopy = func(src, dst string) ([]byte, error) { copied = true; return nil, errors.New("stub copy") }
	if swapped, err := compactTemplateRootfs("stateful-tpl_test", path); swapped || err != nil || copied {
		t.Fatalf("a compact copy that would leave the data root under its floor went ahead (copied=%v swapped=%v err=%v)", copied, swapped, err)
	}
}

// The dense copy reads a private reflink of the rootfs, never the live file: a
// fork's reflink of the rootfs waits out every in-flight read of its inode.
func TestDensifyCopiesFromAPrivateReflink(t *testing.T) {
	useTestDensifySeams(t, 50<<30)
	dir := t.TempDir()
	path := filepath.Join(dir, "rootfs-template.ext4")
	want := writeSparseRootfs(t, path, 32<<20)
	if _, allocated := densifyAllocated(t, path); allocated >= 32<<20 {
		t.Skip("this filesystem does not keep holes")
	}
	snapped := ""
	densifySnapshot = func(src, dst string) ([]byte, error) {
		snapped = src
		return exec.Command("cp", "--reflink=auto", "--", src, dst).CombinedOutput()
	}
	plainCopy := densifyCopy
	readFrom := ""
	densifyCopy = func(src, dst string) ([]byte, error) { readFrom = src; return plainCopy(src, dst) }
	swapped, err := densifyTemplateRootfs("stateful-tpl_test", path)
	if err != nil || !swapped {
		t.Fatalf("densify: swapped=%v err=%v", swapped, err)
	}
	if snapped != path || readFrom == path || filepath.Base(readFrom) != densifySrcName {
		t.Fatalf("the dense copy read %q (snapshot of %q): it must read a private reflink, not the live rootfs", readFrom, snapped)
	}
	if _, err := os.Stat(filepath.Join(dir, densifySrcName)); !os.IsNotExist(err) {
		t.Fatalf("the private reflink was left behind (stat: %v)", err)
	}
	if got, _ := os.ReadFile(path); !bytes.Equal(got, want) {
		t.Fatal("the densified rootfs's bytes differ")
	}
}

// The dense copy's destination is allocated whole before dd writes into it (and dd keeps that allocation), so it lands
// in as few extents as free space allows: a bare O_DIRECT dd allocated one extent per 16 MiB block (lane gate
// 2026-12-11: 540 extents for a ~8.6 GiB browser rootfs).
func TestDensifyPreallocatesTheWholeCopy(t *testing.T) {
	dir := t.TempDir()
	src, dst := filepath.Join(dir, "src.ext4"), filepath.Join(dir, "dst.ext4")
	const size = 48 << 20
	f, err := os.Create(src)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(size); err != nil { // sparse: no blocks at all
		t.Fatal(err)
	}
	f.Close()
	if err := densifyPreallocate(src, dst); err != nil {
		t.Fatal(err)
	}
	var st syscall.Stat_t
	if err := syscall.Stat(dst, &st); err != nil {
		t.Fatal(err)
	}
	if st.Size != size {
		t.Fatalf("preallocated size %d, want %d", st.Size, size)
	}
	if got := st.Blocks * 512; got < size {
		t.Skipf("this filesystem allocated %d of %d bytes (no fallocate here)", got, size)
	}
	// dd must write into that allocation, not truncate it.
	args := strings.Join(densifyDDArgs(src, dst), " ")
	if !strings.Contains(args, "conv=notrunc,fsync") || !strings.Contains(args, "of="+dst) {
		t.Fatalf("the dense copy's dd would truncate its preallocated destination: dd %s", args)
	}
}

// A copy a crash left behind holds the rootfs's whole size once preallocated: it is removed before the free-space floor
// is read, so it can never make every later densify skip for lack of space.
func TestDensifyRemovesALeftoverCopyBeforeTheFloor(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "rootfs-template.ext4")
	writeSparseRootfs(t, path, 64<<20)
	left := filepath.Join(dir, densifyTmpName)
	if err := os.WriteFile(left, []byte("crashed"), 0o600); err != nil {
		t.Fatal(err)
	}
	useTestDensifySeams(t, 100<<30)
	seen := false
	densifyStatfs = func(string) (uint64, uint64, error) {
		_, err := os.Stat(left)
		seen = os.IsNotExist(err)
		return 100 << 30, 100 << 30, nil
	}
	if _, err := densifyTemplateRootfs("t", path); err != nil {
		t.Fatal(err)
	}
	if !seen {
		t.Fatal("the leftover copy was still there when the free-space floor was read")
	}
}

// densifyOverTheCaps puts a 64 MiB test rootfs over the dense caps.
func densifyOverTheCaps(t *testing.T) {
	t.Helper()
	ma, me := densifyMaxApparent, densifyMaxExtra
	densifyMaxApparent, densifyMaxExtra = 32<<20, 16<<20
	t.Cleanup(func() { densifyMaxApparent, densifyMaxExtra = ma, me })
}

// writeFragmentedRootfs writes a sparse rootfs whose four data runs are
// fragmented the way a capture's are: each run is allocated 64 KiB at a time,
// alternating with another file, so each 64 KiB can be its own extent (ext4
// 2026-12-12: 79 extents in 4 runs). It skips the test where the filesystem
// keeps no holes or keeps the runs whole anyway. Returns the bytes and the runs.
func writeFragmentedRootfs(t *testing.T, path string, size int64) ([]byte, [][2]int64) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	other, err := os.Create(filepath.Join(t.TempDir(), "other"))
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	if err := f.Truncate(size); err != nil {
		t.Fatal(err)
	}
	runs := [][2]int64{{0, 1 << 20}, {size / 4, size/4 + 2<<20}, {size / 2, size/2 + 1<<20}, {size - 1<<20, size}}
	const blk = 64 << 10
	var at int64
	for _, r := range runs {
		for off := r[0]; off < r[1]; off += blk {
			if err := syscall.Fallocate(int(f.Fd()), 0, off, blk); err != nil {
				t.Skipf("no fallocate on this filesystem: %v", err)
			}
			if err := syscall.Fallocate(int(other.Fd()), 0, at, blk); err != nil {
				t.Fatal(err)
			}
			at += blk
		}
	}
	var data int64
	for _, r := range runs {
		// Bytes that differ with the offset: a run copied to the wrong place shows.
		b := make([]byte, r[1]-r[0])
		for i := range b {
			b[i] = byte((r[0] + int64(i)) * 2654435761 >> 13)
		}
		if _, err := f.WriteAt(b, r[0]); err != nil {
			t.Fatal(err)
		}
		data += r[1] - r[0]
	}
	if err := f.Sync(); err != nil {
		t.Fatal(err)
	}
	if _, alloc := densifyAllocated(t, path); alloc >= size {
		t.Skip("this filesystem does not keep holes")
	}
	if n, err := densifyExtents(path); err == nil && n <= densifyCompactLimit(len(runs), data) {
		t.Skipf("this filesystem kept the runs whole (%d extents): nothing to compact", n)
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b, runs
}

// Over the dense caps a fragmented rootfs is rewritten compact: the same bytes,
// size, holes and data runs in about one extent per run, with the original's
// mode and times, and a second pass leaves it alone (the boot sweep runs at
// every start). Prod 2026-12-12: a 20 GiB stateful rootfs with ~1,800 extents
// was skipped, and a 100-restore burst queued its reflinks to clone= p95 3,106 ms.
func TestDensifyCompactsAFragmentedRootfsOverTheCaps(t *testing.T) {
	useTestDensifySeams(t, 90<<30)
	densifyOverTheCaps(t)
	checkCompacts(t, densifyTemplateRootfs)
}

// compact-wanted (flags.template_compact, an org's templateCompact) compacts a
// rootfs under the caps too, where densify-wanted would fill its holes: the same
// copy, bytes, holes, runs, mode and times, about no disk beyond the data.
func TestCompactOnlyCompactsAFragmentedRootfsUnderTheCaps(t *testing.T) {
	useTestDensifySeams(t, 90<<30)
	if 64<<20 > densifyMaxApparent || 64<<20 > densifyMaxExtra {
		t.Fatal("the test rootfs must be under the dense caps")
	}
	checkCompacts(t, compactTemplateRootfs)
}

// checkCompacts runs rewrite on a fragmented 64 MiB rootfs and requires a compact
// copy: swapped in, holes and runs and bytes kept, at most densifyCompactLimit
// extents, the original's mode and times, and no rewrite on a second pass.
func checkCompacts(t *testing.T, rewrite func(templateName, path string) (bool, error)) {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "rootfs-template.ext4")
	const size = 64 << 20
	want, runs := writeFragmentedRootfs(t, path, size)
	var data int64
	for _, r := range runs {
		data += r[1] - r[0]
	}
	limit := densifyCompactLimit(len(runs), data)
	before, ferr := densifyExtents(path)
	if ferr != nil {
		t.Logf("no FIEMAP on this filesystem (%v): the extent counts are not asserted", ferr)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-30 * 24 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(path, old, old); err != nil {
		t.Fatal(err)
	}
	orig, _ := os.Stat(path)

	swapped, err := rewrite("stateful-tpl_big", path)
	if err != nil && strings.Contains(err.Error(), "Invalid argument") {
		t.Skipf("this filesystem refuses O_DIRECT: %v", err)
	}
	if err != nil || !swapped {
		t.Fatalf("densify = %v, %v; want a compact copy swapped in", swapped, err)
	}
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	// Times first: reading the bytes below may move the atime.
	st := fi.Sys().(*syscall.Stat_t)
	if !fi.ModTime().Equal(old) || !time.Unix(0, st.Atim.Nano()).Equal(old) {
		t.Fatalf("times mtime=%v atime=%v, want both %v: the reaper ages captures by atime", fi.ModTime(), time.Unix(0, st.Atim.Nano()), old)
	}
	if fi.Mode().Perm() != 0o644 || os.SameFile(fi, orig) {
		t.Fatalf("mode %v, replaced=%v; want 0644 and a new inode", fi.Mode().Perm(), !os.SameFile(fi, orig))
	}
	if apparent, alloc := densifyAllocated(t, path); apparent != size || alloc < data || alloc > data+1<<20 {
		t.Fatalf("%d bytes apparent, %d allocated; want %d and about %d: the holes must stay holes", apparent, alloc, int64(size), data)
	}
	if got, _, err := densifyDataRuns(path); err != nil || !slices.Equal(got, runs) {
		t.Fatalf("data runs %v (err %v), want %v", got, err, runs)
	}
	if ferr == nil {
		after, err := densifyExtents(path)
		if err != nil || after > limit {
			t.Fatalf("%d extents after compact (err %v), %d before: want at most %d for %d runs", after, err, before, limit, len(runs))
		}
		t.Logf("extents %d -> %d for %d data runs", before, after, len(runs))
		// Compact now: the boot sweep's next pass must not rewrite it.
		if again, err := rewrite("stateful-tpl_big", path); again || err != nil {
			t.Fatalf("second densify = %v, %v; want it left alone", again, err)
		}
		if cur, _ := os.Stat(path); !os.SameFile(cur, fi) {
			t.Fatal("a compact rootfs was rewritten")
		}
	}
	if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("compact changed the rootfs's bytes (err %v)", err)
	}
	if _, err := os.Stat(filepath.Join(dir, densifyTmpName)); !os.IsNotExist(err) {
		t.Fatalf("the temporary copy is still there: %v", err)
	}
}

// A capture that lands while the compact copy runs wins: the copy is dropped
// (errDensifySuperseded) and the new capture stays, as in dense mode.
func TestDensifyCompactNeverReplacesACaptureThatLandedDuringTheCopy(t *testing.T) {
	useTestDensifySeams(t, 90<<30)
	densifyOverTheCaps(t)
	dir := t.TempDir()
	path := filepath.Join(dir, "rootfs-template.ext4")
	writeFragmentedRootfs(t, path, 64<<20)
	newer := []byte("a newer capture")
	realCopy, copied := densifyCompactCopy, false
	t.Cleanup(func() { densifyCompactCopy = realCopy })
	densifyCompactCopy = func(src, dst string, size int64, runs [][2]int64) ([]byte, error) {
		out, err := realCopy(src, dst, size, runs)
		copied = true
		// What snapshotTemplate does: a new file at the same path.
		tmp := filepath.Join(dir, "newer")
		if err := os.WriteFile(tmp, newer, 0o644); err != nil {
			t.Error(err)
		}
		if err := os.Rename(tmp, path); err != nil {
			t.Error(err)
		}
		return out, err
	}

	swapped, err := densifyTemplateRootfs("stateful-tpl_big", path)
	if err != nil && strings.Contains(err.Error(), "Invalid argument") {
		t.Skipf("this filesystem refuses O_DIRECT: %v", err)
	}
	if !copied || swapped || err != errDensifySuperseded {
		t.Fatalf("densify copied=%v swapped=%v err=%v; want the copy dropped with errDensifySuperseded", copied, swapped, err)
	}
	if got, _ := os.ReadFile(path); !bytes.Equal(got, newer) {
		t.Fatalf("the newer capture was overwritten: %d bytes", len(got))
	}
	if _, err := os.Stat(filepath.Join(dir, densifyTmpName)); !os.IsNotExist(err) {
		t.Fatalf("the temporary copy is still there: %v", err)
	}
}

// The capture's marker picks the copy, after the capture and in the boot sweep
// alike (densifyCapture): densify-wanted is dense under the caps, compact-wanted
// is compact and never dense, both is dense (densify wins), neither is no work.
func TestDensifyCaptureFollowsItsMarker(t *testing.T) {
	useTestDensifySeams(t, 90<<30)
	dense, compactCopy := densifyCopy, densifyCompactCopy
	t.Cleanup(func() { densifyCompactCopy = compactCopy })
	var used []string
	densifyCopy = func(src, dst string) ([]byte, error) { used = append(used, "dense"); return dense(src, dst) }
	densifyCompactCopy = func(src, dst string, size int64, runs [][2]int64) ([]byte, error) {
		used = append(used, "compact")
		return compactCopy(src, dst, size, runs)
	}
	const size = 64 << 20 // under the dense caps
	for _, tc := range []struct {
		name    string
		markers []string
		want    string
	}{
		{"densify", []string{densifyWantedMarker}, "dense"},
		{"compact", []string{compactWantedMarker}, "compact"},
		{"both", []string{densifyWantedMarker, compactWantedMarker}, "dense"},
		{"neither", nil, ""},
	} {
		dir := t.TempDir()
		path := filepath.Join(dir, "rootfs-template.ext4")
		want, runs := writeFragmentedRootfs(t, path, size)
		var data int64
		for _, r := range runs {
			data += r[1] - r[0]
		}
		for _, m := range tc.markers {
			if err := markSnapDir(dir, m); err != nil {
				t.Fatal(err)
			}
		}
		orig, _ := os.Stat(path)
		used = nil
		swapped, err := densifyCapture("stateful-tpl_"+tc.name, dir)
		if err != nil && strings.Contains(err.Error(), "Invalid argument") {
			t.Skipf("this filesystem refuses O_DIRECT: %v", err)
		}
		if got := strings.Join(used, ","); err != nil || got != tc.want || swapped != (tc.want != "") {
			t.Fatalf("%s: copies %q, swapped=%v, err=%v; want %q", tc.name, got, swapped, err, tc.want)
		}
		_, alloc := densifyAllocated(t, path)
		switch tc.want {
		case "dense":
			if alloc < size {
				t.Fatalf("%s: %d of %d bytes allocated, want dense", tc.name, alloc, int64(size))
			}
		case "compact":
			if alloc < data || alloc > data+1<<20 {
				t.Fatalf("%s: %d bytes allocated for %d of data: compact-only must keep the holes", tc.name, alloc, data)
			}
		default:
			if cur, _ := os.Stat(path); !os.SameFile(cur, orig) {
				t.Fatalf("%s: a capture with no marker was rewritten", tc.name)
			}
		}
		if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, want) {
			t.Fatalf("%s: bytes changed (err %v)", tc.name, err)
		}
	}
}
