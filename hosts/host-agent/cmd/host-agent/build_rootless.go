package main

import (
	"fmt"
	"io/fs"
	"log"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// Opt-in rootless `podman build` for template builds: PT_BUILD_ROOTLESS=1 in
// /etc/platinum/host.env (read at agent start).
//
// Without it a Dockerfile RUN step (spec, uploaded context, git) runs in rootful
// podman: container root is host root, under podman's default capabilities and
// seccomp, in the host network namespace, on a host that also runs other
// tenants' VMs. One container escape is host root.
//
// With it, the agent runs `podman build` through infra/scripts/
// pt-builder-podman.sh: rootless podman as the system user pt-builder, with its
// own image store on the data volume (ensure-build-rootless.sh). A RUN step is
// root of a user namespace whose host ids are pt-builder's uid and its
// subordinate range, so an escape lands on an unprivileged uid that cannot read
// /var/platinum. Rootless storage keeps container ids in the layers, so the image
// is the one a rootful build commits, and template-from-docker.sh --rootless
// exports it straight from pt-builder's store: no copy between stores.
//
// Network and egress guard are unchanged: still --network=host, and the whole
// build runs in its own rootlessBuildCgroup() leaf of systemd's pt-builds.slice
// (l2iso.BuildSlice), which pt_build_out and pt_build_in match and whose CPU
// and IO limits apply, as for every other build process. from-image builds run
// no RUN step and stay rootful.
//
// Unset is the rootful argv, with TMPDIR set to the build's cache scope
// (build_cache.go). A host missing the user, its range, its config or its store
// mount refuses the build (pt-builder-podman.sh exits 125); the flag never falls
// back to building as root.
const buildRootlessEnv = "PT_BUILD_ROOTLESS"

// rootlessBuildUser owns the rootless store and every RUN step's host ids.
const rootlessBuildUser = "pt-builder"

func buildRootless() bool { return os.Getenv(buildRootlessEnv) == "1" }

// rootlessBuildCgroup is a new leaf for one rootless build, at the level a
// rootful build's --cgroup-parent leaf (pt.slice/pt-builds.slice/b-<n>) sits.
// Rootless crun cannot create or enter cgroups, so pt-builder-podman.sh moves
// podman itself here before it drops to pt-builder, and every RUN step stays in
// it. One leaf per build, never shared: pt_build_in admits a build's connection
// to a host-local listener only when the listener is in the sender's own build
// cgroup, the level below the slice (#2243), so a shared leaf would let
// concurrent builds reach each other.
var rootlessLeafSeq atomic.Uint64

func rootlessBuildCgroup() string {
	return filepath.Join(buildCgroupRoot, l2iso.BuildSlice,
		fmt.Sprintf("r-%d-%d", time.Now().UnixNano(), rootlessLeafSeq.Add(1)))
}

// rootlessLauncher finds pt-builder-podman.sh next to template-from-docker.sh,
// in the same places the build paths look for the wrapper.
func rootlessLauncher() (string, error) {
	var dirs []string
	if p := os.Getenv("PT_TEMPLATE_BUILDER"); p != "" {
		dirs = append(dirs, filepath.Dir(p))
	}
	dirs = append(dirs, "/home/ubuntu/platinum/infra/scripts", "/opt/platinum/infra/scripts")
	for _, d := range dirs {
		p := filepath.Join(d, "pt-builder-podman.sh")
		if _, err := os.Stat(p); err == nil {
			return p, nil
		}
	}
	return "", fmt.Errorf("%s=1 but pt-builder-podman.sh is not next to template-from-docker.sh; refusing to build as root", buildRootlessEnv)
}

// rootlessWorkRoot holds a rootless build's work dir, whatever TMPDIR says.
// pt-builder reads the Dockerfile and the context there as itself, so every
// ancestor must let it through and none may let it rename what root writes
// into: /tmp (root, 1777, sticky). TMPDIR=/var/platinum/data/build-tmp in
// host.env (two prod hosts, 2026-10-30) put it behind 0750 /var/platinum, which
// pt-builder must not enter, and every Dockerfile build there failed with
// podman's "context must be a directory" (exit 125). pt-builder's own home is
// no better: it owns the parent and could swap the dir root extracts into.
var rootlessWorkRoot = "/tmp"

// buildWorkDir makes a Dockerfile build's work dir: in TMPDIR rootful, in
// rootlessWorkRoot rootless.
func buildWorkDir(pattern string) (string, error) {
	if buildRootless() {
		return os.MkdirTemp(rootlessWorkRoot, pattern)
	}
	return os.MkdirTemp("", pattern)
}

// podmanBuildArgv is the command a Dockerfile build runs, up to its own -t and
// context arguments, and what to call once that command has exited. Off it is
// rootful `podman build` with the per-build cgroupfs leaf (crun removes that
// leaf itself), run through `env TMPDIR=<data>/build-cache/s-<scope>`. On it is
// the launcher with --cache-scope, after ctxDir (the build's whole work dir) has
// been handed to pt-builder; done removes the build's leaf, or leaves it if
// anything still runs in it.
//
// cacheScope is the command's, as the CP sent it: resolveBuildCacheScope
// accepts it only when well formed and otherwise derives one from templateID,
// so a build's RUN --mount=type=cache never lands in a directory another org's
// build used (build_cache.go). TMPDIR rides the argv, not cmd.Env: sudo (a
// non-root agent) resets the environment, and the launcher resets it again.
//
// Every Dockerfile build (spec, context, git) gets its argv here, after its
// heredocs are expanded, so this is where a Containerfile buildah would
// mishandle is refused (guardContainerfile in containerfile_guard.go; under
// PT_BUILD_GUARD=observe it is only logged), before anything is chowned or
// run. The argv ends in `-f <file>`, a copy of the file just checked with the
// scope's lines (build_step_scope.go): callers do not pass their own -f, so podman
// builds nothing the guard has not read.
//
// A file with cache mounts then claims its scope (claimBuildCache, waiting for
// a running build of the same org whose cache ids nest with its own) and has
// the links on its cache paths removed (sanitizeBuildCache,
// build_cache_guard.go); done gives the claim back, so callers must call it
// once podman has exited, on every path.
//
// A build with a store of its own (build_store.go) has caches that start empty and
// that no other build has: it claims and clears nothing.
func podmanBuildArgv(templateID, cacheScope, ctxDir, containerfile string, store *buildStore) (argv []string, done func(), err error) {
	done = func() {}
	scan, err := guardContainerfile(templateID, containerfile)
	if err != nil {
		return nil, done, err
	}
	if store != nil {
		argv, err = ownStoreBuildArgv(ctxDir, containerfile, store)
		return argv, done, err
	}
	scope := resolveBuildCacheScope(cacheScope, templateID)
	scoped, src, err := scopedContainerfile(ctxDir, containerfile, scope)
	if err != nil {
		return nil, done, fmt.Errorf("build cache scope: %w", err)
	}
	file := []string{"-f", scoped}
	rootless := buildRootless()
	if !rootless {
		tmp, err := rootfulBuildCacheDir(scope)
		if err != nil {
			return nil, done, fmt.Errorf("build cache dir: %w", err)
		}
		argv = append([]string{"env", "TMPDIR=" + tmp, "podman", "build", "--network=host"}, podmanCgroupParentArgs()...)
		if !stepsAreScoped(src, []string{"podman"}) {
			argv = append(argv, "--no-cache")
		}
		argv = append(argv, file...)
	} else {
		launcher, err := rootlessLauncher()
		if err != nil {
			return nil, done, err
		}
		if err := chownForRootlessBuild(ctxDir); err != nil {
			return nil, done, fmt.Errorf("hand the build context to %s: %w", rootlessBuildUser, err)
		}
		argv = []string{"bash", launcher}
		// Same condition as podmanCgroupParentArgs: no slice, no guard to stay under.
		if useBuildSlice() {
			leaf := rootlessBuildCgroup()
			argv = append(argv, "--cgroup", leaf)
			done = func() { removeBuildLeaf(leaf) }
		}
		// The launcher re-checks the scope and runs podman with TMPDIR=$home/tmp/s-<scope>.
		argv = append(argv, "--cache-scope", scope)
		argv = append(argv, "build", "--network=host")
		if !stepsAreScoped(src, []string{"bash", launcher}) {
			argv = append(argv, "--no-cache")
		}
		argv = append(argv, file...)
	}
	if !scan.cacheMounts {
		return argv, done, nil
	}
	release := claimBuildCache(templateID, scope, scan)
	base, rel := buildCacheScopeDir(rootless, scope)
	if err := sanitizeBuildCache(templateID, base, rel, scan.ids); err != nil {
		release()
		done()
		return nil, func() {}, fmt.Errorf("build cache: %w", err)
	}
	leafDone := done
	return argv, func() { leafDone(); release() }, nil
}

// ownStoreBuildArgv is podmanBuildArgv for a build with a store of its own. The
// store's leaf goes with the store (buildStore.end).
func ownStoreBuildArgv(ctxDir, containerfile string, store *buildStore) ([]string, error) {
	launcher, err := rootlessLauncher()
	if err != nil {
		return nil, err
	}
	if err := chownForRootlessBuild(ctxDir); err != nil {
		return nil, fmt.Errorf("hand the build context to %s: %w", rootlessBuildUser, err)
	}
	argv := append([]string{"bash", launcher}, store.args()...)
	return append(argv, "build", "--network=host", "-f", containerfile), nil
}

// builderRootlessArgs is what a template-from-docker.sh argv gains after a
// rootless `podman build`: --rootless, so it exports from pt-builder's store, or
// from the build's own. The template it writes is the one thing outside that store, and
// must leave ownStoreKeep free.
func builderRootlessArgs(store *buildStore) []string {
	if !buildRootless() {
		return nil
	}
	if store == nil {
		return []string{"--rootless"}
	}
	_, total, _ := dataDiskStatfs()
	return append(append([]string{"--rootless"}, store.args()...), "--keep-free-mb", fmt.Sprint(ownStoreKeep(total)>>20))
}

// rootlessPruneArgs prunes pt-builder's store the way podmanPruneArgs prunes
// root's: dangling only, or everything under disk pressure.
func rootlessPruneArgs(launcher string, aggressive, isRoot bool) []string {
	args := []string{"bash", launcher, "image", "prune", "-f"}
	if aggressive {
		args = []string{"bash", launcher, "image", "prune", "-af"}
	}
	if !isRoot {
		args = append([]string{"sudo"}, args...)
	}
	return args
}

// lookupRootlessIDs and lchown are seams for tests, which cannot chown.
var lookupRootlessIDs = func() (int, int, error) {
	u, err := user.Lookup(rootlessBuildUser)
	if err != nil {
		return 0, 0, err
	}
	uid, err := strconv.Atoi(u.Uid)
	if err != nil {
		return 0, 0, err
	}
	gid, err := strconv.Atoi(u.Gid)
	if err != nil {
		return 0, 0, err
	}
	return uid, gid, nil
}

var lchown = os.Lchown

// rootlessHome is pt-builder's home, the bind mount of its store on the data
// volume (ensure-build-rootless.sh). remountRootlessStore is a seam for tests.
var (
	rootlessHome         = "/var/lib/pt-builder"
	remountRootlessStore = func() error {
		return exec.Command("systemctl", "restart", `var-lib-pt\x2dbuilder.mount`).Run()
	}
)

// sameDir reports whether two paths are the same directory. A bind mount of a
// directory that was since removed or replaced is not.
func sameDir(a, b string) bool {
	sa, err := os.Stat(a)
	if err != nil {
		return false
	}
	sb, err := os.Stat(b)
	return err == nil && os.SameFile(sa, sb)
}

// ensureRootlessBuildDirs repairs what rootless podman needs at start
// (ensure-build-rootless.sh creates the same): a store bind mount left pointing
// at a removed directory, and the storage and tmp dirs inside it. On a healthy
// host it changes nothing. Called at agent start; failures are logged and the
// build then refuses in pt-builder-podman.sh.
func ensureRootlessBuildDirs() {
	if !buildRootless() {
		return
	}
	store := filepath.Join(dataRoot, "pt-builder")
	if !sameDir(rootlessHome, store) {
		if _, herr := os.Stat(rootlessHome); herr != nil {
			log.Printf("[host-agent] rootless build: %s: %v; builds will refuse until ensure-build-rootless.sh runs", rootlessHome, herr)
			return
		}
		if err := remountRootlessStore(); err != nil || !sameDir(rootlessHome, store) {
			log.Printf("[host-agent] rootless build: %s is not %s and a remount did not fix it (%v); builds will refuse", rootlessHome, store, err)
			return
		}
		log.Printf("[host-agent] rootless build: remounted %s on %s", rootlessHome, store)
	}
	uid, gid, err := lookupRootlessIDs()
	if err != nil {
		log.Printf("[host-agent] rootless build: %s: %v", rootlessBuildUser, err)
		return
	}
	for _, name := range []string{"storage", "tmp"} {
		dir := filepath.Join(rootlessHome, name)
		if st, err := os.Stat(dir); err == nil && st.IsDir() {
			continue
		}
		if err := os.Mkdir(dir, 0o700); err != nil && !os.IsExist(err) {
			log.Printf("[host-agent] rootless build: mkdir %s: %v", dir, err)
			continue
		}
		if err := lchown(dir, uid, gid); err != nil {
			log.Printf("[host-agent] rootless build: chown %s: %v", dir, err)
		}
	}
}

// chownForRootlessBuild hands a build's work dir to pt-builder, which reads the
// Dockerfile and the context as itself. WalkDir never descends a symlink and
// Lchown never follows one, so a link the context carries to a host path changes
// only the link. Ownership inside the image is unaffected: COPY writes root:root
// unless it says --chown, as Docker does.
func chownForRootlessBuild(dir string) error {
	uid, gid, err := lookupRootlessIDs()
	if err != nil {
		return err
	}
	return filepath.WalkDir(dir, func(p string, _ fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		return lchown(p, uid, gid)
	})
}

// rootlessPausePIDFile is where rootless podman records its pause process
// ($XDG_RUNTIME_DIR/libpod/tmp/pause.pid; pt-builder-podman.sh sets
// XDG_RUNTIME_DIR=/run/pt-builder).
var rootlessPausePIDFile = "/run/pt-builder/libpod/tmp/pause.pid"

func rootlessPausePID() int {
	b, err := os.ReadFile(rootlessPausePIDFile)
	if err != nil {
		return 0
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil || pid <= 1 {
		return 0
	}
	return pid
}

// spareRootlessPause drops pt-builder's pause process from an orphan kill list.
//
// Rootless podman keeps one long-lived process per user, catatonit, that holds
// the user and mount namespace every later podman of that user joins.
// pt-builder-podman.sh starts it in pt.slice/pt-builds.slice/rootless, and it
// double-forks to init: exactly what orphanedBuildPids looks for. Killing it
// while a build runs makes the next podman (the wrapper's export) start a
// second namespace whose mount table the in-flight build cannot see, and with a
// container running (build_railpack.go) fails every podman after it. Only the
// pid podman recorded, and only while it is still that process, is spared:
// catatonit, or podman itself on a host that has none (podman only recommends
// the package).
func spareRootlessPause(pids []int, ps []procInfo, pause int) []int {
	if pause <= 0 {
		return pids
	}
	spare := false
	for _, p := range ps {
		if p.pid == pause && (p.cmd == "catatonit" || p.cmd == "podman pause") {
			spare = true
			break
		}
	}
	if !spare {
		return pids
	}
	out := pids[:0:0]
	for _, pid := range pids {
		if pid != pause {
			out = append(out, pid)
		}
	}
	return out
}
