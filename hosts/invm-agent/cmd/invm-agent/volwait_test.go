package main

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// awaitIn gives the waiter a mountinfo of these "path fstype source" lines, where disks named /dev/vol… are volumes.
func awaitIn(t *testing.T, lines ...string) (set func(lines ...string)) {
	t.Helper()
	was, wasVol := volAwaitMountinfo, volAwaitIsVolume
	t.Cleanup(func() { volAwaitMountinfo, volAwaitIsVolume = was, wasVol })
	volAwaitMountinfo = filepath.Join(t.TempDir(), "mountinfo")
	volAwaitIsVolume = func(m mountEntry) bool { return m.fsType == "fuse.nodefs" || strings.HasPrefix(m.source, "/dev/vol") }
	set = func(lines ...string) {
		var b strings.Builder
		for i, l := range lines {
			f := strings.Fields(l)
			fmt.Fprintf(&b, "%d 1 254:%d / %s rw,relatime shared:1 - %s %s rw\n", 20+i, i, f[0], f[1], f[2])
		}
		tmp := volAwaitMountinfo + ".new"
		if err := os.WriteFile(tmp, []byte(b.String()), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(tmp, volAwaitMountinfo); err != nil {
			t.Fatal(err)
		}
	}
	set(lines...)
	return set
}

func TestOnlyAVolumeMountedExactlyThereCounts(t *testing.T) {
	real, link := t.TempDir(), filepath.Join(t.TempDir(), "link")
	if r, err := filepath.EvalSymlinks(real); err == nil {
		real = r
	}
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name, path string
		mounts     []string
		there      bool
	}{
		{"a disk", "/data", []string{"/ ext4 /dev/vda", "/data ext4 /dev/vol1"}, true},
		{"a share", "/data", []string{"/data fuse.nodefs nodefs"}, true},
		{"nothing", "/data", []string{"/ ext4 /dev/vda"}, false},
		{"something else on it", "/data", []string{"/data tmpfs tmpfs"}, false},
		{"something else over the volume", "/data", []string{"/data ext4 /dev/vol1", "/data tmpfs tmpfs"}, false},
		{"the volume over something else", "/data", []string{"/data tmpfs tmpfs", "/data ext4 /dev/vol1"}, true},
		{"a volume above it", "/data/in", []string{"/data ext4 /dev/vol1"}, false},
		{"a volume below it", "/data", []string{"/data/in ext4 /dev/vol1"}, false},
		{"a volume beside it, with its name in front", "/data", []string{"/data2 ext4 /dev/vol1"}, false},
		{"a name with a space, a tab and a backslash", "/my \t\\data", []string{`/my\040\011\134data ext4 /dev/vol1`}, true},
		{"a name with a colon and quotes", `/d:a"t'a`, []string{`/d:a"t'a ext4 /dev/vol1`}, true},
		{"a slash at the end", "/data/", []string{"/data ext4 /dev/vol1"}, true},
		{"a link on the way, which the kernel follows", link + "/data", []string{real + "/data ext4 /dev/vol1"}, true},
	} {
		awaitIn(t, c.mounts...)
		if missing := withoutVolume([]string{c.path}); (len(missing) == 0) != c.there {
			t.Errorf("%s: missing %q, want it there: %v", c.name, missing, c.there)
		}
	}
	awaitIn(t, "/a ext4 /dev/vol1")
	if missing := withoutVolume([]string{"/a", "/b"}); !slices.Equal(missing, []string{"/b"}) {
		t.Errorf("of two, one mounted: missing %q", missing)
	}
}

// ownDisk gives the waiter this folder as the VM's own disk.
func ownDisk(t *testing.T, dir string) {
	t.Helper()
	was := volAwaitOwnDisk
	t.Cleanup(func() { volAwaitOwnDisk = was })
	volAwaitOwnDisk = func() (int, error) { return unix.Open(dir, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0) }
}

func TestAwaitReturnsOnceEveryVolumeIsMountedAndSaysWhatItWaitedFor(t *testing.T) {
	disk := t.TempDir()
	for _, dir := range []string{"/app/dist", "/b"} { // the image has files of its own in /app, and an empty /b
		if err := os.MkdirAll(disk+dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	ownDisk(t, disk)
	set := awaitIn(t, "/ ext4 /dev/vda")
	var out bytes.Buffer
	done := make(chan int)
	go func() { done <- runVolHelper([]string{"await", `["/b", "/app", "/new"]`}, os.Stdout, &out) }()
	time.Sleep(volAwaitQuiet + 300*time.Millisecond)
	set("/b ext4 /dev/vol1", "/new ext4 /dev/vol2")
	select {
	case <-done:
		t.Fatal("it returned with two of three volumes mounted")
	case <-time.After(300 * time.Millisecond):
	}
	set("/b ext4 /dev/vol1", "/new ext4 /dev/vol2", "/app fuse.nodefs nodefs")
	if code := <-done; code != 0 {
		t.Fatalf("exit %d: %s", code, out.String())
	}
	want := []string{
		"[platinum] The program starts once its volumes are mounted. Not mounted yet: /b, /app, /new.",
		"[platinum] The volumes were mounted after 6 s. The program starts now.",
		"[platinum] The image has files of its own in /app. The volume mounted there hides them.",
	}
	if got := strings.Split(strings.TrimSpace(out.String()), "\n"); !slices.Equal(got, want) {
		t.Errorf("the log says\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

func TestTheImagesFilesAreFoundUnderAVolumeThatIsMounted(t *testing.T) {
	disk, was := t.TempDir(), volAwaitOwnDisk
	t.Cleanup(func() { volAwaitOwnDisk = was })
	volAwaitOwnDisk = func() (int, error) {
		return unix.OpenTree(unix.AT_FDCWD, disk, unix.OPEN_TREE_CLONE|unix.OPEN_TREE_CLOEXEC)
	}
	for _, dir := range []string{"/srv/app/dist", "/empty"} {
		if err := os.MkdirAll(disk+dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("/srv", disk+"/link"); err != nil {
		t.Fatal(err)
	}
	for _, at := range []string{disk + "/srv/app", disk + "/empty"} {
		if err := unix.Mount("tmpfs", at, "tmpfs", 0, ""); err != nil {
			t.Skipf("this test has to mount something: %v", err)
		}
		t.Cleanup(func() { unix.Unmount(at, unix.MNT_DETACH) })
	}
	if err := os.WriteFile(disk+"/empty/of the volume", nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if got, want := imageFilesUnder([]string{"/empty", "/link/app", "/none"}), []string{"/link/app"}; !slices.Equal(got, want) {
		t.Errorf("files of the image under %q, want %q", got, want)
	}
}

func TestAwaitSaysNothingWhenTheVolumesAreThere(t *testing.T) {
	ownDisk(t, t.TempDir())
	awaitIn(t, "/data ext4 /dev/vol1")
	for _, list := range []string{`["/data"]`, `[]`} {
		var out bytes.Buffer
		if code := runVolHelper([]string{"await", list}, os.Stdout, &out); code != 0 || out.Len() > 0 {
			t.Errorf("%s: exit %d, %q", list, code, out.String())
		}
	}
	for _, args := range [][]string{{"await"}, {"await", "/data"}, {"await", "[]", "[]"}} {
		if code := runVolHelper(args, os.Stdout, &bytes.Buffer{}); code != volExitUsage {
			t.Errorf("%q: exit %d, want its usage", args, code)
		}
	}
}

func TestTheAgentSaysItsVMWaitsOnlyWhereTheLauncherDoes(t *testing.T) {
	was := volAwaitLauncher
	t.Cleanup(func() { volAwaitLauncher = was })
	volAwaitLauncher = filepath.Join(t.TempDir(), "pt-app")
	says := func() bool { return slices.Contains(guestCaps(), "vol1.await") }
	if says() {
		t.Error("an image with no launcher")
	}
	if err := os.WriteFile(volAwaitLauncher, []byte("#!/bin/sh\ncd /app\nexec node server.js\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if says() {
		t.Error("a launcher from before it waited")
	}
	// The one the build writes.
	script, err := os.ReadFile("../../../../infra/scripts/template-from-docker.sh")
	if err != nil {
		t.Skip(err)
	}
	_, launcher, _ := strings.Cut(string(script), "# Auto-generated from the OCI image's ENTRYPOINT + CMD.")
	launcher, _, _ = strings.Cut(launcher, "\nEOF\n")
	if err := os.WriteFile(volAwaitLauncher, []byte(launcher), 0o755); err != nil {
		t.Fatal(err)
	}
	if !says() {
		t.Error("the launcher the build writes")
	}
}
