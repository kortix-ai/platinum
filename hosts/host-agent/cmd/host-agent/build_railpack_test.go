package main

import (
	"archive/tar"
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// An app's own nixpacks settings are not dropped, and a secret is not printed as a
// setting. Nothing else is refused here: not a second language either.
func TestRailpackRefusal(t *testing.T) {
	nixpacksVar := buildEnv{Vars: map[string]string{"NIXPACKS_NODE_VERSION": "20"}}
	for _, c := range []struct {
		name  string
		files map[string]string
		env   buildEnv
		want  string // of the reason; "" is Railpack
	}{
		{name: "node", files: map[string]string{"package.json": "", "package-lock.json": ""}},
		{name: "python", files: map[string]string{"requirements.txt": "", "app.py": ""}},
		{name: "python, uv", files: map[string]string{"pyproject.toml": "", "uv.lock": ""}},
		{name: "python, poetry", files: map[string]string{"pyproject.toml": "", "poetry.lock": ""}},
		{name: "python, tool settings only", files: map[string]string{"pyproject.toml": "", "requirements.txt": ""}},
		{name: "python with no lock", files: map[string]string{"pyproject.toml": "", "main.py": ""}},
		{name: "python, setup.py", files: map[string]string{"setup.py": "", "main.py": ""}},
		{name: "go", files: map[string]string{"go.mod": "", "main.go": ""}},
		{name: "maven", files: map[string]string{"pom.xml": ""}},
		{name: "build variables", files: map[string]string{"package.json": ""}, env: buildEnv{Vars: map[string]string{"A": "b"}}},
		{name: "nothing it knows is Railpack's to say", files: map[string]string{"README.md": ""}},
		{name: "nixpacks.toml", files: map[string]string{"package.json": "", "nixpacks.toml": ""}, want: "nixpacks.toml"},
		{name: "nixpacks.json", files: map[string]string{"requirements.txt": "", "nixpacks.json": ""}, want: "nixpacks.json"},
		{name: "moved to railpack.json", files: map[string]string{"package.json": "", "nixpacks.toml": "", "railpack.json": "{}"}},
		{name: "moved to a file it names", files: map[string]string{"package.json": "", "nixpacks.toml": "", "deploy/rp.json": "{}"}, env: buildEnv{Vars: map[string]string{"RAILPACK_CONFIG_FILE": "deploy/rp.json"}}},
		{name: "a secret setting", files: map[string]string{"package.json": ""}, env: buildEnv{Vars: map[string]string{"RAILPACK_BUILD_CMD": "x"}, Secrets: []string{"RAILPACK_BUILD_CMD"}}, want: "RAILPACK_BUILD_CMD is marked secret"},
		{name: "a plain setting and a secret", files: map[string]string{"package.json": ""}, env: buildEnv{Vars: map[string]string{"RAILPACK_BUILD_CMD": "x", "TOKEN": "y"}, Secrets: []string{"TOKEN"}}},
		{name: "a nixpacks variable", files: map[string]string{"package.json": ""}, env: nixpacksVar, want: "NIXPACKS_NODE_VERSION"},
		{name: "a nixpacks variable and a railpack.json", files: map[string]string{"package.json": "", "railpack.json": "{}"}, env: nixpacksVar, want: "NIXPACKS_NODE_VERSION"},
		{name: "Procfile", files: map[string]string{"package.json": "", "Procfile": "web: node index.js\n"}},
		{name: "Procfile with a release line", files: map[string]string{"package.json": "", "Procfile": "web: node index.js\nrelease: node migrate.js\n"}},
		{name: "two languages", files: map[string]string{"package.json": "", "requirements.txt": ""}},
		{name: "go and a frontend", files: map[string]string{"package.json": "", "go.mod": ""}},
		{name: "gradle and a frontend", files: map[string]string{"package.json": "", "build.gradle.kts": ""}},
		{name: "php and its frontend", files: map[string]string{"package.json": "", "composer.json": ""}},
		{name: "only in a directory below", files: map[string]string{"go.mod": "", "web/package.json": ""}},
	} {
		dir := t.TempDir()
		writeFiles(t, dir, c.files)
		got := railpackRefusal(dir, c.env)
		if (got == "") != (c.want == "") || !strings.Contains(got, c.want) {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
}

func writeFiles(t *testing.T, dir string, files map[string]string) {
	t.Helper()
	for f, body := range files {
		p := filepath.Join(dir, f)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestAdaptForRailpack(t *testing.T) {
	outside := filepath.Join(t.TempDir(), "outside")
	writeFiles(t, filepath.Dir(outside), map[string]string{"outside": "release: x\n"})
	for _, c := range []struct {
		name   string
		files  map[string]string
		links  map[string]string
		subdir string
		want   map[string]string // the files after; "" is gone
		note   string            // "" is none
		err    string
	}{
		{name: "nothing to change", files: map[string]string{"Procfile": "web: a\n", ".dockerignore": "x"}, want: map[string]string{"Procfile": "web: a\n", ".dockerignore": "x"}},
		{name: ".containerignore", files: map[string]string{".containerignore": "secret"}, want: map[string]string{".dockerignore": "secret", ".containerignore": ""}},
		{name: ".containerignore goes first, as with podman", files: map[string]string{".containerignore": "secret", ".dockerignore": "x"}, want: map[string]string{".dockerignore": "secret"}},
		{name: "the app's own, not the root's", subdir: "web", files: map[string]string{".containerignore": "root", "web/.containerignore": "web"}, want: map[string]string{".containerignore": "root", "web/.dockerignore": "web", ".dockerignore": ""}},
		{name: ".containerignore is a link", links: map[string]string{".containerignore": outside}, err: "not a regular file"},
		{name: ".containerignore is a directory", files: map[string]string{".containerignore/x": "y"}, err: "not a regular file"},
		{name: "release beside web", files: map[string]string{"Procfile": "release: migrate\nweb: a: b\n"}, want: map[string]string{"Procfile": "\nweb: a: b\n"}, note: "release line"},
		{name: "release alone never starts the app", files: map[string]string{"Procfile": "  release: migrate"}, want: map[string]string{"Procfile": "\n"}, note: "release line"},
		{name: "through a link in the source", files: map[string]string{"ops/Procfile": "release: migrate\n"}, links: map[string]string{"Procfile": "ops/Procfile"}, want: map[string]string{"Procfile": "\n", "ops/Procfile": "release: migrate\n"}, note: "release line"},
		{name: "a link out of the source", links: map[string]string{"Procfile": outside}},
		{name: "the directory is a link out of the source", links: map[string]string{"web": filepath.Dir(outside)}, subdir: "web", err: "escapes"},
		{name: "a workspace's lock is above", subdir: "web", files: map[string]string{"pnpm-lock.yaml": "", "web/package.json": "{}"}, note: "pnpm-lock.yaml above it"},
		{name: "its own lock", subdir: "web", files: map[string]string{"pnpm-lock.yaml": "", "web/package-lock.json": ""}},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			writeFiles(t, dir, c.files)
			for name, to := range c.links {
				if err := os.Symlink(to, filepath.Join(dir, name)); err != nil {
					t.Fatal(err)
				}
			}
			notes, err := adaptForRailpack(dir, c.subdir)
			if (err == nil) != (c.err == "") || err != nil && !strings.Contains(err.Error(), c.err) {
				t.Fatalf("got %v, want %q", err, c.err)
			}
			if got := strings.Join(notes, "\n"); (got == "") != (c.note == "") || !strings.Contains(got, c.note) {
				t.Errorf("noted %q, want %q", got, c.note)
			}
			for name, want := range c.want {
				if b, _ := os.ReadFile(filepath.Join(dir, name)); strings.TrimSpace(string(b)) != strings.TrimSpace(want) {
					t.Errorf("%s: %q, want %q", name, b, want)
				}
			}
			if b, err := os.ReadFile(outside); err != nil || string(b) != "release: x\n" {
				t.Errorf("a file outside the source changed: %q, %v", b, err)
			}
		})
	}
}

func TestReviewRailpackPlan(t *testing.T) {
	const upstream = `java $JAVA_OPTS -jar -Dserver.port=$PORT $(ls -1 */build/libs/*jar | grep -v plain)`
	for _, c := range []struct {
		name, provider, start string
		files                 map[string]string
		env                   map[string]string
		wantStart, note       string
	}{
		{name: "python with no lock", provider: "python", files: map[string]string{"pyproject.toml": ""}, note: "lock file"},
		{name: "python with uv", provider: "python", files: map[string]string{"pyproject.toml": "", "uv.lock": ""}},
		{name: "python that says how", provider: "python", files: map[string]string{"pyproject.toml": ""}, env: map[string]string{"RAILPACK_INSTALL_CMD": "pip install ."}},
		{name: "node with python tools", provider: "node", files: map[string]string{"pyproject.toml": "", "package.json": ""}},
		{name: "gradle", provider: "java", start: upstream, wantStart: gradleStart, note: "first jar"},
		{name: "gradle, no Spring Boot in the root", provider: "java", start: strings.Replace(upstream, "-Dserver.port=$PORT", "", 1), wantStart: gradleStart, note: "first jar"},
		{name: "gradle with its own start", provider: "java", start: "java -jar app/build/libs/app.jar"},
		{name: "maven", provider: "java", start: "java -Dserver.port=$PORT $JAVA_OPTS -jar target/*jar"},
	} {
		dir, app := t.TempDir(), t.TempDir()
		writeFiles(t, app, c.files)
		plan := func(start string) string {
			return `{"deploy":{"startCommand":` + strconv.Quote(start) + `},"steps":[{"name":"build"}]}`
		}
		writeFiles(t, dir, map[string]string{"info.json": `{"success":true,"detectedProviders":["` + c.provider + `"]}`, "railpack-plan.json": plan(c.start)})
		notes, err := reviewRailpackPlan(dir, app, buildEnv{Vars: c.env})
		if got := strings.Join(notes, "\n"); err != nil || (got == "") != (c.note == "") || !strings.Contains(got, c.note) {
			t.Errorf("%s: %q, %v, want %q", c.name, got, err, c.note)
		}
		var got, want any
		b, _ := os.ReadFile(filepath.Join(dir, "railpack-plan.json"))
		if json.Unmarshal(b, &got) != nil || json.Unmarshal([]byte(plan(cmp.Or(c.wantStart, c.start))), &want) != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("%s: plan %s", c.name, b)
		}
	}
}

// The jar a Gradle app starts with: its own or a module's, never the plain one.
func TestGradleStart(t *testing.T) {
	for want, files := range map[string][]string{
		"build/libs/explain-1.jar":   {"build/libs/explain-1.jar", "build/libs/explain-1-plain.jar"},
		"app/build/libs/app-1.jar":   {"app/build/libs/app-1.jar", "app/build/libs/app-1-plain.jar"},
		"web/build/libs/web one.jar": {"web/build/libs/web one.jar"},
	} {
		dir := t.TempDir()
		for _, f := range files {
			writeFiles(t, dir, map[string]string{f: ""})
		}
		writeFiles(t, dir, map[string]string{"bin/java": "#!/bin/sh\nprintf '%s|' \"$@\"\n"})
		_ = os.Chmod(filepath.Join(dir, "bin/java"), 0o755)
		cmd := exec.Command("bash", "-c", gradleStart)
		cmd.Dir, cmd.Env = dir, []string{"PORT=9191", "JAVA_OPTS=-Xmx64m -Xms8m", "PATH=" + filepath.Join(dir, "bin") + ":/usr/bin:/bin"}
		if out, err := cmd.Output(); err != nil || string(out) != "-Xmx64m|-Xms8m|-Dserver.port=9191|-jar|"+want+"|" {
			t.Errorf("%s: %q, %v", want, out, err)
		}
	}
}

// A build nobody follows has no sink (buildLogSink("")), and notes all the same.
func TestSayNotes(t *testing.T) {
	var said string
	for _, sink := range []func([]byte){nil, func(b []byte) { said += string(b) }} {
		if logs := sayNotes(sink, []string{"one", "two"}); !strings.Contains(logs, "one\n") || !strings.Contains(logs, "two\n") || sink != nil && said != logs {
			t.Errorf("logged %q, said %q", logs, said)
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
	vars := map[string]string{
		"TOKEN": "s3cr3t", "EMPTY": "", "QUOTES": "it's \"$HOME\" `x`\nand more\n", "plan": "v",
		"PATH": "/s3cr3t", "LD_PRELOAD": "s3cr3t", "REDIS_URL": "redis://s3cr3t@h", "REDIS_HOST": "",
		"RAILPACK_BUILD_CMD": "it's $TOKEN", "CGO_ENABLED": "1",
	}
	dir := filepath.Join(t.TempDir(), "env")
	names, flags, err := railpackEnv(dir, buildEnv{Vars: vars})
	if err != nil || !slices.Equal(names, slices.Sorted(maps.Keys(vars))) {
		t.Fatalf("%q, %v", names, err)
	}
	for k, v := range vars {
		if b, err := os.ReadFile(filepath.Join(dir, "secrets", k)); err != nil || string(b) != v {
			t.Errorf("%s: %q, %v", k, b, err)
		}
	}
	// The planner's own process: the values it reads, and no other.
	cmd := exec.Command("sh", "-c", `. "$1/plan"; /usr/bin/env`, "sh", dir)
	cmd.Env = []string{"PATH=/usr/bin:/bin"}
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	got := strings.Split(string(out), "\n")
	for _, want := range []string{"PATH=/usr/bin:/bin", "CGO_ENABLED=1", "REDIS_URL=set", "REDIS_HOST=", "RAILPACK_BUILD_CMD=it's $TOKEN"} {
		if !slices.Contains(got, want) {
			t.Errorf("the planner has no %s:\n%s", want, out)
		}
	}
	if strings.Contains(string(out), "s3cr3t") || strings.Contains(string(out), "LD_PRELOAD") {
		t.Errorf("the planner has a value it does not read:\n%s", out)
	}
	plan, build := railpackPlanArgs("n", "/r", "/p", "/e", "/src", flags, false), railpackBuildArgs("n", "/r", "/p", "/e", "/o", "/src", names)
	for _, args := range [][]string{plan, build} {
		if strings.Contains(strings.Join(args, " "), "s3cr3t") || slices.Contains(args, "/e:/env:ro") && &args[0] == &plan[0] {
			t.Errorf("a value is within reach: %q", args)
		}
	}
	for _, want := range []string{"--env TOKEN=set ", "--env EMPTY=set ", "--env PATH=set ", "--env RAILPACK_BUILD_CMD ", "--env REDIS_URL "} {
		if !strings.Contains(strings.Join(plan, " "), want) {
			t.Errorf("the plan is not told %s: %q", want, plan)
		}
	}
	if !slices.Contains(build, "id=TOKEN,src=/env/secrets/TOKEN") {
		t.Errorf("a variable is not passed on: %q", build)
	}
	if _, _, err := railpackEnv(dir, buildEnv{Vars: map[string]string{"../x": ""}}); err == nil {
		t.Error("a variable's name is a path")
	}
}

func TestRailpackRefusesASharedBuilder(t *testing.T) {
	t.Setenv(buildRootlessEnv, "")
	if _, err := buildWithRailpack(&railpackBuild{}, "tpl", t.TempDir(), t.TempDir(), "", "tag", buildEnv{}, nil, false, nil); err == nil || !strings.Contains(err.Error(), "refusing to run BuildKit") {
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
		return railpackBuildError(errors.New("exit status 1"), "#9 ERROR: x\nerror: failed to solve: process \"sh -c 'npm ci'\" did not complete successfully: exit code: "+code+"\n", "")
	}
	// The words of a real build whose vite.config.mjs names another folder.
	const spa = `{"success":true,"metadata":{"nodeIsSPA":"true","staticOutputDir":"/app/dist"}}`
	noSourceOf := func(err error, info, line string) error {
		file := filepath.Join(t.TempDir(), "info.json")
		if err := os.WriteFile(file, []byte(info), 0o644); err != nil {
			t.Fatal(err)
		}
		return railpackBuildError(err, "#21 copy /app/dist\n"+line+"\n", file)
	}
	noSource := func(info, line string) error { return noSourceOf(errors.New("exit status 1"), info, line) }
	missing := func(path string) string {
		return `error: failed to solve: failed to compute cache key: failed to calculate checksum of ref k89y::uclg: "` + path + `": not found`
	}
	for _, c := range []struct {
		name   string
		err    error
		tenant bool
		says   string
	}{
		{"the site is in another folder", noSource(spa, missing("/app/dist")), true, `made no folder "dist", which Railpack was to serve. If it writes the site to another folder, name that one in the build variable RAILPACK_SPA_OUTPUT_DIR`},
		{"another path is missing", noSource(spa, missing("/Caddyfile")), false, "exit status 1"},
		{"a path below the folder is missing", noSource(spa, missing("/app/dist/x")), false, "exit status 1"},
		{"an image is missing", noSource(spa, `error: failed to solve: ghcr.io/x/y:1: failed to resolve source metadata for ghcr.io/x/y:1: ghcr.io/x/y:1: not found`), false, "exit status 1"},
		{"a step printed the words", noSource(spa, "#20 0.4 "+missing("/app/dist")), false, "exit status 1"},
		{"no single-page app", noSource(`{"success":true,"metadata":{"staticOutputDir":"/app/dist"}}`, missing("/app/dist")), false, "exit status 1"},
		{"no info file", railpackBuildError(errors.New("exit status 1"), missing("/app/dist"), filepath.Join(t.TempDir(), "none")), false, "exit status 1"},
		{"it ran out of memory, and made no folder", noSourceOf(errBuildMemory{2}, spa, missing("/app/dist")), true, errBuildMemory{2}.Error()},
		{"no start command", plan(`{"success":false,"logs":[{"level":"error","msg":"No start command detected\n\nadvice"}]}`, "1"), true, "No start command detected"},
		{"a download failed", plan(`{"success":false}`, "75"), false, "download"},
		{"podman failed", plan(``, "125"), false, "125"},
		{"a step failed", step("1"), true, "status 1"},
		{"a step was killed", step("137"), false, "exit status 1"},
		{"buildkit failed", railpackBuildError(errors.New("exit status 125"), "buildkitd did not start\n", ""), false, "125"},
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
			logs, err = buildTemplateFromGit(context.Background(), "", "", "t", "file://"+repo, "", "", "", dockerfile, repoToken{}, nil, railpack, nil, c.env, 0, 0, filepath.Join(t.TempDir(), "rootfs.ext4"))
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
	plan := strings.Join(railpackPlanArgs("n", "/w/repo", "/w/plan", "/w/env", "/src/a b", nil, false), "\x00") + "\x00"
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
