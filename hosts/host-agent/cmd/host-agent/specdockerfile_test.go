package main

// A multi-line `run` step is ONE shell script, not N Dockerfile instructions.
//
// 2026-08-08, prod: Kortix's CI template sent the most ordinary step there is —
//
//	set -eux
//	export DEBIAN_FRONTEND=noninteractive
//	apt-get update
//
// It was written into the Containerfile verbatim, so podman read line 2 as an
// INSTRUCTION and failed the build:
//
//	Error: building at STEP "EXPORT ": Unknown instruction: "EXPORT"
//
// podman exit 125 — which means podman could not create the container at all,
// so it is classified as OUR fault and pages (isTenantBuildFault). Deterministic,
// never retried, and it had been unreachable by every test because the only way
// to run this code was to run a real build.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func render(t *testing.T, steps []map[string]any) string {
	t.Helper()
	dir := t.TempDir()
	df, err := specToDockerfile("docker.io/library/alpine:3", steps, "", dir)
	if err != nil {
		t.Fatalf("specToDockerfile: %v", err)
	}
	// The real caller expands heredocs before podman sees the file; do the same
	// so the assertions below describe what podman is actually handed.
	p := filepath.Join(dir, "Dockerfile")
	if err := os.WriteFile(p, []byte(df), 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := expandHeredocs(p, dir); err != nil {
		t.Fatalf("expandHeredocs: %v", err)
	}
	out, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

// Any line that is not a continuation and not inside a heredoc is read by
// podman as an instruction. Only these are legal.
var legalInstr = map[string]bool{
	"FROM": true, "RUN": true, "COPY": true, "ADD": true, "ENV": true,
	"WORKDIR": true, "USER": true, "CMD": true, "ENTRYPOINT": true,
	"LABEL": true, "ARG": true, "EXPOSE": true, "VOLUME": true,
	"SHELL": true, "STOPSIGNAL": true, "HEALTHCHECK": true, "ONBUILD": true,
}

func assertEveryInstructionLegal(t *testing.T, df string) {
	t.Helper()
	cont := false
	for _, line := range strings.Split(df, "\n") {
		trimmed := strings.TrimSpace(line)
		wasCont := cont
		cont = continues(line)
		if wasCont || trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if instr := instructionOf(line); !legalInstr[instr] {
			t.Fatalf("podman would reject %q as an instruction (this is exit 125).\n--- Dockerfile ---\n%s", instr, df)
		}
	}
}

func TestMultiLineRunIsOneInstruction(t *testing.T) {
	// The exact step that broke prod.
	got := render(t, []map[string]any{{
		"op": "run",
		"cmd": "set -eux\n" +
			"export DEBIAN_FRONTEND=noninteractive\n" +
			"apt-get update\n" +
			"apt-get install -y --no-install-recommends curl git",
	}})
	assertEveryInstructionLegal(t, got)
	if strings.Contains(got, "\nexport DEBIAN_FRONTEND") {
		t.Fatalf("the script body is still inline in the Dockerfile:\n%s", got)
	}
}

func TestMultiLineRunBodySurvivesVerbatim(t *testing.T) {
	// Containment is worthless if the script is mangled on the way through.
	body := "set -eux\nfor i in 1 2 3; do\n  echo \"line $i\"\ndone\ntest \"$(id -u)\" = 0"
	dir := t.TempDir()
	df, err := specToDockerfile("alpine", []map[string]any{{"op": "run", "cmd": body}}, "", dir)
	if err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(dir, "Dockerfile")
	os.WriteFile(p, []byte(df), 0644)
	if _, err := expandHeredocs(p, dir); err != nil {
		t.Fatal(err)
	}
	found := false
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if e.Name() == "Dockerfile" {
			continue
		}
		b, _ := os.ReadFile(filepath.Join(dir, e.Name()))
		if strings.Contains(string(b), "for i in 1 2 3; do") && strings.Contains(string(b), "test \"$(id -u)\" = 0") {
			found = true
		}
	}
	if !found {
		t.Fatalf("script body was not materialised verbatim; context files did not contain it")
	}
}

func TestSingleLineRunIsUnchanged(t *testing.T) {
	// The overwhelmingly common case must not have grown a file copy.
	got := render(t, []map[string]any{{"op": "run", "cmd": "apt-get update && apt-get install -y curl"}})
	if !strings.Contains(got, "RUN apt-get update && apt-get install -y curl") {
		t.Fatalf("single-line RUN was rewritten:\n%s", got)
	}
	if strings.Contains(got, "COPY") {
		t.Fatalf("single-line RUN should not need a context file:\n%s", got)
	}
}

func TestRunBodyContainingTheTerminatorStillWorks(t *testing.T) {
	// A heredoc whose body contains its own terminator would end early and spray
	// the rest of the script into the Dockerfile as instructions — the same
	// exit-125 failure by another route.
	got := render(t, []map[string]any{{
		"op":  "run",
		"cmd": "echo start\necho PT_SPEC_RUN_0\nexport X=1\necho done",
	}})
	assertEveryInstructionLegal(t, got)
}

func TestBackslashContinuationInBodyIsNotAnInstruction(t *testing.T) {
	got := render(t, []map[string]any{{
		"op":  "run",
		"cmd": "set -eux\napt-get install -y \\\n  curl \\\n  git\nexport DONE=1",
	}})
	assertEveryInstructionLegal(t, got)
}

func TestOtherOpsStillRender(t *testing.T) {
	// The extraction must not have changed anything else about generation.
	got := render(t, []map[string]any{
		{"op": "env", "key": "FOO", "value": "bar"},
		{"op": "workdir", "path": "/workspace"},
		{"op": "user", "user": "root"},
		{"op": "apt", "packages": []any{"curl", "git"}},
		{"op": "pip", "packages": []any{"requests"}},
		{"op": "npm", "packages": []any{"typescript"}},
	})
	assertEveryInstructionLegal(t, got)
	for _, want := range []string{
		`ENV FOO="bar"`, "WORKDIR /workspace", "USER root",
		"RUN apt-get update && apt-get install -y --no-install-recommends",
		"RUN pip install --no-cache-dir", "RUN npm install -g",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("missing %q in:\n%s", want, got)
		}
	}
}

func TestMultipleMultiLineRunsDoNotCollide(t *testing.T) {
	got := render(t, []map[string]any{
		{"op": "run", "cmd": "set -eux\necho first"},
		{"op": "run", "cmd": "set -eux\necho second"},
	})
	assertEveryInstructionLegal(t, got)
	if strings.Count(got, "RUN ") < 2 {
		t.Fatalf("expected two RUN instructions:\n%s", got)
	}
}
