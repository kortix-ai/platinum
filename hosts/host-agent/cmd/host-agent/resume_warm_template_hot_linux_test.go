//go:build linux

package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A template capture's restore warms its cold image with the template's own wake-up list
// (memory-hot.<identity>, template_hot.go), the hot plan a stop-snap's resume takes from the
// memory-hot beside its image. A template dir has no memory-hot: its builder was cold-booted, so
// CH never wrote one, and every template restore read every data byte of a cold image (Prod
// us-east 2026-12-17: "hot-only warm not used (open .../stateful-tpl_...-vcpu8-ram16384/memory-hot:
// no such file or directory); warming every data byte", 394-559 MiB in 67-146 ms per cold restore).
func TestTemplateRestoreWarmReadsTheTemplatesWakeUpList(t *testing.T) {
	const size = 64 << 20
	var pages []uint64
	for i := uint64(0); i < 100; i++ {
		pages = append(pages, i*(32<<10))
	}
	// The image and its memory table, as writeHotSnap lays them out, in a template dir.
	stage := writeHotSnap(t, [][2]uint64{{0, size}}, pages, size)
	oldRoot := dataRoot
	t.Cleanup(func() { dataRoot = oldRoot })
	dataRoot = t.TempDir()
	snapDir := filepath.Join(dataRoot, "snapshot-templates", "stateful-tpl_warm-vcpu8-ram16384")
	if err := os.MkdirAll(snapDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{"state.json", "memory-ranges"} {
		if err := os.Rename(filepath.Join(stage, f), filepath.Join(snapDir, f)); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(snapDir, "meta.json"), []byte(`{"name":"stateful-tpl_warm-vcpu8-ram16384","builtAt":"2026-12-17T02:09:00Z"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	// The list a first warm restore kept (templateHotRecording.keep): the stage's memory-hot, by
	// the image's identity.
	id, err := templateHotIdentity(snapDir)
	if err != nil {
		t.Fatal(err)
	}
	list, err := os.ReadFile(filepath.Join(stage, "memory-hot"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(templateHotListPath(snapDir, id), list, 0o644); err != nil {
		t.Fatal(err)
	}
	if !isTemplateSnapDir(snapDir) {
		t.Fatal("the fixture must be a template dir")
	}
	meminfo := filepath.Join(t.TempDir(), "meminfo")
	if err := os.WriteFile(meminfo, []byte("MemTotal: 8388608 kB\nMemAvailable: 4194304 kB\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	orig := meminfoPath
	meminfoPath = meminfo
	t.Cleanup(func() { meminfoPath = orig })
	t.Setenv("PT_RESUME_SYNC_WARM_HOT", "1")
	// The async WILLNEED that follows a hot warm would bring the rest in behind the second warm below: noted, not run.
	prevRest := templateWarmRest
	var rest []string
	templateWarmRest = func(id, dir string) { rest = append(rest, dir) }
	t.Cleanup(func() { templateWarmRest = prevRest })

	f, err := os.OpenFile(filepath.Join(snapDir, "memory-ranges"), os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	chunk := make([]byte, 8<<20)
	for i := range chunk {
		chunk[i] = byte(i*7 + 3)
	}
	for off := int64(0); off < 32<<20; off += int64(len(chunk)) {
		if _, err := f.WriteAt(chunk, off); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.Sync(); err != nil {
		t.Fatal(err)
	}
	// Writing the image changed its identity (mtime): name the list by the image as it is now.
	if err := os.Remove(templateHotListPath(snapDir, id)); err != nil {
		t.Fatal(err)
	}
	if id, err = templateHotIdentity(snapDir); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(templateHotListPath(snapDir, id), list, 0o644); err != nil {
		t.Fatal(err)
	}
	cold := func() {
		_ = unix.Fadvise(int(f.Fd()), 0, 0, unix.FADV_DONTNEED)
		if r, ok := residentByCachestat(f, []fileExtent{{off: 0, length: 32 << 20}}); !ok {
			t.Skip("kernel has no cachestat(2) (Linux < 6.5)")
		} else if r > 1<<20 {
			t.Skipf("page cache cannot be dropped here (%d bytes still cached)", r)
		}
	}
	cold()
	read, _, why := warmTemplateMemorySync("sbx_tpl_warm", snapDir, 5*time.Second)
	if why != "" {
		t.Fatalf("template warm skipped: %q", why)
	}
	if read != 100*4096 {
		t.Fatalf("read %d bytes of a 32 MiB image, want exactly the list's 100 pages (%d)", read, 100*4096)
	}
	if len(rest) != 1 || rest[0] != snapDir {
		t.Fatalf("after a hot-only warm the rest of the image is brought in once, got %v", rest)
	}

	// No list yet (the image's first warm restore on this host records it): every data byte, as before.
	if err := os.Remove(templateHotListPath(snapDir, id)); err != nil {
		t.Fatal(err)
	}
	cold()
	read, _, why = warmTemplateMemorySync("sbx_tpl_warm", snapDir, 5*time.Second)
	if why != "" || read != 32<<20 {
		t.Fatalf("without a list the warm read %d bytes (%q), want every data byte (%d)", read, why, 32<<20)
	}
}

// A symlink where the list belongs is never followed: the template dir is the CH user's.
func TestTemplateHotListIsNotReadThroughASymlink(t *testing.T) {
	oldRoot := dataRoot
	t.Cleanup(func() { dataRoot = oldRoot })
	dataRoot = t.TempDir()
	snapDir := filepath.Join(dataRoot, "snapshot-templates", "stateful-tpl_link")
	if err := os.MkdirAll(snapDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{"meta.json", "memory-ranges", "state.json"} {
		if err := os.WriteFile(filepath.Join(snapDir, f), []byte("{}"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	id, err := templateHotIdentity(snapDir)
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(t.TempDir(), "elsewhere")
	if err := os.WriteFile(target, encodeHotPages([]uint64{4096}), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, templateHotListPath(snapDir, id)); err != nil {
		t.Fatal(err)
	}
	if _, err := templateHotList(snapDir)(); err == nil {
		t.Fatal("the list was read through a symlink")
	}
}
