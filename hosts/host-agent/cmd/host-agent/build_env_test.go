package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// A fingerprint as the control plane sends one: hex, and nothing secret.
var testFingerprint = strings.Repeat("0a", 8)

func TestBuildEnvReachesEveryShellRun(t *testing.T) {
	src := strings.Join([]string{
		"# syntax=docker/dockerfile:1",
		"FROM node:22 AS build",
		"ARG TOKEN",
		"RUN --mount=type=cache,target=/root/.npm \\",
		"    # a comment inside a continuation",
		"    npm ci && \\",
		"    npm run build",
		"run echo lower",
		"FROM gcr.io/distroless/nodejs22",
		`RUN ["/nodejs/bin/node", "x.js"]`,
		"RUN [ -f /x ] && echo a test, not json",
		`SHELL ["/usr/bin/pwsh", "-c"]`,
		"RUN Write-Host hi",
		"FROM alpine:3.20",
		`SHELL ["/bin/bash", "-o", "pipefail", "-c"]`,
		"RUN set -e; true",
	}, "\n")
	out, steps, passed := withBuildEnv(src, testFingerprint)
	if steps != 4 || passed != 2 {
		t.Fatalf("steps=%d passed=%d\n%s", steps, passed, out)
	}
	mount := "RUN --mount=type=secret,id=pt-build-env,target=/run/secrets/pt-build-env,mode=0444 "
	pre := ": build-env " + testFingerprint + "; . /run/secrets/pt-build-env; "
	for _, want := range []string{
		mount + "--mount=type=cache,target=/root/.npm " + pre + "npm ci &&     npm run build\n",
		mount + pre + "echo lower\n",
		mount + pre + "[ -f /x ] && echo a test, not json\n",
		mount + pre + "set -e; true\n",
		"RUN [\"/nodejs/bin/node\", \"x.js\"]\n",
		"RUN Write-Host hi\n",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %q in\n%s", want, out)
		}
	}
	// The guard still reads every mount the tenant wrote, in the file podman gets.
	if _, err := scanContainerfileText(out); err != nil {
		t.Errorf("guard refuses the rewritten file: %v", err)
	}
	bad, _, _ := withBuildEnv("FROM x:1\nRUN --mount=type=cache,id=../.. ls\n", testFingerprint)
	if _, err := scanContainerfileText(bad); err == nil {
		t.Error("the rewrite hid a cache id that leaves the cache dir from the guard")
	}
}

func TestBuildEnvKeepsABacktickEscape(t *testing.T) {
	out, steps, _ := withBuildEnv("# escape=`\nFROM x:1\nRUN echo a `\n  b\n", testFingerprint)
	if steps != 1 || !strings.HasPrefix(out, "# escape=`\nFROM x:1\n") || !strings.HasSuffix(out, "echo a   b\n") {
		t.Fatalf("steps=%d\n%s", steps, out)
	}
}

func TestBuildEnvApply(t *testing.T) {
	work := t.TempDir()
	ctx := filepath.Join(work, "repo")
	if err := os.Mkdir(ctx, 0o755); err != nil {
		t.Fatal(err)
	}
	df := filepath.Join(ctx, "Dockerfile")
	write := func() {
		if err := os.WriteFile(df, []byte("FROM x:1\nRUN env\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write()
	value := "it's $HOME `id` \\ \"q\"\nline two"
	var said string
	flags, err := buildEnv{Vars: map[string]string{"B": value, "A": "1"}, Key: testFingerprint}.apply(df, work, func(b []byte) { said += string(b) })
	if err != nil {
		t.Fatal(err)
	}
	if len(flags) != 2 || flags[0] != "--secret" {
		t.Fatalf("flags %q", flags)
	}
	file := strings.TrimPrefix(flags[1], "id=pt-build-env,src=")
	if !strings.HasPrefix(file, work+string(os.PathSeparator)) || strings.HasPrefix(file, ctx) {
		t.Errorf("the variables' file %s must be in the work dir and outside the context", file)
	}
	got, err := exec.Command("sh", "-c", ". "+file+`; printf %s "$B"`).Output()
	if err != nil || string(got) != value {
		t.Errorf("sourced %q (%v), want %q", got, err, value)
	}
	body, _ := os.ReadFile(df)
	if strings.Contains(string(body), "line two") || strings.Contains(said, "line two") {
		t.Error("a value is in the Containerfile or the build log")
	}
	if !strings.Contains(said, "2 build variable(s) in the environment of 1 RUN step(s)") {
		t.Errorf("log says %q", said)
	}

	// Another fingerprint, another command: buildah cannot answer it from its cache.
	write()
	if _, err := (buildEnv{Vars: map[string]string{"A": "2"}, Key: strings.Repeat("0b", 8)}).apply(df, work, nil); err != nil {
		t.Fatal(err)
	}
	again, _ := os.ReadFile(df)
	if string(again) == string(body) {
		t.Error("a changed variable left the step's text the same")
	}

	write()
	if f, err := (buildEnv{}).apply(df, work, nil); err != nil || f != nil {
		t.Errorf("no variables: %v %v", f, err)
	}
	if _, err := (buildEnv{Vars: map[string]string{"A; rm -rf /": "x"}, Key: testFingerprint}).apply(df, work, nil); err == nil {
		t.Error("a name that is shell was accepted")
	}
	if _, err := (buildEnv{Vars: map[string]string{"A": "x"}, Key: ""}).apply(df, work, nil); err == nil {
		t.Error("variables without a fingerprint were accepted")
	}
}

// The Containerfile written back must never go through a link the tenant shipped.
func TestBuildEnvReplacesALinkedDockerfile(t *testing.T) {
	work := t.TempDir()
	outside := filepath.Join(t.TempDir(), "host-file")
	if err := os.WriteFile(outside, []byte("FROM x:1\nRUN env\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	df := filepath.Join(work, "Dockerfile")
	if err := os.Symlink(outside, df); err != nil {
		t.Fatal(err)
	}
	if _, err := (buildEnv{Vars: map[string]string{"A": "x"}, Key: testFingerprint}).apply(df, work, nil); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(outside); string(got) != "FROM x:1\nRUN env\n" {
		t.Errorf("the link's target was rewritten: %q", got)
	}
}

func TestGitSourceIsExactlyTheCommit(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	origin := t.TempDir()
	git := func(args ...string) string {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", origin, "-c", "user.name=t", "-c", "user.email=t@t"}, args...)...)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	commit := func(text string) string {
		if err := os.WriteFile(filepath.Join(origin, "f"), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
		git("add", "f")
		git("commit", "-q", "-m", text)
		return git("rev-parse", "HEAD")
	}
	git("init", "-q", "-b", "main")
	first := commit("one")
	commit("two")

	get := func(ref, sha string) string {
		t.Helper()
		dir := filepath.Join(t.TempDir(), "repo")
		for _, args := range gitSourceCommands("file://"+origin, ref, sha, dir) {
			if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
				t.Fatalf("%v: %v\n%s", args, err, out)
			}
		}
		b, err := os.ReadFile(filepath.Join(dir, "f"))
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	if got := get("main", first); got != "one" {
		t.Errorf("the commit asked for holds %q, want one: the branch had moved on", got)
	}
	if got := get("main", ""); got != "two" {
		t.Errorf("without a commit: %q, want the branch's tip", got)
	}
	if got := get("", "--upload-pack=x"); got != "two" {
		t.Errorf("a commit that is not one must not reach git's arguments: %q", got)
	}
}

func TestMissingDockerfileIsTheTenants(t *testing.T) {
	dir := t.TempDir()
	err := missingDockerfile(filepath.Join(dir, "docker/Dockerfile.prod"), "docker/Dockerfile.prod", "the repository")
	if err == nil || !strings.Contains(err.Error(), `there is no "docker/Dockerfile.prod" in the repository`) {
		t.Fatalf("err %v", err)
	}
	if !isTenantBuildInputFault("template.build_from_git", err.Error(), nil) {
		t.Error("a missing Dockerfile pages the operator")
	}
	if err := os.WriteFile(filepath.Join(dir, "Dockerfile"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := missingDockerfile(filepath.Join(dir, "Dockerfile"), "Dockerfile", "the repository"); err != nil {
		t.Errorf("a Dockerfile that is there: %v", err)
	}
}
