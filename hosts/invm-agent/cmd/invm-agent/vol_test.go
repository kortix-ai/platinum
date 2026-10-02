package main

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"golang.org/x/sys/unix"
)

// A `pt` invocation that falls through to main() boots a second agent inside a
// live guest, so the routing is pinned.
func TestVolHelperArgs(t *testing.T) {
	cases := []struct {
		argv   []string
		helper bool
		args   []string
	}{
		{[]string{"/usr/local/bin/invm-agent"}, false, nil},
		{[]string{"/sbin/pt-init"}, false, nil},
		{[]string{"pt-vol", "commit", "/data"}, true, []string{"commit", "/data"}},
		{[]string{"/usr/local/bin/pt-vol"}, true, []string{}},
		{[]string{"pt", "vol", "pull"}, true, []string{"pull"}},
		{[]string{"/usr/local/bin/pt", "volume", "status", "/x"}, true, []string{"status", "/x"}},
		{[]string{"pt", "sandbox", "ls"}, true, nil},
		{[]string{"pt"}, true, nil},
	}
	for _, c := range cases {
		args, helper := volHelperArgs(c.argv)
		if helper != c.helper || !reflect.DeepEqual(args, c.args) {
			t.Errorf("%v: got (%v, %v), want (%v, %v)", c.argv, args, helper, c.args, c.helper)
		}
	}
}

// Mount-path matching decides what an unmount tears down and what counts as a
// holder, so a mis-parsed or prefix-confused path is data loss or a false busy.
func TestVolMountinfoAndPaths(t *testing.T) {
	e, ok := parseMountinfoLine(`36 25 254:16 / /mnt/my\040data rw,noatime shared:1 - ext4 /dev/vdb rw`)
	if !ok || e.dev != unix.Mkdev(254, 16) || e.mountPoint != "/mnt/my data" || e.fsType != "ext4" {
		t.Fatalf("parse: %+v %v", e, ok)
	}
	within := []struct {
		p, dir string
		want   bool
	}{
		{"/data", "/data", true},
		{"/data/a/b", "/data", true},
		{"/database", "/data", false},
		{"/dat", "/data", false},
		{"/x", "/", true},
	}
	for _, c := range within {
		if got := pathWithin(c.p, c.dir); got != c.want {
			t.Errorf("pathWithin(%q, %q) = %v", c.p, c.dir, got)
		}
	}
	for s, want := range map[string]bool{
		"pvabcdefghijkl-1":      true,
		"pvabcdefghijkl-zz":     true,
		"pvabcdefghijkl-123456": false, // over 20 bytes
		"vol_abc":               false,
		"pv../x":                false,
		"":                      false,
	} {
		if isVolSerial(s) != want {
			t.Errorf("isVolSerial(%q) != %v", s, want)
		}
	}
}

// A volume is written by other sandboxes: a device node or setuid binary on
// it must never take effect here, read-only or not.
func TestVolMountFlags(t *testing.T) {
	for _, ro := range []bool{false, true} {
		f := volMountFlags(ro)
		if f&unix.MS_NODEV == 0 || f&unix.MS_NOSUID == 0 {
			t.Errorf("readOnly=%v: flags %#x lack nodev or nosuid", ro, f)
		}
		if (f&unix.MS_RDONLY != 0) != ro {
			t.Errorf("readOnly=%v: flags %#x", ro, f)
		}
	}
}

// A read-only view catches up by vol_apply while readers use it: a replaced
// file must never be missing, an open copy keeps the version it opened, and a
// path can never lead out of the view through a symlink.
func TestVolApplyNeverHidesAFile(t *testing.T) {
	root := t.TempDir()
	uid, gid := os.Getuid(), os.Getgid()
	must := func(res []string) {
		t.Helper()
		for i, r := range res {
			if r != "" {
				t.Fatalf("op %d: %s", i, r)
			}
		}
	}
	must(volApplyOps(root, []volApplyOp{{Op: "mkdir", Path: "ds", Mode: 0o755, UID: uid, GID: gid}}))
	if err := os.WriteFile(filepath.Join(root, "ds/f"), []byte("v0"), 0o644); err != nil {
		t.Fatal(err)
	}
	held, err := os.Open(filepath.Join(root, "ds/f"))
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()

	stop := make(chan struct{})
	misses := make(chan int)
	go func() {
		n := 0
		for {
			select {
			case <-stop:
				misses <- n
				return
			default:
			}
			if _, err := os.ReadFile(filepath.Join(root, "ds/f")); err != nil {
				n++
			}
		}
	}()
	for i := 1; i <= 300; i++ {
		tmp := fmt.Sprintf("ds/.pt-repl.view%d.tmp", i)
		if err := os.WriteFile(filepath.Join(root, tmp), []byte(fmt.Sprintf("v%d", i)), 0o600); err != nil {
			t.Fatal(err)
		}
		must(volApplyOps(root, []volApplyOp{{Op: "rename", Path: "ds/f", From: tmp, Mode: 0o644, UID: uid, GID: gid, MtimeNs: 1_700_000_000_123_456_789}}))
	}
	close(stop)
	if n := <-misses; n != 0 {
		t.Fatalf("the replaced file was missing for %d reads", n)
	}
	if b, _ := io.ReadAll(held); string(b) != "v0" {
		t.Fatalf("the open copy reads %q, want v0", b)
	}
	if b, _ := os.ReadFile(filepath.Join(root, "ds/f")); string(b) != "v300" {
		t.Fatalf("the path reads %q, want v300", b)
	}
	if fi, _ := os.Stat(filepath.Join(root, "ds/f")); fi.Mode().Perm() != 0o644 || fi.ModTime().UnixNano() != 1_700_000_000_123_456_789 {
		t.Fatalf("mode %v mtime %d", fi.Mode(), fi.ModTime().UnixNano())
	}

	// A directory head replaced by a symlink to somewhere outside: the
	// symlink is made, and nothing is ever written through it.
	outside := t.TempDir()
	must(volApplyOps(root, []volApplyOp{{Op: "rm", Path: "ds/f"}, {Op: "symlink", Path: "ds", Target: outside, UID: uid, GID: gid}}))
	if res := volApplyOps(root, []volApplyOp{{Op: "mkdir", Path: "ds/x", Mode: 0o755, UID: uid, GID: gid}}); res[0] == "" {
		t.Fatal("mkdir through a symlink was allowed")
	}
	if ents, _ := os.ReadDir(outside); len(ents) != 0 {
		t.Fatalf("wrote outside the view: %v", ents)
	}
	// Removing below a path that is gone or not a directory is done already.
	must(volApplyOps(root, []volApplyOp{{Op: "rm", Path: "gone/deeper/f"}, {Op: "rm", Path: "ds/f"}}))
	if res := volApplyOps(root, []volApplyOp{{Op: "rm", Path: "../x"}}); res[0] == "" {
		t.Fatal("a path leaving the root was accepted")
	}
}
