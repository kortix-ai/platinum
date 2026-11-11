package main

import (
	"bytes"
	"encoding/binary"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

// A fork made at the org's current volume size is a bigger disk holding its
// source's smaller ext4 (control plane vol/grow.ts). The mount grows it, online,
// and keeps every file. The fixture is pt-volfs mkfs's own mke2fs line at the
// 10 GiB of the old size class, grown to 100 GiB: the journal-credit limit of
// an online grow (host-agent disk_grow.go onlineGrowJournalBlocker) is about
// that step, so it is the one exercised. It then grows on to 500 GiB and
// 1024 GiB, the largest size class an org override can give a fork. Both
// lines pt-volfs mkfs has used are grown: the one images were first built
// with (flex groups of 16, inode tables zeroed by mke2fs) and today's
// (-G 4096, inode tables left as holes and marked zeroed).
func TestGrowMountedVolumeFillsABiggerDisk(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root (a loop device and a mount)")
	}
	for _, tool := range []string{"mke2fs", "losetup"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("needs %s to build the fixture", tool)
		}
	}
	t.Run("zeroed", func(t *testing.T) {
		growVolumeFixture(t, "-E", "lazy_itable_init=0,lazy_journal_init=0,nodiscard,root_owner=0:0")
	})
	t.Run("prezeroed", func(t *testing.T) {
		growVolumeFixture(t, "-G", "4096", "-E", "assume_storage_prezeroed=1,nodiscard,root_owner=0:0")
	})
}

func growVolumeFixture(t *testing.T, mkfsArgs ...string) {
	dir := t.TempDir()
	img := filepath.Join(dir, "vol.img")
	mnt := filepath.Join(dir, "mnt")
	if err := os.Mkdir(mnt, 0o755); err != nil {
		t.Fatal(err)
	}
	const gib = int64(1) << 30
	if err := os.WriteFile(img, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(img, 10*gib); err != nil {
		t.Fatal(err)
	}
	run := func(name string, args ...string) string {
		t.Helper()
		out, err := exec.Command(name, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("%s %s: %v: %s", name, strings.Join(args, " "), err, out)
		}
		return strings.TrimSpace(string(out))
	}
	args := append([]string{"-q", "-F", "-t", "ext4", "-b", "4096", "-i", "16384", "-m", "0"}, mkfsArgs...)
	if out, err := exec.Command("mke2fs", append(args, img, "10485760k")...).CombinedOutput(); err != nil {
		if strings.Contains(string(out), "assume_storage_prezeroed") {
			t.Skipf("this mke2fs predates assume_storage_prezeroed: %s", out)
		}
		t.Fatalf("mke2fs %s: %v: %s", strings.Join(mkfsArgs, " "), err, out)
	}
	loop, err := exec.Command("losetup", "-f", "--show", img).CombinedOutput()
	if err != nil {
		t.Skipf("no loop device: %v: %s", err, loop)
	}
	dev := strings.TrimSpace(string(loop))
	defer exec.Command("losetup", "-d", dev).Run()
	if err := unix.Mount(dev, mnt, "ext4", volMountFlags(false), "discard"); err != nil {
		t.Skipf("mount ext4 on a loop device: %v", err)
	}
	defer unix.Unmount(mnt, 0)

	data := bytes.Repeat([]byte("sticky"), 1<<16)
	if err := os.WriteFile(filepath.Join(mnt, "kept"), data, 0o644); err != nil {
		t.Fatal(err)
	}
	size := func() int64 {
		var st unix.Statfs_t
		if err := unix.Statfs(mnt, &st); err != nil {
			t.Fatal(err)
		}
		return int64(st.Blocks) * st.Bsize
	}
	before := size()
	// The filesystem's own size, from its superblock: blocks x block size.
	// statfs is no measure of a grow filling the disk, as it leaves out
	// ext4's metadata (an inode table of 16 GiB per TiB at -i 16384).
	fsBytes := func() int64 {
		t.Helper()
		unix.Sync()
		f, err := os.Open(dev)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		sb := make([]byte, 1024)
		if _, err := f.ReadAt(sb, 1024); err != nil {
			t.Fatal(err)
		}
		blocks := int64(binary.LittleEndian.Uint32(sb[0x04:]))
		if binary.LittleEndian.Uint32(sb[0x60:])&0x80 != 0 { // INCOMPAT_64BIT
			blocks |= int64(binary.LittleEndian.Uint32(sb[0x150:])) << 32
		}
		return blocks << (10 + binary.LittleEndian.Uint32(sb[0x18:]))
	}

	// The disk is the filesystem's size: a no-op, and one that writes
	// nothing. A resize ioctl with nothing to add rewrote the superblock and
	// all its backups, so every writable mount of an unchanged volume
	// committed them.
	writes := func() string {
		t.Helper()
		unix.Sync()
		b, err := os.ReadFile("/sys/block/" + filepath.Base(dev) + "/stat")
		if err != nil {
			t.Skipf("no write counters for %s: %v", dev, err)
		}
		return strings.Fields(string(b))[6] // sectors written
	}
	w0 := writes()
	growMountedVolume("pv-test", mnt)
	if got := size(); got != before {
		t.Fatalf("a grow with no new space changed the size: %d -> %d", before, got)
	}
	if w1 := writes(); w1 != w0 {
		t.Fatalf("a grow with no new space wrote to the disk: %s -> %s sectors", w0, w1)
	}

	if err := os.Truncate(img, 100*gib); err != nil {
		t.Fatal(err)
	}
	run("losetup", "-c", dev)
	if err := growFS(mnt); err != nil {
		t.Fatalf("grow 10 -> 100 GiB: %v", err)
	}
	if got := fsBytes(); got != 100*gib {
		t.Fatalf("after the grow the filesystem is %d bytes, want 100 GiB (statfs was %d)", got, before)
	}
	got, err := os.ReadFile(filepath.Join(mnt, "kept"))
	if err != nil || !bytes.Equal(got, data) {
		t.Fatalf("a file written before the grow changed: %v", err)
	}
	growMountedVolume("pv-test", mnt) // again: already full size

	if err := os.Truncate(img, 500*gib); err != nil {
		t.Fatal(err)
	}
	run("losetup", "-c", dev)
	if err := growFS(mnt); err != nil {
		t.Fatalf("grow 100 -> 500 GiB: %v", err)
	}
	if got := fsBytes(); got != 500*gib {
		t.Fatalf("after the second grow the filesystem is %d bytes, want 500 GiB", got)
	}
	if err := os.Truncate(img, 1024*gib); err != nil {
		t.Fatal(err)
	}
	run("losetup", "-c", dev)
	if err := growFS(mnt); err != nil {
		t.Fatalf("grow 500 -> 1024 GiB: %v", err)
	}
	if got := fsBytes(); got != 1024*gib {
		t.Fatalf("after the third grow the filesystem is %d bytes, want 1024 GiB", got)
	}
	if err := os.WriteFile(filepath.Join(mnt, "after"), data, 0o644); err != nil {
		t.Fatalf("write after the grow: %v", err)
	}
	if err := unix.Unmount(mnt, 0); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("e2fsck", "-fn", img).CombinedOutput(); err != nil {
		t.Fatalf("e2fsck after the grow: %v: %s", err, out)
	}
}
