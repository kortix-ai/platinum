package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// Each folder is written once for a group, when nothing in it changes any
// more, and before the host is told. A disk that hangs is not waited for.
func TestSwapFilesWritesTheFolders(t *testing.T) {
	t.Cleanup(func() { syncFolder = (*os.File).Sync })
	g := newGapGuest(t)
	sub := &gapGuest{t: t, dir: g.dir + "/sub"}
	sub.f = sub.dir + "/f.txt"
	if err := os.Mkdir(sub.dir, 0o755); err != nil {
		t.Fatal(err)
	}
	files := append(sub.stagedNew(1), sub.change("old", false), g.change("old", false))
	wrote := map[uint64]int{}
	syncFolder = func(d *os.File) error {
		wrote[inodeAt(d)]++
		sub.holds(map[string]string{"0": "head", "f.txt": "head"})
		if b, _ := os.ReadFile(g.f); string(b) != "head" {
			t.Errorf("written too early, %s holds %q", g.f, b)
		}
		return d.Sync()
	}
	if r := doSwapFiles(req{Root: g.dir, Label: swapLabel, Swaps: files}); !r.OK || !strings.HasPrefix(strings.Join(r.Results, ","), "OK 1") {
		t.Fatalf("%q %s", r.Results, r.Error)
	}
	if len(wrote) != 2 || wrote[inode(g.dir)] != 1 || wrote[inode(sub.dir)] != 1 {
		t.Errorf("wrote folders %v, want %d and %d once", wrote, inode(g.dir), inode(sub.dir))
	}

	end, ended := make(chan struct{}), make(chan struct{})
	syncFolder = func(*os.File) error { <-end; close(ended); return nil }
	t0 := time.Now()
	if said := g.swap(g.change("old", false)); !strings.HasPrefix(said, "OK 1") || time.Since(t0) > swapFor+500*time.Millisecond {
		t.Errorf("a disk that hangs: %q after %v", said, time.Since(t0))
	}
	close(end)
	select {
	case <-ended:
	case <-time.After(swapFor):
		t.Error("the folder was not written")
	}
}

// A program writes into a file that was just put in place and calls fdatasync.
// The disk as it is at that moment, as after a power cut, has what it wrote.
func TestSwapFilesOutlastsAPowerCut(t *testing.T) {
	dir := t.TempDir()
	disk, mnt, cut, look := dir+"/disk", dir+"/mnt", dir+"/cut", dir+"/look"
	run := func(args ...string) error {
		out, err := exec.Command(args[0], args[1:]...).CombinedOutput()
		if err != nil {
			t.Logf("%q: %v %s", args, err, out)
		}
		return err
	}
	for _, d := range []string{mnt, look} {
		if err := os.Mkdir(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if run("truncate", "-s", "16M", disk) != nil || run("mkfs.ext4", "-q", "-F", disk) != nil || run("mount", "-o", "loop,noatime", disk, mnt) != nil {
		t.Skip("needs root, and ext4 on a loop device")
	}
	defer run("umount", mnt)
	g := &gapGuest{t: t, dir: mnt, f: mnt + "/f.txt"}
	s := g.change("old", false)
	unix.Sync()
	if said := g.swap(s); !strings.HasPrefix(said, "OK 1") {
		t.Fatal(said)
	}
	f, err := os.OpenFile(g.f, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteAt([]byte("mine"), 0); err != nil {
		t.Fatal(err)
	}
	if err := unix.Fdatasync(int(f.Fd())); err != nil {
		t.Fatal(err)
	}
	if run("cp", disk, cut) != nil || run("mount", "-o", "loop", cut, look) != nil {
		t.Fatal("no copy of the disk")
	}
	defer run("umount", look)
	if b, err := os.ReadFile(filepath.Join(look, "f.txt")); err != nil || !bytes.Equal(b, []byte("mine")) {
		t.Errorf("after the cut the file holds %q (%v): what the program wrote is gone", b, err)
	}
}
