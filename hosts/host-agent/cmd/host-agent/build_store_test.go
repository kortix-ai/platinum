package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
)

// What the host says it can at register is what a build there then finds.
func TestOwnStoreCapability(t *testing.T) {
	conf := ownStoreConf
	for _, c := range []struct {
		rootless string
		slice    bool
		conf     string
		want     int
	}{{"1", true, conf, ownStoreWireVersion}, {"1", false, conf, 0}, {"", true, conf, 0}, {"1", true, conf + ".none", 0}} {
		ownStoreConf = c.conf
		t.Setenv(buildRootlessEnv, c.rootless)
		withBuildSlice(t, c.slice)
		if got := ownStoreCapability(); got != c.want {
			t.Errorf("%+v: %d", c, got)
		}
		s, _, err := startBuildStore(ownStore, ownStoreFence, nil)
		if (err == nil) != (c.want > 0) || (s != nil) != (c.want > 0) {
			t.Errorf("%+v: a build got %v, %v", c, s, err)
		}
		s.end()
	}
	ownStoreConf = conf
}

func TestStartBuildStore(t *testing.T) {
	t.Setenv(buildRootlessEnv, "1")
	withBuildSlice(t, true)
	railpack := &railpackBuild{leaf: rootlessBuildCgroup()}
	for _, c := range []struct {
		name, store, dockerfile string
		railpack                *railpackBuild
		own                     bool
		path, says              string
	}{
		{name: "not asked", dockerfile: "web/Dockerfile", path: "web/Dockerfile"},
		{name: "not asked, an app", dockerfile: railpackFence, railpack: railpack, path: railpackFence},
		{name: "asked", store: "own", dockerfile: ownStoreFence + "web/Dockerfile", own: true, path: "web/Dockerfile"},
		{name: "asked, no Dockerfile named", store: "own", dockerfile: ownStoreFence, own: true},
		{name: "asked, an app", store: "own", dockerfile: ownStoreFence + railpackFence, railpack: railpack, own: true, path: railpackFence},
		{name: "asked where an older agent would not see it", store: "own", dockerfile: "Dockerfile", says: "fence"},
		{name: "asked for a store this agent does not know", store: "other", dockerfile: ownStoreFence, says: `does not know the store "other"`},
	} {
		s, path, err := startBuildStore(c.store, c.dockerfile, c.railpack)
		if (s != nil) != c.own || path != c.path || (err != nil) != (c.says != "") || err != nil && !strings.Contains(err.Error(), c.says) {
			t.Errorf("%s: %v, %q, %v", c.name, s, path, err)
			continue
		}
		if s == nil {
			continue
		}
		if !buildStoreName.MatchString(s.name) {
			t.Errorf("%s: pt-builder-podman.sh refuses the name %q", c.name, s.name)
		}
		if c.railpack != nil && buildStoreLeaf(s.name) != c.railpack.leaf {
			t.Errorf("%s: the build runs in %s and its store's leaf is %s", c.name, c.railpack.leaf, buildStoreLeaf(s.name))
		}
		if _, live := buildStores.Load(s.name); !live {
			t.Errorf("%s: a sweep would remove it", c.name)
		}
		s.end()
	}
}

// Every podman command of the build names the store, and none the shared caches.
func TestOwnStoreReachesEveryCommand(t *testing.T) {
	t.Setenv(buildRootlessEnv, "1")
	launcher := filepath.Join(launcherDir(t), "pt-builder-podman.sh")
	withBuildSlice(t, true)
	chowned := recordChowns(t)
	s := &buildStore{"r-12-3"}
	leaf := filepath.Join(buildCgroupRoot, "pt.slice/pt-builds.slice/r-12-3")

	cf, work := plainContainerfile(t), t.TempDir()
	got, done, err := podmanBuildArgv("tpl_test", testCacheScope, work, cf, s)
	done()
	if want := []string{"bash", launcher, "--store", "r-12-3", "build", "--network=host", "-f", cf}; err != nil || !reflect.DeepEqual(got, want) {
		t.Errorf("build: %q, %v, want %q", got, err, want)
	}
	if !reflect.DeepEqual(*chowned, []string{work}) {
		t.Errorf("handed %q to pt-builder, want the work dir", *chowned)
	}
	free := int64(500)
	withFree(t, &free)
	if got := builderRootlessArgs(s); !reflect.DeepEqual(got, []string{"--rootless", "--store", "r-12-3", "--keep-free-mb", "153600"}) {
		t.Errorf("export: %q", got)
	}
	r := railpackRun{railpackBuild: &railpackBuild{leaf: leaf}, launcher: launcher, store: s}
	if got := strings.TrimPrefix(strings.Join(r.podman("pull", "x"), " "), "sudo "); got != "bash "+launcher+" --store r-12-3 pull x" {
		t.Errorf("railpack: %q", got)
	}
	// The guard reads the file of such a build too.
	bad := filepath.Join(t.TempDir(), "Dockerfile")
	if err := os.WriteFile(bad, []byte("FROM x:1\nRUN --mount=type=cache,id=../.. ls\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got, _, err := podmanBuildArgv("tpl_test", testCacheScope, work, bad, s); err == nil || got != nil {
		t.Errorf("a refused Containerfile: %q, %v", got, err)
	}
}

// withFree is a data disk of 1000 GiB with free GiB left; below 0 it cannot be read.
func withFree(t *testing.T, free *int64) {
	old := sysDiskProbe
	t.Cleanup(func() { sysDiskProbe = old })
	sysDiskProbe = diskProbe{
		statfs:  func(string) (diskUsage, error) { return diskUsage{1000 << 30, *free << 30}, nil },
		backing: func(string) (string, bool) { return "", false },
	}
}

// withStores is a host whose tools only leave their traces, and a data disk of free GiB.
func withStores(t *testing.T, free *int64) (ran string) {
	t.Helper()
	t.Setenv(buildRootlessEnv, "1")
	withBuildCacheDirs(t)
	withBuildSlice(t, true)
	root := t.TempDir()
	oldRoot, oldMounts, oldRm, oldBusy, oldKill := dataRoot, buildStoreMounts, rmdirCgroup, storeBusyWait, railpackKillWait
	t.Cleanup(func() {
		dataRoot, buildStoreMounts, rmdirCgroup, storeBusyWait, railpackKillWait = oldRoot, oldMounts, oldRm, oldBusy, oldKill
	})
	dataRoot, buildStoreMounts = filepath.Join(root, "data"), filepath.Join(root, "run")
	withFree(t, free)
	rmdirCgroup, storeBusyWait, railpackKillWait = os.RemoveAll, 0, 0
	bin, ran := t.TempDir(), filepath.Join(root, "ran")
	for tool, does := range map[string]string{"fallocate": `: > "$3"`, "mkfs.ext4": "", "mount": "", "podman": "exit 9", "sudo": "exit 9", "systemd-run": "exit 9"} {
		if err := os.WriteFile(filepath.Join(bin, tool), []byte("#!/bin/sh\necho \"${0##*/} $*\" >> '"+ran+"'\n"+does+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	return ran
}

// makeStore is a store as a build leaves it, with its cgroup leaf.
func makeStore(t *testing.T, name string) {
	t.Helper()
	for _, d := range []string{buildStoresDir(), buildStoreMount(name), buildStoreLeaf(name)} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(buildStoreFile(name), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	// In a real cgroup the file is there. Left to the kill, it is created with no permissions, which only root can then read.
	if err := os.WriteFile(filepath.Join(buildStoreLeaf(name), "cgroup.kill"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	populated(t, name, "0")
}

func populated(t *testing.T, name, n string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(buildStoreLeaf(name), "cgroup.events"), []byte("populated "+n+"\nfrozen 0\n"), 0o644); err != nil {
		t.Fatal(err)
	}
}

// left is what is there of a store.
func left(name string) (all []string) {
	for _, p := range []string{buildStoreFile(name), buildStoreMount(name), buildStoreLeaf(name)} {
		if there(p) {
			all = append(all, p)
		}
	}
	return all
}

func there(p string) bool { _, err := os.Lstat(p); return err == nil }

// A store takes all of its room at once, and none of the reserve.
func TestStoreTakesItsRoom(t *testing.T) {
	free := int64(500)
	ran := withStores(t, &free)
	if err := (*buildStore)(nil).make(0); err != nil {
		t.Errorf("the shared store: %v", err)
	}
	for _, c := range []struct {
		free int64
		cap  int // of the template, in MiB
		ok   bool
	}{ // 150 of 1000 GiB are kept: from 85% used a host reclaims space
		{500, 0, true}, {150 + 64 + 20 + 1, 20 << 10, true}, {150 + 64 + 20, 20 << 10, false},
		{150 + 64 + 45, 0, false}, {150 + 64 + 46, 0, true}, {150 + 64 + 46, 100 << 10, true}, {0, 1, false},
	} {
		free = c.free
		_ = os.Remove(ran)
		s, _, err := startBuildStore(ownStore, ownStoreFence, nil)
		if err != nil {
			t.Fatal(err)
		}
		err = s.make(c.cap)
		b, _ := os.ReadFile(ran)
		if c.ok {
			img := buildStoreFile(s.name)
			if want := "fallocate -l 68719476736 " + img + "\nmkfs.ext4 -q -F -m 0 -O ^has_journal -E nodiscard,lazy_itable_init=1 " + img +
				"\nmount -o loop,noatime,noinit_itable " + img + " " + buildStoreMount(s.name) + "\n"; err != nil || string(b) != want {
				t.Errorf("%d GiB free: %v, ran %s, want %s", c.free, err, b, want)
			}
		} else if err == nil || !strings.Contains(err.Error(), "no room on this host") || len(b) != 0 {
			t.Errorf("%d GiB free: %v, ran %s", c.free, err, b)
		}
		if s.end(); left(s.name) != nil {
			t.Errorf("left %q", left(s.name))
		}
	}
	// The template of another build may come at any time.
	other := &buildStore{"r-1-2"}
	free = 500
	if err := other.make(20 << 10); err != nil {
		t.Fatal(err)
	}
	for f, ok := range map[int64]bool{150 + 64 + 1 + 20 + 1: true, 150 + 64 + 1 + 20: false} {
		free = f
		s := &buildStore{"r-1-3"}
		if err := s.make(1 << 10); (err == nil) != ok {
			t.Errorf("%d GiB free beside a build: %v", f, err)
		}
		s.end()
	}
	other.end()
	// On a data dir that is a file, a store another build has not filled yet counts.
	makeStore(t, "r-2-2")
	sysDiskProbe.backing = func(string) (string, bool) { return "/x", true }
	for f, ok := range map[int64]bool{150 + 2*64 + 2: true, 150 + 2*64 + 1: false} {
		free = f
		s := &buildStore{"r-1-3"}
		if err := s.make(1 << 10); (err == nil) != ok {
			t.Errorf("%d GiB free beside a store: %v", f, err)
		}
		s.end()
	}
	free = -1
	if err := (&buildStore{"r-1-1"}).make(0); err == nil || left("r-1-1") != nil {
		t.Errorf("free space not known: %v, left %q", err, left("r-1-1"))
	}
}

// What a build that ran out of its room says.
func TestStoreExplains(t *testing.T) {
	failed := errors.New("podman build: exit status 1")
	s := &buildStore{"r-1-1"}
	if err := s.explain(failed, "x: No space left on device\n"); !errors.Is(err, failed) || !strings.Contains(err.Error(), "ran out of disk space, of which it can use 64 GiB") {
		t.Error(err)
	}
	if err := s.explain(failed, `storing layer "e38e" to file: io: read/write on closed pipe`); !strings.Contains(err.Error(), "ran out of disk space") {
		t.Error(err)
	}
	if err := s.explain(failed, "x"); err != failed {
		t.Error(err)
	}
	if err := (*buildStore)(nil).explain(failed, "No space left on device"); err != failed {
		t.Error(err)
	}
	if err := s.explain(nil, "No space left on device"); err != nil {
		t.Error(err)
	}
}

// Nothing is deleted under a process the kernel still counts, or while the leaf is
// there; the sweep gets it later.
func TestBuildStoreEnds(t *testing.T) {
	free := int64(500)
	withStores(t, &free)
	(*buildStore)(nil).end() // the shared one stays
	s, _, err := startBuildStore(ownStore, ownStoreFence, nil)
	if err != nil {
		t.Fatal(err)
	}
	makeStore(t, s.name)
	populated(t, s.name, "1")
	s.end()
	if b, _ := os.ReadFile(filepath.Join(buildStoreLeaf(s.name), "cgroup.kill")); string(b) != "1" || len(left(s.name)) != 3 {
		t.Errorf("a leaf that does not die: killed %q, left %q", b, left(s.name))
	}
	populated(t, s.name, "0")
	rmdirCgroup = func(string) error { return syscall.EBUSY }
	if n := sweepBuildStores(); n != 0 || len(left(s.name)) != 3 {
		t.Errorf("a leaf that cannot be removed: swept %d, left %q", n, left(s.name))
	}
	rmdirCgroup = os.RemoveAll
	if n := sweepBuildStores(); n != 1 || left(s.name) != nil {
		t.Errorf("swept %d, left %q", n, left(s.name))
	}
}

// A build that fails before podman ran leaves no store either, and prunes nothing of
// the shared one.
func TestFailedGitBuildEndsItsStore(t *testing.T) {
	free := int64(500)
	ran := withStores(t, &free)
	launcherDir(t)
	s, df, err := startBuildStore(ownStore, ownStoreFence, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := buildTemplateFromGit(context.Background(), "", "", "t", "file:///nowhere", "", "", "", df, repoToken{}, nil, nil, s, buildEnv{}, 0, 0, "/nowhere"); err == nil {
		t.Fatal("built")
	}
	if _, live := buildStores.Load(s.name); live || left(s.name) != nil {
		t.Errorf("left %q, in use: %v", left(s.name), live)
	}
	if b, _ := os.ReadFile(ran); !strings.Contains(string(b), "fallocate") || strings.Contains(string(b), "prune") {
		t.Errorf("ran %s", b)
	}
}

// An image goes into the build's store too: the script is told of it, and the store goes with the build.
func TestImageBuildHasItsStore(t *testing.T) {
	free := int64(500)
	ran := withStores(t, &free)
	launcherDir(t)
	script := filepath.Join(t.TempDir(), "script") // systemd-run or sudo is asked to run it, and only says so
	if err := os.WriteFile(script, nil, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PT_TEMPLATE_BUILDER", script)
	s, image, err := startBuildStore(ownStore, ownStoreFence+"registry.test/acme/web:1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := buildTemplateFromImage(context.Background(), "tpl_img", "t", image, "", "", s, 0, 0, "/nowhere"); err == nil {
		t.Fatal("built")
	}
	if _, live := buildStores.Load(s.name); live || left(s.name) != nil {
		t.Errorf("left %q, in use: %v", left(s.name), live)
	}
	b, _ := os.ReadFile(ran)
	if said := string(b); !strings.Contains(said, script+" registry.test/acme/web:1 t ") || !strings.Contains(said, "--rootless --store "+s.name+" ") || strings.Contains(said, "prune") {
		t.Errorf("ran %s", said)
	}
}

// The next agent finds what a dead one left, and touches nothing else.
func TestSweepBuildStores(t *testing.T) {
	free := int64(500)
	withStores(t, &free)
	if n := sweepBuildStores(); n != 0 {
		t.Errorf("no stores: swept %d", n)
	}
	live, _, err := startBuildStore(ownStore, ownStoreFence, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { buildStores.Delete(live.name) })
	keep := []string{live.name, "other", "r-1-2-3"}
	for _, name := range append(keep, "r-1-2") {
		makeStore(t, name)
	}
	if n := sweepBuildStores(); n != 1 || left("r-1-2") != nil {
		t.Errorf("swept %d, left %q", n, left("r-1-2"))
	}
	for _, name := range keep {
		if len(left(name)) != 3 {
			t.Errorf("%s: only %q is there", name, left(name))
		}
	}
	// The orphan reaper spares the processes of a store in use.
	ps := []procInfo{{pid: 7, cgroup: "0::/pt.slice/pt-builds.slice/" + live.name + "\n"}, {pid: 8, cgroup: "0::/pt.slice/pt-builds.slice/r-1-2\n"}}
	if got := spareRailpack([]int{7, 8}, ps); !reflect.DeepEqual(got, []int{8}) {
		t.Errorf("reaps %v", got)
	}
}

// A newer control plane and an older agent: one that does not know "store" skips
// it, takes the fence for a Dockerfile, and refuses it from any subdir, whatever
// follows it. Nothing of it reaches a builder.
func TestOwnStoreFenceStopsAnOlderAgent(t *testing.T) {
	for _, subdir := range []string{"", "web", strings.Repeat("a/", 100)} {
		for _, rest := range []string{"", "Dockerfile", "web/Dockerfile", railpackFence} {
			if p, err := resolveBuildPath(t.TempDir(), filepath.Join(subdir, ownStoreFence+rest), "dockerfile"); err == nil {
				t.Errorf("%q from %q is %s", rest, subdir, p)
			}
		}
	}
}

// The commands as they arrive, on a host that cannot do it: "store" is refused on
// every one of them, and a command without it, as an older control plane sends it,
// goes on to its builder.
func TestStoreInACommand(t *testing.T) {
	oldURL, oldHost, oldRoot := cpURL, hostID, dataRoot
	t.Cleanup(func() { cpURL, hostID, dataRoot = oldURL, oldHost, oldRoot })
	dataRoot = t.TempDir()
	registriesOnce.Do(func() {}) // it would write to this machine's /etc
	t.Setenv(buildRootlessEnv, "")
	t.Setenv("HOME", t.TempDir())
	withBuildCacheDirs(t)
	withBuildSlice(t, false)
	bin, ran := t.TempDir(), filepath.Join(t.TempDir(), "ran")
	for name, script := range map[string]string{"podman": "echo \"$*\" >> '" + ran + "'\nexit 9\n", "sudo": "exec \"$@\"\n"} {
		if err := os.WriteFile(filepath.Join(bin, name), []byte("#!/bin/sh\n"+script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	t.Setenv("PT_TEMPLATE_BUILDER", filepath.Join(bin, "podman")) // from-image starts with it
	repo := t.TempDir()
	if err := os.WriteFile(filepath.Join(repo, "Dockerfile"), []byte("FROM scratch\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("sh", "-c", `cd "$1" && git init -q && git add -A && git -c user.name=t -c user.email=t@t.invalid commit -qm x`, "sh", repo).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	completions := make(chan map[string]any, 1)
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/commands/complete") {
			var completed map[string]any
			_ = json.NewDecoder(r.Body).Decode(&completed)
			completions <- completed
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer cp.Close()
	cpURL, hostID = cp.URL, "host_synthetic"

	for _, c := range []struct{ op, store, dockerfile, says string }{
		{"template.build_from_image login", "own", ownStoreFence, "this host cannot pull an image with a login"},
		{"template.build_from_image login", "", "", "this host cannot pull an image with a login"},
		{"template.build_from_git", "own", ownStoreFence, "cannot give a build a store of its own"},
		{"template.build_from_git", "own", "", "fence"},
		{"template.build_from_git", "", ownStoreFence, "escapes the build context"},
		{"template.build_from_image", "own", "", "fence"},
		{"template.build_from_image", "own", ownStoreFence, "cannot give a build a store of its own"},
		{"template.build_from_spec", "own", "", "only a git, a context or an image build"},
		{"template.build_from_git", "", "", "podman build: "},
		{"template.build_from_spec", "", "", "podman build: "},
	} {
		_ = os.Remove(ran)
		payload := map[string]any{"templateId": "tpl_store", "templateName": "store", "repo": repo, "image": c.dockerfile + "x:1", "baseImage": "x:1", "dockerfile": c.dockerfile}
		if c.store != "" {
			payload["store"] = c.store
		}
		op, login := strings.CutSuffix(c.op, " login")
		if login {
			payload["login"] = true
		}
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		handle(context.Background(), hostCommand{ID: "cmd_store", Op: op, Payload: raw})
		said, _ := (<-completions)["errorMessage"].(string)
		b, _ := os.ReadFile(ran)
		if built := strings.Contains(string(b), "build "); !strings.Contains(said, c.says) || built != strings.HasPrefix(c.says, "podman") || login && len(b) > 0 {
			t.Errorf("%s, store %q, dockerfile %.20q: said %q, podman ran %q", c.op, c.store, c.dockerfile, said, b)
		}
	}
}
