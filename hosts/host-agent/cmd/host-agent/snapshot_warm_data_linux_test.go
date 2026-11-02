//go:build linux

package main

// The S3-backed resume warms the guest-RAM image it just assembled, because CH
// faults guest RAM out of that file on demand (TestS3ResumeLeavesGuestRAMImageResident).
// A guest-RAM image is mostly holes (prod 2026-10-15: 26-41 % of an 8 GiB image
// allocated), and reading a hole never touches the disk. So the warm must read
// the data, all of the data, and nothing else.

import (
	"crypto/rand"
	"os"
	"path/filepath"
	"testing"
	"unsafe"

	"golang.org/x/sys/unix"
)

// residentRange reports the share of pages in [off, off+length) of path that
// are in the page cache (mincore over a read-only mapping, which populates nothing).
func residentRange(t *testing.T, path string, off, length int64) float64 {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	fi, _ := f.Stat()
	m, err := unix.Mmap(int(f.Fd()), 0, int(fi.Size()), unix.PROT_READ, unix.MAP_SHARED)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Munmap(m)
	page := int64(os.Getpagesize())
	vec := make([]byte, (fi.Size()+page-1)/page)
	if _, _, errno := unix.Syscall(unix.SYS_MINCORE, uintptr(unsafe.Pointer(&m[0])), uintptr(len(m)), uintptr(unsafe.Pointer(&vec[0]))); errno != 0 {
		t.Fatal(errno)
	}
	resident, total := 0, 0
	for p := off / page; p < (off+length+page-1)/page; p++ {
		total++
		if vec[p]&1 == 1 {
			resident++
		}
	}
	return float64(resident) / float64(total)
}

func dropCache(t *testing.T, path string) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	_ = unix.Fsync(int(f.Fd()))
	if err := unix.Fadvise(int(f.Fd()), 0, 0, unix.FADV_DONTNEED); err != nil {
		t.Fatal(err)
	}
}

func writeAt(t *testing.T, path string, off int64, n int) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt(buf, off); err != nil {
		t.Fatal(err)
	}
}

func TestWarmOneSnapshotReadsTheDataAndSkipsTheHoles(t *testing.T) {
	snapDir := t.TempDir()
	mem := filepath.Join(snapDir, "memory-ranges")
	const logical = 64 << 20
	writeAt(t, mem, 8<<20, 1<<20)
	writeAt(t, mem, 40<<20, 1<<20)
	if err := os.Truncate(mem, logical); err != nil {
		t.Fatal(err)
	}
	state := []byte(`{"vm":"state"}`)
	if err := os.WriteFile(filepath.Join(snapDir, "state.json"), state, 0o644); err != nil {
		t.Fatal(err)
	}
	if f, err := os.Open(mem); err == nil {
		if _, serr := unix.Seek(int(f.Fd()), 0, unix.SEEK_DATA); serr == unix.EINVAL {
			f.Close()
			t.Skip("filesystem under TempDir cannot report holes")
		}
		f.Close()
	}
	dropCache(t, mem)

	read := warmOneSnapshot(snapDir)

	want := int64(2<<20) + int64(len(state))
	if read != want {
		t.Fatalf("warm read %d bytes, want exactly the %d data bytes (2 MiB of extents + state.json), not the %d logical", read, want, int64(logical))
	}
	for _, off := range []int64{8 << 20, 40 << 20} {
		if r := residentRange(t, mem, off, 1<<20); r < 0.99 {
			t.Fatalf("data extent at %d MiB is %.0f%% resident after the warm; the restore would fault it off disk", off>>20, 100*r)
		}
	}
}

func TestWarmOneSnapshotLeavesADenseImageFullyResident(t *testing.T) {
	snapDir := t.TempDir()
	mem := filepath.Join(snapDir, "memory-ranges")
	writeAt(t, mem, 0, 8<<20)
	dropCache(t, mem)

	if read := warmOneSnapshot(snapDir); read != 8<<20 {
		t.Fatalf("warm read %d bytes of a dense 8 MiB image", read)
	}
	if r := residentRange(t, mem, 0, 8<<20); r < 0.99 {
		t.Fatalf("dense image only %.0f%% resident after the warm", 100*r)
	}
}

func TestWarmOneSnapshotOfAnAllHoleImageReadsNothing(t *testing.T) {
	snapDir := t.TempDir()
	mem := filepath.Join(snapDir, "memory-ranges")
	f, err := os.Create(mem)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(16 << 20); err != nil {
		t.Fatal(err)
	}
	if _, serr := unix.Seek(int(f.Fd()), 0, unix.SEEK_DATA); serr == unix.EINVAL {
		f.Close()
		t.Skip("filesystem under TempDir cannot report holes")
	}
	f.Close()
	if read := warmOneSnapshot(snapDir); read != 0 {
		t.Fatalf("an all-hole image read %d bytes", read)
	}
}
