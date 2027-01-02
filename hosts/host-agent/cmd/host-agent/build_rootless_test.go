package main

import (
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// recordChowns swaps the chown seams for a recorder (tests cannot chown).
func recordChowns(t *testing.T) *[]string {
	t.Helper()
	var got []string
	oldL, oldIDs := lchown, lookupRootlessIDs
	lchown = func(p string, uid, gid int) error {
		if uid != 995 || gid != 986 {
			t.Errorf("lchown %s to %d:%d, want pt-builder's 995:986", p, uid, gid)
		}
		got = append(got, p)
		return nil
	}
	lookupRootlessIDs = func() (int, int, error) { return 995, 986, nil }
	t.Cleanup(func() { lchown, lookupRootlessIDs = oldL, oldIDs })
	return &got
}

// launcherDir makes a scripts dir holding the wrapper and the launcher, and
// points PT_TEMPLATE_BUILDER at it, as a host's /opt/platinum/infra/scripts.
func launcherDir(t *testing.T) string {
	t.Helper()
	d := t.TempDir()
	for _, f := range []string{"template-from-docker.sh", "pt-builder-podman.sh"} {
		if err := os.WriteFile(filepath.Join(d, f), []byte("#!/bin/sh\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PT_TEMPLATE_BUILDER", filepath.Join(d, "template-from-docker.sh"))
	return d
}

// plainContainerfile writes a Containerfile the guard passes and returns its path.
func plainContainerfile(t *testing.T) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "Dockerfile")
	if err := os.WriteFile(p, []byte("FROM alpine\nRUN --mount=type=cache,target=/root/.cache true\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

// Unset, and anything but 1, is rootful podman under the scope's TMPDIR, the
// per-build cgroupfs leaf when the slice is loaded, no chown, no wrapper flag,
// and -f naming the Containerfile the guard read.
func TestPodmanBuildArgvOffIsRootfulPodman(t *testing.T) {
	chowned := recordChowns(t)
	cf := plainContainerfile(t)
	rootful, _ := withBuildCacheDirs(t)
	for _, v := range []string{"", "0", "true", "yes"} {
		t.Setenv(buildRootlessEnv, v)
		for _, slice := range []bool{true, false} {
			withBuildSlice(t, slice)
			got, done, err := podmanBuildArgv("tpl_test", testCacheScope, t.TempDir(), cf, nil)
			if err != nil {
				t.Fatalf("%s=%q slice=%v: %v", buildRootlessEnv, v, slice, err)
			}
			done() // a no-op: crun removes a rootful build's leaf itself
			want := []string{"env", "TMPDIR=" + filepath.Join(rootful, "s-"+testCacheScope), "podman", "build", "--network=host"}
			if slice {
				want = append(want, "--cgroup-manager=cgroupfs", "--cgroup-parent=")
			}
			want = append(want, "-f", scopedCopy(t, got, cf, testCacheScope))
			if len(got) != len(want) {
				t.Fatalf("%s=%q slice=%v: argv %q, want the shape %q", buildRootlessEnv, v, slice, got, want)
			}
			for i := range want {
				if got[i] != want[i] && !(strings.HasSuffix(want[i], "=") && strings.HasPrefix(got[i], want[i]+l2iso.BuildSlice+"/b-")) {
					t.Fatalf("%s=%q slice=%v: argv %q, want %q", buildRootlessEnv, v, slice, got, want)
				}
			}
		}
		if got := builderRootlessArgs(nil); got != nil {
			t.Fatalf("%s=%q: wrapper argv gains %q, want nothing", buildRootlessEnv, v, got)
		}
	}
	if len(*chowned) != 0 {
		t.Fatalf("flag off chowned %q; the context must stay root's", *chowned)
	}
}

func TestPodmanBuildArgvOnRunsTheLauncherInTheGuardCgroup(t *testing.T) {
	t.Setenv(buildRootlessEnv, "1")
	d := launcherDir(t)
	launcher := filepath.Join(d, "pt-builder-podman.sh")
	recordChowns(t)

	withBuildSlice(t, true) // also points buildCgroupRoot at a temp dir
	// <root>/pt.slice/pt-builds.slice is the cgroup the guard's `socket
	// cgroupv2` match resolves to; each build gets its own leaf there, as a
	// rootful build's --cgroup-parent does, because pt_build_in pairs a build
	// only with listeners in its own cgroup one level below the slice.
	slice := filepath.Join(buildCgroupRoot, l2iso.BuildSlice)
	cf := plainContainerfile(t)
	seen := map[string]bool{}
	for i := 0; i < 200; i++ {
		got, done, err := podmanBuildArgv("tpl_test", testCacheScope, t.TempDir(), cf, nil)
		if err != nil {
			t.Fatal(err)
		}
		if len(got) != 10 || got[0] != "bash" || got[1] != launcher || got[2] != "--cgroup" || got[4] != "--cache-scope" || got[5] != testCacheScope ||
			got[6] != "build" || got[7] != "--network=host" || got[8] != "-f" || got[9] != scopedCopy(t, got, cf, testCacheScope) {
			t.Fatalf("slice on: argv %q, want [bash %s --cgroup <leaf> --cache-scope %s build --network=host -f %s]", got, launcher, testCacheScope, cf)
		}
		leaf := got[3]
		if filepath.Dir(leaf) != slice || !strings.HasPrefix(filepath.Base(leaf), "r-") {
			t.Fatalf("leaf %q is not one level under %s", leaf, slice)
		}
		if seen[leaf] {
			t.Fatalf("leaf %q repeated: two concurrent builds would share it and reach each other's listeners", leaf)
		}
		seen[leaf] = true
		if i == 0 {
			// done removes the leaf the launcher made, and keeps one that is busy.
			if err := os.MkdirAll(leaf, 0o755); err != nil {
				t.Fatal(err)
			}
			done()
			if _, err := os.Stat(leaf); !os.IsNotExist(err) {
				t.Fatalf("done left the empty leaf %s: %v", leaf, err)
			}
			if err := os.MkdirAll(filepath.Join(leaf, "busy"), 0o755); err != nil {
				t.Fatal(err)
			}
			done()
			if _, err := os.Stat(leaf); err != nil {
				t.Fatalf("done removed a leaf that still holds something: %v", err)
			}
		} else {
			done()
		}
	}

	withBuildSlice(t, false)
	got, done, _ := podmanBuildArgv("tpl_test", testCacheScope, t.TempDir(), cf, nil)
	done()
	if !reflect.DeepEqual(got, []string{"bash", launcher, "--cache-scope", testCacheScope, "build", "--network=host", "-f", scopedCopy(t, got, cf, testCacheScope)}) {
		t.Fatalf("slice off: argv %q, want no --cgroup", got)
	}
	if got := builderRootlessArgs(nil); !reflect.DeepEqual(got, []string{"--rootless"}) {
		t.Fatalf("wrapper argv gains %q, want [--rootless]", got)
	}
}

// The flag never falls back to a rootful build.
func TestPodmanBuildArgvOnWithoutLauncherRefuses(t *testing.T) {
	t.Setenv(buildRootlessEnv, "1")
	t.Setenv("PT_TEMPLATE_BUILDER", filepath.Join(t.TempDir(), "template-from-docker.sh"))
	if _, err := os.Stat("/opt/platinum/infra/scripts/pt-builder-podman.sh"); err == nil {
		t.Skip("this machine has an installed launcher")
	}
	if _, err := os.Stat("/home/ubuntu/platinum/infra/scripts/pt-builder-podman.sh"); err == nil {
		t.Skip("this machine has an installed launcher")
	}
	chowned := recordChowns(t)
	got, done, err := podmanBuildArgv("tpl_test", testCacheScope, t.TempDir(), plainContainerfile(t), nil)
	done()
	if err == nil || got != nil {
		t.Fatalf("no launcher: got %q, %v; want an error and no argv", got, err)
	}
	if len(*chowned) != 0 {
		t.Fatalf("a refused build chowned %q", *chowned)
	}
}

// Every entry of the work dir goes to pt-builder; a symlink is chowned itself
// and never followed or descended.
func TestChownForRootlessBuildNeverFollowsLinks(t *testing.T) {
	t.Setenv(buildRootlessEnv, "1")
	launcherDir(t)
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "host-file"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	work := t.TempDir()
	for _, p := range []string{"ctx/src", "ctx/.git"} {
		if err := os.MkdirAll(filepath.Join(work, p), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, p := range []string{"context.tar.gz", "ctx/Dockerfile", "ctx/src/main.go"} {
		if err := os.WriteFile(filepath.Join(work, p), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(outside, filepath.Join(work, "ctx/escape")); err != nil {
		t.Fatal(err)
	}
	chowned := recordChowns(t)
	_, done, err := podmanBuildArgv("tpl_test", testCacheScope, work, filepath.Join(work, "ctx/Dockerfile"), nil)
	done()
	if err != nil {
		t.Fatal(err)
	}
	var rel []string
	for _, p := range *chowned {
		if strings.HasPrefix(p, outside) {
			t.Fatalf("followed the context's symlink to %s", p)
		}
		r, _ := filepath.Rel(work, p)
		if strings.HasPrefix(r, "scoped-") { // what podmanBuildArgv adds for podman
			continue
		}
		rel = append(rel, r)
	}
	sort.Strings(rel)
	want := []string{".", "context.tar.gz", "ctx", "ctx/.git", "ctx/Dockerfile", "ctx/escape", "ctx/src", "ctx/src/main.go"}
	if !reflect.DeepEqual(rel, want) {
		t.Fatalf("chowned %q, want %q", rel, want)
	}
}

// The three Dockerfile build paths (spec, context, git) run podmanBuildArgv and
// pass --rootless to the wrapper; from-image runs no RUN step and stays rootful.
// A path that keeps a literal rootful `podman build` would run its RUN steps as
// host root under a host-wide flag that says otherwise.
func TestEveryDockerfileBuildIsRootlessAware(t *testing.T) {
	src, err := os.ReadFile("templates.go")
	if err != nil {
		t.Fatal(err)
	}
	text := string(src)
	if n := strings.Count(text, `"podman", "build"`); n != 0 {
		t.Fatalf("templates.go builds with a literal podman argv %d time(s); use podmanBuildArgv", n)
	}
	if n := strings.Count(text, "podmanBuildArgv(templateID, cacheScope, work, "); n != 3 {
		t.Fatalf("templates.go: %d podmanBuildArgv(templateID, cacheScope, work, <containerfile>) calls, want 3 (spec, context, git)", n)
	}
	// podmanBuildArgv ends in -f <the file its guard read>; a second -f from a
	// caller would build a file the Containerfile guard never saw.
	if n := strings.Count(text, `"-f"`); n != 0 {
		t.Fatalf("templates.go passes its own -f %d time(s); the Containerfile comes from podmanBuildArgv", n)
	}
	if n := strings.Count(text, "\tbdone()\n"); n != 3 {
		t.Fatalf("templates.go: %d of 3 podman builds remove their rootless cgroup leaf after they exit", n)
	}
	if n := strings.Count(text, "builderRootlessArgs("); n != 2 {
		t.Fatalf("templates.go: %d wrapper calls carry builderRootlessArgs, want 2 (bakeImage, and an image in its own store)", n)
	}
	if n := strings.Count(text, "return bakeImage("); n != 4 {
		t.Fatalf("templates.go: %d of 4 builds (spec, context, git, Railpack) end in bakeImage", n)
	}
	if n := strings.Count(text, `buildWorkDir("aec-`) + strings.Count(text, `store.workDir("aec-`); n != 3 {
		t.Fatalf("templates.go: %d of 3 Dockerfile builds make their work dir with buildWorkDir, or in their own store", n)
	}
}

// A TMPDIR under 0750 /var/platinum (host.env on two prod hosts, 2026-10-30)
// must not decide where a rootless build's context lives: pt-builder cannot
// reach it there and podman fails "context must be a directory".
func TestBuildWorkDirIgnoresTMPDIRWhenRootless(t *testing.T) {
	tmpdir, root := t.TempDir(), t.TempDir()
	t.Setenv("TMPDIR", tmpdir)
	old := rootlessWorkRoot
	rootlessWorkRoot = root
	t.Cleanup(func() { rootlessWorkRoot = old })
	for _, c := range []struct{ flag, want string }{{"", tmpdir}, {"1", root}} {
		t.Setenv(buildRootlessEnv, c.flag)
		dir, err := buildWorkDir("aec-ctx-*")
		if err != nil {
			t.Fatal(err)
		}
		if filepath.Dir(dir) != c.want {
			t.Fatalf("%s=%q: work dir %s, want it in %s", buildRootlessEnv, c.flag, dir, c.want)
		}
	}
}

func TestRootlessPruneArgs(t *testing.T) {
	cases := []struct {
		aggressive, root bool
		want             []string
	}{
		{false, true, []string{"bash", "/l", "image", "prune", "-f"}},
		{true, true, []string{"bash", "/l", "image", "prune", "-af"}},
		{false, false, []string{"sudo", "bash", "/l", "image", "prune", "-f"}},
	}
	for _, c := range cases {
		if got := rootlessPruneArgs("/l", c.aggressive, c.root); !reflect.DeepEqual(got, c.want) {
			t.Fatalf("aggressive=%v root=%v: %q, want %q", c.aggressive, c.root, got, c.want)
		}
	}
}

// The orphan reaper spares exactly rootless podman's pause process: the pid in
// pause.pid, while it is still catatonit. A real orphan is still reaped.
func TestSpareRootlessPause(t *testing.T) {
	ps := []procInfo{
		{pid: 100, ppid: 1, cgroup: "0::/pt.slice/pt-builds.slice/rootless\n", cmd: "catatonit"},
		{pid: 200, ppid: 1, cgroup: "0::/pt.slice/pt-builds.slice/rootless\n", cmd: "podman"},
		{pid: 300, ppid: 1, cgroup: "0::/pt.slice/pt-builds.slice/b-1-1\n", cmd: "catatonit"},
	}
	orphans := orphanedBuildPids(ps)
	if !reflect.DeepEqual(orphans, []int{100, 200, 300}) {
		t.Fatalf("orphanedBuildPids = %v", orphans)
	}
	if got := spareRootlessPause(orphans, ps, 100); !reflect.DeepEqual(got, []int{200, 300}) {
		t.Fatalf("pause=100: %v, want [200 300]", got)
	}
	if got := spareRootlessPause(orphans, ps, 200); !reflect.DeepEqual(got, orphans) {
		t.Fatalf("pause.pid naming a non-catatonit spared it: %v", got)
	}
	// A host without catatonit: podman is its own pause process.
	ps[0].cmd = "podman pause"
	if got := spareRootlessPause([]int{100, 200}, ps, 100); !reflect.DeepEqual(got, []int{200}) {
		t.Fatalf("podman's own pause process: %v, want [200]", got)
	}
	if got := spareRootlessPause(orphans, ps, 0); !reflect.DeepEqual(got, orphans) {
		t.Fatalf("no pause.pid: %v", got)
	}
	if !reflect.DeepEqual(orphans, []int{100, 200, 300}) {
		t.Fatalf("spareRootlessPause modified its input: %v", orphans)
	}
}

func TestRootlessPausePID(t *testing.T) {
	f := filepath.Join(t.TempDir(), "pause.pid")
	old := rootlessPausePIDFile
	rootlessPausePIDFile = f
	t.Cleanup(func() { rootlessPausePIDFile = old })
	for body, want := range map[string]int{"": 0, "1\n": 0, "abc": 0, "4242\n": 4242} {
		if body == "" {
			_ = os.Remove(f)
		} else if err := os.WriteFile(f, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		if got := rootlessPausePID(); got != want {
			t.Fatalf("pause.pid %q: %d, want %d", body, got, want)
		}
	}
}

// Agent start repairs a store that lost its dirs (and the bind mount it hangs off
// when that points at the wrong directory), leaves a healthy one alone, and
// does nothing with the flag off.
func TestEnsureRootlessBuildDirs(t *testing.T) {
	prevRoot, prevHome, prevRemount, prevIDs, prevChown := dataRoot, rootlessHome, remountRootlessStore, lookupRootlessIDs, lchown
	defer func() {
		dataRoot, rootlessHome, remountRootlessStore, lookupRootlessIDs, lchown = prevRoot, prevHome, prevRemount, prevIDs, prevChown
	}()
	dataRoot = t.TempDir()
	store := filepath.Join(dataRoot, "pt-builder")
	if err := os.MkdirAll(store, 0o700); err != nil {
		t.Fatal(err)
	}
	rootlessHome = store // a healthy bind mount: the same directory
	lookupRootlessIDs = func() (int, int, error) { return 995, 986, nil }
	var chowned []string
	lchown = func(p string, _, _ int) error { chowned = append(chowned, p); return nil }
	remounts := 0
	remountRootlessStore = func() error { remounts++; return nil }

	t.Setenv(buildRootlessEnv, "")
	ensureRootlessBuildDirs()
	if _, err := os.Stat(filepath.Join(store, "tmp")); !os.IsNotExist(err) {
		t.Fatalf("flag off created tmp: %v", err)
	}

	t.Setenv(buildRootlessEnv, "1")
	ensureRootlessBuildDirs()
	for _, d := range []string{"storage", "tmp"} {
		if st, err := os.Stat(filepath.Join(store, d)); err != nil || !st.IsDir() {
			t.Fatalf("%s not created: %v", d, err)
		}
	}
	if len(chowned) != 2 || remounts != 0 {
		t.Fatalf("chowned %v, remounts %d; want both dirs chowned, no remount", chowned, remounts)
	}
	chowned = nil
	ensureRootlessBuildDirs()
	if len(chowned) != 0 {
		t.Fatalf("a healthy store was changed: %v", chowned)
	}

	// The bind mount points elsewhere and the remount fixes it.
	stale := t.TempDir()
	rootlessHome = stale
	remountRootlessStore = func() error { remounts++; rootlessHome = store; return nil }
	ensureRootlessBuildDirs()
	if remounts != 1 {
		t.Fatalf("stale bind mount: remounts = %d, want 1", remounts)
	}
}
