package main

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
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
	oc, os_, ob := densifyCopy, densifyStatfs, densifyBeforeSwap
	densifyCopy = func(src, dst string) ([]byte, error) {
		return exec.Command("cp", "--sparse=never", "--reflink=never", "--", src, dst).CombinedOutput()
	}
	densifyStatfs = func(string) (uint64, uint64, error) { return free, 100 << 30, nil }
	t.Cleanup(func() { densifyCopy, densifyStatfs, densifyBeforeSwap = oc, os_, ob })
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

func TestDensifySkipsARootfsOverTheSizeCaps(t *testing.T) {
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
// control plane asked for it (densifyWantedMarker), and leaves every other
// capture byte for byte and extent for extent as it was.
func TestDensifyBootSweepTouchesOnlyCapturesThatAskedForIt(t *testing.T) {
	useTestDensifySeams(t, 50<<30)
	old := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = old })
	root := filepath.Join(dataRoot, "snapshot-templates")
	asked, plain := filepath.Join(root, "tpl-asked"), filepath.Join(root, "tpl-plain")
	for _, d := range []string{asked, plain} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	const size = 64 << 20
	wantAsked := writeSparseRootfs(t, filepath.Join(asked, "rootfs-template.ext4"), size)
	wantPlain := writeSparseRootfs(t, filepath.Join(plain, "rootfs-template.ext4"), size)
	_, plainAllocBefore := densifyAllocated(t, filepath.Join(plain, "rootfs-template.ext4"))
	if plainAllocBefore >= size {
		t.Skip("this filesystem does not keep holes")
	}
	if err := markDensifyWanted(asked); err != nil {
		t.Fatal(err)
	}

	densifyAllTemplateRootfs()

	if _, alloc := densifyAllocated(t, filepath.Join(asked, "rootfs-template.ext4")); alloc < size {
		t.Fatalf("the capture that asked was not densified: %d of %d bytes allocated", alloc, size)
	}
	if _, alloc := densifyAllocated(t, filepath.Join(plain, "rootfs-template.ext4")); alloc != plainAllocBefore {
		t.Fatalf("a capture that did not ask was rewritten: allocated %d, was %d", alloc, plainAllocBefore)
	}
	for path, want := range map[string][]byte{filepath.Join(asked, "rootfs-template.ext4"): wantAsked, filepath.Join(plain, "rootfs-template.ext4"): wantPlain} {
		got, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("%s: bytes changed (err %v)", path, err)
		}
	}
}

// A platform browser template (a capture made with the guest page cache kept)
// is densified at boot though it never asked: browser templates have no org, so
// templateDensify never reached them. PT_BROWSER_TEMPLATE_DENSIFY=off leaves it.
func TestDensifyBootSweepDensifiesPlatformBrowserTemplates(t *testing.T) {
	for _, off := range []bool{false, true} {
		t.Run(fmt.Sprintf("off=%v", off), func(t *testing.T) {
			useTestDensifySeams(t, 50<<30)
			if off {
				t.Setenv("PT_BROWSER_TEMPLATE_DENSIFY", "off")
			} else {
				t.Setenv("PT_BROWSER_TEMPLATE_DENSIFY", "")
			}
			old := dataRoot
			dataRoot = t.TempDir()
			t.Cleanup(func() { dataRoot = old })
			root := filepath.Join(dataRoot, "snapshot-templates")
			browser, plain := filepath.Join(root, "tpl-browser"), filepath.Join(root, "tpl-plain")
			for _, d := range []string{browser, plain} {
				if err := os.MkdirAll(d, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			const size = 64 << 20
			wantBrowser := writeSparseRootfs(t, filepath.Join(browser, "rootfs-template.ext4"), size)
			writeSparseRootfs(t, filepath.Join(plain, "rootfs-template.ext4"), size)
			_, browserAllocBefore := densifyAllocated(t, filepath.Join(browser, "rootfs-template.ext4"))
			_, plainAllocBefore := densifyAllocated(t, filepath.Join(plain, "rootfs-template.ext4"))
			if browserAllocBefore >= size {
				t.Skip("this filesystem does not keep holes")
			}
			if err := os.WriteFile(filepath.Join(browser, pageCacheKeptFile), nil, 0o644); err != nil {
				t.Fatal(err)
			}

			densifyAllTemplateRootfs()

			_, alloc := densifyAllocated(t, filepath.Join(browser, "rootfs-template.ext4"))
			if off && alloc != browserAllocBefore {
				t.Fatalf("with PT_BROWSER_TEMPLATE_DENSIFY=off the browser template was rewritten: allocated %d, was %d", alloc, browserAllocBefore)
			}
			if !off && alloc < size {
				t.Fatalf("the platform browser template was not densified: %d of %d bytes allocated", alloc, size)
			}
			if got, err := os.ReadFile(filepath.Join(browser, "rootfs-template.ext4")); err != nil || !bytes.Equal(got, wantBrowser) {
				t.Fatalf("browser template bytes changed (err %v)", err)
			}
			if _, alloc := densifyAllocated(t, filepath.Join(plain, "rootfs-template.ext4")); alloc != plainAllocBefore {
				t.Fatalf("an org capture that did not ask was rewritten: allocated %d, was %d", alloc, plainAllocBefore)
			}
		})
	}
}

// A capture made with the guest page cache kept (a platform browser template)
// is densified right after it is built, not only at the next boot.
func TestSnapshotTemplateDensifiesAKeptCacheBrowserTemplate(t *testing.T) {
	fn := funcBody(t, readSource(t, "snapshot.go"), "func snapshotTemplate(")
	if !strings.Contains(fn, "if densify || (keepPageCache && browserTemplateDensifyOn()) {") {
		t.Fatal("snapshotTemplate densifies only when the control plane sends densify; a platform browser template (keepPageCache) never gets it")
	}
}
