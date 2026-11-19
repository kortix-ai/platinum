package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

// fakeRoot is a root disk under a temp dir, built from a table of entries.
type fakeRoot struct {
	t    *testing.T
	root string
}

func newFakeRoot(t *testing.T) *fakeRoot {
	t.Helper()
	return &fakeRoot{t: t, root: t.TempDir()}
}

func (f *fakeRoot) p(rel string) string { return filepath.Join(f.root, rel) }

// g is the host path of the guest path rel, symlinks followed inside the root
// (an absolute /var/run -> /run must not reach this machine's /run).
func (f *fakeRoot) g(rel string) string {
	f.t.Helper()
	p, err := resolveInRoot(f.root, "/"+rel)
	if err != nil {
		f.t.Fatal(err)
	}
	return p
}

func (f *fakeRoot) dir(rel string, mode os.FileMode) {
	f.t.Helper()
	if err := os.MkdirAll(f.p(rel), 0o755); err != nil {
		f.t.Fatal(err)
	}
	if err := unix.Chmod(f.p(rel), uint32(mode)); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fakeRoot) file(rel, body string) {
	f.t.Helper()
	if err := os.MkdirAll(filepath.Dir(f.g(rel)), 0o755); err != nil {
		f.t.Fatal(err)
	}
	if err := os.WriteFile(f.g(rel), []byte(body), 0o644); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fakeRoot) link(rel, target string) {
	f.t.Helper()
	if err := os.MkdirAll(filepath.Dir(f.p(rel)), 0o755); err != nil {
		f.t.Fatal(err)
	}
	if err := os.Symlink(target, f.p(rel)); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fakeRoot) exists(rel string) bool {
	_, err := os.Lstat(f.p(rel))
	return err == nil
}

// guestExists answers as the booted guest would, following symlinks inside
// the root.
func (f *fakeRoot) guestExists(rel string) bool {
	p, err := resolveInRoot(f.root, rel)
	if err != nil {
		return false
	}
	_, err = os.Lstat(p)
	return err == nil
}

// hidingMount stands in for a tmpfs without privileges: the disk's directory
// moves aside to <target>.disk (what the tmpfs hides) and an empty one with
// the tmpfs's mode takes its place.
type hidingMount struct {
	targets []string
	fail    error
}

func (h *hidingMount) mount(target string, mode os.FileMode, uid, gid uint32) error {
	if h.fail != nil {
		return h.fail
	}
	h.targets = append(h.targets, target)
	if err := os.Rename(target, target+".disk"); err != nil {
		return err
	}
	if err := os.Mkdir(target, mode.Perm()); err != nil {
		return err
	}
	return unix.Chmod(target, uint32(mode))
}

func readBootJSON(t *testing.T, f *fakeRoot) platformBootRecord {
	t.Helper()
	p, err := resolveInRoot(f.root, "/run/pt/boot.json")
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("boot.json: %v", err)
	}
	var rec platformBootRecord
	if err := json.Unmarshal(b, &rec); err != nil {
		t.Fatalf("boot.json %q: %v", b, err)
	}
	return rec
}

// debianRoot is a systemd-less Debian root after a boot that ran dockerd and
// Xvfb: /var/run and /var/lock are absolute symlinks into /run, which is a
// plain directory on the disk.
func debianRoot(t *testing.T) *fakeRoot {
	f := newFakeRoot(t)
	f.dir("run", 0o755)
	f.dir("run/lock", 0o1777)
	f.dir("run/sshd", 0o755)                  // `mkdir /run/sshd` in the Dockerfile
	f.dir("run/postgresql", 0o2775)           // the postgres image's socket dir
	f.dir("run/docker/containerd", 0o711)     // left by the last dockerd
	f.link("run/initctl-compat", "/dev/null") // an image's symlink
	f.link("var/run", "/run")
	f.link("var/lock", "/run/lock")
	f.file("var/run/docker.pid", "4242\n")
	f.file("run/docker/containerd/containerd.pid", "4243\n")
	f.file("run/docker.sock", "")
	f.file("run/sshd.pid", "77\n")
	f.file("run/lock/dpkg-stale.lock", "")
	f.file("run/postgresql/.s.PGSQL.5432.lock", "88\n")
	f.file("tmp/.X99-lock", "      5150\n")
	f.file("var/lib/pt/last-boot-id", "11111111-1111-1111-1111-111111111111\n")
	return f
}

// s6Root is an s6-overlay v3 image after a boot: /var/run is a relative
// symlink, /var/lock a real directory, and /run holds the tree s6-overlay
// built last time.
func s6Root(t *testing.T) *fakeRoot {
	f := newFakeRoot(t)
	f.dir("run", 0o755)
	f.link("var/run", "../run")
	f.dir("var/lock", 0o755)
	f.file("run/s6/container_environment/OLD_SECRET", "stale")
	f.dir("run/service/svc-kortix-master", 0o755)
	f.dir("run/s6-rc:s6-rc-init:abcdef/servicedirs", 0o755)
	f.dir("run/s6-linux-init-container-results", 0o755)
	f.dir("run/uncaught-logs", 0o2700)
	f.dir("run/pt-vol/serial1", 0o700)
	f.file("run/platinum/in-sandbox", "")
	f.dir("run/nginx", 0o755)
	f.file("var/run/docker.pid", "4242\n")
	f.file("var/lock/LCK..ttyS0", "123\n")
	f.file("var/lock/subsys/keepme-dir-marker", "") // a file one level down is not a pattern match
	return f
}

const testBootID = "22222222-2222-2222-2222-222222222222"

func TestCleanRootDebianWithoutSystemd(t *testing.T) {
	f := debianRoot(t)
	m := &hidingMount{}
	res := prepareCleanRoot(cleanRootEnv{root: f.root, bootID: testBootID, mountTmpfs: m.mount, logf: t.Logf})

	if res.Reason != bootReasonReboot || !res.RunTmpfs || !res.BootJSON || res.RunDir != "/run" {
		t.Fatalf("result %+v", res)
	}
	if len(m.targets) != 1 || m.targets[0] != f.p("run") {
		t.Fatalf("tmpfs on %v, want only %s", m.targets, f.p("run"))
	}
	// Gone for the guest, and gone from the disk under the tmpfs.
	for _, p := range []string{"/var/run/docker.pid", "/var/lock/dpkg-stale.lock", "/tmp/.X99-lock", "/run/sshd.pid", "/var/run/docker/containerd/containerd.pid", "/run/docker.sock"} {
		if f.guestExists(p) {
			t.Errorf("%s still there for the guest", p)
		}
	}
	for _, p := range []string{"run.disk/docker.pid", "run.disk/lock/dpkg-stale.lock", "run.disk/sshd.pid", "run.disk/docker/containerd/containerd.pid", "tmp/.X99-lock"} {
		if f.exists(p) {
			t.Errorf("%s still on the disk", p)
		}
	}
	// The pid file inside a service's own dir is not ours to judge.
	if !f.exists("run.disk/postgresql/.s.PGSQL.5432.lock") {
		t.Error("removed a file outside the listed paths")
	}
	// The layout is the image's.
	if l, _ := os.Readlink(f.p("var/run")); l != "/run" {
		t.Errorf("/var/run -> %q", l)
	}
	if l, _ := os.Readlink(f.p("var/lock")); l != "/run/lock" {
		t.Errorf("/var/lock -> %q", l)
	}
	// The image's /run directories are back, with their modes.
	for rel, mode := range map[string]uint32{"run/lock": 0o1777, "run/sshd": 0o755, "run/postgresql": 0o2775} {
		var st unix.Stat_t
		if err := unix.Lstat(f.p(rel), &st); err != nil {
			t.Errorf("%s: %v", rel, err)
			continue
		}
		if st.Mode&unix.S_IFMT != unix.S_IFDIR || st.Mode&0o7777 != mode {
			t.Errorf("%s mode %o, want dir %o", rel, st.Mode, mode)
		}
	}
	// dockerd's per-container state of the last boot is not.
	if f.exists("run/docker") {
		t.Error("/run/docker recreated")
	}
	if l, _ := os.Readlink(f.p("run/initctl-compat")); l != "/dev/null" {
		t.Errorf("/run symlink not recreated: %q", l)
	}
	// dockerd can make its pid file and socket.
	if err := os.WriteFile(f.g("var/run/docker.pid"), []byte("1\n"), 0o644); err != nil {
		t.Errorf("dockerd pid file: %v", err)
	}
	if rec := readBootJSON(t, f); rec != (platformBootRecord{BootID: testBootID, Reason: bootReasonReboot, Contract: 1}) {
		t.Errorf("boot.json %+v", rec)
	}
	if got := readBootID(f.p("var/lib/pt/last-boot-id")); got != testBootID {
		t.Errorf("last-boot-id %q", got)
	}
}

func TestCleanRootS6Overlay(t *testing.T) {
	f := s6Root(t)
	m := &hidingMount{}
	res := prepareCleanRoot(cleanRootEnv{root: f.root, bootID: testBootID, mountTmpfs: m.mount, logf: t.Logf})

	if res.Reason != bootReasonFirst || !res.RunTmpfs || !res.BootJSON {
		t.Fatalf("result %+v", res)
	}
	for _, p := range []string{"/var/run/docker.pid", "/var/lock/LCK..ttyS0"} {
		if f.guestExists(p) {
			t.Errorf("%s still there", p)
		}
	}
	if f.exists("run.disk/docker.pid") || f.exists("var/lock/LCK..ttyS0") {
		t.Error("stale file left on the disk")
	}
	if l, _ := os.Readlink(f.p("var/run")); l != "../run" {
		t.Errorf("/var/run -> %q", l)
	}
	// Nothing s6-overlay or the agent owns is pre-created.
	for _, p := range []string{"run/s6", "run/service", "run/s6-rc:s6-rc-init:abcdef", "run/s6-linux-init-container-results", "run/uncaught-logs", "run/pt-vol", "run/platinum"} {
		if f.exists(p) {
			t.Errorf("%s pre-created", p)
		}
	}
	if !f.exists("run/nginx") {
		t.Error("/run/nginx not recreated")
	}
	if !f.exists("var/lock/subsys/keepme-dir-marker") {
		t.Error("removed below a listed directory")
	}
	// s6-overlay builds its envdir after the mount, and pt-apply-env writes it.
	env := f.g("var/run/s6/container_environment")
	if err := os.MkdirAll(env, 0o755); err != nil {
		t.Fatalf("s6 envdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(env, "KORTIX_TOKEN"), []byte("x"), 0o644); err != nil {
		t.Fatalf("s6 env write: %v", err)
	}
	if f.exists("run/s6/container_environment/OLD_SECRET") {
		t.Error("the last boot's s6 env is visible")
	}
	// ... and gone from the disk under the tmpfs, where scrub_env (which skips
	// a tmpfs envdir) could no longer reach it before a snapshot.
	if f.exists("run.disk/s6/container_environment/OLD_SECRET") {
		t.Error("the last boot's s6 env secret is still on the disk")
	}
	if rec := readBootJSON(t, f); rec.Contract != platformBootContract || rec.BootID != testBootID || rec.Reason != bootReasonFirst {
		t.Errorf("boot.json %+v", rec)
	}
}

func TestCleanRootDiskVarRunAndRunSymlink(t *testing.T) {
	// An old layout: /var/run is the real directory and /run points to it.
	f := newFakeRoot(t)
	f.dir("var/run", 0o755)
	f.link("run", "/var/run")
	f.file("var/run/docker.pid", "1\n")
	f.file("var/run/crond.pid", "2\n")
	f.file("var/run/app.lock", "")
	f.file("var/run/keep.conf", "")
	m := &hidingMount{}
	res := prepareCleanRoot(cleanRootEnv{root: f.root, bootID: testBootID, mountTmpfs: m.mount})
	if res.RunDir != "/var/run" || !res.RunTmpfs {
		t.Fatalf("result %+v", res)
	}
	if l, _ := os.Readlink(f.p("run")); l != "/var/run" {
		t.Errorf("/run -> %q", l)
	}
	for _, p := range []string{"var/run.disk/docker.pid", "var/run.disk/crond.pid", "var/run.disk/app.lock"} {
		if f.exists(p) {
			t.Errorf("%s left", p)
		}
	}
	if !f.exists("var/run.disk/keep.conf") {
		t.Error("removed an unlisted file")
	}
	if !f.guestExists("/run/pt/boot.json") {
		t.Error("no boot.json")
	}
}

func TestCleanRootSameBootTouchesNothing(t *testing.T) {
	f := debianRoot(t)
	m := &hidingMount{}
	res := prepareCleanRoot(cleanRootEnv{root: f.root, bootID: "11111111-1111-1111-1111-111111111111", mountTmpfs: m.mount})
	if res.Reason != bootReasonSame || len(res.Removed) != 0 {
		t.Fatalf("result %+v", res)
	}
	if !f.exists("tmp/.X99-lock") || !f.exists("run.disk/docker.pid") {
		t.Error("removed files in the boot that wrote them")
	}
}

func TestCleanRootMountFailureStillCleans(t *testing.T) {
	f := debianRoot(t)
	m := &hidingMount{fail: errors.New("EPERM")}
	res := prepareCleanRoot(cleanRootEnv{root: f.root, bootID: testBootID, mountTmpfs: m.mount})
	if res.RunTmpfs {
		t.Fatal("claims a tmpfs")
	}
	if f.exists("run/docker.pid") || f.exists("run/lock/dpkg-stale.lock") {
		t.Error("stale files kept")
	}
	if !f.exists("run/sshd") || !res.BootJSON {
		t.Errorf("disk /run changed or no record: %+v", res)
	}
}

func TestCleanRootReadOnly(t *testing.T) {
	f := debianRoot(t)
	m := &hidingMount{}
	res := prepareCleanRoot(cleanRootEnv{root: f.root, bootID: testBootID, readOnly: true, mountTmpfs: m.mount})
	if !res.RunTmpfs || !res.BootJSON || len(res.Removed) != 0 {
		t.Fatalf("result %+v", res)
	}
	if !f.exists("tmp/.X99-lock") {
		t.Error("wrote to a read-only root")
	}
	if got := readBootID(f.p("var/lib/pt/last-boot-id")); got != "11111111-1111-1111-1111-111111111111" {
		t.Errorf("last-boot-id rewritten: %q", got)
	}
}

func TestCleanRootUnknownBootIDCleansButRecordsNothing(t *testing.T) {
	f := debianRoot(t)
	res := prepareCleanRoot(cleanRootEnv{root: f.root, mountTmpfs: (&hidingMount{}).mount})
	if res.Reason != bootReasonUnknown || len(res.Removed) == 0 {
		t.Fatalf("result %+v", res)
	}
	if got := readBootID(f.p("var/lib/pt/last-boot-id")); got != "11111111-1111-1111-1111-111111111111" {
		t.Errorf("last-boot-id %q", got)
	}
}

func TestCleanRootMissingRunIsCreated(t *testing.T) {
	f := newFakeRoot(t)
	f.dir("etc", 0o755)
	m := &hidingMount{}
	res := prepareCleanRoot(cleanRootEnv{root: f.root, bootID: testBootID, mountTmpfs: m.mount})
	if !res.RunTmpfs || !f.exists("run/pt/boot.json") {
		t.Fatalf("result %+v", res)
	}
}

func TestResolveInRootNeverLeavesRoot(t *testing.T) {
	f := newFakeRoot(t)
	f.link("a", "../../../../etc")
	f.link("b", "/etc/../../x")
	f.link("loop", "loop")
	for in, want := range map[string]string{
		"/a/passwd": "/etc/passwd",
		"/b":        "/x",
		"/c/d":      "/c/d",
	} {
		got, err := resolveInRoot(f.root, in)
		if err != nil || got != f.p(want) {
			t.Errorf("resolveInRoot(%s) = %s, %v; want %s", in, got, err, f.p(want))
		}
	}
	if _, err := resolveInRoot(f.root, "/loop/x"); err == nil || !strings.Contains(err.Error(), "symlinks") {
		t.Errorf("loop: %v", err)
	}
}

// A missing element followed by ".." must not let the rest skip resolution:
// /run -> "nx/../out" with /out -> "/" is the root's own /, never this
// machine's.
func TestResolveInRootMissingThenDotDot(t *testing.T) {
	f := newFakeRoot(t)
	f.link("out", "/")
	f.link("run", "nx/../out")
	got, err := resolveInRoot(f.root, "/run")
	if err != nil || got != f.root {
		t.Fatalf("resolveInRoot(/run) = %s, %v; want %s", got, err, f.root)
	}
	if got, err := resolveInRoot(f.root, "/nx/../out/etc"); err != nil || got != f.p("etc") {
		t.Fatalf("resolveInRoot(/nx/../out/etc) = %s, %v; want %s", got, err, f.p("etc"))
	}
}

// A last boot's deep runtime tree under /run cannot crowd an image's
// top-level dir out of the recreated skeleton.
func TestRunSkeletonKeepsTopLevelPastTheCap(t *testing.T) {
	f := newFakeRoot(t)
	f.dir("run", 0o755)
	for i := 0; i < runSkeletonMaxEntries; i++ {
		f.dir(filepath.Join("run/aaa-runtime", strings.Repeat("x", 1+i/200), string(rune('a'+i%26))+strings.Repeat("y", i/26%8)), 0o755)
	}
	f.dir("run/sshd", 0o755)
	skel := readRunSkeleton(f.p("run"))
	if len(skel) > runSkeletonMaxEntries {
		t.Fatalf("%d entries, cap %d", len(skel), runSkeletonMaxEntries)
	}
	found := false
	for _, e := range skel {
		if e.rel == "sshd" {
			found = true
		}
	}
	if !found {
		t.Error("/run/sshd dropped by the entry cap")
	}
}

// TestCleanRootRealTmpfs mounts the real tmpfs. It needs CAP_SYS_ADMIN (root
// in a container run with --cap-add SYS_ADMIN) and skips elsewhere.
func TestCleanRootRealTmpfs(t *testing.T) {
	for _, tc := range []struct {
		name string
		mk   func(*testing.T) *fakeRoot
	}{{"debian", debianRoot}, {"s6-overlay", s6Root}} {
		t.Run(tc.name, func(t *testing.T) {
			f := tc.mk(t)
			probe := t.TempDir()
			if err := unix.Mount("tmpfs", probe, "tmpfs", 0, ""); err != nil {
				t.Skipf("no mount privilege: %v", err)
			}
			_ = unix.Unmount(probe, 0)

			res := prepareCleanRoot(cleanRootEnv{root: f.root, bootID: testBootID, mountTmpfs: mountRunTmpfs, logf: t.Logf})
			t.Cleanup(func() { _ = unix.Unmount(f.p("run"), unix.MNT_DETACH) })
			if !res.RunTmpfs {
				t.Fatalf("result %+v", res)
			}
			var sfs unix.Statfs_t
			if err := unix.Statfs(f.g("var/run"), &sfs); err != nil || sfs.Type != unix.TMPFS_MAGIC {
				t.Fatalf("/var/run statfs type %x, %v", sfs.Type, err)
			}
			if f.guestExists("/var/run/docker.pid") {
				t.Error("docker.pid visible")
			}
			for _, p := range []string{"/var/lock/dpkg-stale.lock", "/var/lock/LCK..ttyS0"} {
				if f.guestExists(p) {
					t.Errorf("%s visible", p)
				}
			}
			if f.exists("run/s6") {
				t.Error("/run/s6 pre-created")
			}
			env := f.p("run/s6/container_environment")
			if err := os.MkdirAll(env, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(env, "K"), []byte("v"), 0o644); err != nil {
				t.Fatal(err)
			}
			if rec := readBootJSON(t, f); rec.BootID != testBootID || rec.Contract != 1 {
				t.Errorf("boot.json %+v", rec)
			}
			// Unmounted, the disk's /run holds no stale pid file either.
			if err := unix.Unmount(f.p("run"), 0); err != nil {
				t.Fatal(err)
			}
			if f.exists("run/docker.pid") {
				t.Error("docker.pid left on the disk")
			}
			if f.exists("run/pt/boot.json") || f.exists("run/s6/container_environment/K") {
				t.Error("tmpfs content reached the disk")
			}
		})
	}
}
