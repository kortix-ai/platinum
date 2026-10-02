// Builds the Platinum template CI runs in.
//
//   PT_API_URL=… PT_TOKEN=… bun infra/ci/template.ts
//
// Close enough to GitHub's ubuntu-latest image for this repo's workflows:
// Ubuntu 24.04, Docker, Node 22 (JavaScript actions run on it), the CLIs the
// workflows call directly, and act, which executes the workflow YAML.
//
// WARM: every CI guest starts from this image and is deleted after one run, so
// anything a job downloads or compiles is paid again by the next guest. The
// image therefore carries what the jobs would otherwise fetch every time:
//   - the exact Go and Python builds actions/setup-go and actions/setup-python
//     resolve (go.mod's `go 1.22` -> 1.22.12, `python-version: '3.12'` ->
//     3.12.15), placed in each executor's tool cache so the setup step is a
//     cache hit instead of a 10 s download;
//   - a Go module cache and a Go build cache warmed with the race-instrumented
//     and the static (CGO_ENABLED=0) standard library and module dependencies
//     of hosts/*, the two builds tests.yml runs. The repo's own packages are
//     not baked; they change every commit and compile in the job.
// bun is not baked: oven-sh/setup-bun keeps one version in ~/.bun/bin and the
// workflows alternate 1.3.14 and 1.4.2, so a baked copy would be replaced
// anyway. It costs ~1-4 s per switch.
//
// Caches are content-keyed, so a warm image built from an older commit is
// never wrong, only less warm: refresh it (bump WARM_GENERATION) when Go, the
// hosts/* dependencies, or the Python pin change.
//
// Bump a version and its sha (or commit) together. The pins are part of the template
// name: Platinum reuses an existing template by name, so a changed image needs
// a new name, and the controller (which imports TEMPLATE_NAME) moves to it on
// the same deploy. Build the template before deploying the controller.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Platinum, Template } from '../../packages/sdk-ts/src/index.ts';

// act is built from its release commit with one change: ACT_HOST_NO_PTY=1
// stops it wrapping every step in a pseudo-terminal it feeds a byte a second
// (a step reading stdin then never sees EOF). Hosted runners give steps an
// empty stdin and a working /dev/ptmx; this is the only way to get both.
const ACT_VERSION = '0.2.89';
const ACT_COMMIT = '4f411281417e88660bea1c1a1749aa71ae0bd60f';
// Only builds act; the workflows' setup-go fetches their own Go.
const GO_TARBALL = 'go1.26.8.linux-amd64.tar.gz';
const GO_SHA256 = 'd0f743b33e8d8945e6b1f432edd15785c70507121d6e2a723b21285eddf8b57b';
// Node runs the JavaScript actions and the repo's own node suites; Ubuntu's
// packaged Node is too old for both. Same pinning rule as act.
const NODE_VERSION = '22.23.3';
const NODE_SHA256 = 'df450af89261115ef9f9e3830c3eeb2cc9213b63c720b1af623cb5dcbe2e02de';
// The toolchains the setup-* actions resolve for this repo's workflows, from the
// same release assets they download (actions/go-versions, actions/python-versions).
const SETUP_GO_VERSION = '1.22.12';
const SETUP_GO_URL = 'https://github.com/actions/go-versions/releases/download/1.22.12-13149489080/go-1.22.12-linux-x64.tar.gz';
const SETUP_GO_SHA256 = 'db5f0eb153c738e89a5074413343c8351313245001afb1fb8c6a3c727190a173';
const SETUP_PYTHON_VERSION = '3.12.15';
const SETUP_PYTHON_URL = 'https://github.com/actions/python-versions/releases/download/3.12.15-36805895057/python-3.12.15-linux-24.04-x64.tar.gz';
const SETUP_PYTHON_SHA256 = 'fcb672b0437c2d8df5565b7cc250b2b0d7455e2b8d6a4a107cfa6f2efe4f7ed8';
// Bump to rebuild the warm caches without changing a pin.
const WARM_GENERATION = 1;

export const TEMPLATE_NAME = `platinum-ci-${ACT_VERSION}p1-${NODE_VERSION}-go${SETUP_GO_VERSION}-py${SETUP_PYTHON_VERSION}-w${WARM_GENERATION}`;

// act's self-hosted executor puts the tool cache at $XDG_CACHE_HOME/act/tool_cache
// (else $HOME/.cache/act/tool_cache) and exports it as RUNNER_TOOL_CACHE. The
// controller runs act with HOME=/root for a single unit, and with
// HOME=/work/ci/lanes/<n>/home, XDG_CACHE_HOME=$HOME/.cache per lane
// (infra/ci/lanes.ts). Seed every one of those homes; a lane beyond the seeded
// range still works, it just downloads like before.
const SEEDED_LANES = 16;
const BASE_TOOLCACHE = '/opt/hostedtoolcache';
const GO_ROOT = `${BASE_TOOLCACHE}/go/${SETUP_GO_VERSION}/x64`;
const PY_BASE = `${BASE_TOOLCACHE}/Python/${SETUP_PYTHON_VERSION}/x64`;
// One fixed module-cache path for every executor: a dependency's directory is
// part of its compile cache key (cmd/go buildActionID), so the path the image
// was warmed with must be the path every job uses.
const GOMODCACHE = '/opt/ci-cache/go-mod';
const GOCACHE = '/opt/ci-cache/go-build';
const GO_MODULES = ['host-agent', 'invm-agent', 'pt-ka'] as const;

/** The shell that seeds one executor HOME with the baked toolchains and caches. */
function seedHome(home: string): string {
  const tc = `${home}/.cache/act/tool_cache`;
  return [
    `mkdir -p ${tc}/go/${SETUP_GO_VERSION} ${tc}/Python/${SETUP_PYTHON_VERSION} ${home}/.cache`,
    // Go is read-only to its users: one shared GOROOT. cmd/go resolves its own
    // path through symlinks, so every executor sees the same GOROOT.
    `ln -sfn ${GO_ROOT} ${tc}/go/${SETUP_GO_VERSION}/x64 && touch ${tc}/go/${SETUP_GO_VERSION}/x64.complete`,
    // Python is NOT read-only: jobs pip-install into it (tests.yml sdk,
    // quality.yml sdk-py-typecheck upgrades pip itself). A hard-linked copy per
    // executor: pip replaces and unlinks files, it never edits one in place, so
    // a lane's installs stay in that lane. The console scripts carry an absolute
    // shebang, so rewrite them (sed -i writes new files, breaking only those links).
    `cp -al ${PY_BASE} ${tc}/Python/${SETUP_PYTHON_VERSION}/x64 && touch ${tc}/Python/${SETUP_PYTHON_VERSION}/x64.complete`,
    `grep -rlI '^#!${PY_BASE}/' ${tc}/Python/${SETUP_PYTHON_VERSION}/x64/bin | xargs -r sed -i 's|^#!${PY_BASE}/|#!${tc}/Python/${SETUP_PYTHON_VERSION}/x64/|'`,
    // The build cache stays at Go's default per-HOME path (so actions/setup-go's
    // cache save archives a symlink, not gigabytes) and points at the shared one.
    `ln -sfn ${GOCACHE} ${home}/.cache/go-build`,
  ].join(' && ');
}

// Containers get no network unless they ask for one. Bridge networking needs
// veth, and the host network is what every workflow here actually wants
// (services and helpers are reached on localhost).
const DOCKERD_CONFIG = JSON.stringify({ bridge: 'none', iptables: false, ip6tables: false });

export function ciTemplate(): Template {
  const node = `node-v${NODE_VERSION}-linux-x64.tar.xz`;
  const t = Template.fromUbuntuImage('24.04')
    .env('DEBIAN_FRONTEND', 'noninteractive')
    .aptInstall([
      'ca-certificates', 'curl', 'wget', 'git', 'git-lfs', 'jq', 'unzip', 'zip', 'zstd', 'xz-utils',
      'sudo', 'rsync', 'make', 'build-essential', 'pkg-config', 'openssh-client', 'iproute2',
      'procps', 'file', 'time', 'lsb-release', 'tzdata', 'locales',
      'python3', 'python3-pip', 'python3-venv',
      'postgresql-client', 'gh', 'nftables', 'xfsprogs',
      'docker.io', 'docker-buildx',
    ])
    .runCmd([
      `cd /tmp && curl -fsSL -o ${GO_TARBALL} https://go.dev/dl/${GO_TARBALL}`,
      `echo '${GO_SHA256}  ${GO_TARBALL}' | sha256sum -c -`,
      `tar xzf ${GO_TARBALL} -C /tmp && rm -f ${GO_TARBALL}`,
      `git clone -q https://github.com/nektos/act /tmp/act && cd /tmp/act && git checkout -q ${ACT_COMMIT}`,
      `test "$(git rev-parse HEAD)" = ${ACT_COMMIT}`,
      `grep -q 'if true /\\* allocate Terminal \\*/ {' pkg/container/host_environment.go`,
      `sed -i 's|if true /\\* allocate Terminal \\*/ {|if os.Getenv("ACT_HOST_NO_PTY") == "" {|' pkg/container/host_environment.go`,
      `GOFLAGS=-mod=readonly /tmp/go/bin/go build -trimpath -ldflags '-s -w -X main.version=${ACT_VERSION}' -o /usr/local/bin/act .`,
      'cd / && rm -rf /tmp/act /tmp/go /root/go /root/.cache/go-build',
      `curl -fsSL -o ${node} https://nodejs.org/dist/v${NODE_VERSION}/${node}`,
      `echo '${NODE_SHA256}  ${node}' | sha256sum -c -`,
      `tar xJf ${node} -C /usr/local --strip-components=1 && rm -f ${node}`,
      'mkdir -p /etc/docker',
      `echo '${DOCKERD_CONFIG}' > /etc/docker/daemon.json`,
    ].join(' && '))
    // The exact toolchains actions/setup-go and actions/setup-python install.
    .runCmd([
      `mkdir -p ${GO_ROOT} && cd /tmp && curl -fsSL -o go.tgz ${SETUP_GO_URL}`,
      `echo '${SETUP_GO_SHA256}  go.tgz' | sha256sum -c - && tar xzf go.tgz -C ${GO_ROOT} && rm -f go.tgz`,
      // Go >= 1.21 reads $GOROOT/go.env for defaults: pin the module cache path.
      `echo 'GOMODCACHE=${GOMODCACHE}' >> ${GO_ROOT}/go.env`,
      `cd /tmp && curl -fsSL -o py.tgz ${SETUP_PYTHON_URL}`,
      `echo '${SETUP_PYTHON_SHA256}  py.tgz' | sha256sum -c - && mkdir -p /tmp/py && tar xzf py.tgz -C /tmp/py && rm -f py.tgz`,
      `cd /tmp/py && RUNNER_TOOL_CACHE=${BASE_TOOLCACHE} bash ./setup.sh && cd / && rm -rf /tmp/py`,
    ].join(' && '));
  // go.mod/go.sum only (a few KiB): enough to download and compile the
  // dependencies without the repo's source.
  for (const m of GO_MODULES) {
    const dir = join(import.meta.dir, '../../hosts', m);
    t.copy(join(dir, 'go.mod'), `/opt/ci-warm/${m}/go.mod`);
    if (existsSync(join(dir, 'go.sum'))) t.copy(join(dir, 'go.sum'), `/opt/ci-warm/${m}/go.sum`);
  }
  return t
    // Warm the two builds tests.yml runs (CGO_ENABLED=0 go build, go test -race):
    // the standard library and every package of every module dependency. A
    // package that does not build on linux/amd64 is skipped, not fatal.
    .runCmd([
      `export PATH=${GO_ROOT}/bin:$PATH GOCACHE=${GOCACHE} GOTOOLCHAIN=local`,
      `mkdir -p ${GOCACHE} ${GOMODCACHE}`,
      `test "$(go env GOMODCACHE)" = ${GOMODCACHE}`,
      'go build -race std && CGO_ENABLED=0 go build std',
      `for m in ${GO_MODULES.join(' ')}; do cd /opt/ci-warm/$m && go mod download && ` +
        `for p in $(go list -m -f '{{if not .Main}}{{.Path}}{{end}}' all); do ` +
        `go build -race "$p/..." >/dev/null 2>&1 || true; CGO_ENABLED=0 go build "$p/..." >/dev/null 2>&1 || true; done; done`,
      // cmd/go deletes build-cache entries unused for five days, checked at most
      // once a day against trim.txt. A guest booted from an image older than
      // that would delete the warm cache on its first go command; guests are
      // single-use, so never trim.
      `echo 4102444800 > ${GOCACHE}/trim.txt`,
      `chmod -R a+rwX /opt/ci-cache`,
      `rm -rf /opt/ci-warm /root/go /root/.cache/go-build`,
    ].join(' && '))
    .runCmd([seedHome('/root'), ...Array.from({ length: SEEDED_LANES }, (_, n) => seedHome(`/work/ci/lanes/${n}/home`))].join(' && '))
    .containerRuntime();
}

if (import.meta.main) {
  const pt = new Platinum();
  const res = await ciTemplate().build(pt, {
    name: TEMPLATE_NAME,
    version: '1.0.0',
    // Keep the floor low enough for two jobs on a small Development host.
    // The controller can request 8 GiB for heavier jobs without another image.
    default_cpu: 2,
    default_ram_mb: 4096,
    default_disk_gb: 10,
    // 8 GiB: the warm toolchains and Go caches add ~2 GiB to the 6 GiB base.
    size_mb: 8192,
    wait_ms: 30 * 60_000,
  });
  console.log(JSON.stringify({ id: res.id, name: res.name, state: res.state }));
  if (res.state !== 'ready') {
    console.error(res.build_logs ?? '(no build logs)');
    process.exit(1);
  }
  // An existing build is reused by name. Reconcile sizing metadata without
  // rebuilding its image (older CI templates used an unnecessary 8 GiB floor).
  await pt.request('PATCH', `/v1/templates/${res.id}`, { default_cpu: 2, default_ram_mb: 4096, default_disk_gb: 10 });
}
