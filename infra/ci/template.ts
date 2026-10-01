// Builds the Platinum template CI runs in.
//
//   PT_API_URL=… PT_TOKEN=… bun infra/ci/template.ts
//
// Close enough to GitHub's ubuntu-latest image for this repo's workflows:
// Ubuntu 24.04, Docker, Node 22 (JavaScript actions run on it), the CLIs the
// workflows call directly, and act, which executes the workflow YAML. Language
// toolchains (bun, go, python) are NOT baked in: the setup-* actions fetch the
// pinned versions per run, the same as on GitHub-hosted runners.
//
// Bump a version and its sha (or commit) together. The pins are part of the template
// name: Platinum reuses an existing template by name, so a changed image needs
// a new name, and the controller (which imports TEMPLATE_NAME) moves to it on
// the same deploy. Build the template before deploying the controller.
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

export const TEMPLATE_NAME = `platinum-ci-${ACT_VERSION}p1-${NODE_VERSION}`;

// Containers get no network unless they ask for one. Bridge networking needs
// veth, and the host network is what every workflow here actually wants
// (services and helpers are reached on localhost).
const DOCKERD_CONFIG = JSON.stringify({ bridge: 'none', iptables: false, ip6tables: false });

export function ciTemplate(): Template {
  const node = `node-v${NODE_VERSION}-linux-x64.tar.xz`;
  return Template.fromUbuntuImage('24.04')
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
    size_mb: 6144,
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
