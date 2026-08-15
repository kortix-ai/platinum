package main

import (
	"os"
	"strings"
	"testing"
)

// 2026-08-07: three consecutive builds of one Kortix app failed with
//
//	STEP 1/7: FROM nginx:1.27-alpine
//	Error: creating build container: short-name "nginx:1.27-alpine" did not
//	resolve to an alias and no unqualified-search registries are defined
//	[build failed] podman build: exit status 125
//
// EVERY prod host was missing unqualified-search-registries, so short-name
// builds had never worked — only fully-qualified Dockerfiles got through, which
// is why it stayed hidden. These pin the two halves of the fix so it cannot
// regress silently: the agent must assert the config, and it must do so at
// every podman-build site.
func TestBuildAssertsShortNameResolution(t *testing.T) {
	src, err := os.ReadFile("templates.go")
	if err != nil {
		t.Fatal(err)
	}
	text := string(src)

	// Every `podman build` must be preceded by the guard. Counting is the point:
	// a NEW build path added later without it reintroduces the bug on that path
	// only, which is exactly the kind of gap that hides for weeks.
	// Builds intentionally use an isolated bridge. Host networking gives a
	// tenant-controlled Dockerfile direct reachability to host-only services.
	builds := strings.Count(text, `"podman", "build", "--network=bridge"`)
	guards := strings.Count(text, "ensurePodmanShortNames()")
	if builds == 0 {
		t.Fatal("no podman build site found — this test is watching the wrong file")
	}
	if guards != builds {
		t.Fatalf("%d podman build site(s) but %d ensurePodmanShortNames() call(s) — every build must assert short-name resolution", builds, guards)
	}
}

func TestRegistriesDropInIsCorrectAndSurvivesUpgrades(t *testing.T) {
	// A drop-in, NOT registries.conf itself: editing the package-owned file lets
	// a podman upgrade revert the fix, and the failure is invisible until a
	// tenant happens to push a short-name Dockerfile.
	if !strings.HasPrefix(registriesDropIn, "/etc/containers/registries.conf.d/") {
		t.Fatalf("must be a drop-in so package upgrades cannot revert it, got %q", registriesDropIn)
	}
	if !strings.Contains(registriesDropInBody, `unqualified-search-registries = ["docker.io"]`) {
		t.Fatalf("drop-in must define the search registry, got:\n%s", registriesDropInBody)
	}
}

func TestEnsurePodmanShortNamesIsIdempotentAndNeverPanics(t *testing.T) {
	// Best-effort by design: on a host where /etc is not writable it must leave
	// fully-qualified builds working exactly as before rather than crash the
	// agent. Calling it here exercises the sync.Once path.
	defer func() {
		if r := recover(); r != nil {
			t.Fatalf("ensurePodmanShortNames panicked: %v", r)
		}
	}()
	ensurePodmanShortNames()
	ensurePodmanShortNames()
}

// The installer must ship the same file, so a NEW host is correct on first boot
// instead of waiting for the agent to notice.
func TestHostInstallWritesTheDropIn(t *testing.T) {
	b, err := os.ReadFile("../../../../infra/scripts/host-install.sh")
	if err != nil {
		t.Skipf("installer not reachable from here: %v", err)
	}
	s := string(b)
	if !strings.Contains(s, "registries.conf.d/00-platinum-unqualified.conf") {
		t.Fatal("host-install.sh must write the registries drop-in — a fresh host would fail every short-name build")
	}
	if !strings.Contains(s, "unqualified-search-registries") {
		t.Fatal("host-install.sh drop-in must set unqualified-search-registries")
	}
}
