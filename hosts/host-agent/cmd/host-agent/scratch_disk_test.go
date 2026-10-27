package main

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func withScratchRoot(t *testing.T) {
	t.Helper()
	prev := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prev })
}

func allocated(t *testing.T, p string) int64 {
	t.Helper()
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	return fi.Sys().(*syscall.Stat_t).Blocks * 512
}

func TestScratchPrepareMakesASparseFileOutsideTheJail(t *testing.T) {
	withScratchRoot(t)
	const id = "sbx_SCRATCHA"
	if err := scratchPrepare(id, &scratchSpec{SizeGb: 100}); err != nil {
		t.Fatal(err)
	}
	p := scratchPath(id)
	if !strings.HasPrefix(p, filepath.Join(dataRoot, "scratch")+"/") || strings.Contains(p, "/vms/") {
		t.Fatalf("scratch file must live under <data root>/scratch, outside vms/<id>: %s", p)
	}
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Size() != 100<<30 {
		t.Fatalf("size %d, want 100 GiB", fi.Size())
	}
	if a := allocated(t, p); a > 1<<20 {
		t.Fatalf("a new scratch disk must be sparse; %d bytes allocated", a)
	}
}

func TestScratchPrepareKeepsGrowsAndNeverShrinks(t *testing.T) {
	withScratchRoot(t)
	const id = "sbx_SCRATCHB"
	if err := scratchPrepare(id, &scratchSpec{SizeGb: 10}); err != nil {
		t.Fatal(err)
	}
	p := scratchPath(id)
	// Something written by the guest survives a restart on this host.
	f, err := os.OpenFile(p, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt([]byte("kept"), 4096); err != nil {
		t.Fatal(err)
	}
	f.Close()
	if err := scratchPrepare(id, &scratchSpec{SizeGb: 10}); err != nil {
		t.Fatal(err)
	}
	b := make([]byte, 4)
	f, _ = os.Open(p)
	_, _ = f.ReadAt(b, 4096)
	f.Close()
	if string(b) != "kept" {
		t.Fatalf("a restart on the same host must keep the disk; read %q", b)
	}
	if err := scratchPrepare(id, &scratchSpec{SizeGb: 20}); err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(p); fi.Size() != 20<<30 {
		t.Fatalf("grow: size %d, want 20 GiB", fi.Size())
	}
	if err := scratchPrepare(id, &scratchSpec{SizeGb: 5}); err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(p); fi.Size() != 20<<30 {
		t.Fatalf("a smaller size must never shrink the disk under its filesystem; size %d", fi.Size())
	}
}

func TestScratchPrepareCapsAndRefusesBadIDs(t *testing.T) {
	withScratchRoot(t)
	if err := scratchPrepare("../etc", &scratchSpec{SizeGb: 1}); err == nil {
		t.Fatal("a path-like sandbox id must be refused")
	}
	if err := scratchPrepare("sbx_SCRATCHC", &scratchSpec{SizeGb: 9999}); err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(scratchPath("sbx_SCRATCHC")); fi.Size() != int64(scratchMaxGb)<<30 {
		t.Fatalf("size %d, want the %d GiB cap", fi.Size(), scratchMaxGb)
	}
	if err := scratchPrepare("sbx_SCRATCHD", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(scratchPath("sbx_SCRATCHD")); !os.IsNotExist(err) {
		t.Fatal("no scratch spec must make no file")
	}
}

// A fork's copy: a reflink when the filesystem can (XFS on hosts), else an
// empty disk. Either way the new sandbox gets a disk of its size, and the
// source's file is untouched.
func TestScratchPrepareFromSourceCopiesOrStartsEmpty(t *testing.T) {
	withScratchRoot(t)
	const src, dst = "sbx_SCRATCHSRC", "sbx_SCRATCHDST"
	if err := scratchPrepare(src, &scratchSpec{SizeGb: 1}); err != nil {
		t.Fatal(err)
	}
	f, _ := os.OpenFile(scratchPath(src), os.O_WRONLY, 0)
	_, _ = f.WriteAt([]byte("node_modules"), 0)
	f.Close()
	if err := scratchPrepare(dst, &scratchSpec{SizeGb: 2, From: src}); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(scratchPath(dst))
	if err != nil {
		t.Fatal(err)
	}
	if fi.Size() != 2<<30 {
		t.Fatalf("size %d, want 2 GiB", fi.Size())
	}
	b := make([]byte, 12)
	g, _ := os.Open(scratchPath(dst))
	_, _ = g.ReadAt(b, 0)
	g.Close()
	if string(b) != "node_modules" && string(b) != strings.Repeat("\x00", 12) {
		t.Fatalf("a fork's disk is either the source's copy or empty; read %q", b)
	}
	if _, err := os.Stat(scratchPath(dst) + ".tmp"); !os.IsNotExist(err) {
		t.Fatal("no temporary file may be left behind")
	}
	if _, err := os.Stat(scratchPath(src)); err != nil {
		t.Fatal("the source's disk must be untouched")
	}
}

func TestScratchDiskSpecOnlyWhenTheFileExistsAndNamedBySerial(t *testing.T) {
	withScratchRoot(t)
	const id = "sbx_SCRATCHE"
	if s := scratchDiskSpec(id, 4); s != "" {
		t.Fatalf("no file, no disk: %q", s)
	}
	if err := scratchPrepare(id, &scratchSpec{SizeGb: 1}); err != nil {
		t.Fatal(err)
	}
	s := scratchDiskSpec(id, 4)
	for _, want := range []string{"path=" + scratchPath(id), "serial=pt-scratch", "num_queues=4", "readonly=off"} {
		if !strings.Contains(s, want) {
			t.Fatalf("spec %q lacks %q", s, want)
		}
	}
	// The guest's volume verbs must never take it for a volume.
	if isVolSerialShape(scratchSerial) {
		t.Fatal("pt-scratch must not look like a volume serial")
	}
}

// isVolSerialShape mirrors the guest's volume serial check (invm-agent
// vol.go isVolSerial: pv… serials).
func isVolSerialShape(s string) bool { return strings.HasPrefix(s, "pv") }

func TestScratchReportListsAllocatedBytesAndDeleteRefusesARunningSandbox(t *testing.T) {
	withScratchRoot(t)
	files, ok := scratchReport()
	if !ok || len(files) != 0 {
		t.Fatalf("no directory reads as a positive empty report: %v %v", files, ok)
	}
	for _, id := range []string{"sbx_SCRATCHF", "sbx_SCRATCHG"} {
		if err := scratchPrepare(id, &scratchSpec{SizeGb: 1}); err != nil {
			t.Fatal(err)
		}
	}
	f, _ := os.OpenFile(scratchPath("sbx_SCRATCHF"), os.O_WRONLY, 0)
	_, _ = f.WriteAt(make([]byte, 1<<20), 0)
	f.Sync()
	f.Close()
	// Junk in the directory is never reported.
	_ = os.WriteFile(filepath.Join(scratchDir(), "notes.txt"), []byte("x"), 0o600)
	files, ok = scratchReport()
	if !ok || len(files) != 2 {
		t.Fatalf("report %v %v", files, ok)
	}
	if files[0].SandboxID != "sbx_SCRATCHF" || files[0].AllocatedBytes < 1<<20 || files[0].SizeBytes != 1<<30 {
		t.Fatalf("report[0] %+v", files[0])
	}

	vmsMu.Lock()
	vms["sbx_SCRATCHG"] = &vmEntry{}
	vmsMu.Unlock()
	defer func() { vmsMu.Lock(); delete(vms, "sbx_SCRATCHG"); vmsMu.Unlock() }()
	if err := scratchDelete("sbx_SCRATCHG"); err == nil {
		t.Fatal("a running sandbox's scratch disk must never be deleted")
	}
	if err := scratchDelete("sbx_SCRATCHF"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(scratchPath("sbx_SCRATCHF")); !os.IsNotExist(err) {
		t.Fatal("deleted disk still in place")
	}
	if entries, _ := os.ReadDir(filepath.Join(dataRoot, scratchTrashDirName)); len(entries) != 1 {
		t.Fatalf("the deleted file waits in scratch-trash for the background deleter: %v", entries)
	}
	if err := scratchDelete("sbx_SCRATCHF"); err != nil {
		t.Fatal("deleting a missing disk is a no-op:", err)
	}
}

func TestEvictScratchUnderPressureDeletesWhatTheControlPlaneOffersAndReportsIt(t *testing.T) {
	withScratchRoot(t)
	for _, id := range []string{"sbx_SCRATCHOLD", "sbx_SCRATCHRUN"} {
		if err := scratchPrepare(id, &scratchSpec{SizeGb: 1}); err != nil {
			t.Fatal(err)
		}
	}
	vmsMu.Lock()
	vms["sbx_SCRATCHRUN"] = &vmEntry{}
	vmsMu.Unlock()
	defer func() { vmsMu.Lock(); delete(vms, "sbx_SCRATCHRUN"); vmsMu.Unlock() }()

	prevQ, prevR := evictableScratch, reportScratchEvicted
	defer func() { evictableScratch, reportScratchEvicted = prevQ, prevR }()
	evictableScratch = func(int) ([]string, error) { return []string{"sbx_SCRATCHOLD", "sbx_SCRATCHRUN"}, nil }
	var reported []string
	reportScratchEvicted = func(ids []string) error { reported = ids; return nil }

	prevPct := scratchDiskUsedPct
	defer func() { scratchDiskUsedPct = prevPct }()
	scratchDiskUsedPct = func() (int, bool) { return 95, true }
	n, _ := evictScratchUnderPressure()
	if _, err := os.Stat(scratchPath("sbx_SCRATCHRUN")); err != nil {
		t.Fatal("a running sandbox's disk must survive pressure eviction")
	}
	if _, err := os.Stat(scratchPath("sbx_SCRATCHOLD")); !os.IsNotExist(err) {
		t.Fatal("the stopped sandbox's disk should have been evicted")
	}
	if n != 1 || len(reported) != 1 || reported[0] != "sbx_SCRATCHOLD" {
		t.Fatalf("evicted %d, reported %v", n, reported)
	}

	// Under the target: nothing more is evicted.
	if err := scratchPrepare("sbx_SCRATCHOLD", &scratchSpec{SizeGb: 1}); err != nil {
		t.Fatal(err)
	}
	scratchDiskUsedPct = func() (int, bool) { return 50, true }
	if n, _ := evictScratchUnderPressure(); n != 0 {
		t.Fatalf("evicted %d below the target", n)
	}
}
