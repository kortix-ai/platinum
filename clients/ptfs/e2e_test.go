package main

import (
	"os"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Against a real control plane (the local stack of e2e/start.sh, or any
// API): two Volumes, as two machines mount one shared volume, without a
// kernel mount. Skipped unless PTFS_E2E_URL and PTFS_E2E_TOKEN_FILE are set
// (PTFS_E2E_VOLUME defaults to ptfs-e2e).
func e2eVolumes(t *testing.T) (*Volume, *Volume) {
	url, tokFile := os.Getenv("PTFS_E2E_URL"), os.Getenv("PTFS_E2E_TOKEN_FILE")
	if url == "" || tokFile == "" {
		t.Skip("set PTFS_E2E_URL and PTFS_E2E_TOKEN_FILE (clients/ptfs/e2e/start.sh)")
	}
	b, err := os.ReadFile(tokFile)
	if err != nil {
		t.Fatal(err)
	}
	vol := os.Getenv("PTFS_E2E_VOLUME")
	if vol == "" {
		vol = "ptfs-e2e"
	}
	open := func() *Volume {
		a := NewAPI(url, strings.TrimSpace(string(b)), vol, 8, 200)
		inf, err := a.Info(t.Context())
		if err != nil || inf.Type != "sharedfs" {
			t.Fatalf("volume %s: %+v %v", vol, inf, err)
		}
		commit, entries, err := a.List(t.Context(), "")
		if err != nil {
			t.Fatal(err)
		}
		v, err := OpenVolume(t.Context(), a, BuildTree(commit, entries), Options{Live: true, Writable: true, FlushOnRelease: true, CacheRoot: t.TempDir()})
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	return open(), open()
}

func TestE2ETwoMachines(t *testing.T) {
	a, b := e2eVolumes(t)
	dir := "e2e-" + strings.ReplaceAll(time.Now().Format("150405.000000"), ".", "")
	d, err := a.Mkdir(a.tree.Root, dir, 0o755)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.api.Remove(t.Context(), "/"+dir, true) })
	write(t, a, "/"+dir+"/x.txt", "from A")
	if err := b.Refresh(); err != nil {
		t.Fatal(err)
	}
	if got := readAll(t, b, "/"+dir+"/x.txt"); got != "from A" {
		t.Fatalf("B reads %q", got)
	}
	// B changes it; A sees the new bytes after a refresh, under the same inode
	ino := a.tree.Lookup("/" + dir + "/x.txt").Ino
	h, err := b.Open(b.tree.Lookup("/"+dir+"/x.txt"), true, true)
	if err != nil {
		t.Fatal(err)
	}
	h.WriteAt([]byte("from B, longer"), 0)
	if err := h.Flush(); err != nil {
		t.Fatal(err)
	}
	h.Release()
	a.Refresh()
	if got := readAll(t, a, "/"+dir+"/x.txt"); got != "from B, longer" || a.tree.Lookup("/"+dir+"/x.txt").Ino != ino {
		t.Fatalf("A reads %q", got)
	}
	// the real server's refusals arrive as errnos
	if err := a.Rmdir(a.tree.Root, dir); errnoOf(err) != syscall.ENOTEMPTY {
		t.Fatalf("rmdir of a full folder: %v", err)
	}
	// chmod and a link, through the new routes
	m := uint32(0o750)
	if err := a.SetAttr(a.tree.Lookup("/"+dir+"/x.txt"), &m, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := a.Symlink(d, "l", "x.txt"); err != nil {
		t.Fatal(err)
	}
	b.Refresh()
	if at := b.tree.Attr(b.tree.Lookup("/" + dir + "/x.txt")); at.Mode != 0o750 {
		t.Fatalf("B sees mode %o", at.Mode)
	}
	if s, _ := b.Readlink(b.tree.Lookup("/" + dir + "/l")); s != "x.txt" {
		t.Fatalf("B reads link %q", s)
	}
	// rename and remove, seen from B
	if err := a.Rename(d, "x.txt", d, "y.txt", false); err != nil {
		t.Fatal(err)
	}
	if err := a.Unlink(d, "l"); err != nil {
		t.Fatal(err)
	}
	b.Refresh()
	if b.tree.Lookup("/"+dir+"/x.txt") != nil || b.tree.Lookup("/"+dir+"/l") != nil || readAll(t, b, "/"+dir+"/y.txt") != "from B, longer" {
		t.Fatal("B does not see the rename and removal")
	}
}
