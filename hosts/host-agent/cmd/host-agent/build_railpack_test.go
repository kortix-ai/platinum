package main

import (
	"archive/tar"
	"bytes"
	"cmp"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// An app's own nixpacks settings are not dropped. Nothing else is refused here: not
// a second language, and what Railpack passes over is a note in the log.
func TestRailpackRefusal(t *testing.T) {
	nixpacksVar := buildEnv{Vars: map[string]string{"NIXPACKS_NODE_VERSION": "20"}}
	for _, c := range []struct {
		name  string
		files map[string]string
		env   buildEnv
		want  string // of the reason; "" is Railpack
		note  string // of the log; "" is none
	}{
		{name: "node", files: map[string]string{"package.json": "", "package-lock.json": ""}},
		{name: "python", files: map[string]string{"requirements.txt": "", "app.py": ""}},
		{name: "python, uv", files: map[string]string{"pyproject.toml": "", "uv.lock": ""}},
		{name: "python, poetry", files: map[string]string{"pyproject.toml": "", "poetry.lock": ""}},
		{name: "python, tool settings only", files: map[string]string{"pyproject.toml": "", "requirements.txt": ""}},
		{name: "python with no lock", files: map[string]string{"pyproject.toml": "", "main.py": ""}, note: "lock file"},
		{name: "python, setup.py", files: map[string]string{"setup.py": "", "main.py": ""}, note: "lock file"},
		{name: "go", files: map[string]string{"go.mod": "", "main.go": ""}},
		{name: "maven", files: map[string]string{"pom.xml": ""}},
		{name: "build variables", files: map[string]string{"package.json": ""}, env: buildEnv{Vars: map[string]string{"A": "b"}}},
		{name: "nothing it knows is Railpack's to say", files: map[string]string{"README.md": ""}},
		{name: "nixpacks.toml", files: map[string]string{"package.json": "", "nixpacks.toml": ""}, want: "nixpacks.toml"},
		{name: "nixpacks.json", files: map[string]string{"requirements.txt": "", "nixpacks.json": ""}, want: "nixpacks.json"},
		{name: "moved to railpack.json", files: map[string]string{"package.json": "", "nixpacks.toml": "", "railpack.json": "{}"}},
		{name: "a nixpacks variable", files: map[string]string{"package.json": ""}, env: nixpacksVar, want: "NIXPACKS_NODE_VERSION"},
		{name: "a nixpacks variable and a railpack.json", files: map[string]string{"package.json": "", "railpack.json": "{}"}, env: nixpacksVar, want: "NIXPACKS_NODE_VERSION"},
		{name: "Procfile", files: map[string]string{"package.json": "", "Procfile": "web: node index.js\n"}},
		{name: "Procfile with a release line", files: map[string]string{"package.json": "", "Procfile": "web: node index.js\nrelease: node migrate.js\n"}, note: "release line"},
		{name: "two languages", files: map[string]string{"package.json": "", "requirements.txt": ""}},
		{name: "go and a frontend", files: map[string]string{"package.json": "", "go.mod": ""}},
		{name: "gradle and a frontend", files: map[string]string{"package.json": "", "build.gradle.kts": ""}},
		{name: "php and its frontend", files: map[string]string{"package.json": "", "composer.json": ""}},
		{name: "only in a directory below", files: map[string]string{"go.mod": "", "web/package.json": ""}},
	} {
		dir := t.TempDir()
		for f, body := range c.files {
			p := filepath.Join(dir, f)
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		got := railpackRefusal(dir, c.env)
		if (got == "") != (c.want == "") || !strings.Contains(got, c.want) {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
		if notes := strings.Join(railpackNotes(dir), "\n"); (notes == "") != (c.note == "") || !strings.Contains(notes, c.note) {
			t.Errorf("%s: noted %q, want %q", c.name, notes, c.note)
		}
	}
}

// What the host says it can at register is what a build there then finds.
func TestRailpackCapability(t *testing.T) {
	old := useBuildSliceV.Load()
	t.Cleanup(func() { useBuildSliceV.Store(old) })
	for _, c := range []struct {
		rootless string
		slice    bool
		egress   string
		want     int
	}{{"1", true, "", railpackWireVersion}, {"1", true, "audit", 0}, {"1", false, "", 0}, {"", true, "", 0}} {
		t.Setenv(buildRootlessEnv, c.rootless)
		t.Setenv("PT_BUILD_EGRESS", c.egress)
		useBuildSliceV.Store(c.slice)
		if got := railpackCapability(); got != c.want {
			t.Errorf("%+v: %d", c, got)
		}
	}
}

// Values reach both containers in files: never an argv, which anyone on the host
// can read. A shell gives back exactly what was set.
func TestRailpackEnv(t *testing.T) {
	vars := map[string]string{"TOKEN": "s3cr3t", "EMPTY": "", "QUOTES": "it's \"$HOME\" `x`\nand more\n", "vars": "v"}
	dir := filepath.Join(t.TempDir(), "env")
	names, err := railpackEnv(dir, buildEnv{Vars: vars})
	if err != nil || !slices.Equal(names, []string{"EMPTY", "QUOTES", "TOKEN", "vars"}) {
		t.Fatalf("%q, %v", names, err)
	}
	for k, v := range vars {
		if b, err := os.ReadFile(filepath.Join(dir, "secrets", k)); err != nil || string(b) != v {
			t.Errorf("%s: %q, %v", k, b, err)
		}
		out, err := exec.Command("sh", "-c", `. "$1/vars"; printenv "$2"`, "sh", dir, k).Output()
		if err != nil || string(out) != v+"\n" {
			t.Errorf("%s in a shell: %q, %v", k, out, err)
		}
	}
	plan, build := railpackPlanArgs("n", "/r", "/p", "/e", "/src", names), railpackBuildArgs("n", "/r", "/p", "/e", "/o", "/src", names)
	for _, args := range [][]string{plan, build} {
		if strings.Contains(strings.Join(args, " "), "s3cr3t") {
			t.Errorf("a value is in an argv: %q", args)
		}
	}
	if !strings.Contains(strings.Join(plan, " "), "--env TOKEN ") || !slices.Contains(build, "id=TOKEN,src=/env/secrets/TOKEN") {
		t.Errorf("a variable is not passed on:\n%q\n%q", plan, build)
	}
	if _, err := railpackEnv(dir, buildEnv{Vars: map[string]string{"../x": ""}}); err == nil {
		t.Error("a variable's name is a path")
	}
}

func TestRailpackRefusesASharedBuilder(t *testing.T) {
	t.Setenv(buildRootlessEnv, "")
	if _, err := buildWithRailpack(&railpackBuild{}, "tpl", t.TempDir(), t.TempDir(), "", "tag", buildEnv{}, nil); err == nil || !strings.Contains(err.Error(), "refusing to run BuildKit") {
		t.Fatalf("a host that builds as root ran it: %v", err)
	}
}

// The archive is written where the tenant's code ran. An image it names would
// be the base image of every other build on the host.
func TestCheckRailpackArchive(t *testing.T) {
	type entry struct {
		name, body string
		kind       byte
	}
	index := func(notes string) entry {
		return entry{"index.json", `{"schemaVersion":2,"manifests":[{"digest":"sha256:a","annotations":{` + notes + `}}]}`, tar.TypeReg}
	}
	created := `"org.opencontainers.image.created":"2026-01-01T00:00:00Z"`
	blobs := entry{"blobs/", "", tar.TypeDir}
	for _, c := range []struct {
		name    string
		entries []entry
		want    string
	}{
		{"as buildctl writes it", []entry{blobs, {"blobs/sha256/a", "x", tar.TypeReg}, index(created)}, ""},
		{"names a base image", []entry{index(created + `,"io.containerd.image.name":"docker.io/library/node:22"`)}, "io.containerd.image.name"},
		{"names it the other way", []entry{index(`"org.opencontainers.image.ref.name":"docker.io/library/node:22"`)}, "ref.name"},
		{"two indexes", []entry{index(created), index(`"org.opencontainers.image.ref.name":"node"`)}, "twice"},
		{"two indexes, one spelled ./", []entry{index(created), {"./index.json", "{}", tar.TypeReg}}, "twice"},
		{"a symlink", []entry{{"blobs", "", tar.TypeSymlink}, index(created)}, "not a file"},
		{"two images", []entry{{"index.json", `{"manifests":[{},{}]}`, tar.TypeReg}}, "2 images"},
		{"no index", []entry{blobs}, "index"},
	} {
		var b bytes.Buffer
		w := tar.NewWriter(&b)
		for _, e := range c.entries {
			h := &tar.Header{Name: e.name, Typeflag: e.kind, Size: int64(len(e.body)), Mode: 0o644}
			if e.kind == tar.TypeSymlink {
				h.Linkname = "/etc"
			}
			if err := w.WriteHeader(h); err != nil {
				t.Fatal(err)
			}
			_, _ = w.Write([]byte(e.body))
		}
		_ = w.Close()
		err := checkRailpackArchive(&b)
		if (err == nil) != (c.want == "") || (err != nil && !strings.Contains(err.Error(), c.want)) {
			t.Errorf("%s: got %v, want %q", c.name, err, c.want)
		}
	}
}

// A tenant's failure is not retried or paged; the host's is.
func TestRailpackFailures(t *testing.T) {
	exit := func(code string) error { return exec.Command("sh", "-c", "exit "+code).Run() }
	info := filepath.Join(t.TempDir(), "info.json")
	plan := func(body, code string) error {
		if err := os.WriteFile(info, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		return railpackPlanError(exit(code), info)
	}
	step := func(code string) error {
		return railpackBuildError(errors.New("exit status 1"), "#9 ERROR: x\nerror: failed to solve: process \"sh -c 'npm ci'\" did not complete successfully: exit code: "+code+"\n")
	}
	for _, c := range []struct {
		name   string
		err    error
		tenant bool
		says   string
	}{
		{"no start command", plan(`{"success":false,"logs":[{"level":"error","msg":"No start command detected\n\nadvice"}]}`, "1"), true, "No start command detected"},
		{"a download failed", plan(`{"success":false}`, "75"), false, "download"},
		{"podman failed", plan(``, "125"), false, "125"},
		{"a step failed", step("1"), true, "status 1"},
		{"a step was killed", step("137"), false, "exit status 1"},
		{"buildkit failed", railpackBuildError(errors.New("exit status 125"), "buildkitd did not start\n"), false, "125"},
	} {
		if got := isTenantBuildInputFault("template.build_from_git", c.err.Error(), nil); got != c.tenant || !strings.Contains(c.err.Error(), c.says) {
			t.Errorf("%s: tenant fault %v: %v", c.name, got, c.err)
		}
		if strings.Contains(c.err.Error(), "\n") {
			t.Errorf("%s: more than a line: %v", c.name, c.err)
		}
	}
}

// A container's processes are init's children, like an orphan's.
func TestRailpackBuildIsNotAnOrphan(t *testing.T) {
	leaf := filepath.Join(buildCgroupRoot, "pt.slice/pt-builds.slice/r-1-2")
	ps := []procInfo{
		{pid: 10, ppid: 1, cgroup: "0::/pt.slice/pt-builds.slice/r-1-2\n"},
		{pid: 11, ppid: 1, cgroup: "0::/pt.slice/pt-builds.slice/r-1-23\n"},
	}
	railpackBuilds.Store("tpl-orphan", &railpackBuild{leaf: leaf})
	if got := spareRailpack(orphanedBuildPids(ps), ps); !slices.Equal(got, []int{11}) {
		t.Errorf("while it runs: kills %v, want 11", got)
	}
	railpackBuilds.Delete("tpl-orphan")
	if got := spareRailpack(orphanedBuildPids(ps), ps); !slices.Equal(got, []int{10, 11}) {
		t.Errorf("after a restart: kills %v, want 10 and 11", got)
	}
}

// A repository's builder follows from what the control plane said and the files
// of the clone, and from nothing about the host.
func TestGitBuildPicksItsBuilder(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	// Every tool a build could go on to run says its name and fails. The host
	// builds as root, where Railpack refuses.
	bin := t.TempDir()
	for _, tool := range []string{"nixpacks", "podman", "sudo", "systemd-run"} {
		if err := os.WriteFile(filepath.Join(bin, tool), []byte("#!/bin/sh\necho \"ran $(basename $0) $*\"\nexit 9\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	t.Setenv(buildRootlessEnv, "")
	for _, c := range []struct {
		name, builder, fence string
		files                []string
		env                  buildEnv
		want                 string
	}{
		{name: "a plain template", files: []string{"package.json"}, want: "nixpacks"},
		{name: "a plain template, with a railpack.json", files: []string{"package.json", "railpack.json"}, want: "nixpacks"},
		{name: "a builder this host does not know", builder: "other", files: []string{"package.json"}, want: "none"},
		{name: "an app", builder: "railpack", files: []string{"package.json"}, want: "railpack"},
		{name: "an app, from the control plane of the trial", builder: "railpack", fence: railpackTrialFence, files: []string{"package.json"}, want: "railpack"},
		{name: "an app with build variables", builder: "railpack", files: []string{"package.json"}, env: buildEnv{Vars: map[string]string{"A": "b"}}, want: "railpack"},
		{name: "an app with a nixpacks.toml", builder: "railpack", files: []string{"package.json", "nixpacks.toml"}, want: "refused"},
		{name: "an app with a Dockerfile", builder: "railpack", files: []string{"package.json", "Dockerfile"}, want: "podman"},
		{name: "an app with a Dockerfile and a nixpacks.toml", builder: "railpack", files: []string{"nixpacks.toml", "Dockerfile"}, want: "podman"},
	} {
		repo := t.TempDir()
		for _, f := range c.files {
			body := ""
			if f == "Dockerfile" {
				body = "FROM scratch\n"
			}
			if err := os.WriteFile(filepath.Join(repo, f), []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		if out, err := exec.Command("sh", "-c", `cd "$1" && git init -q && git add -A && git -c user.name=t -c user.email=t@t.invalid commit -qm x`, "sh", repo).CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		dockerfile := ""
		if c.builder == railpackBuilder {
			dockerfile = cmp.Or(c.fence, railpackFence) // as the control plane sends it
		}
		railpack, done, err := startBuilder(context.Background(), "", c.builder)
		var logs string
		if err == nil {
			logs, err = buildTemplateFromGit(context.Background(), "", "", "t", "file://"+repo, "", "", "", dockerfile, "", railpack, c.env, 0, 0, filepath.Join(t.TempDir(), "rootfs.ext4"))
		}
		done()
		if err == nil {
			t.Fatalf("%s: built", c.name)
		}
		got := "podman"
		switch {
		case strings.Contains(logs, "ran nixpacks"):
			got = "nixpacks"
		case strings.Contains(err.Error(), "refusing to run BuildKit"):
			got = "railpack"
		case strings.HasPrefix(err.Error(), railpackFailedPrefix+": "):
			got = "refused"
		case strings.Contains(err.Error(), "does not know the builder"):
			got = "none"
		}
		if got != c.want {
			t.Errorf("%s: %s, want %s: %v\n%s", c.name, got, c.want, err, logs)
		}
	}
}

// What a host agent that does not know "builder" does with an app's build: it takes the
// fence for a Dockerfile, and refuses it from any subdir.
func TestRailpackFenceStopsAnOlderAgent(t *testing.T) {
	for _, subdir := range []string{"", "web", strings.Repeat("a/", 100)} {
		if p, err := resolveBuildPath(t.TempDir(), filepath.Join(subdir, railpackFence), "dockerfile"); err == nil {
			t.Errorf("from %q it is %s", subdir, p)
		}
	}
}

// Both containers are on the host's network: a guard that only counts, or that
// is not in the kernel, is no guard.
func TestRailpackNeedsTheEgressGuard(t *testing.T) {
	t.Setenv("PATH", t.TempDir()) // no nft: no chain to be found
	for mode, says := range map[string]string{"audit": "audit mode", "": "not in place", "enforce": "not in place"} {
		t.Setenv("PT_BUILD_EGRESS", mode)
		if err := requireBuildEgressGuard(); err == nil || !strings.Contains(err.Error(), says) {
			t.Errorf("PT_BUILD_EGRESS=%q: %v", mode, err)
		}
		r := railpackRun{railpackBuild: &railpackBuild{}, launcher: "/none"}
		if _, err := r.run("run", "x"); err == nil || !strings.Contains(err.Error(), "refusing to run on its network") {
			t.Errorf("PT_BUILD_EGRESS=%q: a container was started: %v", mode, err)
		}
	}
}

// A cancel that comes while no command of the build runs still ends it.
func TestRailpackCancelIsRemembered(t *testing.T) {
	const tpl = "tpl-cancel"
	b, done, err := startBuilder(context.Background(), tpl, railpackBuilder)
	if err != nil {
		t.Fatal(err)
	}
	touched := filepath.Join(t.TempDir(), "ran")
	if _, err := runLowPrioBuildTemplate(tpl, nil, exec.Command("true")); err != nil {
		t.Fatal(err)
	}
	cancelTemplateBuild(tpl)
	if _, err := runLowPrioBuildTemplate(tpl, nil, exec.Command("touch", touched)); !errors.Is(err, errBuildCancelled) {
		t.Errorf("a command after the cancel: %v", err)
	}
	if _, err := os.Stat(touched); err == nil {
		t.Error("a command ran after the cancel")
	}
	if err := checkRailpackArchive(stoppableReader{bytes.NewReader(make([]byte, 1<<20)), b.err}); !errors.Is(err, errBuildCancelled) {
		t.Errorf("the archive was read on after the cancel: %v", err)
	}
	// The build itself was over: its rootfs is neither booted nor uploaded.
	if _, err := finishBuild(context.Background(), b, tpl, filepath.Join(t.TempDir(), "none"), ""); !errors.Is(err, errBuildCancelled) {
		t.Errorf("a finished build went on after the cancel: %v", err)
	}
	done()
	if railpackCancelled(tpl) {
		t.Error("the build is over and still cancelled")
	}
	// Any other build is as it was.
	cancelTemplateBuild("tpl-other")
	if _, err := runLowPrioBuildTemplate("tpl-other", nil, exec.Command("true")); err != nil {
		t.Errorf("another build: %v", err)
	}
}

// The image is imported only once the kernel says nothing of the build runs.
func TestRailpackKillIsConfirmed(t *testing.T) {
	old := railpackKillWait
	railpackKillWait = 100 * time.Millisecond
	t.Cleanup(func() { railpackKillWait = old })
	leaf := t.TempDir()
	b := &railpackBuild{leaf: leaf}
	// In a real cgroup the file is there. Left to kill, it is created with no permissions, and the next kill cannot open it.
	if err := os.WriteFile(filepath.Join(leaf, "cgroup.kill"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	for events, ok := range map[string]bool{"populated 1\nfrozen 0\n": false, "populated 0\nfrozen 0\n": true, "": false} {
		if err := os.WriteFile(filepath.Join(leaf, "cgroup.events"), []byte(events), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := b.kill(); (err == nil) != ok {
			t.Errorf("%q: %v", events, err)
		}
	}
	_ = os.Remove(filepath.Join(leaf, "cgroup.events"))
	if b.kill() == nil {
		t.Error("a cgroup that cannot be read counts as empty")
	}
	if err := (&railpackBuild{leaf: filepath.Join(leaf, "none")}).kill(); err != nil {
		t.Errorf("no cgroup: %v", err)
	}
}

func TestRailpackContainers(t *testing.T) {
	plan := strings.Join(railpackPlanArgs("n", "/w/repo", "/w/plan", "/w/env", "/src/a b", nil), "\x00") + "\x00"
	for _, want := range []string{"--cap-drop=all", "--read-only", "/w/repo:/src:ro", "--error-missing-start"} {
		if !strings.Contains(plan, want+"\x00") {
			t.Errorf("plan: no %s", want)
		}
	}
	build := railpackBuildArgs("n", "/w/repo", "/w/plan", "/w/env", "/w/out", "/src/a b", nil)
	if build[len(build)-1] != "/src/a b" {
		t.Errorf("the app's directory is not its own argument: %q", build)
	}
	for _, a := range build {
		if strings.Contains(a, "privileged") || strings.Contains(a, "seccomp") || strings.Contains(a, ".sock") && a != railpackBuildScript {
			t.Errorf("build: %s", a)
		}
	}
	for _, image := range []string{railpackImage, railpackBuildkitImage} {
		if !strings.Contains(image, "@sha256:") {
			t.Errorf("%s is not pinned", image)
		}
	}
}
