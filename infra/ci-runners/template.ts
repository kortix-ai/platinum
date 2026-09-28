// Builds the Platinum template GitHub Actions jobs run in, as self-hosted
// runners (see controller.ts).
//
//   PT_API_URL=… PT_TOKEN=… bun infra/ci-runners/template.ts
//
// Close to GitHub's ubuntu-latest image for this repo's workflows: Ubuntu
// 24.04, Docker (services: containers), Node 22, the CLIs the workflows call
// directly, and the Actions runner. Language toolchains (bun, go, python) are
// not baked in: the setup-* actions fetch the pinned versions per job, as on
// GitHub-hosted runners.
//
// Bump a version and its sha together. The pins are part of the template name:
// Platinum reuses a template by name, so a changed image needs a new name, and
// the controller (which imports TEMPLATE_NAME) moves to it on the same deploy.
// Build the template before deploying the controller.
import { Platinum, Template } from '../../packages/sdk-ts/src/index.ts';
import { join } from 'node:path';

const RUNNER_VERSION = '2.337.0';
const RUNNER_SHA256 = '70920811a4f8ad4328818682bca5c6469c1c942fab52448868071d0063816613';
const NODE_VERSION = '22.23.3';
const NODE_SHA256 = 'df450af89261115ef9f9e3830c3eeb2cc9213b63c720b1af623cb5dcbe2e02de';

export const TEMPLATE_NAME = `platinum-runner-${RUNNER_VERSION}-${NODE_VERSION}`;

export function runnerTemplate(): Template {
  const runner = `actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz`;
  const node = `node-v${NODE_VERSION}-linux-x64.tar.xz`;
  return Template.fromUbuntuImage('24.04')
    .env('DEBIAN_FRONTEND', 'noninteractive')
    .aptInstall([
      'ca-certificates', 'curl', 'wget', 'git', 'git-lfs', 'jq', 'unzip', 'zip', 'zstd', 'xz-utils',
      'sudo', 'rsync', 'make', 'build-essential', 'pkg-config', 'openssh-client', 'iproute2',
      'procps', 'file', 'time', 'lsb-release', 'tzdata', 'locales', 'kmod',
      'python3', 'python3-pip', 'python3-venv',
      'postgresql-client', 'gh', 'nftables', 'xfsprogs', 'btrfs-progs',
      'docker.io', 'docker-buildx', 'iptables',
      'libicu74', 'libkrb5-3', 'zlib1g', 'liblttng-ust1t64',
    ])
    .runCmd([
      `cd /tmp && curl -fsSL -o ${node} https://nodejs.org/dist/v${NODE_VERSION}/${node}`,
      `echo '${NODE_SHA256}  ${node}' | sha256sum -c -`,
      `tar xJf ${node} -C /usr/local --strip-components=1 && rm -f ${node}`,
      'useradd -m -s /bin/bash runner',
      'usermod -aG docker runner',
      "echo 'runner ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/runner && chmod 0440 /etc/sudoers.d/runner",
      'mkdir -p /home/runner/actions-runner && cd /home/runner/actions-runner',
      `curl -fsSL -o ${runner} https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/${runner}`,
      `echo '${RUNNER_SHA256}  ${runner}' | sha256sum -c -`,
      `tar xzf ${runner} && rm ${runner}`,
      'chown -R runner:runner /home/runner',
      'mkdir -p /opt/ci',
    ].join(' && '))
    .copy(join(import.meta.dir, 'run-job.sh'), '/opt/ci/run-job.sh', '0755')
    .containerRuntime();
}

if (import.meta.main) {
  const pt = new Platinum();
  const res = await runnerTemplate().build(pt, {
    name: TEMPLATE_NAME,
    version: '1.0.0',
    // The smallest runner size; the controller asks for more per label.
    // These are also the floor a sandbox can request.
    default_cpu: 2,
    default_ram_mb: 8192,
    default_disk_gb: 14,
    size_mb: 6144,
    wait_ms: 30 * 60_000,
  });
  console.log(JSON.stringify({ id: res.id, name: res.name, state: res.state }));
  if (res.state !== 'ready') {
    console.error(res.build_logs ?? '(no build logs)');
    process.exit(1);
  }
}
