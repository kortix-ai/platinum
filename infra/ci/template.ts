// Builds the Platinum template CI runs in.
//
//   PT_API_URL=… PT_TOKEN=… bun infra/ci/template.ts
//
// Close enough to GitHub's ubuntu-latest image for this repo's workflows:
// Ubuntu 24.04, Docker, Node (JavaScript actions run on it), the CLIs the
// workflows call directly, and act, which executes the workflow YAML. Language
// toolchains (bun, go, python) are NOT baked in: the setup-* actions fetch the
// pinned versions per run, the same as on GitHub-hosted runners.
//
// Bump ACT_VERSION + ACT_SHA256 together (checksums.txt on the release). A
// changed image needs a new TEMPLATE_VERSION: a rebuild at the same name and
// version reuses the existing template.
import { Platinum, Template } from '../../packages/sdk-ts/src/index.ts';

const ACT_VERSION = '0.2.89';
const ACT_SHA256 = '0191d6f1f3b716b5c55820032605d05fc3c1cdbf581ebeff655019e5dd1524c0';

export const TEMPLATE_NAME = 'platinum-ci';
export const TEMPLATE_VERSION = `act-${ACT_VERSION}.1`;

// Containers get no network unless they ask for one. Bridge networking needs
// veth, and the host network is what every workflow here actually wants
// (services and helpers are reached on localhost).
const DOCKERD_CONFIG = JSON.stringify({ bridge: 'none', iptables: false, ip6tables: false });

export function ciTemplate(): Template {
  const tarball = 'act_Linux_x86_64.tar.gz';
  return Template.fromUbuntuImage('24.04')
    .env('DEBIAN_FRONTEND', 'noninteractive')
    .aptInstall([
      'ca-certificates', 'curl', 'wget', 'git', 'git-lfs', 'jq', 'unzip', 'zip', 'zstd', 'xz-utils',
      'sudo', 'rsync', 'make', 'build-essential', 'pkg-config', 'openssh-client', 'iproute2',
      'procps', 'file', 'time', 'lsb-release', 'tzdata', 'locales',
      'python3', 'python3-pip', 'python3-venv', 'nodejs',
      'postgresql-client', 'gh', 'nftables', 'xfsprogs',
      'docker.io', 'docker-buildx',
    ])
    .runCmd([
      `cd /tmp && curl -fsSL -o ${tarball} https://github.com/nektos/act/releases/download/v${ACT_VERSION}/${tarball}`,
      `echo '${ACT_SHA256}  ${tarball}' | sha256sum -c -`,
      `tar xzf ${tarball} act && install -m 0755 act /usr/local/bin/act && rm -f act ${tarball}`,
      'mkdir -p /etc/docker',
      `echo '${DOCKERD_CONFIG}' > /etc/docker/daemon.json`,
    ].join(' && '))
    .containerRuntime();
}

if (import.meta.main) {
  const pt = new Platinum();
  const res = await ciTemplate().build(pt, {
    name: TEMPLATE_NAME,
    version: TEMPLATE_VERSION,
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
