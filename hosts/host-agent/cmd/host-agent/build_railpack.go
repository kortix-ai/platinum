package main

// Railpack builds: an app's repository or folder that has no Dockerfile.
//
// The control plane says "builder": "railpack" for an app's build that names no
// Dockerfile, on a host that says it can (railpackCapability). A Dockerfile in
// the source goes first. Without one Railpack builds it, in the language it picks,
// or the build is refused for the nixpacks settings it has (railpackRefusal).
// nixpacks never builds it instead, neither for a source Railpack does not take nor
// after a build that failed: it plans plain template builds from git, and only those.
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
// In a VM of its own (build_vm_guest.go) the VM is all of that: both containers are
// root's there, and nothing is guarded, handed over or cleaned up.
//
// What comes back is an OCI archive written by a container that ran the
// tenant's code. podman names an image as its archive says, in a store every
// org's builds read their base images from, so checkRailpackArchive refuses one
// that carries a name before podman sees it.

import (
	"archive/tar"
	"cmp"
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

// railpackPlanScript gives the planner the settings it reads (railpackPlanEnv),
// from a file: an argv is anyone's to read on the host.
const railpackPlanScript = `set -eu
. /env/plan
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
	if buildInVM() {
		return railpackWireVersion // when it can build at all (vmBuildV)
	}
	if g, _ := buildGuardConfig(); !buildRootless() || !useBuildSlice() || g.Mode != l2iso.ModeEnforce {
		return 0
	}
	return railpackWireVersion
}

// railpackRefusal names the app's own nixpacks settings, which Railpack would drop,
// and what to do about them, or "" when there are none. Everything else is
// Railpack's to plan: which of an app's languages it builds, and what it cannot.
// It looks at the source and the variables' names only, so the same source is
// refused the same way everywhere.
func railpackRefusal(dir string, env buildEnv) string {
	for _, name := range slices.Sorted(maps.Keys(env.Vars)) {
		if strings.HasPrefix(name, "NIXPACKS_") {
			return "the build variable " + name + " is for Nixpacks, which no longer builds apps. Remove it, and set what Railpack has for it (https://railpack.com/config/environment-variables)"
		}
	}
	for _, name := range env.Secrets {
		if railpackPrints(name) && env.Vars[name] != "" {
			return "the build variable " + name + " is marked secret, and Railpack writes its settings into the image. Set it as a plain variable. A command in it can still name a secret one, as $NAME"
		}
	}
	if env.Vars["RAILPACK_CONFIG_FILE"] != "" || inRepo(dir, "railpack.json") {
		return ""
	}
	for _, name := range []string{"nixpacks.toml", "nixpacks.json"} {
		if inRepo(dir, name) {
			return "Nixpacks no longer builds apps, and Railpack does not read " + name + ". Move what it says to a railpack.json (https://railpack.com/config/file), or add a Dockerfile"
		}
	}
	return ""
}

func inRepo(dir, name string) bool {
	_, err := os.Lstat(filepath.Join(dir, name))
	return !os.IsNotExist(err) // unreadable is not absent
}

// A Procfile's release line, as Railpack reads one (core/providers/procfile).
var procfileRelease = regexp.MustCompile(`(?m)^[ \t]*release:.*$`)

// adaptForRailpack changes what Railpack would misread in the clone or the
// unpacked folder, before anything of the build runs. The files are the
// tenant's: os.Root keeps a link in them from leading out of the source.
func adaptForRailpack(repoDir, subdir string) (notes []string, err error) {
	repo, err := os.OpenRoot(repoDir)
	if err != nil {
		return nil, err
	}
	defer repo.Close()
	app, err := repo.OpenRoot(cmp.Or(subdir, "."))
	if err != nil {
		return nil, err
	}
	defer app.Close()

	// podman reads .containerignore, and before .dockerignore. Railpack knows only
	// the second, and what the first leaves out may be a secret.
	if st, err := app.Lstat(".containerignore"); err == nil {
		if !st.Mode().IsRegular() {
			return nil, fmt.Errorf("%s: .containerignore is not a regular file. Make it one, or name it .dockerignore", railpackFailedPrefix)
		}
		if err := app.Rename(".containerignore", ".dockerignore"); err != nil {
			return nil, err
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	}

	// Without a web or worker line Railpack starts the app with the first one there
	// is: a migration, when that is the release line.
	if st, err := app.Stat("Procfile"); err == nil && st.Mode().IsRegular() && st.Size() <= 1<<20 {
		b, err := app.ReadFile("Procfile")
		if err != nil {
			return nil, err
		}
		if procfileRelease.Match(b) {
			if err := app.Remove("Procfile"); err != nil { // the name, when it is a link
				return nil, err
			}
			if err := app.WriteFile("Procfile", procfileRelease.ReplaceAll(b, nil), 0o644); err != nil {
				return nil, err
			}
			notes = append(notes, "the release line of the Procfile is not run. Set it as the app's release command")
		}
	}

	if subdir != "" {
		locks := []string{"package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "uv.lock", "go.work"}
		there := func(root *os.Root) func(string) bool {
			return func(name string) bool { _, err := root.Lstat(name); return err == nil }
		}
		if i := slices.IndexFunc(locks, there(repo)); i >= 0 && !slices.ContainsFunc(locks, there(app)) {
			notes = append(notes, "only "+subdir+" is built, without the "+locks[i]+" above it. An app that needs its workspace is built from the root, with RAILPACK_BUILD_CMD and RAILPACK_START_CMD")
		}
	}
	return notes, nil
}

// sayNotes sends the notes to whoever follows the build, if anyone, and returns
// them for its log.
func sayNotes(sink func([]byte), notes []string) (logs string) {
	for _, n := range notes {
		logs += "\x1b[33mNote:\x1b[0m " + n + "\n"
	}
	if sink != nil && logs != "" {
		sink([]byte(logs))
	}
	return logs
}

// Railpack's start command for a Gradle build. It misses the jar of a project
// that is not split in modules (build/libs), and gives Spring Boot the app's port
// only when the root's build file names it.
var railpackGradleStart = regexp.MustCompile(`^java \$JAVA_OPTS -jar .*\$\(ls -1 \*/build/libs/\*jar \| grep -v plain\)$`)

const gradleStart = `java $JAVA_OPTS -Dserver.port=$PORT -jar "$(ls -1 build/libs/*.jar */build/libs/*.jar 2>/dev/null | grep -v -e '-plain\.jar$' | head -n 1)"`

// reviewRailpackPlan is what is left to do and to say once Railpack picked the
// language: guessing it here would say things of files it did not use.
func reviewRailpackPlan(planDir, app string, env buildEnv) (notes []string, err error) {
	var info struct{ DetectedProviders []string }
	b, err := readRegularNoFollow(filepath.Join(planDir, "info.json"), 16<<20)
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(b, &info); err != nil {
		return nil, err
	}
	picked := func(name string) bool { return slices.Contains(info.DetectedProviders, name) }
	has := func(name string) bool { return inRepo(app, name) }

	if picked("python") && env.Vars["RAILPACK_INSTALL_CMD"] == "" && env.Vars["RAILPACK_CONFIG_FILE"] == "" &&
		slices.ContainsFunc([]string{"pyproject.toml", "setup.py", "environment.yml"}, has) &&
		!slices.ContainsFunc([]string{"requirements.txt", "uv.lock", "poetry.lock", "pdm.lock", "Pipfile", "railpack.json"}, has) {
		notes = append(notes, "Python packages are installed from a requirements.txt, a Pipfile or a lock file (uv, Poetry, PDM), and there is none")
	}
	if picked("java") {
		const name = "railpack-plan.json"
		b, err := readRegularNoFollow(filepath.Join(planDir, name), 16<<20)
		if err != nil {
			return nil, err
		}
		var plan map[string]any
		if err := json.Unmarshal(b, &plan); err != nil {
			return nil, err
		}
		deploy, _ := plan["deploy"].(map[string]any)
		if start, _ := deploy["startCommand"].(string); railpackGradleStart.MatchString(start) {
			deploy["startCommand"] = gradleStart
			if b, err = json.Marshal(plan); err != nil {
				return nil, err
			}
			if err := writeContextFileNoFollow(planDir, name, b); err != nil {
				return nil, err
			}
			notes = append(notes, "the app starts with the first jar in build/libs, or in a module's. Set RAILPACK_START_CMD to start another")
		}
	}
	return notes, nil
}

// railpackBuild is an app's build, from before it waits for a slot to
// after its rootfs is uploaded.
type railpackBuild struct {
	leaf string // cgroup, made by the first podman in it; none for a build in a VM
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
// at most). An agent that does not know it refuses it for that before it looks for
// a framework: a build that was queued here when the agent was rolled back fails,
// and is not nixpacks'. railpackTrialFence is the one of the trial (#4844), whose
// agent gave nixpacks what the trial did not cover.
var (
	railpackFence      = strings.Repeat("../", 101) + "this-host-agent-cannot-build-every-app-with-railpack"
	railpackTrialFence = strings.Repeat("../", 101) + "this-host-agent-cannot-build-with-railpack"
)

var errBuildCancelled = errors.New("the build was cancelled")

// startBuilder registers templateID's build if builder is Railpack, or if it gets a
// VM; done forgets it. b is nil for any other build, and its methods below take that.
func startBuilder(ctx context.Context, templateID, builder string) (b *railpackBuild, done func(), err error) {
	if builder != "" && builder != railpackBuilder { // not one to replace with nixpacks
		return nil, func() {}, fmt.Errorf("this host agent does not know the builder %q", builder)
	}
	if builder == "" && !buildInVM() {
		return nil, func() {}, nil
	}
	b = &railpackBuild{}
	if !buildInVM() {
		b.leaf = rootlessBuildCgroup()
	}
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
		if leaf := b.(*railpackBuild).leaf; leaf != "" {
			_ = os.WriteFile(filepath.Join(leaf, "cgroup.kill"), []byte("1"), 0)
		}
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

// spareRailpack drops the processes of running Railpack builds, and of builds with a
// store of their own (its pause process), from an orphan kill list. After a restart
// there are none, and all of them go.
func spareRailpack(pids []int, ps []procInfo) []int {
	live := map[string]bool{}
	railpackBuilds.Range(func(_, b any) bool {
		live["0::"+strings.TrimPrefix(b.(*railpackBuild).leaf, buildCgroupRoot)] = true
		return true
	})
	buildStores.Range(func(name, _ any) bool {
		live["0::"+strings.TrimPrefix(buildStoreLeaf(name.(string)), buildCgroupRoot)] = true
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
	store      *buildStore
	sink       func([]byte)
}

// podman is the launcher's argv for a podman command in the build's leaf.
func (r railpackRun) podman(args ...string) []string {
	if inBuildVM != nil {
		return append([]string{"podman"}, args...)
	}
	where := []string{"--cgroup", r.leaf}
	if r.store != nil {
		where = r.store.args() // whose leaf it is
	}
	return maybeSudo(slices.Concat([]string{"bash", r.launcher}, where, args))
}

// run runs one of the two containers, which are on the host's network.
func (r railpackRun) run(args ...string) ([]byte, error) {
	if inBuildVM == nil { // whose network the host guards
		if err := requireBuildEgressGuard(); err != nil {
			return nil, err
		}
	}
	return runLowPrioBuildTemplate(r.templateID, r.sink, lowPrioBuildCommand(r.podman(args...)...))
}

// railpackPrints is whether Railpack puts a variable's value in its plan, which
// the build log and the image's metadata show.
func railpackPrints(name string) bool {
	return strings.HasPrefix(name, "RAILPACK_") || name == "TURBO_CACHE_DIR"
}

// railpackPlanEnv is the variables as the planner gets them: the file it sources,
// and its --env flags. It needs every name, as a step only gets the ones the plan
// lists, and the value of the few it reads (v0.46.2). Any other value stays out of
// its process, where a PATH or an LD_PRELOAD meant for the app would act on it.
func railpackPlanEnv(names []string, env buildEnv) (file string, flags []string) {
	read := buildEnv{Vars: map[string]string{}}
	for _, k := range names {
		v := env.Vars[k]
		switch k {
		case "REDIS_HOST", "REDIS_URL": // only whether it is set
			if v != "" {
				v = "set"
			}
		case "CGO_ENABLED", "DB_CONNECTION", "CACHE_DRIVER", "SESSION_DRIVER", "QUEUE_CONNECTION":
		default:
			if !railpackPrints(k) {
				flags = append(flags, "--env", k+"=set")
				continue
			}
		}
		read.Vars[k] = v
		flags = append(flags, "--env", k) // the name alone: the value is the environment's
	}
	return read.shell(slices.Sorted(maps.Keys(read.Vars))), flags
}

// railpackEnv writes the build's variables to dir: a file each for the steps, as
// build secrets, and one for the planner. It returns their names and the planner's flags.
func railpackEnv(dir string, env buildEnv) (names, planFlags []string, err error) {
	if names, err = env.names(); err != nil {
		return nil, nil, err
	}
	secrets := filepath.Join(dir, "secrets")
	if err := os.MkdirAll(secrets, 0o700); err != nil {
		return nil, nil, err
	}
	for _, k := range names {
		if err := os.WriteFile(filepath.Join(secrets, k), []byte(env.Vars[k]), 0o600); err != nil {
			return nil, nil, err
		}
	}
	file, planFlags := railpackPlanEnv(names, env)
	return names, planFlags, os.WriteFile(filepath.Join(dir, "plan"), []byte(file), 0o600)
}

// railpackPlanArgs plans with nothing but the source, read-only, the build's
// variables, and a directory for the plan: it reads the repo's config and runs a
// version manager against it.
func railpackPlanArgs(name, repoDir, planDir, envDir, app string, envFlags []string, site bool) []string {
	args := []string{
		"run", "--rm", "--name", name, "--label", railpackLabel,
		"--network=host", "--cgroups=disabled", "--log-driver=none",
		"--cap-drop=all", "--security-opt=no-new-privileges", "--read-only", "--tmpfs", "/tmp:exec",
		"-v", repoDir + ":/src:ro", "-v", planDir + ":/plan", "-v", filepath.Join(envDir, "plan") + ":/env/plan:ro",
		"--entrypoint", "sh", railpackImage, "-c", railpackPlanScript, "sh",
		"prepare", "--plan-out", "/plan/railpack-plan.json", "--info-out", "/plan/info.json",
	}
	if !site { // which nothing starts
		args = append(args, "--error-missing-start")
	}
	return append(append(args, envFlags...), app)
}

// railpackBuildArgs runs BuildKit. SYS_ADMIN and the unmasked /proc are for the
// mounts of its steps, in pt-builder's user namespace; the other capabilities
// are those it hands a step. podman's seccomp profile stays on, and so does
// BuildKit's own process sandbox.
//
// In a VM of its own it is root's, whose runc also sets a step's device rules, which
// takes more than those. The VM is what holds it there. A step's variables, secret ones
// too, are in the file BuildKit writes for runc: that stays in memory.
func railpackBuildArgs(name, repoDir, planDir, envDir, outDir, app string, vars []string) []string {
	may := []string{"--cap-add=SYS_ADMIN,MKNOD,NET_RAW,AUDIT_WRITE", "--security-opt=unmask=ALL", "--security-opt=apparmor=unconfined"}
	if inBuildVM != nil {
		may = []string{"--privileged", "--tmpfs", "/var/lib/buildkit/runc-overlayfs/executor:mode=0700"}
	}
	args := append([]string{
		"run", "--rm", "--name", name, "--label", railpackLabel,
		"--network=host", "--cgroups=disabled", "--log-driver=none",
	}, may...)
	args = append(args,
		"-v", repoDir+":/src:ro", "-v", planDir+":/plan:ro", "-v", envDir+":/env:ro", "-v", outDir+":/out", "-v", name+":/var/lib/buildkit",
		"-e", "FRONTEND="+railpackImage,
		"--entrypoint", "sh", railpackBuildkitImage, "-c", railpackBuildScript, "sh", app)
	for _, k := range vars {
		args = append(args, "--secret", "id="+k+",src=/env/secrets/"+k)
	}
	return args
}

// buildWithRailpack builds the app at repoDir/subdir into the image tag of
// pt-builder's store. work is the build's own directory. site is a build that keeps a
// folder of the image (build_folder.go).
func buildWithRailpack(b *railpackBuild, templateID, work, repoDir, subdir, tag string, env buildEnv, store *buildStore, site bool, sink func([]byte)) (logs string, err error) {
	if why := railpackRefusal(filepath.Join(repoDir, subdir), env); why != "" {
		return "", fmt.Errorf("%s: %s", railpackFailedPrefix, why)
	}
	planDir, outDir, envDir := filepath.Join(work, "railpack-plan"), filepath.Join(work, "railpack-out"), filepath.Join(work, "railpack-env")
	launcher, handOver := "", func(string) error { return nil }
	if inBuildVM != nil {
		envDir = filepath.Join(inBuildVM.memory, "railpack-env")
	} else {
		if !buildRootless() || !useBuildSlice() {
			return "", fmt.Errorf("railpack: this host does not build rootless in its own slice (%s=1); refusing to run BuildKit", buildRootlessEnv)
		}
		if launcher, err = rootlessLauncher(); err != nil {
			return "", err
		}
		handOver = chownForRootlessBuild
	}
	for _, d := range []string{planDir, outDir} {
		if err := os.Mkdir(d, 0o700); err != nil {
			return "", err
		}
	}
	if site {
		env = siteRailpackEnv(env)
	}
	vars, planFlags, err := railpackEnv(envDir, env)
	if err != nil {
		return "", fmt.Errorf("railpack: %w", err)
	}
	notes, err := adaptForRailpack(repoDir, subdir)
	if err != nil {
		return "", err
	}
	logs += sayNotes(sink, notes)
	if err := handOver(work); err != nil {
		return logs, fmt.Errorf("hand the build context to %s: %w", rootlessBuildUser, err)
	}
	r := railpackRun{b, templateID, launcher, railpackLabel + "-" + filepath.Base(b.leaf), store, sink}
	defer r.end()
	app := path.Join("/src", filepath.ToSlash(subdir))
	log.Printf("[host-agent] railpack build of %s (%s)", templateID, r.name)

	out, err := r.run(railpackPlanArgs(r.name, repoDir, planDir, envDir, app, planFlags, site)...)
	logs += "\n---- railpack (plan) ----\n" + redactSecrets(string(out))
	if err != nil {
		return logs, railpackPlanError(err, filepath.Join(planDir, "info.json"))
	}
	if notes, err = reviewRailpackPlan(planDir, filepath.Join(repoDir, subdir), env); err != nil {
		return logs, fmt.Errorf("railpack: read the plan: %w", err)
	}
	logs += sayNotes(sink, notes)
	if err := handOver(planDir); err != nil {
		return logs, fmt.Errorf("railpack: %w", err)
	}
	if out, err = r.podmanQuiet("volume", "create", "--label", railpackLabel, r.name); err != nil {
		return logs, fmt.Errorf("railpack: state volume: %w: %s", err, out)
	}
	out, err = r.run(railpackBuildArgs(r.name, repoDir, planDir, envDir, outDir, app, vars)...)
	logs += "\n---- railpack (build) ----\n" + redactSecrets(string(out))
	if err != nil {
		return logs, railpackBuildError(err, logs, filepath.Join(planDir, "info.json"))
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
func (b *railpackBuild) kill() error { return killBuildLeaf(b.leaf) }

func killBuildLeaf(leaf string) error {
	if err := os.WriteFile(filepath.Join(leaf, "cgroup.kill"), []byte("1"), 0); err != nil {
		if os.IsNotExist(err) {
			return nil // no cgroup: nothing ran, or it was removed, which takes an empty one
		}
		return fmt.Errorf("kill %s: %w", leaf, err)
	}
	for end := time.Now().Add(railpackKillWait); ; time.Sleep(50 * time.Millisecond) {
		ev, err := os.ReadFile(filepath.Join(leaf, "cgroup.events"))
		if err != nil {
			return fmt.Errorf("kill %s: %w", leaf, err)
		}
		if slices.Contains(strings.Split(string(ev), "\n"), "populated 0") {
			return nil
		}
		if time.Now().After(end) {
			return fmt.Errorf("%s still runs %s after a kill", leaf, railpackKillWait)
		}
	}
}

var railpackKillWait = 10 * time.Second

// end leaves nothing of the build but its image. Its podman runs in the
// launcher's shared leaf and outside the template's process groups, so the
// cancel that ended the build does not end this.
func (r railpackRun) end() {
	if inBuildVM != nil {
		return // all of it goes with the VM
	}
	if err := r.kill(); err != nil {
		log.Printf("[host-agent] railpack: %v", err)
	}
	if r.store != nil {
		return // all of it is in there, and goes with it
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
	if errors.As(err, &errBuildMemory{}) {
		return err
	}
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

// buildkitNoSource is its last word on a path to copy that no step made.
var buildkitNoSource = regexp.MustCompile(`(?m)^(?:error|ERROR): failed to solve: .*failed to calculate checksum of ref \S+: "([^"\n]+)": not found\s*$`)

func railpackBuildError(err error, logs, infoFile string) error {
	if errors.As(err, &errBuildMemory{}) {
		return err
	}
	if dir := railpackSiteDir(infoFile); dir != "" {
		if m := buildkitNoSource.FindStringSubmatch(logs); m != nil && m[1] == dir {
			return fmt.Errorf("%s: the build made no folder %q, which Railpack was to serve. If it writes the site to another folder, name that one in the build variable RAILPACK_SPA_OUTPUT_DIR",
				railpackFailedPrefix, cutText(strings.TrimPrefix(dir, "/app/"), 200))
		}
	}
	m := buildkitStepExit.FindStringSubmatch(logs)
	if m == nil || m[1] == "137" { // killed, by us or a limit that is not the build's own
		return fmt.Errorf("railpack build: %w", err)
	}
	return fmt.Errorf("%s: a step exited with status %s", railpackFailedPrefix, m[1])
}

// railpackSiteDir is the folder of a single-page app that Railpack planned to
// serve, or "". It reads a config file for its name, and takes dist without one.
func railpackSiteDir(infoFile string) string {
	var info struct{ Metadata map[string]string }
	b, err := readRegularNoFollow(infoFile, 16<<20)
	if err != nil || json.Unmarshal(b, &info) != nil || info.Metadata["nodeIsSPA"] != "true" || info.Metadata["staticOutputDir"] == "" {
		return ""
	}
	return path.Clean(info.Metadata["staticOutputDir"])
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
