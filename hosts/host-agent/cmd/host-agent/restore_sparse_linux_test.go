//go:build linux

package main

import (
	"bytes"
	"crypto/rand"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// allocated is the bytes the filesystem actually holds for path (st_blocks).
func allocated(t *testing.T, path string) int64 {
	t.Helper()
	var st syscall.Stat_t
	if err := syscall.Stat(path, &st); err != nil {
		t.Fatal(err)
	}
	return st.Blocks * 512
}

// A jail image the way a guest leaves it: mostly holes, a few MiB of data.
func sparseImage(t *testing.T, path string, size int64) []byte {
	t.Helper()
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := f.Truncate(size); err != nil {
		t.Fatal(err)
	}
	data := make([]byte, 3<<20)
	_, _ = rand.Read(data)
	for _, off := range []int64{0, size / 2, size - int64(len(data))} {
		if _, err := f.WriteAt(data, off); err != nil {
			t.Fatal(err)
		}
	}
	return data
}

func needTar(t *testing.T) {
	for _, bin := range []string{"nice", "ionice", "tar", "zstd"} {
		if _, err := exec.LookPath(bin); err != nil {
			t.Skipf("%s not installed", bin)
		}
	}
	if out, _ := exec.Command("tar", "--version").CombinedOutput(); !strings.Contains(string(out), "GNU tar") {
		t.Skip("needs GNU tar (the hosts' tar)")
	}
}

// The archive keeps the image's holes, so the unarchive writes the data and
// nothing else: 11 GiB of dirty zeros on Development 2026-10-18 stalled the
// resumed guest's first flush ~50 s (restore_sparse.go).
func TestArchiveTarballKeepsHolesThroughUnarchive(t *testing.T) {
	needTar(t)
	vmsRoot := t.TempDir()
	const id = "sbx_sparse_archive"
	jail := filepath.Join(vmsRoot, id)
	if err := os.MkdirAll(jail, 0o755); err != nil {
		t.Fatal(err)
	}
	const size = 512 << 20
	sparseImage(t, filepath.Join(jail, "rootfs.ext4"), size)
	archPath := filepath.Join(t.TempDir(), id+".tar.zst")
	if out, err := exec.Command("nice", archiveTarArgs(archPath, vmsRoot, id, nil)...).CombinedOutput(); err != nil {
		t.Fatalf("tar: %v: %s", err, out)
	}
	dest := t.TempDir()
	if out, err := exec.Command("nice", restoreTarArgs(archPath, dest)...).CombinedOutput(); err != nil {
		t.Fatalf("untar: %v: %s", err, out)
	}
	got := filepath.Join(dest, id, "rootfs.ext4")
	if a := allocated(t, got); a > 64<<20 {
		t.Fatalf("unarchived rootfs holds %d MiB of %d MiB: the archive lost its holes and the restore wrote them as zeros", a>>20, size>>20)
	}
	orig, _ := os.ReadFile(filepath.Join(jail, "rootfs.ext4"))
	back, _ := os.ReadFile(got)
	if !bytes.Equal(orig, back) {
		t.Fatal("unarchived rootfs differs from the archived one")
	}
}

// A tarball archived before --sparse is dense; the restore gives its zeros back
// as holes and leaves the bytes as they were.
func TestSparsifyRestoredTreeTurnsDenseZerosIntoHoles(t *testing.T) {
	dir := t.TempDir()
	const size = 256 << 20
	src := filepath.Join(t.TempDir(), "src.img")
	sparseImage(t, src, size)
	dense := filepath.Join(dir, "rootfs.ext4")
	// what `tar -x` of a non-sparse member does: every byte written
	if out, err := exec.Command("cp", "--sparse=never", src, dense).CombinedOutput(); err != nil {
		t.Skipf("cp --sparse=never: %v: %s", err, out)
	}
	small := filepath.Join(dir, "stop-meta.json")
	if err := os.WriteFile(small, make([]byte, 8192), 0o644); err != nil {
		t.Fatal(err)
	}
	before := allocated(t, dense)
	if before < size-(1<<20) {
		t.Fatalf("setup: the dense copy holds only %d MiB", before>>20)
	}
	punched := sparsifyRestoredTree("sbx_sparse_restore", dir)
	after := allocated(t, dense)
	if after > 64<<20 || punched < size-(64<<20) {
		t.Fatalf("restored rootfs still holds %d MiB (punched %d MiB): the zeros stay dirty for the guest's first flush", after>>20, punched>>20)
	}
	want, _ := os.ReadFile(src)
	got, _ := os.ReadFile(dense)
	if !bytes.Equal(want, got) {
		t.Fatal("sparsify changed the image's bytes")
	}
	if a := allocated(t, small); a == 0 {
		t.Fatal("a small file below sparseRestoreMinBytes was punched")
	}
}
