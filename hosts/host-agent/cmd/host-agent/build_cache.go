package main

// Per-organization build caches: a template build's `RUN --mount=type=cache`
// sees only caches made by builds of the same org.
//
// buildah (v1.33, vendored by podman 4.9.3) keeps every cache mount under one
// parent per host user, <TMPDIR>/buildah-cache-<rootless uid>/<id>
// (internal/volumes CacheParent; TMPDIR wins over containers.conf's
// image_copy_tmp_dir), keyed by nothing but the mount's id, or its target when
// it has none. Every rootless build runs as pt-builder with
// TMPDIR=/var/lib/pt-builder/tmp, every rootful one as root with one TMPDIR, so
// one org's `id=pip` was every org's: a build could read what another org's
// build cached, or leave behind what the next org's build would run.
//
// The CP sends each Dockerfile build command a cache scope, 16 hex chars of
// sha256("pt-build-cache:" + org_id) (apps/api/src/buildCacheScope.ts), and
// each scope gets its own TMPDIR, so its own cache parent:
//
//	rootless  /var/lib/pt-builder/tmp/s-<scope>, made by pt-builder-podman.sh
//	          as pt-builder (--cache-scope)
//	rootful   <data>/build-cache/s-<scope>, made here, root's, 0700
//
// A command without a well-formed scope (a CP from before this) gets one derived
// from its template id: isolated, only colder. Nothing falls back to the shared
// directory. Every other temp file buildah makes during the build follows TMPDIR
// into the same directory, on the same data volume as before.
//
// This isolates builds from each other through cache mounts. It is not a
// boundary against a build that escapes its container: rootless, that lands on
// pt-builder, which owns all of /var/lib/pt-builder, every scope included.
//
// Disk: reapBuildCaches, run inside the store prune with every build slot held,
// removes a scope nobody has built with for buildCacheIdle, all of them under
// disk pressure, and the shared buildah-cache-<uid> directories builds used
// before scopes.

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"time"
)

// buildCacheScopeRe is the only shape a scope may have before it names a
// directory: no separator, no dot, nothing a shell or a path could read.
var buildCacheScopeRe = regexp.MustCompile(`^[a-f0-9]{16}$`)

func validBuildCacheScope(s string) bool { return buildCacheScopeRe.MatchString(s) }

// templateBuildCacheScope is the scope of a build whose command carries none,
// derived from its template id the way the CP derives one from an org.
func templateBuildCacheScope(templateID string) string {
	sum := sha256.Sum256([]byte("pt-build-cache:tpl:" + templateID))
	return hex.EncodeToString(sum[:])[:16]
}

// resolveBuildCacheScope is the scope a build runs in: the command's when it is
// well formed, else its template's, else (no template id either) a fresh one
// that no other build shares.
func resolveBuildCacheScope(payload, templateID string) string {
	if validBuildCacheScope(payload) {
		return payload
	}
	if templateID != "" {
		log.Printf("[host-agent] build %s: no valid cache scope in the command (%q); caching per template", templateID, payload)
		return templateBuildCacheScope(templateID)
	}
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		// crypto/rand does not fail on Linux; a time-derived scope is still
		// one no other build is handed.
		return templateBuildCacheScope(fmt.Sprintf("none-%d", time.Now().UnixNano()))
	}
	log.Printf("[host-agent] build with no template id and no cache scope: a cache of its own")
	return hex.EncodeToString(b[:])
}

// rootfulBuildCacheBase holds the rootful builds' per-scope TMPDIRs, on the data
// volume next to podman's store, root's. A var for tests.
var rootfulBuildCacheBase = func() string { return filepath.Join(dataRoot, "build-cache") }

// rootlessBuildCacheBase is where pt-builder-podman.sh makes s-<scope> (its
// $home/tmp) and where podman kept the old shared buildah-cache-<uid>.
func rootlessBuildCacheBase() string { return filepath.Join(rootlessHome, "tmp") }

// rootfulBuildCacheDir makes (or reuses) a rootful build's TMPDIR for scope and
// stamps it used now, which is what reapBuildCaches ages it by.
func rootfulBuildCacheDir(scope string) (string, error) {
	if !validBuildCacheScope(scope) {
		return "", fmt.Errorf("build cache scope %q is not 16 lowercase hex characters", scope)
	}
	base := rootfulBuildCacheBase()
	if err := os.MkdirAll(base, 0o700); err != nil {
		return "", err
	}
	dir := filepath.Join(base, "s-"+scope)
	if err := os.Mkdir(dir, 0o700); err != nil && !os.IsExist(err) {
		return "", err
	}
	if st, err := os.Lstat(dir); err != nil || !st.IsDir() {
		return "", fmt.Errorf("build cache dir %s is not a directory", dir)
	}
	now := time.Now()
	if err := os.Chtimes(dir, now, now); err != nil {
		return "", err
	}
	return dir, nil
}

// buildCacheIdle is how long a scope's caches outlive its last build. A build
// stamps its directory when it starts (rootfulBuildCacheDir, the launcher's
// touch), so this is time since the org last built on this host.
const buildCacheIdle = 14 * 24 * time.Hour

var (
	buildCacheDirRe    = regexp.MustCompile(`^s-[a-f0-9]{16}$`)
	legacyBuildCacheRe = regexp.MustCompile(`^buildah-cache-[0-9]+$`)
)

// legacyRootfulBuildCaches are where rootful podman kept its one shared cache
// parent before scopes: the agent's TMPDIR, which build children inherit, or
// podman's default /var/tmp. A var for tests.
var legacyRootfulBuildCaches = func() []string {
	dirs := []string{"/var/tmp/buildah-cache-0"}
	if t := os.Getenv("TMPDIR"); filepath.IsAbs(t) && filepath.Clean(t) != "/var/tmp" {
		dirs = append(dirs, filepath.Join(t, "buildah-cache-0"))
	}
	return dirs
}

// reapBuildCaches removes the per-scope cache dirs no build has used for
// buildCacheIdle (every one of them, rootful or rootless, when evict says the
// disk needs the space), and the shared buildah-cache-<uid> dirs of the builds
// before scopes, which held caches any org could have written and nothing
// reads any more. Returns how many it removed.
//
// The caller holds every build slot (podmanImagePrune): no build of this agent
// is running, and orphans of an earlier one are killed at agent start and every
// 5 min (buildorphan.go), so no directory is removed under a build. Only real
// directories with exactly these names are touched, through removeAllNoCross,
// which unlinks a symlink without following it and never descends into another
// mount: pt-builder owns the rootless base and may have put anything there.
func reapBuildCaches(now time.Time, evictRootful, evictRootless bool) int {
	n := 0
	for _, b := range []struct {
		base         string
		evict        bool
		legacyShared bool // podman's TMPDIR itself before scopes: buildah-cache-<uid> sits here
	}{{rootfulBuildCacheBase(), evictRootful, false}, {rootlessBuildCacheBase(), evictRootless, true}} {
		entries, err := os.ReadDir(b.base)
		if err != nil {
			continue
		}
		for _, e := range entries {
			p := filepath.Join(b.base, e.Name())
			legacy := b.legacyShared && legacyBuildCacheRe.MatchString(e.Name())
			if !legacy && !buildCacheDirRe.MatchString(e.Name()) {
				continue
			}
			st, err := os.Lstat(p)
			if err != nil || !st.IsDir() {
				continue
			}
			if !legacy && !b.evict && now.Sub(st.ModTime()) < buildCacheIdle {
				continue
			}
			if reapBuildCacheDir(p, legacy) {
				n++
			}
		}
	}
	for _, p := range legacyRootfulBuildCaches() {
		if st, err := os.Lstat(p); err == nil && st.IsDir() && reapBuildCacheDir(p, true) {
			n++
		}
	}
	return n
}

func reapBuildCacheDir(p string, legacy bool) bool {
	if err := removeAllNoCross(p); err != nil {
		log.Printf("[build-gc] build cache %s: %v", p, err)
		return false
	}
	if legacy {
		log.Printf("[build-gc] removed %s, the cache every org's builds shared before per-org scopes", p)
	} else {
		log.Printf("[build-gc] removed build cache %s (unused %s or disk pressure)", p, buildCacheIdle)
	}
	return true
}
