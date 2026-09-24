package main

import (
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
