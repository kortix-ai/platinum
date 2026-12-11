//go:build linux

package main

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

func TestSpawnCloneSuccessAndPrivateDestination(t *testing.T) {
	dir := t.TempDir()
	src, dst := filepath.Join(dir, "source"), filepath.Join(dir, "overlay")
	if err := os.WriteFile(src, []byte("immutable template"), 0600); err != nil {
		t.Fatal(err)
	}
	calls := 0
	copyFixture := func(d, s *os.File) error { calls++; _, err := io.Copy(d, s); return err }
	if !cloneSpawnFile(src, dst, copyFixture) {
		t.Fatal("regular exclusive clone declined")
	}
	if cloneSpawnFile(src, dst, copyFixture) {
		t.Fatal("overwrote existing overlay")
	}
	if calls != 1 {
		t.Fatalf("clone calls %d", calls)
	}
	data, _ := os.ReadFile(dst)
	if string(data) != "immutable template" {
		t.Fatalf("destination %q", data)
	}
	fi, err := os.Stat(dst)
	if err != nil || fi.Mode().Perm() != 0600 {
		t.Fatalf("mode %v, %v", fi, err)
	}
}

func TestSpawnCloneFailureRemovesOnlyOwnOutput(t *testing.T) {
	dir := t.TempDir()
	src, dst := filepath.Join(dir, "source"), filepath.Join(dir, "overlay")
	if err := os.WriteFile(src, []byte("source"), 0600); err != nil {
		t.Fatal(err)
	}
	fail := func(d, s *os.File) error { _, _ = d.Write([]byte("partial")); return unix.EOPNOTSUPP }
	if cloneSpawnFile(src, dst, fail) {
		t.Fatal("accepted failed clone")
	}
	if _, err := os.Lstat(dst); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("partial destination retained: %v", err)
	}
	if err := os.WriteFile(dst, []byte("user data"), 0600); err != nil {
		t.Fatal(err)
	}
	if cloneSpawnFile(src, dst, fail) {
		t.Fatal("existing overlay accepted")
	}
	data, _ := os.ReadFile(dst)
	if string(data) != "user data" {
		t.Fatalf("existing data lost: %q", data)
	}
}

func TestSpawnCloneDeclinesSymlinksAndOtherCallers(t *testing.T) {
	dir := t.TempDir()
	src, dst := filepath.Join(dir, "source"), filepath.Join(dir, "overlay")
	if err := os.WriteFile(src, []byte("source"), 0600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(src, link); err != nil {
		t.Fatal(err)
	}
	if cloneSpawnFile(link, dst, func(d, s *os.File) error { t.Fatal("symlink reached ioctl"); return nil }) {
		t.Fatal("symlink accepted")
	}
	for _, tc := range []struct {
		what string
		bg   bool
		args []string
	}{
		{"backup box", false, []string{"cp", "--reflink=always", src, dst}},
		{"spawn box", true, []string{"cp", "--reflink=always", src, dst}},
		{"spawn box", false, []string{"cp", "--reflink=auto", src, dst}},
		{"spawn box", false, []string{"cp", "--reflink=always", "--sparse=always", src, dst}},
		{"fork box", true, []string{"cp", "--reflink=always", src, dst}},
		{"warm-capture box", false, []string{"cp", "--reflink=always", src, dst}},
	} {
		if trySpawnReflink(tc.what, tc.bg, tc.args) {
			t.Fatalf("unexpected dispatch: %+v", tc)
		}
	}
	if _, err := os.Lstat(dst); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("declined dispatch created output: %v", err)
	}
}

func TestSpawnCloneRealReflink(t *testing.T) {
	dir := t.TempDir()
	src, dst := filepath.Join(dir, "source"), filepath.Join(dir, "overlay")
	if err := os.WriteFile(src, []byte("private clone"), 0600); err != nil {
		t.Fatal(err)
	}
	var cloneErr error
	ok := cloneSpawnFile(src, dst, func(d, s *os.File) error { cloneErr = unix.IoctlFileClone(int(d.Fd()), int(s.Fd())); return cloneErr })
	if errors.Is(cloneErr, unix.EOPNOTSUPP) || errors.Is(cloneErr, unix.EXDEV) || errors.Is(cloneErr, unix.ENOTTY) {
		t.Skipf("filesystem does not support FICLONE: %v", cloneErr)
	}
	if !ok {
		t.Fatalf("clone failed: %v", cloneErr)
	}
	if err := os.WriteFile(dst, []byte("guest writes"), 0600); err != nil {
		t.Fatal(err)
	}
	data, _ := os.ReadFile(src)
	if string(data) != "private clone" {
		t.Fatalf("source changed: %q", data)
	}
}

func TestSpawnCloneUnsupportedFilesystemKeepsCPFallback(t *testing.T) {
	dir := t.TempDir()
	src, dst := filepath.Join(dir, "source"), filepath.Join(dir, "overlay")
	if err := os.WriteFile(src, []byte("fallback works"), 0600); err != nil {
		t.Fatal(err)
	}
	// A symlink source deliberately declines the direct path. The original cp
	// still follows it under the very same admission gate.
	link := filepath.Join(dir, "link")
	if err := os.Symlink(src, link); err != nil {
		t.Fatal(err)
	}
	_, _, _, err := runReflink("spawn fixture", false, "cp", "--reflink=auto", link, dst)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := os.ReadFile(dst)
	if string(data) != "fallback works" {
		t.Fatalf("fallback data %q", data)
	}
}

// stubSpawnFileClone replaces the FICLONE ioctl for one test.
func stubSpawnFileClone(t *testing.T, clone func(dst, src *os.File) error) {
	t.Helper()
	prev := spawnFileClone
	spawnFileClone = clone
	t.Cleanup(func() { spawnFileClone = prev })
}

// A warm fork's rootfs clone (cloneForkRootfs, "fork " label) takes the
// in-process FICLONE inside its gate slot instead of spawning cp. On main it
// spawned `cp --reflink=always` on every restore.
func TestForkRootfsCloneTakesTheDirectReflink(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "tpl", "rootfs-template.ext4")
	dst := filepath.Join(dir, "vms", "sbx_fork", "rootfs.ext4")
	for _, d := range []string{filepath.Dir(src), filepath.Dir(dst)} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(src, []byte("template disk"), 0o644); err != nil {
		t.Fatal(err)
	}
	calls := 0
	stubSpawnFileClone(t, func(d, s *os.File) error { calls++; _, err := io.Copy(d, s); return err })
	if _, err := cloneForkRootfs(src, dst); err != nil {
		t.Fatalf("fork clone: %v", err)
	}
	if calls != 1 {
		t.Fatalf("fork clone ran the in-process clone %d times, want 1 (it spawned cp instead)", calls)
	}
	if data, _ := os.ReadFile(dst); string(data) != "template disk" {
		t.Fatalf("clone holds %q", data)
	}
}

// When the ioctl fails the fork clone still falls back to cp --reflink=always,
// which is strict: on a filesystem without reflink the restore fails loudly
// with cp's own diagnosis, never a byte copy, and no partial file is left.
func TestForkRootfsCloneFallsBackToCPWhenTheIoctlFails(t *testing.T) {
	dir := t.TempDir()
	src, dst := filepath.Join(dir, "rootfs-template.ext4"), filepath.Join(dir, "rootfs.ext4")
	if err := os.WriteFile(src, []byte("template disk"), 0o644); err != nil {
		t.Fatal(err)
	}
	calls := 0
	stubSpawnFileClone(t, func(d, s *os.File) error {
		calls++
		_, _ = d.Write([]byte("partial"))
		return unix.EOPNOTSUPP
	})
	_, err := cloneForkRootfs(src, dst)
	if calls != 1 {
		t.Fatalf("in-process clone tried %d times, want 1", calls)
	}
	if err == nil {
		// The data root reflinks: cp did the clone after the ioctl declined.
		if data, _ := os.ReadFile(dst); string(data) != "template disk" {
			t.Fatalf("cp fallback left %q", data)
		}
		return
	}
	// No reflink here (ext4, tmpfs): the refusal carries cp's output, so cp ran.
	if !strings.Contains(err.Error(), "reflink unavailable") || !strings.Contains(err.Error(), "cp:") {
		t.Fatalf("fallback error does not come from cp: %v", err)
	}
	if b, rerr := os.ReadFile(dst); rerr == nil && string(b) == "partial" {
		t.Fatal("the failed ioctl's partial output was left for the restore")
	}
}

// A failed in-process clone removes the file it created and reports false, so
// the cp fallback never starts from a partial destination. (cp alone would hide
// a leftover: it truncates the destination before its own clone.)
func TestCloneSpawnFileRemovesWhatAFailedIoctlWrote(t *testing.T) {
	dir := t.TempDir()
	src, dst := filepath.Join(dir, "rootfs-template.ext4"), filepath.Join(dir, "rootfs.ext4")
	if err := os.WriteFile(src, []byte("template disk"), 0o644); err != nil {
		t.Fatal(err)
	}
	ok := cloneSpawnFile(src, dst, func(d, s *os.File) error {
		_, _ = d.Write([]byte("partial"))
		return unix.EOPNOTSUPP
	})
	if ok {
		t.Fatal("a failed ioctl reported success")
	}
	if _, err := os.Lstat(dst); !os.IsNotExist(err) {
		t.Fatalf("the failed ioctl's destination was left behind (lstat: %v)", err)
	}
}
