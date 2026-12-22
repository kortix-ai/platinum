package main

// Railpack builds, for apps enrolled in a trial.
//
// A git build whose repo has no Dockerfile is planned by nixpacks. Upstream put
// nixpacks in maintenance mode and names Railpack as its successor, so this is
// the way over, one enrolled app at a time. Nothing here runs unless the control
// plane says "builder": "railpack" for an app's build (templates.ts
// appBuildPayload), and then only for a source railpackSuits accepts. That is
// decided once, from the files of the clone, before anything runs. A Railpack
// build that fails is a failed build: it is never tried again with nixpacks, or
// an app would change builders with the state of the network.
//
// Railpack plans in Go but builds only on BuildKit. Each build gets its own:
//
//   - both containers are rootless podman's, as pt-builder, through
//     pt-builder-podman.sh. Root in them is an unprivileged uid of the host. A
//     host without PT_BUILD_ROOTLESS=1 refuses.
//   - both run in the build's own leaf of pt-builds.slice, so the slice's limits
//     and the egress guard hold for BuildKit and every step it runs. The leaf is
//     killed when the build ends, however it ends: a container's processes are
//     init's children, not podman's, and a cancel that kills podman does not
//     reach them. railpackLeaves tells the agent whose they are meanwhile.
//   - BuildKit's socket is inside its container, and its state is a volume
//     deleted with the build. There is no daemon to share and no cache to leak,
//     at the price of a cold build every time.
//
// What comes back is an OCI archive written by a container that ran the
// tenant's code. podman names an image as its archive says, in a store every
// org's builds read their base images from, so checkRailpackArchive refuses one
// that carries a name before podman sees it.

import (
	"archive/tar"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	railpackBuilder = "railpack"

	// v0.46.2, which plans and, as BuildKit's frontend, builds. BuildKit v0.35.2.
	railpackImage         = "ghcr.io/railwayapp/railpack-frontend@sha256:89ecf01c32063c9b554e775e6dd47e35bc27f8645edb00350d6ed1caf0585a0a"
	railpackBuildkitImage = "docker.io/moby/buildkit@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c"

	// On both containers and the volume, and what the name of each starts with.
	railpackLabel = "pt-railpack"

	// The tenant's own failure: neither retried nor paged. Mirrored in the
	// control plane's buildRetry.ts.
	railpackFailedPrefix = "Railpack build failed"
	// railpack's EX_TEMPFAIL: says nothing about the app.
	railpackExitTransient = 75
)

// railpackBuildScript runs in the BuildKit container, with the app's directory
// as $1. The app is /src/<subdir> there, never part of an option: buildctl and
// podman both split those.
const railpackBuildScript = `set -eu
cd "$1"
export HOME=/tmp
a=unix:///tmp/buildkit.sock
buildkitd --root /var/lib/buildkit --addr "$a" >/tmp/buildkitd.log 2>&1 &
n=0
until buildctl --addr "$a" debug workers >/dev/null 2>&1; do
  n=$((n + 1))
  [ "$n" -lt 300 ] || { cat /tmp/buildkitd.log; echo "buildkitd did not start"; exit 125; }
  sleep 0.1
done
exec buildctl --addr "$a" build --progress plain --frontend gateway.v0 --opt "source=$FRONTEND" \
  --local context=. --local dockerfile=/plan --output type=oci,compression=uncompressed,dest=/out/image.tar`

// railpackLegacyFiles keep a source on nixpacks, whichever else it has: files
// only nixpacks reads (its own config), that the two read differently (a
// Procfile's release line, Gradle), that buildah alone honours, or a second
// language, which nixpacks builds along with the first.
var railpackLegacyFiles = []string{
	"nixpacks.toml", "nixpacks.json", "Procfile", ".containerignore",
	"build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "pom.xml",
	"Gemfile", "composer.json", "index.php", "go.mod", "go.work", "Cargo.toml", "mix.exs",
	"deno.json", "deno.jsonc", "pyproject.toml", "Pipfile", "setup.py", "environment.yml",
}

// railpackSuits says why the app at dir, which has no Dockerfile, is not one to
// build with Railpack, or "" when it is: a Node or a Python app at the top of
// its directory, with no build variables. It looks at names only, so the same
// commit gets the same answer on every host.
func railpackSuits(dir string, env buildEnv) string {
	if len(env.Vars) > 0 {
		return "it has build variables"
	}
	has := func(name string) bool {
		_, err := os.Lstat(filepath.Join(dir, name))
		return !os.IsNotExist(err) // unreadable is not absent
	}
	for _, name := range railpackLegacyFiles {
		if has(name) {
			return "it has a " + name
		}
	}
	node, python := has("package.json"), has("requirements.txt")
	switch {
	case node && python:
		return "it has both a package.json and a requirements.txt"
	case !node && !python:
		return "it has neither a package.json nor a requirements.txt"
	}
	return ""
}

// railpackLeaves is the cgroup of every Railpack build this agent runs, by
// template. What else watches a build walks down from podman and misses its
// containers: without this their processes are orphans to buildorphan.go, which
// kills them, and a long quiet step is a stalled build to buildMadeProgress.
var railpackLeaves sync.Map

// spareRailpack drops the processes of running Railpack builds from an orphan
// kill list. After a restart there are none, and all of them go.
func spareRailpack(pids []int, ps []procInfo) []int {
	live := map[string]bool{}
	railpackLeaves.Range(func(_, leaf any) bool {
		live["0::"+strings.TrimPrefix(leaf.(string), buildCgroupRoot)] = true
		return true
	})
	if len(live) == 0 {
		return pids
	}
	ours := map[int]bool{}
	for _, p := range ps {
		ours[p.pid] = live[strings.TrimSpace(p.cgroup)]
	}
	return slices.DeleteFunc(slices.Clone(pids), func(pid int) bool { return ours[pid] })
}

// railpackPIDs is every process of templateID's Railpack build, if it has one.
func railpackPIDs(templateID string) []int {
	leaf, ok := railpackLeaves.Load(templateID)
	if !ok {
		return nil
	}
	b, _ := os.ReadFile(filepath.Join(leaf.(string), "cgroup.procs"))
	var pids []int
	for _, f := range strings.Fields(string(b)) {
		if pid, err := strconv.Atoi(f); err == nil && pid > 1 {
			pids = append(pids, pid)
		}
	}
	return pids
}

// railpackRun is one build: its names, and where its containers run.
type railpackRun struct {
	templateID string
	launcher   string
	leaf       string // cgroup
	name       string // of the containers and the volume
	sink       func([]byte)
}

// podman is the launcher's argv for a podman command in the build's leaf.
func (r railpackRun) podman(args ...string) []string {
	return maybeSudo(append([]string{"bash", r.launcher, "--cgroup", r.leaf}, args...))
}

func (r railpackRun) run(args ...string) ([]byte, error) {
	return runLowPrioBuildTemplate(r.templateID, r.sink, lowPrioBuildCommand(r.podman(args...)...))
}

// railpackPlanArgs plans with nothing but the source, read-only, and a
// directory for the plan: it reads the repo's config and runs a version manager
// against it.
func railpackPlanArgs(name, repoDir, planDir, app string) []string {
	return []string{
		"run", "--rm", "--name", name, "--label", railpackLabel,
		"--network=host", "--cgroups=disabled", "--log-driver=none",
		"--cap-drop=all", "--security-opt=no-new-privileges", "--read-only", "--tmpfs", "/tmp:exec",
		"-v", repoDir + ":/src:ro", "-v", planDir + ":/plan",
		"--entrypoint", "/railpack", railpackImage,
		"prepare", "--error-missing-start",
		"--plan-out", "/plan/railpack-plan.json", "--info-out", "/plan/info.json", app,
	}
}

// railpackBuildArgs runs BuildKit. SYS_ADMIN and the unmasked /proc are for the
// mounts of its steps, in pt-builder's user namespace; the other capabilities
// are those it hands a step. podman's seccomp profile stays on, and so does
// BuildKit's own process sandbox.
func railpackBuildArgs(name, repoDir, planDir, outDir, app string) []string {
	return []string{
		"run", "--rm", "--name", name, "--label", railpackLabel,
		"--network=host", "--cgroups=disabled", "--log-driver=none",
		"--cap-add=SYS_ADMIN,MKNOD,NET_RAW,AUDIT_WRITE", "--security-opt=unmask=ALL", "--security-opt=apparmor=unconfined",
		"-v", repoDir + ":/src:ro", "-v", planDir + ":/plan:ro", "-v", outDir + ":/out", "-v", name + ":/var/lib/buildkit",
		"-e", "FRONTEND=" + railpackImage,
		"--entrypoint", "sh", railpackBuildkitImage, "-c", railpackBuildScript, "sh", app,
	}
}

// buildWithRailpack builds the app at repoDir/subdir into the image tag of
// pt-builder's store. work is the build's own directory.
func buildWithRailpack(templateID, work, repoDir, subdir, tag string, sink func([]byte)) (logs string, err error) {
	if !buildRootless() || !useBuildSlice() {
		return "", fmt.Errorf("railpack: this host does not build rootless in its own slice (%s=1); refusing to run BuildKit", buildRootlessEnv)
	}
	launcher, err := rootlessLauncher()
	if err != nil {
		return "", err
	}
	planDir, outDir := filepath.Join(work, "railpack-plan"), filepath.Join(work, "railpack-out")
	for _, d := range []string{planDir, outDir} {
		if err := os.Mkdir(d, 0o700); err != nil {
			return "", err
		}
	}
	if err := chownForRootlessBuild(work); err != nil {
		return "", fmt.Errorf("hand the build context to %s: %w", rootlessBuildUser, err)
	}
	leaf := rootlessBuildCgroup()
	r := railpackRun{templateID, launcher, leaf, railpackLabel + "-" + filepath.Base(leaf), sink}
	railpackLeaves.Store(templateID, leaf)
	defer railpackLeaves.Delete(templateID)
	defer r.end()
	app := path.Join("/src", filepath.ToSlash(subdir))
	log.Printf("[host-agent] git-build: railpack for %s (%s)", templateID, r.name)

	out, err := r.run(railpackPlanArgs(r.name, repoDir, planDir, app)...)
	logs = "\n---- railpack (plan) ----\n" + redactSecrets(string(out))
	if err != nil {
		return logs, railpackPlanError(err, filepath.Join(planDir, "info.json"))
	}
	if out, err = r.podmanQuiet("volume", "create", "--label", railpackLabel, r.name); err != nil {
		return logs, fmt.Errorf("railpack: state volume: %w: %s", err, out)
	}
	out, err = r.run(railpackBuildArgs(r.name, repoDir, planDir, outDir, app)...)
	logs += "\n---- railpack (build) ----\n" + redactSecrets(string(out))
	if err != nil {
		return logs, railpackBuildError(err, logs)
	}

	// Nothing of the build may still run while its archive is read, and nothing
	// but root may write the archive between the check and the import.
	r.kill()
	archive := filepath.Join(outDir, "image.tar")
	if err := sealRailpackArchive(outDir, archive); err != nil {
		return logs, fmt.Errorf("railpack: image: %w", err)
	}
	if out, err = r.podmanQuiet("pull", "-q", "oci-archive:"+archive); err != nil {
		return logs, fmt.Errorf("railpack: import the image: %w: %s", err, out)
	}
	id := imageID.FindString(string(out))
	if id == "" {
		return logs, fmt.Errorf("railpack: import the image: podman gave no id: %q", out)
	}
	if out, err = r.podmanQuiet("tag", id, tag); err != nil {
		return logs, fmt.Errorf("railpack: name the image: %w: %s", err, out)
	}
	return logs, nil
}

var imageID = regexp.MustCompile(`(?m)^[0-9a-f]{64}$`)

// podmanQuiet runs a podman command that is ours, not the build's: its output
// is not in the build log.
func (r railpackRun) podmanQuiet(args ...string) ([]byte, error) {
	return runLowPrioBuildTemplate(r.templateID, nil, lowPrioBuildCommand(r.podman(args...)...))
}

// kill ends every process of the build. It is waited for: a volume of a running
// container is not removed.
func (r railpackRun) kill() {
	if err := os.WriteFile(filepath.Join(r.leaf, "cgroup.kill"), []byte("1"), 0); err != nil {
		if !os.IsNotExist(err) {
			log.Printf("[host-agent] railpack: kill %s: %v", r.leaf, err)
		}
		return
	}
	for i := 0; i < 100; i++ {
		b, err := os.ReadFile(filepath.Join(r.leaf, "cgroup.events"))
		if err != nil || strings.Contains(string(b), "populated 0") {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	log.Printf("[host-agent] railpack: %s still runs after a kill", r.leaf)
}

// end leaves nothing of the build but its image. Its podman runs in the
// launcher's shared leaf and outside the template's process groups, so the
// cancel that ended the build does not end this.
func (r railpackRun) end() {
	r.kill()
	for _, args := range [][]string{{"rm", "-f", "--ignore", r.name}, {"volume", "rm", "-f", r.name}} {
		if out, err := railpackPodman(r.launcher, args...); err != nil && !strings.Contains(out, "no such volume") {
			log.Printf("[host-agent] railpack: podman %s %s: %v: %s", args[0], r.name, err, out)
		}
	}
	_ = os.Remove(r.leaf)
}

func railpackPodman(launcher string, args ...string) (string, error) {
	cmd := lowPrioBuildCommand(append([]string{"timeout", "-k", "5", "120"}, maybeSudo(append([]string{"bash", launcher}, args...))...)...)
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

// railpackSweep removes what builds that died with the agent left. Its caller
// holds every build slot, so none of it is in use.
func railpackSweep(launcher string) {
	left, _ := filepath.Glob(filepath.Join(rootlessHome, "storage", "volumes", railpackLabel+"-*"))
	for _, dir := range left {
		name := filepath.Base(dir)
		for _, args := range [][]string{{"rm", "-f", "--ignore", name}, {"volume", "rm", "-f", name}} {
			if out, err := railpackPodman(launcher, args...); err != nil {
				log.Printf("[build-gc] railpack: podman %s %s: %v: %s", args[0], name, err, out)
			}
		}
	}
}

// railpackPlanError tells a source Railpack cannot plan from a host that could
// not run it. Only the first leaves an info file that says so.
func railpackPlanError(err error, infoFile string) error {
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == railpackExitTransient {
		return fmt.Errorf("railpack plan: a download failed: %w", err)
	}
	var info struct {
		Success *bool
		Logs    []struct{ Level, Msg string }
	}
	b, rerr := readRegularNoFollow(infoFile, 1<<20)
	if rerr != nil || json.Unmarshal(b, &info) != nil || info.Success == nil || *info.Success {
		return fmt.Errorf("railpack plan: %w", err)
	}
	why := "it could not work out how to build this app"
	for _, l := range info.Logs {
		// Its first line: the rest is advice, and in the build log.
		if msg, _, _ := strings.Cut(strings.TrimSpace(l.Msg), "\n"); l.Level == "error" && msg != "" {
			why = msg
		}
	}
	return fmt.Errorf("%s: %s", railpackFailedPrefix, redactSecrets(cutText(why, 500)))
}

// buildkitStepExit is buildctl's last word on a step that exited non-zero.
var buildkitStepExit = regexp.MustCompile(`(?m)^(?:error|ERROR): failed to solve: process .* did not complete successfully: exit code: (\d+)\s*$`)

func railpackBuildError(err error, logs string) error {
	m := buildkitStepExit.FindStringSubmatch(logs)
	if m == nil || m[1] == "137" { // killed: the build's memory limit, or us
		return fmt.Errorf("railpack build: %w", err)
	}
	return fmt.Errorf("%s: a step exited with status %s", railpackFailedPrefix, m[1])
}

func cutText(s string, max int) string {
	if len(s) <= max {
		return s
	}
	return strings.ToValidUTF8(s[:max], "") + "…"
}

// readRegularNoFollow reads a file a container could write, up to max bytes.
func readRegularNoFollow(name string, max int64) ([]byte, error) {
	root, err := os.OpenRoot(filepath.Dir(name))
	if err != nil {
		return nil, err
	}
	defer root.Close()
	st, err := root.Lstat(filepath.Base(name))
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() || st.Size() > max {
		return nil, fmt.Errorf("%s is not a file of at most %d bytes", filepath.Base(name), max)
	}
	f, err := root.Open(filepath.Base(name))
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, max))
}

// sealRailpackArchive takes the archive from pt-builder and checks it.
func sealRailpackArchive(dir, archive string) error {
	for _, step := range []struct {
		name string
		mode os.FileMode
	}{{dir, 0o755}, {archive, 0o644}} {
		if err := lchown(step.name, 0, 0); err != nil {
			return err
		}
		st, err := os.Lstat(step.name)
		if err != nil {
			return err
		}
		if !st.IsDir() && !st.Mode().IsRegular() {
			return fmt.Errorf("%s is not a file", filepath.Base(step.name))
		}
		if err := os.Chmod(step.name, step.mode); err != nil {
			return err
		}
	}
	f, err := os.Open(archive)
	if err != nil {
		return err
	}
	defer f.Close()
	return checkRailpackArchive(f)
}

// checkRailpackArchive accepts an OCI archive of plain files with one image and
// no name for it. Everything in it was written where the tenant's code ran.
func checkRailpackArchive(r io.Reader) error {
	seen := map[string]bool{}
	var index []byte
	for tr := tar.NewReader(r); ; {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		name := path.Clean("/" + h.Name)
		switch {
		case h.Typeflag == tar.TypeDir:
			continue
		case h.Typeflag != tar.TypeReg:
			return fmt.Errorf("archive entry %q is not a file", h.Name)
		case seen[name]:
			return fmt.Errorf("archive has %q twice", h.Name)
		}
		seen[name] = true
		if name == "/index.json" {
			if index, err = io.ReadAll(io.LimitReader(tr, 1<<20)); err != nil {
				return err
			}
		}
	}
	var idx struct {
		Annotations map[string]string `json:"annotations"`
		Manifests   []struct {
			Annotations map[string]string `json:"annotations"`
		} `json:"manifests"`
	}
	if err := json.Unmarshal(index, &idx); err != nil {
		return fmt.Errorf("archive index: %w", err)
	}
	if len(idx.Manifests) != 1 {
		return fmt.Errorf("archive has %d images, not 1", len(idx.Manifests))
	}
	for _, notes := range []map[string]string{idx.Annotations, idx.Manifests[0].Annotations} {
		for k := range notes {
			if k != "org.opencontainers.image.created" {
				return fmt.Errorf("archive annotates its image with %q", k)
			}
		}
	}
	return nil
}
