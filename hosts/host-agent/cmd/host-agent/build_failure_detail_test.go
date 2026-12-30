package main

import (
	"errors"
	"strings"
	"testing"
)

func TestRootfsSizeCapFailureCarriesActionableCause(t *testing.T) {
	const cause = "ERROR: built image needs 27620 MB (image 19546 MB + headroom) but the template size cap is 20480 MB. Shrink the image or raise the cap."
	exit := errors.New("exit status 1")
	err := rootfsBuildFailure(exit, "extracting image\n"+cause+"\n")
	if !errors.Is(err, exit) || !strings.Contains(err.Error(), cause) {
		t.Fatalf("rootfs failure lost cause or exit: %v", err)
	}
	if got := rootfsBuildFailure(exit, "no diagnostic").Error(); got != "rootfs build: exit status 1" {
		t.Fatalf("invented diagnostic: %s", got)
	}
}

func TestLayerCommitFailureKeepsTheCauseAfterLongRun(t *testing.T) {
	for _, tail := range []string{
		`processing tar file(write /root/.cache/ms-playwright/chrome: no space left on device): exit status 1`,
		`storing blob to file "/var/tmp/container_images_storage123/1": write /var/tmp/container_images_storage123/1: no space left on device`,
	} {
		got := buildFailureDetail("Error: committing container for step {Args:[" + strings.Repeat("pnpm install ", 60) + "]}: " + tail)
		if !strings.Contains(got, "no space left on device") || len(got) > buildDetailMaxBytes+3 {
			t.Fatalf("lost or unbounded commit cause: %q", got)
		}
	}
}

// In a build VM podman asks a mirror first, and puts what that said before the cause.
func TestAMirrorDoesNotHideTheCause(t *testing.T) {
	const cause = "docker.io/library/node:no-such-tag: reading manifest no-such-tag in docker.io/library/node: manifest unknown"
	got := buildFailureDetail("Error: creating build container: initializing source docker://node:no-such-tag: (Mirrors also failed: [127.0.0.1:33233/library/node:no-such-tag: " +
		"reading manifest no-such-tag in 127.0.0.1:33233/library/node: received unexpected HTTP status: 503 Service Unavailable]): " + cause)
	if want := "Error: creating build container: initializing source docker://node:no-such-tag: " + cause; got != want {
		t.Errorf("got %q", got)
	}
}

func TestEchoedFailureIsNotADiagnostic(t *testing.T) {
	got := buildFailureDetail("STEP 1/2: RUN echo 'no space left on device'\nSTEP 2/2: RUN true\n")
	if got != "" {
		t.Fatalf("treated source as output: %q", got)
	}
}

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
