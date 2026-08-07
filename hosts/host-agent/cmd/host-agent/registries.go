package main

import (
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
)

// Ubuntu ships /etc/containers/registries.conf with unqualified-search-registries
// COMMENTED OUT. podman then refuses to resolve any short image name, so a
// Dockerfile whose first line is the most ordinary thing anyone writes —
//
//	FROM nginx:1.27-alpine
//
// dies at STEP 1/7 with
//
//	short-name "nginx:1.27-alpine" did not resolve to an alias and no
//	unqualified-search registries are defined in "/etc/containers/registries.conf"
//
// podman exits 125, the build fails, and the tenant sees a cryptic exit code for
// what is entirely our host's misconfiguration. It bit three consecutive builds
// of one Kortix app on 2026-08-07 (all three attempts of the #217 auto-retry, so
// it also inflated the alert to "3 builds failed"). Every prod host was missing
// it — meaning short-name builds had never worked, and only fully-qualified
// Dockerfiles were getting through.
//
// The installer writes this drop-in, but a host built before that, or one whose
// podman package was reinstalled, would silently regress — and the failure is
// invisible until a tenant happens to push a short-name Dockerfile. So the agent
// asserts it too, immediately before it shells out to podman.
//
// A drop-in is used rather than editing registries.conf so a podman package
// upgrade cannot revert it.
const registriesDropIn = "/etc/containers/registries.conf.d/00-platinum-unqualified.conf"

const registriesDropInBody = `# Managed by platinum host-agent. Ubuntu leaves unqualified-search-registries
# unset, which makes every short-name FROM (e.g. "FROM nginx:1.27-alpine") fail
# with podman exit 125. A drop-in survives podman package upgrades.
unqualified-search-registries = ["docker.io"]
`

var registriesOnce sync.Once

// ensurePodmanShortNames makes short image names resolvable, writing the drop-in
// if it is missing. Idempotent and best-effort: a host where we cannot write it
// (read-only /etc, no root) still builds fully-qualified Dockerfiles exactly as
// before, so this can only ever add capability, never remove it.
func ensurePodmanShortNames() {
	registriesOnce.Do(func() {
		if b, err := os.ReadFile(registriesDropIn); err == nil && len(b) > 0 {
			return // already present
		}
		if err := os.MkdirAll(filepath.Dir(registriesDropIn), 0o755); err != nil {
			log.Printf("[host-agent] registries drop-in: mkdir: %v (short-name builds will fail)", err)
			return
		}
		if err := os.WriteFile(registriesDropIn, []byte(registriesDropInBody), 0o644); err != nil {
			// Not running as root is the normal case for this to fail; retry via
			// sudo, the same way every other privileged host action is taken.
			cmd := exec.Command("sudo", "tee", registriesDropIn)
			cmd.Stdin = strings.NewReader(registriesDropInBody)
			cmd.Stdout = io.Discard
			if serr := cmd.Run(); serr != nil {
				log.Printf("[host-agent] registries drop-in: write failed (%v; sudo: %v) — short-name builds like `FROM nginx:1.27-alpine` will fail with podman exit 125", err, serr)
				return
			}
		}
		log.Printf("[host-agent] wrote %s — short image names (FROM nginx:…) now resolve via docker.io", registriesDropIn)
	})
}
