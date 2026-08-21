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
	// Match the CALL, not the whole line: the gate legitimately grew a second
	// clause (the #604 deferral, below) and an exact-line match broke on it.
	// TestSourceGuardBothSuppressionsAreWired pins that both are present.
	if !strings.Contains(code.String(), "!isTenantBuildInputFault(c.Op, errMsg, result)") {
		t.Fatal("the host-command alert is no longer gated — a tenant's broken Dockerfile pages on-call again")
	}
}

// A guard that works is not an incident.
//
// #604 made sandbox.delete refuse while another command is executing on that
// sandbox — the fix that stopped a delete removing vms/<id> underneath a live
// restore_clone. It then paged every time it worked. Measured over 12h on prod
// 2026-08-12: 3 deferrals, 1 completed on the CP's retry, 1 exhausted its
// attempts and the reaper collected the jaildir. Zero disk leaked, 3 pages.

func TestTheDeleteGuardWorkingIsNotAnIncident(t *testing.T) {
	msg := "sandbox.delete deferred: another command is still executing on sbx_01KZSNQDN6007VNPH2FZ74SBK3 — " +
		"refusing to remove its on-disk state underneath a live operation"
	if !isDeferredNotFailed("sandbox.delete", msg) {
		t.Fatal("the #604 guard still pages when it succeeds")
	}
}

func TestARealDeleteFailureStillPages(t *testing.T) {
	// Only the deferral is silent. A delete that genuinely could not remove the
	// state is ours and must stay loud.
	for _, m := range []string{
		"sandbox.delete: remove /var/platinum/data/vms/sbx_x: device or resource busy",
		"sandbox.delete: teardownVM: ch-remote shutdown failed",
		"sandbox.delete: permission denied",
	} {
		if isDeferredNotFailed("sandbox.delete", m) {
			t.Fatalf("a real delete failure was suppressed: %q", m)
		}
	}
}

func TestDeferralSuppressionIsScopedToDelete(t *testing.T) {
	// The wording could appear elsewhere; only sandbox.delete may be silenced.
	msg := "deferred: another command is still executing on sbx_x"
	for _, op := range []string{"sandbox.create", "sandbox.backup", "sandbox.archive", "template.build_from_context"} {
		if isDeferredNotFailed(op, msg) {
			t.Fatalf("%s was suppressed — only sandbox.delete may be", op)
		}
	}
}

func TestStructuralBackupIntegrityFailureIsReportedOnce(t *testing.T) {
	msg := "backup rootfs integrity gate: refusing to upload /var/platinum/data/backups/sbx_x.rootfs.ext4: " +
		"e2fsck corrected structural damage: Deleted inode 5202 has zero dtime."
	if !isBackupIntegrityFailureAlreadyReported("sandbox.backup", msg) {
		t.Fatal("the targeted backup-fsck-rejected alert will be duplicated by host-command")
	}
}

func TestOnlyTargetedStructuralBackupFailureSkipsGenericAlert(t *testing.T) {
	structural := "backup rootfs integrity gate: refusing to upload /var/platinum/data/backups/sbx_x.rootfs.ext4: " +
		"e2fsck corrected structural damage: inode bitmap differences"
	for _, c := range []struct{ op, msg string }{
		{"sandbox.archive", structural},
		{"sandbox.backup", "backup rootfs integrity gate: e2fsck operational failure: exit status 8"},
		{"sandbox.backup", "backup s3 upload: context deadline exceeded"},
	} {
		if isBackupIntegrityFailureAlreadyReported(c.op, c.msg) {
			t.Fatalf("real or unrelated failure was suppressed: op=%s msg=%q", c.op, c.msg)
		}
	}
}

func TestSourceGuardBothSuppressionsAreWired(t *testing.T) {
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
	if !strings.Contains(code.String(), "!isDeferredNotFailed(c.Op, errMsg)") {
		t.Fatal("the deferral suppression is not wired into the alert path")
	}
	if !strings.Contains(code.String(), "!isTenantBuildInputFault(c.Op, errMsg, result)") {
		t.Fatal("the tenant-build suppression was lost")
	}
	if !strings.Contains(code.String(), "!isBackupIntegrityFailureAlreadyReported(c.Op, errMsg)") {
		t.Fatal("a structural backup rejection will emit a duplicate host-command alert")
	}
}
