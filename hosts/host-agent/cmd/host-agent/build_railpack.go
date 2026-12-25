package main

// Railpack builds: an app's repository or folder that has no Dockerfile.
//
// The control plane says "builder": "railpack" for an app's build that names no
// Dockerfile, on a host that says it can (railpackCapability). A Dockerfile in
// the source goes first. Without one Railpack builds it, or the build is refused
// with what Railpack would have left out of it (railpackRefusal). nixpacks never
// builds it instead, neither for a source Railpack does not take nor after a
// build that failed: it plans plain template builds from git, and only those.
//
// Railpack plans in Go but builds only on BuildKit. Each build gets its own:
//
//   - both containers are rootless podman's, as pt-builder, through
//     pt-builder-podman.sh. Root in them is an unprivileged uid of the host. A
//     host without PT_BUILD_ROOTLESS=1 refuses.
//   - both are on the host's network, so both are refused unless the build
//     egress guard is there and drops (requireBuildEgressGuard). Every other
//     build runs without it; this one does not.
//   - both run in the build's own leaf of pt-builds.slice, so the slice's limits
//     and the egress guard hold for BuildKit and every step it runs. The leaf is
//     killed when the build ends, however it ends: a container's processes are
//     init's children, not podman's, and a cancel that kills podman does not
//     reach them. railpackBuilds tells the agent whose they are meanwhile.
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
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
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

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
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
// $2... are buildctl's options for the build's variables.
const railpackBuildScript = `set -eu
cd "$1"
shift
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
  --local context=. --local dockerfile=/plan --output type=oci,compression=uncompressed,dest=/out/image.tar "$@"`

// railpackPlanScript puts the build's variables in the planner's environment, from
// a file: an argv is anyone's to read on the host.
const railpackPlanScript = `set -eu
. /env/vars
exec /railpack "$@"`

// railpackWireVersion is metadata.railpackV: this agent builds an app that has no
// Dockerfile with Railpack, from git and from an uploaded folder, with its build
// variables, or refuses it. The control plane sends "builder" to no other host
// (templates.ts pickHealthyBuildHost) and drops the key at every register, so an
// agent rolled back below it stops being sent such builds.
const railpackWireVersion = 1

// railpackCapability is railpackWireVersion on a host set up for it, else 0. That
// the guard's chains are in the kernel is asked by every build
// (requireBuildEgressGuard): they may not be yet when the agent registers.
func railpackCapability() int {
	if g, _ := buildGuardConfig(); !buildRootless() || !useBuildSlice() || g.Mode != l2iso.ModeEnforce {
		return 0
	}
	return railpackWireVersion
}

// railpackLanguages are the files that say what an app is written in. Railpack
// builds one language: the first of its own list that it finds.
var railpackLanguages = []struct {
	name  string
	files []string
}{
	{"Node", []string{"package.json"}},
	{"Python", []string{"requirements.txt", "pyproject.toml", "Pipfile", "setup.py", "environment.yml"}},
	{"Go", []string{"go.mod", "go.work"}},
	{"Java", []string{"pom.xml", "build.gradle", "build.gradle.kts"}},
	{"PHP", []string{"composer.json", "index.php"}},
	{"Ruby", []string{"Gemfile"}},
	{"Rust", []string{"Cargo.toml"}},
	{"Elixir", []string{"mix.exs"}},
	{"Deno", []string{"deno.json", "deno.jsonc"}},
}

var procfileRelease = regexp.MustCompile(`(?m)^\s*release\s*:`)

// railpackRefusal says what Railpack would leave out of the app at dir without a
// word, and what to do about it, or "" when there is nothing. The app's own
// railpack.json settles what its files leave open. What Railpack cannot plan it
// says itself. It looks at the source and the variables' names only, so the same
// commit gets the same answer on every host.
func railpackRefusal(dir string, env buildEnv) string {
	for _, name := range slices.Sorted(maps.Keys(env.Vars)) {
		if strings.HasPrefix(name, "NIXPACKS_") {
			return "the build variable " + name + " is for Nixpacks, which no longer builds apps. Remove it, and set what Railpack has for it (https://railpack.com/config/environment-variables)"
		}
	}
	has := func(name string) bool {
		_, err := os.Lstat(filepath.Join(dir, name))
		return !os.IsNotExist(err) // unreadable is not absent
	}
	if has("railpack.json") {
		return ""
	}
	const orConfig = ", or add a railpack.json or a Dockerfile"
	for _, name := range []string{"nixpacks.toml", "nixpacks.json"} {
		if has(name) {
			return "Nixpacks no longer builds apps, and Railpack does not read " + name + ". Move what it says to a railpack.json (https://railpack.com/config/file), or add a Dockerfile"
		}
	}
	if has(".containerignore") && !has(".dockerignore") {
		return "Railpack does not read .containerignore. Name it .dockerignore" + orConfig
	}
	if has("Procfile") {
		b, err := readRegularNoFollow(filepath.Join(dir, "Procfile"), 1<<20)
		if err != nil {
			return "its Procfile cannot be read: " + err.Error()
		}
		if procfileRelease.Match(b) {
			return "Railpack does not run the release line of a Procfile. Set it as the app's release command and take it out" + orConfig
		}
	}
	var found, names []string
	for _, l := range railpackLanguages {
		if i := slices.IndexFunc(l.files, has); i >= 0 {
			found, names = append(found, l.files[i]), append(names, l.name)
		}
	}
	// PHP, Ruby and Elixir apps have their package.json built with them.
	if len(names) == 2 && names[0] == "Node" && slices.Contains([]string{"PHP", "Ruby", "Elixir"}, names[1]) {
		names = names[1:]
	}
	if len(names) > 1 {
		return "it has a " + strings.Join(found, " and a ") + ", and Railpack builds one language. Deploy the directory of one" + orConfig
	}
	if len(names) == 1 && names[0] == "Python" && !slices.ContainsFunc([]string{"requirements.txt", "uv.lock", "poetry.lock", "pdm.lock", "Pipfile"}, has) {
		return "Railpack installs what a requirements.txt or a lock file names, not a " + found[0] + " alone. Commit one (uv lock)" + orConfig
	}
	return ""
}

// railpackBuild is an app's build, from before it waits for a slot to
// after its rootfs is uploaded.
type railpackBuild struct {
	leaf string // cgroup, made by the first podman in it
	// A cancel kills what runs when it comes. The build is also at times between
	// two commands, or at work in this process, so it is remembered: no command of
	// it starts, and none survives, once this is done (runLowPrioBuildTemplate).
	ctx    context.Context
	cancel context.CancelFunc
}

// railpackBuilds is every such build of this agent, by template. What else
// watches a build walks down from podman and misses its containers: without this
// their processes are orphans to buildorphan.go, which kills them, and a long
// quiet step is a stalled build to buildMadeProgress.
var railpackBuilds sync.Map

// railpackFence is the Dockerfile such a git build names, here and in the control
// plane's templates.ts. It is outside the clone from any subdir (200 characters
// at most). An agent that does not know "builder" refuses it for that before it
// looks for a framework: a build that was queued here when the agent was rolled
// back fails, and is not nixpacks'.
var railpackFence = strings.Repeat("../", 101) + "this-host-agent-cannot-build-with-railpack"

var errBuildCancelled = errors.New("the build was cancelled")

// startBuilder registers templateID's build if builder is Railpack; done
// forgets it. b is nil for any other build, and its methods below take that.
func startBuilder(ctx context.Context, templateID, builder string) (b *railpackBuild, done func(), err error) {
	switch builder {
	case "":
		return nil, func() {}, nil
	case railpackBuilder:
	default: // not one to replace with nixpacks
		return nil, func() {}, fmt.Errorf("this host agent does not know the builder %q", builder)
	}
	b = &railpackBuild{leaf: rootlessBuildCgroup()}
	b.ctx, b.cancel = context.WithCancel(ctx)
	railpackBuilds.Store(templateID, b)
	return b, func() {
		railpackBuilds.CompareAndDelete(templateID, b)
		b.cancel()
	}, nil
}

func (b *railpackBuild) err() error {
	if b != nil && b.ctx.Err() != nil {
		return errBuildCancelled
	}
	return nil
}

// finishBuild boot-tests the rootfs a git or a context build made and uploads it.
// A cancelled build stops at the next of the two, and in the middle of an upload.
func finishBuild(ctx context.Context, railpack *railpackBuild, templateID, rootfsPath, buildLogs string) (result map[string]any, err error) {
	result = map[string]any{"templateId": templateID, "buildLogs": buildLogs}
	// It may have come while the build cleaned up after itself.
	if err := railpack.err(); err != nil {
		return result, err
	}
	proceed, failReason, logs := gateBuildOnBootTest(templateID, rootfsPath, buildLogs)
	result["buildLogs"] = logs
	if !proceed {
		return result, errors.New(failReason)
	}
	if err := railpack.err(); err != nil {
		return result, err
	}
	if railpack != nil {
		ctx = railpack.ctx
	}
	uploaded := maybeChunkUpload(ctx, templateID, rootfsPath)
	if err := railpack.err(); err != nil {
		return result, err
	}
	result["rootfsPath"] = rootfsPath
	maps.Copy(result, uploaded)
	return result, nil
}

// railpackCancelled reports whether templateID's build is one that was cancelled.
func railpackCancelled(templateID string) bool {
	b, ok := railpackBuilds.Load(templateID)
	return ok && b.(*railpackBuild).err() != nil
}

// cancelRailpack is cancelTemplateBuild's half for a Railpack build.
func cancelRailpack(templateID string) {
	if b, ok := railpackBuilds.Load(templateID); ok {
		b.(*railpackBuild).cancel()
		_ = os.WriteFile(filepath.Join(b.(*railpackBuild).leaf, "cgroup.kill"), []byte("1"), 0)
	}
}

// requireBuildEgressGuard refuses unless the guard's chains are in the kernel now
// and drop. The heartbeat's status is up to 30 s old, and is the same for a guard
// that only counts.
var requireBuildEgressGuard = func() error {
	g, _ := buildGuardConfig()
	if g.Mode != l2iso.ModeEnforce {
		return fmt.Errorf("railpack: the build egress guard is in %s mode on this host; refusing to run on its network", g.Mode)
	}
	if err := l2iso.VerifyBuildGuard(listTable("inet", l2iso.FilterTable), g); err != nil {
		return fmt.Errorf("railpack: the build egress guard is not in place on this host; refusing to run on its network: %w", err)
	}
	return nil
}

// spareRailpack drops the processes of running Railpack builds from an orphan
// kill list. After a restart there are none, and all of them go.
func spareRailpack(pids []int, ps []procInfo) []int {
	live := map[string]bool{}
	railpackBuilds.Range(func(_, b any) bool {
		live["0::"+strings.TrimPrefix(b.(*railpackBuild).leaf, buildCgroupRoot)] = true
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
	build, ok := railpackBuilds.Load(templateID)
	if !ok {
		return nil
	}
	b, _ := os.ReadFile(filepath.Join(build.(*railpackBuild).leaf, "cgroup.procs"))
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
	*railpackBuild
	templateID string
	launcher   string
	name       string // of the containers and the volume
	sink       func([]byte)
}

// podman is the launcher's argv for a podman command in the build's leaf.
func (r railpackRun) podman(args ...string) []string {
	return maybeSudo(append([]string{"bash", r.launcher, "--cgroup", r.leaf}, args...))
}

// run runs one of the two containers, which are on the host's network.
func (r railpackRun) run(args ...string) ([]byte, error) {
	if err := requireBuildEgressGuard(); err != nil {
		return nil, err
	}
	return runLowPrioBuildTemplate(r.templateID, r.sink, lowPrioBuildCommand(r.podman(args...)...))
}

// railpackEnv writes the build's variables below a new dir, as /env of both
// containers has them: vars, which a shell reads, and one file each in secrets/.
// It returns their names. Railpack's plan names them, and each step has them in
// its environment as BuildKit secrets, which no layer keeps.
func railpackEnv(dir string, env buildEnv) ([]string, error) {
	names, err := env.names()
	if err != nil {
		return nil, err
	}
	secrets := filepath.Join(dir, "secrets")
	if err := os.MkdirAll(secrets, 0o700); err != nil {
		return nil, err
	}
	for _, k := range names {
		if err := os.WriteFile(filepath.Join(secrets, k), []byte(env.Vars[k]), 0o600); err != nil {
			return nil, err
		}
	}
	return names, os.WriteFile(filepath.Join(dir, "vars"), []byte(env.shell(names)), 0o600)
}

// railpackPlanArgs plans with nothing but the source, read-only, the build's
// variables, and a directory for the plan: it reads the repo's config and runs a
// version manager against it.
func railpackPlanArgs(name, repoDir, planDir, envDir, app string, vars []string) []string {
	args := []string{
		"run", "--rm", "--name", name, "--label", railpackLabel,
		"--network=host", "--cgroups=disabled", "--log-driver=none",
		"--cap-drop=all", "--security-opt=no-new-privileges", "--read-only", "--tmpfs", "/tmp:exec",
		"-v", repoDir + ":/src:ro", "-v", planDir + ":/plan", "-v", envDir + ":/env:ro",
		"--entrypoint", "sh", railpackImage, "-c", railpackPlanScript, "sh",
		"prepare", "--error-missing-start",
		"--plan-out", "/plan/railpack-plan.json", "--info-out", "/plan/info.json",
	}
	for _, k := range vars { // the name alone: the value is the environment's
		args = append(args, "--env", k)
	}
	return append(args, app)
}

// railpackBuildArgs runs BuildKit. SYS_ADMIN and the unmasked /proc are for the
// mounts of its steps, in pt-builder's user namespace; the other capabilities
// are those it hands a step. podman's seccomp profile stays on, and so does
// BuildKit's own process sandbox.
func railpackBuildArgs(name, repoDir, planDir, envDir, outDir, app string, vars []string) []string {
	args := []string{
		"run", "--rm", "--name", name, "--label", railpackLabel,
		"--network=host", "--cgroups=disabled", "--log-driver=none",
		"--cap-add=SYS_ADMIN,MKNOD,NET_RAW,AUDIT_WRITE", "--security-opt=unmask=ALL", "--security-opt=apparmor=unconfined",
		"-v", repoDir + ":/src:ro", "-v", planDir + ":/plan:ro", "-v", envDir + ":/env:ro", "-v", outDir + ":/out", "-v", name + ":/var/lib/buildkit",
		"-e", "FRONTEND=" + railpackImage,
		"--entrypoint", "sh", railpackBuildkitImage, "-c", railpackBuildScript, "sh", app,
	}
	for _, k := range vars {
		args = append(args, "--secret", "id="+k+",src=/env/secrets/"+k)
	}
	return args
}

// buildWithRailpack builds the app at repoDir/subdir into the image tag of
// pt-builder's store. work is the build's own directory.
func buildWithRailpack(b *railpackBuild, templateID, work, repoDir, subdir, tag string, env buildEnv, sink func([]byte)) (logs string, err error) {
	if why := railpackRefusal(filepath.Join(repoDir, subdir), env); why != "" {
		return "", fmt.Errorf("%s: %s", railpackFailedPrefix, why)
	}
	if !buildRootless() || !useBuildSlice() {
		return "", fmt.Errorf("railpack: this host does not build rootless in its own slice (%s=1); refusing to run BuildKit", buildRootlessEnv)
	}
	launcher, err := rootlessLauncher()
	if err != nil {
		return "", err
	}
	planDir, outDir, envDir := filepath.Join(work, "railpack-plan"), filepath.Join(work, "railpack-out"), filepath.Join(work, "railpack-env")
	for _, d := range []string{planDir, outDir} {
		if err := os.Mkdir(d, 0o700); err != nil {
			return "", err
		}
	}
	vars, err := railpackEnv(envDir, env)
	if err != nil {
		return "", fmt.Errorf("railpack: %w", err)
	}
	if err := chownForRootlessBuild(work); err != nil {
		return "", fmt.Errorf("hand the build context to %s: %w", rootlessBuildUser, err)
	}
	r := railpackRun{b, templateID, launcher, railpackLabel + "-" + filepath.Base(b.leaf), sink}
	defer r.end()
	app := path.Join("/src", filepath.ToSlash(subdir))
	log.Printf("[host-agent] railpack build of %s (%s)", templateID, r.name)

	out, err := r.run(railpackPlanArgs(r.name, repoDir, planDir, envDir, app, vars)...)
	logs = "\n---- railpack (plan) ----\n" + redactSecrets(string(out))
	if err != nil {
		return logs, railpackPlanError(err, filepath.Join(planDir, "info.json"))
	}
	if out, err = r.podmanQuiet("volume", "create", "--label", railpackLabel, r.name); err != nil {
		return logs, fmt.Errorf("railpack: state volume: %w: %s", err, out)
	}
	out, err = r.run(railpackBuildArgs(r.name, repoDir, planDir, envDir, outDir, app, vars)...)
	logs += "\n---- railpack (build) ----\n" + redactSecrets(string(out))
	if err != nil {
		return logs, railpackBuildError(err, logs)
	}

	// Nothing of the build may still run while its archive is read, and nothing
	// but root may write the archive between the check and the import. A process
	// that is left could: it may hold the file open.
	if err := r.kill(); err != nil {
		return logs, fmt.Errorf("railpack: not importing the image: %w", err)
	}
	archive := filepath.Join(outDir, "image.tar")
	if err := sealRailpackArchive(outDir, archive, b.err); err != nil {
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

// kill ends every process of the build, and is nil only when the kernel says
// there is none.
func (b *railpackBuild) kill() error {
	if err := os.WriteFile(filepath.Join(b.leaf, "cgroup.kill"), []byte("1"), 0); err != nil {
		if os.IsNotExist(err) {
			return nil // no cgroup: nothing ran, or it was removed, which takes an empty one
		}
		return fmt.Errorf("kill %s: %w", b.leaf, err)
	}
	for end := time.Now().Add(railpackKillWait); ; time.Sleep(50 * time.Millisecond) {
		ev, err := os.ReadFile(filepath.Join(b.leaf, "cgroup.events"))
		if err != nil {
			return fmt.Errorf("kill %s: %w", b.leaf, err)
		}
		if slices.Contains(strings.Split(string(ev), "\n"), "populated 0") {
			return nil
		}
		if time.Now().After(end) {
			return fmt.Errorf("%s still runs %s after a kill", b.leaf, railpackKillWait)
		}
	}
}

var railpackKillWait = 10 * time.Second

// end leaves nothing of the build but its image. Its podman runs in the
// launcher's shared leaf and outside the template's process groups, so the
// cancel that ended the build does not end this.
func (r railpackRun) end() {
	if err := r.kill(); err != nil {
		log.Printf("[host-agent] railpack: %v", err)
	}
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
// Containers first and by their label: a build that died while it was planned has
// no volume, and a volume in use is not removed.
func railpackSweep(launcher string) {
	for _, what := range []struct{ list, rm []string }{
		{[]string{"ps", "-aq", "--filter", "label=" + railpackLabel}, []string{"rm", "-f", "--ignore"}},
		{[]string{"volume", "ls", "-q", "--filter", "label=" + railpackLabel}, []string{"volume", "rm", "-f"}},
	} {
		out, err := railpackPodman(launcher, what.list...)
		if left := strings.Fields(out); err == nil && len(left) > 0 {
			out, err = railpackPodman(launcher, append(what.rm, left...)...)
		}
		if err != nil {
			log.Printf("[build-gc] railpack: podman %s: %v: %s", what.list[0], err, out)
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

// sealRailpackArchive takes the archive from pt-builder and checks it. The
// archive is gigabytes at worst: stop is asked all through it.
func sealRailpackArchive(dir, archive string, stop func() error) error {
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
	return checkRailpackArchive(stoppableReader{f, stop})
}

type stoppableReader struct {
	io.Reader
	stop func() error
}

func (r stoppableReader) Read(p []byte) (int, error) {
	if err := r.stop(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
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
