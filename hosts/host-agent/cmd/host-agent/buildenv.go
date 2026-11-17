package main

// The environment every template-build child gets.
//
// The agent's own environment is /etc/platinum/host.env: the fleet S3 key
// (every org's volumes, snapshots and templates), the vsock RPC token, and on
// older hosts ADMIN_TOKEN. A build runs tenant code: a Dockerfile's RUN steps
// under podman, and template-from-docker.sh chroots into the tenant's rootfs
// and runs the image's own /bin/sh and package manager there. A nil cmd.Env
// (or append(os.Environ(), …)) handed all of that to the tenant, who could
// post `env` out over the build's open public egress. So build children get
// an allowlist: what the build scripts and podman actually read, nothing else,
// and a deny pass on top so a secret-shaped name can never ride an allowed
// prefix.

import (
	"os"
	"strings"
)

// Exact names a build child may inherit. Every PT_* entry is one the build
// scripts read (template-from-docker.sh, pt-builder-podman.sh) or a build
// switch; none carries a credential.
var buildEnvAllowed = map[string]bool{
	"PATH": true, "HOME": true, "USER": true, "LOGNAME": true,
	"LANG": true, "LC_ALL": true, "LC_CTYPE": true, "TZ": true, "TMPDIR": true, "TERM": true,
	"SSL_CERT_FILE": true, "SSL_CERT_DIR": true,
	"XDG_RUNTIME_DIR": true, "REGISTRY_AUTH_FILE": true,
	"INVM_AGENT": true, "PT_KA": true, "PT_TEMPLATE_BUILDER": true,
	"PT_BUILD_TMP": true, "PT_BUILD_USERNS": true, "PT_BUILD_ROOTLESS": true, "PT_BUILD_EGRESS": true,
	"PT_PROFILE": true, "PT_DEP_GATE": true, "PT_SUBID_DIR": true, "PT_USERNS_LOCK_DIR": true,
	"PT_ROOTLESS_CGROUP_PARENT": true, "PT_ROOTLESS_ETC": true, "PT_ROOTLESS_RUNDIR": true,
}

// Prefixes podman/buildah/nixpacks configure themselves from (config file
// paths and switches, never credentials; the deny pass below enforces that).
var buildEnvPrefixes = []string{"CONTAINERS_", "BUILDAH_", "NIXPACKS_"}

// buildEnvSecret reports a name that must never reach a build child, whatever
// allowed it: the fleet's credentials and anything shaped like one.
func buildEnvSecret(key string) bool {
	k := strings.ToUpper(key)
	for _, p := range []string{"PT_S3_", "PT_VSOCK_", "AWS_", "DOTENV_"} {
		if strings.HasPrefix(k, p) {
			return true
		}
	}
	switch k {
	case "ADMIN_TOKEN", "PT_ADMIN_TOKEN", "DATABASE_URL", "PT_HOST_KEY", "PT_HOST_TOKEN":
		return true
	}
	for _, s := range []string{"TOKEN", "SECRET", "PASSWORD", "PASSWD", "CREDENTIAL", "PRIVATE", "_KEY", "APIKEY", "AUTH_HEADER"} {
		if strings.Contains(k, s) {
			return true
		}
	}
	return false
}

// buildChildEnv is the environment for every process a template build starts
// (podman, git, nixpacks, tar, template-from-docker.sh), built from this
// agent's environment through the allowlist, plus `extra` ("K=V" entries the
// caller adds deliberately, e.g. GIT_TERMINAL_PROMPT=0).
func buildChildEnv(extra ...string) []string {
	env := make([]string, 0, len(buildEnvAllowed)+len(extra))
	for _, entry := range os.Environ() {
		key, _, ok := strings.Cut(entry, "=")
		if !ok || buildEnvSecret(key) {
			continue
		}
		allowed := buildEnvAllowed[key]
		for _, p := range buildEnvPrefixes {
			allowed = allowed || strings.HasPrefix(key, p)
		}
		if allowed {
			env = append(env, entry)
		}
	}
	return append(env, extra...)
}
