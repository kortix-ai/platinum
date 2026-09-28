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
// Bump a version and its sha together. The pins are part of the template
// name: Platinum reuses an existing template by name, so a changed image needs
// a new name, and the controller (which imports TEMPLATE_NAME) moves to it on
// the same deploy. Build the template before deploying the controller.
import { Platinum, Template } from '../../packages/sdk-ts/src/index.ts';

const ACT_VERSION = '0.2.89';
const ACT_SHA256 = '0191d6f1f3b716b5c55820032605d05fc3c1cdbf581ebeff655019e5dd1524c0';
// Node runs the JavaScript actions and the repo's own node suites; Ubuntu's
// packaged Node is too old for both. Same pinning rule as act.
const NODE_VERSION = '22.23.3';
const NODE_SHA256 = 'df450af89261115ef9f9e3830c3eeb2cc9213b63c720b1af623cb5dcbe2e02de';

export const TEMPLATE_NAME = `platinum-ci-${ACT_VERSION}-${NODE_VERSION}`;

// Containers get no network unless they ask for one. Bridge networking needs
// veth, and the host network is what every workflow here actually wants
// (services and helpers are reached on localhost).
const DOCKERD_CONFIG = JSON.stringify({ bridge: 'none', iptables: false, ip6tables: false });

export function ciTemplate(): Template {
  const tarball = 'act_Linux_x86_64.tar.gz';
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
      `cd /tmp && curl -fsSL -o ${tarball} https://github.com/nektos/act/releases/download/v${ACT_VERSION}/${tarball}`,
      `echo '${ACT_SHA256}  ${tarball}' | sha256sum -c -`,
      `tar xzf ${tarball} act && install -m 0755 act /usr/local/bin/act && rm -f act ${tarball}`,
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
    // GitHub's standard Linux runner size. These are also the floor a sandbox
    // can request; the controller asks for more per run.
    default_cpu: 2,
    default_ram_mb: 8192,
    default_disk_gb: 10,
    size_mb: 6144,
    wait_ms: 30 * 60_000,
  });
  console.log(JSON.stringify({ id: res.id, name: res.name, state: res.state }));
  if (res.state !== 'ready') {
    console.error(res.build_logs ?? '(no build logs)');
    process.exit(1);
  }
}
