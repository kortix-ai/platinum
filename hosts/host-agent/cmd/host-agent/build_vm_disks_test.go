package main

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestBuildDiskSpecs(t *testing.T) {
	useTempDataRoot(t)
	put := func(id string, names ...string) string {
		dir := filepath.Join(dataRoot, "vms", id)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		for _, n := range names {
			if err := os.WriteFile(filepath.Join(dir, n), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		return dir
	}
	all := []string{"build-tools.ro.raw", "build-out.raw", "rootfs.ext4", "ch.log", "build-toolongname.raw", "build-a,b.raw", "build-x.qcow2"}
	dir := put("buildvm-1", all...)
	if err := os.Symlink("/etc/passwd", filepath.Join(dir, "build-link.raw")); err != nil {
		t.Fatal(err)
	}
	want := []string{
		"path=" + dir + "/build-out.raw,readonly=off,image_type=raw,num_queues=4,queue_size=256,serial=pt-build-out",
		"path=" + dir + "/build-tools.ro.raw,readonly=on,image_type=raw,num_queues=4,queue_size=256,serial=pt-build-tools",
	}
	if got := buildDiskSpecs("buildvm-1", 4); !reflect.DeepEqual(got, want) {
		t.Errorf("got  %q\nwant %q", got, want)
	}
	// Whatever lies in its jail, a sandbox boots with the disks it always had.
	for _, id := range []string{"sbx_1", "boottest-1", "warmcap-1"} {
		put(id, all...)
		if got := buildDiskSpecs(id, 4); got != nil {
			t.Errorf("%s: got %q, want none", id, got)
		}
	}
	if got := buildDiskSpecs("buildvm-gone", 4); got != nil {
		t.Errorf("no jail: got %q, want none", got)
	}
}

// They follow every other guest disk, so none of those changes its letter, and
// come under the VM's rate limits, unlike the module disk after them.
func TestBuildDisksInTheBootsDiskList(t *testing.T) {
	src := funcBody(t, srcOf(t, "main.go"), "func startVMAt(")
	last := -1
	for _, s := range []string{"rootDiskSpec(overlayPath", "volDiskSpecs(sandboxID", "scratchDiskSpec(sandboxID", "buildDiskSpecs(sandboxID", "withDiskRateLimits(diskArgs", "guestKmodDiskSpec()"} {
		i := strings.Index(src, s)
		if i <= last {
			t.Fatalf("%s is missing or out of order in the boot's disk list", s)
		}
		last = i
	}
}
