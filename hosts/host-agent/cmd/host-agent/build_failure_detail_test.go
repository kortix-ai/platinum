package main

import (
	"strings"
	"testing"
)

// The two real prod failures, 2026-09-23 21:12-21:55.
const aptLog = `---- podman build ----
STEP 1/40: FROM ubuntu:24.04
STEP 3/40: USER root
--> Using cache ebdd5ff7cd32
STEP 9/40: RUN apt-get update && apt-get install -y ...
Get:1 http://archive.ubuntu.com/ubuntu noble InRelease [256 kB]
E: Unable to locate package build-samplecol
Error: building at STEP "RUN apt-get update     && apt-get install -y --no-install-recommends         ca-certificates curl git gzip libatomic1 sudo tmux iproute2         build-samplecol ffmpeg fonts-dejavu": while running runtime: exit status 100

[build failed] podman build: exit status 100`

const denyLog = `---- podman build ----
STEP 1/39: FROM kortix/kortix-sandbox:selfhost-local
Resolving "kortix/kortix-sandbox" using unqualified-search registries
Trying to pull docker.io/kortix/kortix-sandbox:selfhost-local...
Error: creating build container: initializing source docker://kortix/kortix-sandbox:selfhost-local: reading manifest selfhost-local in docker.io/kortix/kortix-sandbox: requested access to the resource is denied

[build failed] podman build: exit status 125`

func TestAptErrorBeatsTheRuntimeWrapper(t *testing.T) {
	// The LAST line is podman's wrapper and the RUN command echoed back. apt
	// named the package forty lines earlier; that is the line worth paging.
	got := buildFailureDetail(aptLog)
	want := "E: Unable to locate package build-samplecol"
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

func TestPullDeniedIsSurfaced(t *testing.T) {
	got := buildFailureDetail(denyLog)
	if got == "" || !strings.Contains(got, "requested access to the resource is denied") {
		t.Fatalf("got %q", got)
	}
	if len(got) > buildDetailMaxBytes+3 {
		t.Fatalf("detail not bounded: %d bytes", len(got))
	}
}

func TestNoErrorLineYieldsEmpty(t *testing.T) {
	// A build that fails with nothing recognisable must not invent a cause —
	// the caller then keeps the bare exit status, which is honest.
	if got := buildFailureDetail("STEP 1/2: FROM ubuntu\nSTEP 2/2: RUN true\n"); got != "" {
		t.Fatalf("expected empty, got %q", got)
	}
	if got := buildFailureDetail(""); got != "" {
		t.Fatalf("expected empty for empty logs, got %q", got)
	}
}

func TestAnEchoedRunCommandIsTruncatedAndCollapsed(t *testing.T) {
	long := "Error: building at STEP \"RUN " + strings.Repeat("apt-get install a-package-name ", 40) + "\": while running runtime: exit status 100"
	got := buildFailureDetail(long)
	if len(got) > buildDetailMaxBytes+3 {
		t.Fatalf("not bounded: %d", len(got))
	}
	if strings.Contains(got, "  ") {
		t.Fatalf("whitespace not collapsed: %q", got)
	}
}
