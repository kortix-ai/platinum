package main

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestRailpackSuits(t *testing.T) {
	for _, c := range []struct {
		name  string
		files []string
		env   buildEnv
		want  string // of the reason; "" is Railpack
	}{
		{name: "node", files: []string{"package.json", "package-lock.json"}},
		{name: "node with its own config", files: []string{"package.json", "railpack.json"}},
		{name: "python", files: []string{"requirements.txt", "app.py"}},
		{name: "nixpacks config", files: []string{"package.json", "nixpacks.toml"}, want: "nixpacks.toml"},
		{name: "nixpacks json config", files: []string{"requirements.txt", "nixpacks.json"}, want: "nixpacks.json"},
		{name: "procfile", files: []string{"requirements.txt", "Procfile"}, want: "Procfile"},
		{name: "ignore file only buildah reads", files: []string{"package.json", ".containerignore"}, want: ".containerignore"},
		{name: "gradle", files: []string{"build.gradle.kts"}, want: "build.gradle.kts"},
		{name: "a second language", files: []string{"package.json", "composer.json"}, want: "composer.json"},
		{name: "both", files: []string{"package.json", "requirements.txt"}, want: "both"},
		{name: "only in a directory below", files: []string{"web/package.json"}, want: "neither"},
		{name: "only a railpack.json", files: []string{"railpack.json"}, want: "neither"},
		{name: "build variables", files: []string{"package.json"}, env: buildEnv{Vars: map[string]string{"A": "b"}}, want: "build variables"},
	} {
		dir := t.TempDir()
		for _, f := range c.files {
			p := filepath.Join(dir, f)
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, nil, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		got := railpackSuits(dir, c.env)
		if (got == "") != (c.want == "") || !strings.Contains(got, c.want) {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
}

func TestRailpackRefusesASharedBuilder(t *testing.T) {
	t.Setenv(buildRootlessEnv, "")
	if _, err := buildWithRailpack("tpl", t.TempDir(), t.TempDir(), "", "tag", nil); err == nil || !strings.Contains(err.Error(), "refusing to run BuildKit") {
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
	railpackLeaves.Store("tpl-orphan", leaf)
	if got := spareRailpack(orphanedBuildPids(ps), ps); !slices.Equal(got, []int{11}) {
		t.Errorf("while it runs: kills %v, want 11", got)
	}
	railpackLeaves.Delete("tpl-orphan")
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
		name, builder string
		files         []string
		env           buildEnv
		want          string
	}{
		{name: "not enrolled", files: []string{"package.json"}, want: "nixpacks"},
		{name: "not enrolled, with a railpack.json", files: []string{"package.json", "railpack.json"}, want: "nixpacks"},
		{name: "a builder this host does not know", builder: "other", files: []string{"package.json"}, want: "nixpacks"},
		{name: "enrolled", builder: "railpack", files: []string{"package.json"}, want: "railpack"},
		{name: "enrolled, with a nixpacks.toml", builder: "railpack", files: []string{"package.json", "nixpacks.toml"}, want: "nixpacks"},
		{name: "enrolled, with a Procfile", builder: "railpack", files: []string{"requirements.txt", "Procfile"}, want: "nixpacks"},
		{name: "enrolled, with a Dockerfile", builder: "railpack", files: []string{"package.json", "Dockerfile"}, want: "podman"},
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
		logs, err := buildTemplateFromGit(context.Background(), "", "", "t", "file://"+repo, "", "", "", "", "", c.builder, c.env, 0, 0, filepath.Join(t.TempDir(), "rootfs.ext4"))
		if err == nil {
			t.Fatalf("%s: built", c.name)
		}
		got := "podman"
		switch {
		case strings.Contains(logs, "ran nixpacks"):
			got = "nixpacks"
		case strings.Contains(err.Error(), "refusing to run BuildKit"):
			got = "railpack"
		}
		if got != c.want {
			t.Errorf("%s: %s, want %s: %v\n%s", c.name, got, c.want, err, logs)
		}
	}
}

func TestRailpackContainers(t *testing.T) {
	plan := strings.Join(railpackPlanArgs("n", "/w/repo", "/w/plan", "/src/a b"), "\x00") + "\x00"
	for _, want := range []string{"--cap-drop=all", "--read-only", "/w/repo:/src:ro", "--error-missing-start"} {
		if !strings.Contains(plan, want+"\x00") {
			t.Errorf("plan: no %s", want)
		}
	}
	build := railpackBuildArgs("n", "/w/repo", "/w/plan", "/w/out", "/src/a b")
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
