package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func withScratchRoot(t *testing.T) {
	t.Helper()
	prev, prevRoom := dataRoot, scratchHeadroomErr
	dataRoot = t.TempDir()
	// Room for anything unless a test says otherwise: the files are sparse.
	scratchHeadroomErr = func(int64, string) error { return nil }
	t.Cleanup(func() { dataRoot, scratchHeadroomErr = prev, prevRoom })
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
	if _, err := scratchPrepare(id, &scratchSpec{SizeGb: 100}); err != nil {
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
	// The host formats it (ext4 metadata, lazy init): a few MiB of 100 GiB.
	if a := allocated(t, p); a > 64<<20 {
		t.Fatalf("a new scratch disk must be sparse; %d bytes allocated", a)
	}
	if hostHasMkfs() && !hasExt4Magic(t, p) {
		t.Fatal("the host did not format the new scratch disk (a guest may have no mkfs.ext4)")
	}
}

func hostHasMkfs() bool { _, err := exec.LookPath("mkfs.ext4"); return err == nil }

// hasExt4Magic: the ext4 superblock magic 0xEF53 at byte 1080.
func hasExt4Magic(t *testing.T, p string) bool {
	t.Helper()
	f, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	b := make([]byte, 2)
	if _, err := f.ReadAt(b, 1080); err != nil {
		return false
	}
	return b[0] == 0x53 && b[1] == 0xef
}

func TestScratchPrepareKeepsGrowsAndNeverShrinks(t *testing.T) {
	withScratchRoot(t)
	const id = "sbx_SCRATCHB"
	if _, err := scratchPrepare(id, &scratchSpec{SizeGb: 10}); err != nil {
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
	if _, err := scratchPrepare(id, &scratchSpec{SizeGb: 10}); err != nil {
		t.Fatal(err)
	}
	b := make([]byte, 4)
	f, _ = os.Open(p)
	_, _ = f.ReadAt(b, 4096)
	f.Close()
	if string(b) != "kept" {
		t.Fatalf("a restart on the same host must keep the disk; read %q", b)
	}
	if _, err := scratchPrepare(id, &scratchSpec{SizeGb: 20}); err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(p); fi.Size() != 20<<30 {
		t.Fatalf("grow: size %d, want 20 GiB", fi.Size())
	}
	if _, err := scratchPrepare(id, &scratchSpec{SizeGb: 5}); err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(p); fi.Size() != 20<<30 {
		t.Fatalf("a smaller size must never shrink the disk under its filesystem; size %d", fi.Size())
	}
}

func TestScratchPrepareCapsAndRefusesBadIDs(t *testing.T) {
	withScratchRoot(t)
	if _, err := scratchPrepare("../etc", &scratchSpec{SizeGb: 1}); err == nil {
		t.Fatal("a path-like sandbox id must be refused")
	}
	if _, err := scratchPrepare("sbx_SCRATCHC", &scratchSpec{SizeGb: 9999}); err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(scratchPath("sbx_SCRATCHC")); fi.Size() != int64(scratchMaxGb)<<30 {
		t.Fatalf("size %d, want the %d GiB cap", fi.Size(), scratchMaxGb)
	}
	if _, err := scratchPrepare("sbx_SCRATCHD", nil); err != nil {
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
	if _, err := scratchPrepare(src, &scratchSpec{SizeGb: 1}); err != nil {
		t.Fatal(err)
	}
	f, _ := os.OpenFile(scratchPath(src), os.O_WRONLY, 0)
	_, _ = f.WriteAt([]byte("node_modules"), 0)
	f.Close()
	if _, err := scratchPrepare(dst, &scratchSpec{SizeGb: 2, From: src}); err != nil {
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
	if _, err := scratchPrepare(id, &scratchSpec{SizeGb: 1}); err != nil {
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

// scratch/ is made 0700 root. Under PT_CH_UID the CH user owned its image but
// could not traverse the dir to open it: EACCES, no boot (prod 2026-10-30). The
// spec hands the dir to the CH user's group, traverse only; unset leaves it.
func TestScratchDiskSpecLetsTheCHUserTraverseTheScratchDir(t *testing.T) {
	withScratchRoot(t)
	const id = "sbx_SCRATCHD"
	if _, err := scratchPrepare(id, &scratchSpec{SizeGb: 1}); err != nil {
		t.Fatal(err)
	}
	mode := func() os.FileMode {
		fi, err := os.Stat(scratchDir())
		if err != nil {
			t.Fatal(err)
		}
		return fi.Mode().Perm()
	}
	t.Setenv(chUIDEnv, "")
	if scratchDiskSpec(id, 1) == "" || mode() != 0o700 {
		t.Fatalf("PT_CH_UID unset: scratch dir %o, want it left 0700", mode())
	}

	pinCHUID(t)
	var calls [][3]any
	prev := chLchown
	chLchown = func(p string, u, g int) error { calls = append(calls, [3]any{p, u, g}); return nil }
	t.Cleanup(func() { chLchown = prev })
	if scratchDiskSpec(id, 1) == "" {
		t.Fatal("no spec for an existing scratch file")
	}
	if mode() != 0o710 {
		t.Fatalf("scratch dir %o, want 0710 (CH group may traverse, not list)", mode())
	}
	want := [3]any{scratchDir(), 0, 421}
	for _, c := range calls {
		if c == want {
			return
		}
	}
	t.Fatalf("scratch dir not handed to the CH user's group: %v", calls)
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
		if _, err := scratchPrepare(id, &scratchSpec{SizeGb: 1}); err != nil {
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
	if err := scratchDelete("sbx_SCRATCHG", false); err == nil {
		t.Fatal("a running sandbox's scratch disk must never be deleted")
	}
	if err := scratchDelete("sbx_SCRATCHF", false); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(scratchPath("sbx_SCRATCHF")); !os.IsNotExist(err) {
		t.Fatal("deleted disk still in place")
	}
	if entries, _ := os.ReadDir(filepath.Join(dataRoot, scratchTrashDirName)); len(entries) != 1 {
		t.Fatalf("the deleted file waits in scratch-trash for the background deleter: %v", entries)
	}
	if err := scratchDelete("sbx_SCRATCHF", false); err != nil {
		t.Fatal("deleting a missing disk is a no-op:", err)
	}
}

func TestEvictScratchUnderPressureDeletesWhatTheControlPlaneOffersAndReportsIt(t *testing.T) {
	withScratchRoot(t)
	for _, id := range []string{"sbx_SCRATCHOLD", "sbx_SCRATCHRUN"} {
		if _, err := scratchPrepare(id, &scratchSpec{SizeGb: 1}); err != nil {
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
	if _, err := scratchPrepare("sbx_SCRATCHOLD", &scratchSpec{SizeGb: 1}); err != nil {
		t.Fatal(err)
	}
	scratchDiskUsedPct = func() (int, bool) { return 50, true }
	if n, _ := evictScratchUnderPressure(); n != 0 {
		t.Fatalf("evicted %d below the target", n)
	}
}

func TestScratchPrepareRefusesADiskWhoseFullSizeDoesNotFit(t *testing.T) {
	withScratchRoot(t)
	var asked []int64
	scratchHeadroomErr = func(need int64, what string) error {
		asked = append(asked, need)
		if need > 50<<30 {
			return errors.New("no room")
		}
		return nil
	}
	// New: the full size is asked for, and refused loudly; no file is made.
	fresh, err := scratchPrepare("sbx_SCRATCHBIG", &scratchSpec{SizeGb: 100})
	if !errors.Is(err, errScratchNoRoom) || fresh {
		t.Fatalf("want errScratchNoRoom, got fresh=%v err=%v", fresh, err)
	}
	if asked[0] != 100<<30 {
		t.Fatalf("asked %d, want the full 100 GiB", asked[0])
	}
	if _, err := os.Stat(scratchPath("sbx_SCRATCHBIG")); !os.IsNotExist(err) {
		t.Fatal("a refused disk must not exist (it would be attached)")
	}
	// Fits: made, and formatted by the host (fresh only where it could not).
	fresh, err = scratchPrepare("sbx_SCRATCHFIT", &scratchSpec{SizeGb: 40})
	if err != nil || fresh == hostHasMkfs() {
		t.Fatalf("fresh=%v err=%v (host mkfs %v)", fresh, err, hostHasMkfs())
	}
	// A grow asks for the growth; refused, the disk is kept as it is.
	_, err = scratchPrepare("sbx_SCRATCHFIT", &scratchSpec{SizeGb: 400})
	if !errors.Is(err, errScratchNoRoom) {
		t.Fatalf("grow: want errScratchNoRoom, got %v", err)
	}
	if fi, _ := os.Stat(scratchPath("sbx_SCRATCHFIT")); fi.Size() != 40<<30 {
		t.Fatalf("kept size %d, want 40 GiB", fi.Size())
	}
	// Kept as it is: not fresh, no room asked.
	n := len(asked)
	fresh, err = scratchPrepare("sbx_SCRATCHFIT", &scratchSpec{SizeGb: 40})
	if err != nil || fresh || len(asked) != n {
		t.Fatalf("kept: fresh=%v err=%v asked=%v", fresh, err, asked[n:])
	}
}

func TestScratchDeleteRefusesWhileAnotherCommandWorksOnTheSandbox(t *testing.T) {
	withScratchRoot(t)
	const id = "sbx_SCRATCHBUSY"
	if _, err := scratchPrepare(id, &scratchSpec{SizeGb: 1}); err != nil {
		t.Fatal(err)
	}
	sbxBusyMu.Lock()
	sbxBusy[id]++
	sbxBusyMu.Unlock()
	if err := scratchDelete(id, false); err == nil {
		t.Fatal("a boot that prepared the disk must not lose it to a drop")
	}
	// The sandbox's own delete command holds that one hold itself.
	if err := scratchDelete(id, true); err != nil {
		t.Fatalf("own command: %v", err)
	}
	sbxBusyMu.Lock()
	sbxBusy[id]--
	sbxBusyMu.Unlock()
}

// The mount script's decisions, run against a regular file standing in for
// the device (PT_SCRATCH_TEST) and a mount stub. Unprivileged: no loop
// device, no real mount. Needs e2fsprogs and blkid.
func runScratchMount(t *testing.T, dev string, fresh bool, extraPath string) (string, int) {
	t.Helper()
	dir := t.TempDir()
	sys := filepath.Join(dir, "sys", "vdz")
	if err := os.MkdirAll(sys, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(sys, "serial"), append([]byte("pt-scratch"), make([]byte, 10)...), 0o644)
	devdir := filepath.Join(dir, "dev")
	_ = os.MkdirAll(devdir, 0o755)
	if err := os.Symlink(dev, filepath.Join(devdir, "vdz")); err != nil {
		t.Fatal(err)
	}
	mounts := filepath.Join(dir, "mounts")
	_ = os.WriteFile(mounts, nil, 0o644)
	bin := filepath.Join(dir, "bin")
	_ = os.MkdirAll(bin, 0o755)
	// mount -t ext4 -o OPTS DEV TARGET
	_ = os.WriteFile(filepath.Join(bin, "mount"), []byte("#!/bin/sh\necho \"$5 $6 ext4 rw 0 0\" >> \"$PT_SCRATCH_MOUNTS\"\n"), 0o755)
	f := "0"
	if fresh {
		f = "1"
	}
	cmd := exec.Command("sh", "-c", "PT_SCRATCH_FRESH="+f+"\n"+scratchMountScript)
	path := bin + ":" + os.Getenv("PATH")
	if extraPath != "" {
		path = extraPath + ":" + path
	}
	cmd.Env = append(os.Environ(), "PATH="+path, "PT_SCRATCH_TEST=1",
		"PT_SCRATCH_SYSBLOCK="+filepath.Join(dir, "sys"), "PT_SCRATCH_DEVDIR="+devdir,
		"PT_SCRATCH_MOUNTS="+mounts, "PT_SCRATCH_TARGET="+filepath.Join(dir, "scratch"))
	out, _ := cmd.CombinedOutput()
	return string(out), cmd.ProcessState.ExitCode()
}

func needTools(t *testing.T, tools ...string) {
	for _, x := range tools {
		if _, err := exec.LookPath(x); err != nil {
			t.Skipf("%s not installed", x)
		}
	}
}

func blkType(t *testing.T, dev string) string {
	out, _ := exec.Command("blkid", "-p", "-o", "value", "-s", "TYPE", dev).Output()
	return strings.TrimSpace(string(out))
}

func hasMarker(t *testing.T, dev string) bool {
	out, _ := exec.Command("debugfs", "-R", "ls -l /", dev).CombinedOutput()
	return strings.Contains(string(out), "marker")
}

func TestScratchMountScriptNeverFormatsADiskThatMayHoldData(t *testing.T) {
	needTools(t, "mkfs.ext4", "mkfs.ext2", "e2fsck", "blkid", "debugfs", "resize2fs")
	img := func(t *testing.T) string {
		p := filepath.Join(t.TempDir(), "scratch.img")
		f, _ := os.Create(p)
		_ = f.Truncate(64 << 20)
		f.Close()
		return p
	}
	ext4WithMarker := func(t *testing.T) string {
		p := img(t)
		if out, err := exec.Command("mkfs.ext4", "-q", "-F", p).CombinedOutput(); err != nil {
			t.Fatalf("mkfs: %v %s", err, out)
		}
		src := filepath.Join(t.TempDir(), "m")
		_ = os.WriteFile(src, []byte("node_modules"), 0o644)
		if out, err := exec.Command("debugfs", "-w", "-R", "write "+src+" marker", p).CombinedOutput(); err != nil {
			t.Fatalf("debugfs: %v %s", err, out)
		}
		if !hasMarker(t, p) {
			t.Fatal("setup: marker missing")
		}
		return p
	}

	t.Run("a fresh disk is formatted and mounted", func(t *testing.T) {
		p := img(t)
		out, code := runScratchMount(t, p, true, "")
		if code != 0 || !strings.Contains(out, "scratch: formatted") || blkType(t, p) != "ext4" {
			t.Fatalf("code=%d out=%q type=%q", code, out, blkType(t, p))
		}
	})
	t.Run("a kept disk with no filesystem signature at all is formatted", func(t *testing.T) {
		p := img(t)
		out, code := runScratchMount(t, p, false, "")
		if code != 0 || !strings.Contains(out, "scratch: formatted") {
			t.Fatalf("code=%d out=%q", code, out)
		}
	})
	t.Run("a kept ext4 is mounted, never reformatted", func(t *testing.T) {
		p := ext4WithMarker(t)
		out, code := runScratchMount(t, p, false, "")
		if code != 0 || strings.Contains(out, "scratch: formatted") || !hasMarker(t, p) {
			t.Fatalf("code=%d out=%q marker=%v", code, out, hasMarker(t, p))
		}
	})
	t.Run("an e2fsck operational error mounts as is and reports, never reformats", func(t *testing.T) {
		p := ext4WithMarker(t)
		shim := t.TempDir()
		_ = os.WriteFile(filepath.Join(shim, "e2fsck"), []byte("#!/bin/sh\nexit 8\n"), 0o755)
		out, code := runScratchMount(t, p, false, shim)
		if code != 7 || strings.Contains(out, "scratch: formatted") || !hasMarker(t, p) {
			t.Fatalf("code=%d out=%q marker=%v", code, out, hasMarker(t, p))
		}
	})
	t.Run("a foreign filesystem is left unmounted and untouched", func(t *testing.T) {
		p := img(t)
		if out, err := exec.Command("mkfs.ext2", "-q", "-F", p).CombinedOutput(); err != nil {
			t.Fatalf("mkfs.ext2: %v %s", err, out)
		}
		out, code := runScratchMount(t, p, false, "")
		if code != 6 || blkType(t, p) != "ext2" {
			t.Fatalf("code=%d out=%q type=%q", code, out, blkType(t, p))
		}
	})
}

// The fork copy's argv is one cp accepts: the old --sparse=always beside
// --reflink=always is refused by GNU cp before it copies anything. On a
// filesystem without reflink the copy fails for that reason only.
func TestScratchCopyArgvIsAcceptedByCp(t *testing.T) {
	if _, err := exec.LookPath("cp"); err != nil {
		t.Skip("no cp")
	}
	dir := t.TempDir()
	src, dst := filepath.Join(dir, "a.img"), filepath.Join(dir, "b.img")
	if err := os.WriteFile(src, []byte("scratch"), 0o600); err != nil {
		t.Fatal(err)
	}
	argv := scratchCopyArgv(src, dst)
	out, err := exec.Command(argv[0], argv[1:]...).CombinedOutput()
	if strings.Contains(string(out), "can be used only") || strings.Contains(string(out), "invalid") {
		t.Fatalf("cp refuses the copy's arguments: %s", out)
	}
	if err == nil {
		if b, _ := os.ReadFile(dst); string(b) != "scratch" {
			t.Fatalf("copied %q", b)
		}
	}
}
