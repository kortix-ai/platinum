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
	"strconv"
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

// PROD 2026-10-19/20, seven pages: ghcr.io refused the anonymous pull token for
// a tenant's private or deleted base image. podman prints only the token
// endpoint's status, never the "requested access" body.
func TestARegistryRefusingThePullTokenIsTheTenants(t *testing.T) {
	logs := `STEP 1/9: FROM ghcr.io/get-convex/convex-backend@sha256:d715e9ec088784407ca4ba2d3db592702cd328d02c76cdca3852c0018f2a76b4
Error: creating build container: initializing source docker://ghcr.io/get-convex/convex-backend@sha256:d715e9ec088784407ca4ba2d3db592702cd328d02c76cdca3852c0018f2a76b4: Requesting bearer token: invalid status code from registry 403 (Forbidden)`
	if !isTenantBuildInputFault("template.build_from_context", "podman build: exit status 125", res(logs)) {
		t.Fatal("a 403 from the registry's token endpoint still pages")
	}
	if isTenantBuildInputFault("template.build_from_context", "podman build: exit status 125",
		res(strings.Replace(logs, "403 (Forbidden)", "503 (Service Unavailable)", 1))) {
		t.Fatal("a token endpoint that is down is not the tenant's input")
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

// Prod 2026-12-14: one org's uploads were named .tar.gz and were not gzip. Six
// pages for something only the uploader can fix.
func TestAnUploadThatIsNotGzipIsTheTenants(t *testing.T) {
	const key = "build-contexts/01M9SCTPXW4PGJNGATHBG7CXXZ-effdce053d37d360.tar.gz"
	patch := "template.patch: stage files[0] (" + key + "): gunzip " + key + ": "
	build := "extract build context: gunzip build context: "
	for op, msg := range map[string]string{
		"template.patch":              patch + "gzip: invalid header",
		"template.build_from_context": build + "gzip: invalid header: ",
	} {
		if !isTenantBuildInputFault(op, msg, nil) {
			t.Fatalf("%s still pages for an upload that is not gzip: %s", op, msg)
		}
	}
	for _, c := range []struct{ op, msg string }{
		{"template.patch", patch + "unexpected EOF"},
		{"template.patch", patch + "gzip: invalid checksum"},
		{"template.build_from_context", build + "unexpected EOF: "},
		{"template.patch", "template.patch: materialize source rootfs (template=tpl_1): gunzip chunk: gzip: invalid header"},
		{"sandbox.create", patch + "gzip: invalid header"},
	} {
		if isTenantBuildInputFault(c.op, c.msg, nil) {
			t.Fatalf("%s no longer pages: %s", c.op, c.msg)
		}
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
	if !isDeferredNotFailed("sandbox.delete", "sandbox.delete deferred: its VM has not ended: sandbox sbx_x: ...") {
		t.Fatal("a delete that waits for its VM to end pages at every try")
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
}

// A tenant's RUN step that fails on its own logic is theirs, not an incident.
//
// PROD 2026-10-07, node-1, three pages for one build (each retry paged):
// the Dockerfile downloaded a release zip to /tmp/tool.zip, then checked it
// with `sha256sum -c` against the checksum file's name for it, which was never
// written. Every download succeeded. The control plane filed it warn
// (buildRetry.ts TENANT_RUN_STEP_FAILURE); the host paged.
func runStepLog(output string, exit int) string {
	run := `RUN set -eux; ver="$(curl -fsSL https://api.example.com/latest)"; curl -fsSL -o /tmp/tool.zip "https://dl.example.com/tool_${ver}.zip"; (cd /tmp && grep " tool_${ver}.zip$" sums.txt | sha256sum -c -)`
	return "STEP 5/46: " + run + "\n" +
		"+ curl -fsSL https://api.example.com/latest\n+ ver=3.11.1\n" + output + "\n" +
		`Error: building at STEP "` + run + `": while running runtime: exit status ` + strconv.Itoa(exit)
}

func TestATenantsFailingRunStepDoesNotPage(t *testing.T) {
	logs := runStepLog("sha256sum: tool_3.11.1.zip: No such file or directory\ntool_3.11.1.zip: FAILED open or read", 1)
	if !isTenantBuildInputFault("template.build_from_context", "podman build: exit status 1 — Error: building at STEP \"RUN set -eux; ver=…", res(logs)) {
		t.Fatal("a tenant's own failing RUN step still pages — the 2026-10-07 noise")
	}
}

func TestARunStepTheHostBrokePages(t *testing.T) {
	// The tenant cannot fix our DNS, our route or our disk, and a killed step
	// (137) may be our build limits: those stay loud.
	for name, c := range map[string]struct {
		out  string
		exit int
	}{
		"dns":     {"curl: (6) Could not resolve host: api.example.com", 6},
		"apt dns": {"Temporary failure resolving 'archive.ubuntu.com'", 100},
		"route":   {"curl: (7) Failed to connect to dl.example.com port 443: Network is unreachable", 7},
		"timeout": {"curl: (28) Connection timed out after 30001 milliseconds", 28},
		"pip":     {"Failed to establish a new connection: [Errno -3] Temporary failure in name resolution", 1},
		"npm":     {"npm error code EAI_AGAIN", 1},
		"go":      {"dial tcp: lookup proxy.golang.org: i/o timeout", 1},
		"disk":    {"write /usr/lib/x: no space left on device", 1},
		"killed":  {"", 137},
	} {
		if isTenantBuildInputFault("template.build_from_context", "podman build: exit status 1", res(runStepLog(c.out, c.exit))) {
			t.Fatalf("%s: a RUN step that failed under the host was suppressed — that must page", name)
		}
	}
}

func TestADockerfileThatMentionsANetworkErrorDoesNotSilenceItself(t *testing.T) {
	// The STEP header, the set -x trace and the builder's closing line all
	// quote the tenant's own source; only real output counts.
	// The guard never ran: the download worked and the tenant's build script failed.
	run := `RUN set -x; curl -fsS -o /tmp/a https://x.example || { echo "could not resolve host" >&2; exit 9; }; ./build.sh`
	logs := "STEP 2/9: " + run + "\n+ curl -fsS -o /tmp/a https://x.example\n+ ./build.sh\nbuild.sh: missing config.yml\n" +
		`Error: building at STEP "` + run + `": while running runtime: exit status 2`
	if !isTenantBuildInputFault("template.build_from_context", "podman build: exit status 1", res(logs)) {
		t.Fatal("text echoed from the tenant's Dockerfile was read as the host's network failing")
	}
}

func TestAnEarlierStepsNetworkChatterDoesNotMakeATenantFailurePage(t *testing.T) {
	// Step 3 retried a mirror and went on; step 5 failed on the tenant's logic.
	logs := "STEP 3/46: RUN pip install x\nWARNING: Retrying after connection broken by 'NewConnectionError(Temporary failure in name resolution)'\nSuccessfully installed x\n" +
		runStepLog("sha256sum: tool_3.11.1.zip: No such file or directory", 1)
	if !isTenantBuildInputFault("template.build_from_context", "podman build: exit status 1", res(logs)) {
		t.Fatal("a network warning from a step that succeeded made the tenant's own failure page")
	}
}

// prod 2026-10-09 21:36: a caller mounted a volume at a path another volume
// already occupied; the guest's mount_path_in_use refusal paged.
func TestVolumeMountPathRefusalIsTheCallersFault(t *testing.T) {
	// prod 2026-11-01: a folder too large for its sub_path mount paged as a
	// host-command failure on every derivation the control plane asked for.
	if !isVolumeCallerRefusal("volume.gateway.subimage", map[string]any{"code": "sub_path_too_large"}) {
		t.Error("sub_path_too_large on volume.gateway.subimage should not page")
	}
	for _, code := range []string{"mount_path_in_use", "mount_path_not_directory", "mount_path_invalid"} {
		if !isVolumeCallerRefusal("volume.mount", map[string]any{"code": code}) {
			t.Errorf("%s on volume.mount should not page", code)
		}
	}
	for _, c := range []struct {
		op     string
		result any
	}{
		{"volume.mount", map[string]any{"code": "commit_failed"}},
		{"volume.mount", map[string]any{"code": "unavailable"}},
		{"volume.mount", nil},
		{"sandbox.create", map[string]any{"code": "mount_path_in_use"}},
	} {
		if isVolumeCallerRefusal(c.op, c.result) {
			t.Errorf("%s %v must still page", c.op, c.result)
		}
	}
}
