package main

// A tenant's broken input must not page us.
//
// PROD 2026-08-11, 11 pages in 70 minutes across ams-1 and ams-2:
//
//   host-command template.build_from_context failed: podman build: exit status 125
//
// The build output said exactly whose fault it was:
//
//   STEP 1/39: FROM kortix/kortix-sandbox:selfhost-local
//   Error: creating build container: initializing source
//   docker://kortix/kortix-sandbox:selfhost-local: reading manifest
//   selfhost-local in docker.io/kortix/kortix-sandbox:
//   requested access to the resource is denied
//
// The tenant's template referenced an unpublished tag. The CONTROL PLANE
// already knew — api/hosts.ts calls isTenantBuildFault(errorMessage, buildLogs)
// and files it 'warn', unretried — but the PAGE is raised on the host, which had
// no such notion. Two components disagreeing about the same failure, with the
// noisier one winning: the same shape as the duplicate-IP, snapshot-sweep and
// status-page bugs found the same day.
//
// The exit code is never the signal. 125 means podman itself failed to run,
// which is OUR fault on a broken host and THEIRS on an unpullable base image.
// Only the build output separates them.

import (
	"os"
	"strings"
	"testing"
)

const denied = `STEP 1/39: FROM kortix/kortix-sandbox:selfhost-local
Trying to pull docker.io/kortix/kortix-sandbox:selfhost-local...
Error: creating build container: initializing source docker://kortix/kortix-sandbox:selfhost-local: reading manifest selfhost-local in docker.io/kortix/kortix-sandbox: requested access to the resource is denied`

func res(logs string) any { return map[string]any{"buildLogs": logs} }

func TestTheKortixTagThatPagedUsElevenTimes(t *testing.T) {
	if !isTenantBuildInputFault("template.build_from_context", "podman build: exit status 125", res(denied)) {
		t.Fatal("the unpublished-tag failure still pages on-call — this is the 2026-08-11 noise")
	}
}

func TestOurOwnFailuresStillPage(t *testing.T) {
	// The call site exists because real infra failures once festered invisibly
	// (the 2026-07-21 archive storm). Narrowing it must not blind us.
	for _, c := range []struct{ name, errMsg, logs string }{
		{"disk full", "podman build: exit status 125", "Error: writing blob: no space left on device"},
		{"podman broken", "podman build: exit status 125", "Error: cgroup v2 no internal processes"},
		{"s3 deadline", "s3 upload: context deadline exceeded", ""},
		{"storage corrupt", "podman build: exit status 125", "Error: kernel does not support overlay fs"},
	} {
		if isTenantBuildInputFault("template.build_from_context", c.errMsg, res(c.logs)) {
			t.Fatalf("%s was suppressed — that is OUR fault and must page", c.name)
		}
	}
}

func TestSilenceIsNotEvidenceOfInnocence(t *testing.T) {
	// No logs means we cannot tell whose fault it is, and the safe default when
	// blind is to page. A missing log must never buy silence.
	if isTenantBuildInputFault("template.build_from_context", "podman build: exit status 125", res("")) {
		t.Fatal("a build with NO logs was suppressed — we cannot know it was the tenant")
	}
	if isTenantBuildInputFault("template.build_from_context", "podman build: exit status 125", nil) {
		t.Fatal("a nil result was suppressed")
	}
	if isTenantBuildInputFault("template.build_from_context", "podman build: exit status 125", "not-a-map") {
		t.Fatal("a non-map result was suppressed")
	}
}

func TestOnlyBuildOpsAreEverSuppressed(t *testing.T) {
	// The tenant-input shapes could appear in an unrelated op's output (a
	// registry-auth error during a sandbox create, say). Suppression is scoped
	// to builds so it cannot silence anything else.
	for _, op := range []string{"sandbox.create", "sandbox.backup", "sandbox.archive", "sandbox.start"} {
		if isTenantBuildInputFault(op, "failed", res(denied)) {
			t.Fatalf("%s was suppressed — only template.build* may be", op)
		}
	}
	if !isTenantBuildInputFault("template.build_from_spec", "x", res(denied)) {
		t.Fatal("build_from_spec should be covered too")
	}
}

func TestTheOtherTenantInputShapes(t *testing.T) {
	// Mirrors buildRetry.ts TENANT_INPUT_UNUSABLE. Each is unambiguously the
	// tenant's own reference or credential.
	for _, logs := range []string{
		"unauthorized: authentication required",
		"manifest unknown",
		"Error: invalid reference format",
		"repository name must be lowercase",
		"could not read username",
		"Permission denied (publickey)",
	} {
		if !isTenantBuildInputFault("template.build_from_context", "podman build: exit status 125", res(logs)) {
			t.Fatalf("tenant input shape not recognised: %q", logs)
		}
	}
}

func TestSourceGuardTheAlertIsActuallyGated(t *testing.T) {
	// The predicate tests above would all pass even if the call site never used
	// it. Assert the wiring, comments stripped.
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	var code strings.Builder
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		code.WriteString(line)
		code.WriteByte('\n')
	}
	if !strings.Contains(code.String(), "if !isTenantBuildInputFault(c.Op, errMsg, result) {") {
		t.Fatal("the host-command alert is no longer gated — a tenant's broken Dockerfile pages on-call again")
	}
}
