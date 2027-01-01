package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// guestKmodTree stages a canonical module tree for kver under a fresh dataRoot.
func guestKmodTree(t *testing.T, kver string) string {
	t.Helper()
	prev := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prev; guestKmodImage.Store("") })
	src := filepath.Join(guestKmodDir(), "modules", kver)
	var dep []string
	for _, p := range []string{
		"kernel/net/vmw_vsock/vsock.ko.zst",
		"kernel/net/vmw_vsock/vmw_vsock_virtio_transport_common.ko.zst",
		"kernel/net/vmw_vsock/vmw_vsock_virtio_transport.ko.zst",
		"kernel/fs/fuse/virtiofs.ko.zst",
		"kernel/net/bridge/bridge.ko.zst",
	} {
		if err := os.MkdirAll(filepath.Dir(filepath.Join(src, p)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(src, p), []byte(p), 0o600); err != nil {
			t.Fatal(err)
		}
		dep = append(dep, p+":")
	}
	if err := os.WriteFile(filepath.Join(src, "modules.dep"), []byte(strings.Join(dep, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return src
}

// Every host must hold the same bytes under the same name: a memory snapshot
// names the file, and a stopped sandbox resumes on any host.
func TestGuestKmodImageIsReproducibleAndNamedByContent(t *testing.T) {
	if _, err := exec.LookPath("mksquashfs"); err != nil {
		t.Skip("mksquashfs not installed")
	}
	const kver = "6.8.0-88-generic"
	src := guestKmodTree(t, kver)
	first, err := ensureGuestKmodImage(kver)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(filepath.Base(first), "kmod-"+kver+"-") || filepath.Dir(first) != guestKmodDir() {
		t.Fatalf("image %s", first)
	}
	// Another host: same tree, its own build, files unpacked at another time.
	built, _ := os.Stat(first)
	os.Remove(first)
	os.Remove(filepath.Join(guestKmodDir(), "kmod-"+kver+".current"))
	old := time.Unix(1e9, 0)
	os.Chtimes(filepath.Join(src, "kernel/net/bridge/bridge.ko.zst"), old, old)
	again, err := ensureGuestKmodImage(kver)
	if err != nil || again != first {
		t.Fatalf("rebuild of the same tree = %s, %v; want %s", again, err, first)
	}
	if st, _ := os.Stat(again); st.Size() != built.Size() {
		t.Fatalf("rebuild is %d bytes, first build %d", st.Size(), built.Size())
	}
	// A restart finds the image without building.
	path := os.Getenv("PATH")
	t.Setenv("PATH", "")
	if p, err := ensureGuestKmodImage(kver); err != nil || p != first {
		t.Fatalf("restart = %s, %v", p, err)
	}
	t.Setenv("PATH", path)
	// A different tree gets a different name; the old image stays for the
	// snapshots that name it.
	os.WriteFile(filepath.Join(src, "kernel/net/bridge/bridge.ko.zst"), []byte("rebuilt"), 0o600)
	os.Remove(filepath.Join(guestKmodDir(), "kmod-"+kver+".current"))
	changed, err := ensureGuestKmodImage(kver)
	if err != nil || changed == first {
		t.Fatalf("changed tree = %s, %v", changed, err)
	}
	if _, err := os.Stat(first); err != nil {
		t.Fatalf("the old image was removed: %v", err)
	}
	if left, _ := filepath.Glob(filepath.Join(guestKmodDir(), ".*tmp")); len(left) != 0 {
		t.Fatalf("temp files left: %v", left)
	}
}

func TestGuestKmodImageNeedsAStagedTree(t *testing.T) {
	src := guestKmodTree(t, "6.8.0-88-generic")
	os.Remove(filepath.Join(src, "kernel/fs/fuse/virtiofs.ko.zst"))
	if p, err := ensureGuestKmodImage("6.8.0-88-generic"); err == nil {
		t.Fatalf("built %s from an incomplete tree", p)
	}
	t.Setenv("PT_GUEST_KMOD", "1")
	if spec := guestKmodDiskSpec(); spec != "" {
		t.Fatalf("attached %q with no image", spec)
	}
}

func TestGuestKmodDiskIsOnUnlessSwitchedOff(t *testing.T) {
	guestKmodTree(t, "k")
	guestKmodImage.Store("/img/kmod-k-0123456789abcdef.sqfs")
	t.Setenv("PT_GUEST_KMOD", "0")
	if spec := guestKmodDiskSpec(); spec != "" {
		t.Fatalf("attached %q with the kill switch on", spec)
	}
	want := "path=/img/kmod-k-0123456789abcdef.sqfs,readonly=on,image_type=raw,num_queues=1,serial=pt-kmod"
	for _, v := range []string{"", "1"} { // on by default; the old opt-in still reads as on
		t.Setenv("PT_GUEST_KMOD", v)
		if spec := guestKmodDiskSpec(); spec != want {
			t.Fatalf("PT_GUEST_KMOD=%q: spec %q, want %q", v, spec, want)
		}
	}
}

// Only a module image this host lacks sends a resume to a cold boot; the
// sandbox's own disks are restoreVM's business.
func TestGuestKmodDiskMissingNamesOnlyTheModuleImage(t *testing.T) {
	guestKmodTree(t, "k")
	have := filepath.Join(guestKmodDir(), "kmod-k-aaaaaaaaaaaaaaaa.sqfs")
	lack := filepath.Join(guestKmodDir(), "kmod-k-bbbbbbbbbbbbbbbb.sqfs")
	os.WriteFile(have, nil, 0o644)
	cfg := filepath.Join(t.TempDir(), "config.json")
	write := func(paths ...string) {
		var disks []string
		for _, p := range paths {
			disks = append(disks, `{"path":"`+p+`","readonly":false}`)
		}
		os.WriteFile(cfg, []byte(`{"disks":[`+strings.Join(disks, ",")+`]}`), 0o644)
	}
	for _, tc := range []struct {
		paths []string
		want  string
	}{
		{[]string{"/var/platinum/data/vms/sbx/rootfs.ext4", "/elsewhere/vol.img"}, ""},
		{[]string{"/var/platinum/data/vms/sbx/rootfs.ext4", have}, ""},
		{[]string{"/var/platinum/data/vms/sbx/rootfs.ext4", lack}, lack},
	} {
		write(tc.paths...)
		if got := guestKmodDiskMissing(cfg); got != tc.want {
			t.Fatalf("%v: got %q, want %q", tc.paths, got, tc.want)
		}
	}
	os.WriteFile(cfg, []byte("{"), 0o644)
	if got := guestKmodDiskMissing(cfg); got != "" {
		t.Fatalf("unreadable config: %q", got)
	}
}
