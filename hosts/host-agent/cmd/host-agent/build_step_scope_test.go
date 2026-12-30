package main

import (
	"archive/tar"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"testing"
)

func TestWithStepScope(t *testing.T) {
	const at = "LABEL " + stepScopeLabel + "=" + testCacheScope + "\n"
	long := "RUN true \\\n" + strings.Repeat(" && true \\\n", 9000) + " && true\n"
	for name, c := range map[string]struct{ src, want string }{
		"one stage":         {"FROM a:1\nRUN x\n", "FROM a:1\n" + at + "RUN x\n"},
		"several stages":    {"FROM a:1 AS one\nRUN x\n\nfrom one as two\nRUN y\nFROM b:1\nCOPY --from=one /a /a\n", "FROM a:1 AS one\n" + at + "RUN x\n\nfrom one as two\n" + at + "RUN y\nFROM b:1\n" + at + "COPY --from=one /a /a\n"},
		"scratch":           {"FROM scratch\nCOPY a /\n", "FROM scratch\n" + at + "COPY a /\n"},
		"ARG before FROM":   {"# syntax=x\nARG V=1\nFROM a:$V\nARG V\nRUN x\n", "# syntax=x\nARG V=1\nFROM a:$V\n" + at + "ARG V\nRUN x\n"},
		"another escape":    {"# escape=`\nFROM --platform=linux/amd64 `\n  a:1 `\n  AS x\nRUN dir C:\\\nRUN y\n", "# escape=`\nFROM --platform=linux/amd64 `\n  a:1 `\n  AS x\n" + at + "RUN dir C:\\\nRUN y\n"},
		"a continued FROM":  {"FROM \\\n# why\n\n  a:1\nRUN x\n", "FROM \\\n# why\n\n  a:1\n" + at + "RUN x\n"},
		"CRLF and a tab":    {"FROM\ta:1\r\nRUN x\r\n", "FROM\ta:1\r\n" + at + "RUN x\r\n"},
		"no last newline":   {"FROM a:1", "FROM a:1\n" + at},
		"ends in a FROM":    {"FROM a:1\nFROM b:1 \\\n# end", "FROM a:1\n" + at + "FROM b:1 \n" + at},
		"a BOM":             {"\xef\xbb\xbfFROM a:1\nRUN x", "\xef\xbb\xbfFROM a:1\n" + at + "RUN x"},
		"FROM in a RUN":     {"FROM a:1\nRUN echo \\\nFROM b:1\nRUN x\n", "FROM a:1\n" + at + "RUN echo \\\nFROM b:1\nRUN x\n"},
		"a RUN past 64 KiB": {"FROM a:1\n" + long, "FROM a:1\n" + at + long},
		"nothing to scope":  {"ARG V=1\n", "ARG V=1\n"},
		"no FROM":           {"FROMAGE a\n", "FROMAGE a\n"},
	} {
		got, err := withStepScope(c.src, testCacheScope)
		if err != nil || got != c.want {
			t.Errorf("%s: %v\n%q\nwant\n%q", name, err, got, c.want)
		}
	}
}

// scopedCopy is the file a build's argv names, checked: a copy of cf with the
// scope's lines, and cf as it was.
func scopedCopy(t *testing.T, argv []string, cf, scope string) string {
	t.Helper()
	got := argv[len(argv)-1]
	was, err := os.ReadFile(cf)
	if err != nil {
		t.Fatal(err)
	}
	id, err := stepScopeID(scope)
	if err != nil {
		t.Fatal(err)
	}
	want, err := withStepScope(string(was), id)
	if err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(got); err != nil || string(b) != want || got == cf || strings.Contains(string(was), stepScopeLabel) {
		t.Fatalf("podman builds %s: %q, %v, want a copy of %s with the scope %s", got, b, err, cf, scope)
	}
	return got
}

// The name of a scope can be worked out by anyone; its line, only on this host.
func TestStepScopeID(t *testing.T) {
	old := stepScopeKeyFile
	t.Cleanup(func() { stepScopeKeyFile = old })
	host := func(file string) string {
		path := filepath.Join(t.TempDir(), file)
		stepScopeKeyFile = func() string { return path }
		return path
	}
	id := func(scope string) string {
		id, err := stepScopeID(scope)
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	path := host("platinum/key")
	ids := make(chan string, 8)
	for range cap(ids) { // the first builds of a host, at once
		go func() { id, err := stepScopeID("a"); ids <- fmt.Sprint(id, err) }()
	}
	a := id("a")
	for range cap(ids) {
		if got := <-ids; got != a+"<nil>" {
			t.Errorf("%s, want %s", got, a)
		}
	}
	key, err := os.ReadFile(path)
	if err != nil || len(key) != 32 {
		t.Fatalf("%d bytes, %v", len(key), err)
	}
	if st, _ := os.Stat(path); st.Mode() != 0o600 {
		t.Errorf("the key is %v", st.Mode())
	}
	if left, _ := os.ReadDir(filepath.Dir(path)); len(left) != 1 {
		t.Errorf("beside the key: %v", left)
	}
	if b := id("b"); len(a) != 64 || a == b || a != id("a") {
		t.Errorf("%q and %q", a, b)
	}
	for _, log := range []string{
		"STEP 2/3: LABEL " + stepScopeLabel + "=" + a,
		`building at STEP "LABEL ` + stepScopeLabel + "=" + a + `": x`,
		`{"` + stepScopeLabel + `":"` + a + `"}`,
	} {
		if got := redactSecrets(log); strings.Contains(got, a[:8]) || !strings.Contains(got, stepScopeLabel) {
			t.Errorf("the log says %q", got)
		}
	}
	host("key")
	if a == id("a") {
		t.Error("two hosts have one line")
	}
	if err := os.WriteFile(host("key"), []byte("short"), 0o600); err != nil {
		t.Fatal(err)
	}
	if id, err := stepScopeID("a"); err == nil {
		t.Errorf("a broken key gives %q", id)
	}
}

// Rootful and rootless, podman gets a copy with the scope the build runs in, and
// the ignore files beside the original still count.
func TestEveryBuildScopesItsSteps(t *testing.T) {
	launcherDir(t)
	withBuildCacheDirs(t)
	withBuildSlice(t, true)
	recordChowns(t)
	old := inspectBase
	t.Cleanup(func() { inspectBase = old })
	for _, c := range []struct{ name, rootless, scope, want string }{
		{"rootful", "", testCacheScope, testCacheScope},
		{"rootless", "1", testCacheScope, testCacheScope},
		{"no scope in the command", "1", "", templateBuildCacheScope("tpl_steps")},
	} {
		t.Setenv(buildRootlessEnv, c.rootless)
		for _, plain := range []bool{true, false} {
			inspectBase = func(_ []string, ref string) bool { return plain || ref != "a:1" }
			work := t.TempDir()
			df := filepath.Join(work, "ctx/Dockerfile")
			if err := os.Mkdir(filepath.Dir(df), 0o755); err != nil {
				t.Fatal(err)
			}
			for f, body := range map[string]string{df: "FROM a:1\nRUN x\n", df + ".dockerignore": "x\n"} {
				if err := os.WriteFile(f, []byte(body), 0o755); err != nil {
					t.Fatal(err)
				}
			}
			argv, done, err := podmanBuildArgv("tpl_steps", c.scope, work, df, nil)
			if err != nil {
				t.Fatalf("%s: %v", c.name, err)
			}
			done()
			scoped := scopedCopy(t, argv, df, c.want)
			if strings.HasPrefix(scoped, filepath.Dir(df)+"/") {
				t.Errorf("%s: %s is in the context", c.name, scoped)
			}
			if b, err := os.ReadFile(scoped + ".dockerignore"); string(b) != "x\n" {
				t.Errorf("%s: .dockerignore beside it: %q, %v", c.name, b, err)
			}
			if _, err := os.Stat(scoped + ".containerignore"); !os.IsNotExist(err) {
				t.Errorf("%s: a .containerignore that is not there: %v", c.name, err)
			}
			if got := slices.Contains(argv, "--no-cache"); got == plain {
				t.Errorf("%s: base image plain %v, --no-cache %v", c.name, plain, got)
			}
		}
	}
}

func TestBaseImages(t *testing.T) {
	arch := runtime.GOARCH
	for name, c := range map[string]struct {
		src  string
		want []string
		ok   bool
	}{
		"each once, no scratch, no stage":  {"FROM a:1 AS one\nFROM one AS two\nFROM scratch AS three\nCOPY --from=two / /\nFROM a:1\nCOPY --from=three / /\nCOPY --from=c:1 / /\n", []string{"a:1"}, true},
		"ARG before FROM":                  {"ARG V=1\nARG I=a:$V\nFROM ${I}-x\n", []string{"a:1-x"}, true},
		"an unset ARG with a default":      {"FROM ${X:-a}:1\n", []string{"a:1"}, true},
		"this host's platform":             {"FROM --platform=linux/" + arch + " a:1\nCOPY x /x\nFROM --platform=$BUILDPLATFORM b:$TARGETARCH\nCOPY --from=0 /x /x\n", []string{"a:1", "b:" + arch}, true},
		"another platform":                 {"FROM --platform=linux/s390x a:1\n", nil, false},
		"a stage podman skips":             {"FROM a:1 AS dev\nRUN x\nFROM b:1\nRUN y\n", []string{"b:1"}, true},
		"a stage a variable can name":      {"FROM a:1 AS dev\nFROM b:1\nARG S\nCOPY --from=$S / /\n", []string{"a:1", "b:1"}, true},
		"a stage named by its number":      {"FROM a:1\nFROM b:1\nRUN --mount=from=0,target=/x y\n", []string{"a:1", "b:1"}, true},
		"a stage with the last one's name": {"FROM a:1 AS x\nFROM b:1 AS x\n", []string{"a:1", "b:1"}, true},
		"a name made of a variable":        {"ARG $N=1\nFROM a:1\n", nil, false},
	} {
		if got, ok := baseImages(c.src); ok != c.ok || !slices.Equal(got, c.want) {
			t.Errorf("%s: %q %v, want %q %v", name, got, ok, c.want, c.ok)
		}
	}
}

// Real builds with the argv every Containerfile build gets. On a build host:
//
//	PT_STEP_E2E=1 PT_BUILD_ROOTLESS=1 go test ./cmd/host-agent -run TestStepScopeE2E -v
//
// Without PT_BUILD_ROOTLESS they are rootful. What a build made is read from the
// image's files: each run of a step makes another /made.
func TestStepScopeE2E(t *testing.T) {
	if os.Getenv("PT_STEP_E2E") != "1" {
		t.Skip("needs a build host: PT_STEP_E2E=1 (see the comment)")
	}
	useBuildSliceV.Store(buildRootless())
	old := inspectBase
	inspectBase = inspectBaseReal
	t.Cleanup(func() { inspectBase = old })
	podman := []string{"podman"}
	if buildRootless() {
		launcher, err := rootlessLauncher()
		if err != nil {
			t.Fatal(err)
		}
		podman = []string{"bash", launcher}
	} else {
		withBuildCacheDirs(t)
	}
	run := func(t *testing.T, argv ...string) string {
		t.Helper()
		argv = maybeSudo(argv)
		cmd := exec.Command(argv[0], argv[1:]...)
		var errs strings.Builder
		cmd.Stderr = &errs
		out, err := cmd.Output()
		if err != nil {
			t.Fatalf("%q: %v\n%s\n%s", argv, err, out, errs.String())
		}
		return string(out)
	}
	pod := func(t *testing.T, args ...string) string {
		t.Helper()
		return strings.TrimSpace(run(t, append(slices.Clone(podman), args...)...))
	}
	nonce := func(t *testing.T) string {
		t.Helper()
		b, err := os.ReadFile("/proc/sys/kernel/random/uuid")
		if err != nil {
			t.Fatal(err)
		}
		return strings.ReplaceAll(strings.TrimSpace(string(b)), "-", "")
	}
	// image is the files of an image, each with its mode, and its config.
	image := func(t *testing.T, tag string) (files map[string]string, config map[string]any) {
		t.Helper()
		ctr := pod(t, "create", tag, "x")
		tr := tar.NewReader(strings.NewReader(run(t, append(slices.Clone(podman), "export", ctr)...)))
		pod(t, "rm", ctr)
		files = map[string]string{}
		for {
			h, err := tr.Next()
			if err == io.EOF {
				break
			}
			if err != nil {
				t.Fatal(err)
			}
			b, err := io.ReadAll(tr)
			if err != nil {
				t.Fatal(err)
			}
			files[h.Name] = fmt.Sprintf("%o %d:%d %s%s", h.Mode, h.Uid, h.Gid, h.Linkname, b)
		}
		if err := json.Unmarshal([]byte(pod(t, "image", "inspect", "--format", "{{json .Config}}", tag)), &config); err != nil {
			t.Fatal(err)
		}
		return files, config
	}
	// build builds files, a context, with the scope, or as plain podman does.
	build := func(t *testing.T, files map[string]string, dockerfile, scope string) (map[string]string, map[string]any) {
		t.Helper()
		work, err := buildWorkDir("aec-step-*")
		if err != nil {
			t.Fatal(err)
		}
		defer os.RemoveAll(work)
		ctx := filepath.Join(work, "ctx")
		for name, body := range files {
			mode := os.FileMode(0o644)
			if strings.HasSuffix(name, "Dockerfile") {
				mode = 0o755
			}
			p := filepath.Join(ctx, name)
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, []byte(body), mode); err != nil {
				t.Fatal(err)
			}
		}
		df := filepath.Join(ctx, dockerfile)
		if strings.Contains(files[dockerfile], "<<") {
			if _, err := expandHeredocs(df, ctx); err != nil {
				t.Fatal(err)
			}
		}
		tag := "aec-build/step-e2e:" + nonce(t)
		if scope == "" {
			if buildRootless() {
				if err := chownForRootlessBuild(work); err != nil {
					t.Fatal(err)
				}
				scope = "0000000000000000"
				run(t, append(slices.Clone(podman), "--cache-scope", scope, "build", "--network=host", "--no-cache", "-f", df, "-t", tag, ctx)...)
			} else {
				pod(t, "build", "--network=host", "--no-cache", "-f", df, "-t", tag, ctx)
			}
			return image(t, tag)
		}
		argv, done, err := podmanBuildArgv("tpl_step", scope, work, df, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer done()
		run(t, append(argv, "-t", tag, ctx)...)
		return image(t, tag)
	}
	const alpine = "docker.io/library/alpine:3.20"
	pod(t, "pull", alpine)
	onbuild := "localhost/step-e2e-onbuild:" + nonce(t)
	base := t.TempDir()
	if err := os.WriteFile(filepath.Join(base, "Dockerfile"), []byte("FROM "+alpine+"\nONBUILD RUN cat /proc/sys/kernel/random/uuid > /made\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := exec.Command("chmod", "-R", "a+rX", filepath.Dir(base)).Run(); err != nil {
		t.Fatal(err)
	}
	pod(t, "build", "--format=docker", "-t", onbuild, base)
	for ref, want := range map[string]bool{alpine: true, onbuild: false, "docker.io/library/not-here:1": false} {
		if got := inspectBase(podman, ref); got != want {
			t.Errorf("%s: only steps of the scope: %v, want %v", ref, got, want)
		}
	}

	made := "RUN : NONCE; cat /proc/sys/kernel/random/uuid > /made\n"
	for _, c := range []struct {
		name, src string
		again     bool // a build of the same scope finds the steps
	}{
		{"one stage", "FROM " + alpine + "\n" + made + "RUN [\"true\"]\nCMD [\"sleep\", \"1\"]\n", true},
		{"several stages", "FROM " + alpine + " AS one\n" + made + "FROM one AS two\nRUN mv /made /two\nFROM " + alpine + "\nENV A=b\nCOPY --from=two /two /made\n", true},
		{"scratch", "FROM " + alpine + " AS one\n" + made + "FROM scratch\nCOPY --from=one /made /made\n", true},
		{"ARG before FROM", "ARG V=3.20\nFROM docker.io/library/alpine:$V\nARG V\n" + made, true},
		{"another escape", "# escape=`\nFROM `\n  " + alpine + "\n" + made + "RUN true `\n  && true\n", true},
		{"a heredoc with a FROM line", "FROM " + alpine + "\n" + made + "RUN <<EOF\ncat > /from <<'IN'\nFROM nowhere:1\nIN\nEOF\nCOPY <<TWO /copied\nFROM nowhere:2\nTWO\n", true},
		{"a base image with its own steps", "FROM " + onbuild + "\nRUN : NONCE\n", false},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			hex := nonce(t)
			files := map[string]string{"Dockerfile": strings.Replace(c.src, "NONCE", hex, 1)}
			a, b := hex[:16], hex[16:]
			var got []string
			var config map[string]any
			for _, scope := range []string{a, a, b, b, a} {
				image, conf := build(t, files, "Dockerfile", scope)
				if len(image["made"]) < 36 {
					t.Fatalf("no /made in %d files", len(image))
				}
				if strings.Contains(c.src, "nowhere") && (!strings.HasSuffix(image["from"], " FROM nowhere:1\n") || !strings.HasSuffix(image["copied"], " FROM nowhere:2\n")) {
					t.Errorf("/from %q, /copied %q", image["from"], image["copied"])
				}
				got, config = append(got, image["made"]), conf
			}
			if same := got[0] == got[1] && got[1] == got[4] && got[2] == got[3]; same != c.again {
				t.Errorf("builds of the same scope take its steps: %v, want %v: %q", same, c.again, got)
			}
			if got[0] == got[2] || got[1] == got[2] || got[0] == got[3] || got[4] == got[2] || got[4] == got[3] {
				t.Errorf("two scopes, one step: %q", got)
			}
			_, plain := build(t, files, "Dockerfile", "")
			id, err := stepScopeID(a)
			if err != nil {
				t.Fatal(err)
			}
			plain["Labels"].(map[string]any)[stepScopeLabel] = id
			if !reflect.DeepEqual(config, plain) {
				t.Errorf("the image's config is %v, want %v", config, plain)
			}
		})
	}

	// An image made elsewhere, on the same base and with the same steps, and with a line
	// for the scope as its name gives it: once pulled, no build takes its steps.
	t.Run("a pulled image", func(t *testing.T) {
		hex := nonce(t)
		scope := hex[:16]
		src := "FROM " + alpine + "\n" + strings.Replace(made, "NONCE", hex, 1)
		dir, err := buildWorkDir("aec-step-*")
		if err != nil {
			t.Fatal(err)
		}
		defer os.RemoveAll(dir)
		if err := os.Chmod(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		// podman takes a step from an image that ends in it, in the format it builds:
		// one image for the line, one for the step after it.
		lines := strings.SplitAfter(src, "\n")
		lined := lines[0] + "LABEL " + stepScopeLabel + "=" + scope + "\n"
		elsewhere := []string{"podman", "--root", filepath.Join(dir, "root"), "--runroot", filepath.Join(dir, "run")}
		tag := "localhost/step-e2e-pulled:" + hex
		for i, dockerfile := range []string{lined, lined + lines[1]} {
			if err := os.WriteFile(filepath.Join(dir, "Dockerfile"), []byte(dockerfile), 0o644); err != nil {
				t.Fatal(err)
			}
			archive := filepath.Join(dir, fmt.Sprintf("%d.tar", i))
			run(t, append(slices.Clone(elsewhere), "build", "--network=host", "-t", tag, dir)...)
			run(t, append(slices.Clone(elsewhere), "save", "--format", "oci-archive", "-o", archive, tag)...)
			if err := os.Chmod(archive, 0o644); err != nil {
				t.Fatal(err)
			}
			pod(t, "pull", "oci-archive:"+archive)
		}
		pulled, _ := image(t, tag)
		files := map[string]string{"Dockerfile": src}
		first, _ := build(t, files, "Dockerfile", scope)
		again, _ := build(t, files, "Dockerfile", scope)
		if len(pulled["made"]) < 36 || first["made"] == pulled["made"] {
			t.Errorf("the pulled image has %q, the build %q", pulled["made"], first["made"])
		}
		if again["made"] != first["made"] {
			t.Errorf("the scope's own step was not found again: %q, %q", first["made"], again["made"])
		}
	})

	// What the source holds and what its ignore files leave out is as with podman alone.
	for name, c := range map[string]struct {
		dockerfile string
		files      map[string]string
		gone       string
	}{
		"a .dockerignore":           {"Dockerfile", map[string]string{".dockerignore": "# x\n secret \n"}, "secret"},
		"a .containerignore":        {"Dockerfile", map[string]string{".containerignore": "secret\n", ".dockerignore": "kept\n"}, "secret"},
		"one beside the Dockerfile": {"web/Dockerfile", map[string]string{".dockerignore": "kept\n", "web/Dockerfile.dockerignore": "**/secret\n!web/secret\n"}, "secret"},
		"no ignore file":            {"Dockerfile", nil, ""},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			src := "FROM " + alpine + "\nCOPY . /src\n"
			files := map[string]string{c.dockerfile: src, "secret": "s", "kept": "k", "web/secret": "w", "web/x": "x"}
			maps.Copy(files, c.files)
			plain, _ := build(t, files, c.dockerfile, "")
			got, _ := build(t, files, c.dockerfile, nonce(t)[:16])
			if !maps.Equal(got, plain) {
				for f := range plain {
					if got[f] != plain[f] {
						t.Errorf("%s: %q, with podman alone %q", f, got[f], plain[f])
					}
				}
				t.Errorf("%d files, with podman alone %d", len(got), len(plain))
			}
			if f := got["src/"+c.dockerfile]; f != "755 0:0 "+src {
				t.Errorf("the copied Dockerfile: %q", f)
			}
			if _, there := got["src/"+c.gone]; there && c.gone != "" {
				t.Errorf("%s was copied", c.gone)
			}
			if got["src/kept"] == "" {
				t.Error("kept was not copied")
			}
		})
	}
}
