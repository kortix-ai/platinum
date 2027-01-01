// Runners: the runner image recipe. One global template per OS image key
// (labels.ts IMAGES), as a from-spec build (POST /v1/templates/from-spec),
// and the name that template has. The name hashes the whole spec, so any
// change here, in versions.ts or in a file the image copies in is a new
// template, and image.ts keeps booting the promoted one until the new one is
// built and checked. Pure apart from reading the files it copies in.
//
// Built by the rebuild pipeline (pipeline.ts: refreshed tool versions, a
// boot check, then promotion), which the runner-images workflow asks for, or
// by hand with apps/api/scripts/runner-images.ts. `versions` (versions.ts
// latestVersions) replaces the pins; without it the recipe is the pinned one.
//
// Close to GitHub's ubuntu-24.04 / ubuntu-22.04 images for what workflows
// call WITHOUT a setup-* action: Docker (engine, buildx, compose; service
// containers), git from the git-core PPA with git-lfs, Node 22 with corepack,
// Bun, Python 3 with pip/pipx/venv, Go, Temurin 17 (default java) with Maven
// and Gradle, Rust (rustup, stable), Ruby, the C/C++ toolchain, database
// clients, the AWS, Azure and Google Cloud CLIs, kubectl, Helm, Terraform,
// jq/yq, shellcheck, ansible-core, the Playwright system libraries, the
// Supabase and GitHub CLIs, and the Actions runner. The tool cache
// (/opt/hostedtoolcache) has GitHub's layout, so setup-node, setup-python,
// setup-java (temurin) and setup-go find a preinstalled version instead of
// downloading it, and the runner gets GitHub's environment (ImageOS,
// ImageVersion, AGENT_TOOLSDIRECTORY, JAVA_HOME_17_X64, ...). Pre-warmed:
// Chromium for the pinned Playwright, pnpm and yarn in corepack's cache, the
// image's Bun where setup-bun looks first, and the most used actions'
// archives where the runner's "Set up job" looks before downloading one
// (bake-actions.sh). 22.04 and 24.04 get the same
// toolchain; only the package names that changed between releases differ.
//
// Integrity: apt packages by apt's signed archive; git, Azure and Google
// Cloud by their apt repositories' committed signing keys (keys/, fingerprint
// checked); the AWS CLI by its PGP signature; the runner by the hashes in
// options.ts, Node and the tool-cache Pythons by those in versions.ts;
// everything else against the vendor's checksum file for that exact version
// (the build prints each hash it verified, so it can be pinned too).
//
// Around the runner (the image's own files, one bundle: bundle.ts):
// run-job.sh and what it sources (run-job.sticky.sh: Docker's data root on
// the sticky disk; run-job.archive.sh: Ubuntu archive steering), the
// docker-buildx shim (BuildKit state on the sticky disk for
// setup-buildx-action's builders), TCP settings as on GitHub's runner
// (TCP_SYSCTL, loopback-rcvbuf.py), and wait-warm-images for a warm
// template's Docker images. The runner build honours a custom results URL
// (options.ts), which run-job.sh points at the host's actions/cache service.
// The caches beside it, each off until the controller turns it on for a VM:
// the git warm cache (run-job.git.sh), the action archive and release caches
// (run-job.actions.sh, with release-redirect.cjs and the Node wrapper built
// from release-redirect-node.c) and the ESLint result cache
// (run-job.eslint.sh, eslint-cache.cjs).
//
// Build-time overrides (scripts/runner-images.ts passes its environment; the
// control plane names templates without any, so an override is a template of
// its own name): PT_RUNNER_FLAVOR=upstream|falcondev, PT_RUNNER_VERSION /
// _URL / _SHA256, a rebuild stamp (--stamp: a fresh apt layer), and a Docker
// Hub mirror: PT_DOCKER_MIRROR=https://<host> for dockerd and BuildKit, with
// PT_CACHE_CA (the PEM) or PT_CACHE_CA_FILE when its certificate chains to an
// internal CA. run-job.sh keeps that mirror only for a VM the controller
// hands CI_DOCKER_MIRROR.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { IMAGES } from '../labels';
import { bundle, BUNDLE_DST, stripShellComments, unpackCmd, type BundleFile } from './bundle';
import { cacheCaPem, CACHE_CA_PATH, mirrorConfig, needsInternalCa, runnerChoice, sha8 } from './options';
import { archNames, NODE_SHA256, PINNED, PYTHON_CACHE, TOOLCHAIN, TOOLS, type Arch, type ToolVersions } from './versions';

/** The script that runs one job: reads the JIT config on stdin (run-job.sh). */
export const RUN_JOB = '/opt/ci/run-job.sh';
/** What the image says about itself, for the smoke check and for debugging a job. */
export const IMAGE_JSON = '/opt/ci/image.json';
/** The docker-buildx CLI plugin the runner finds first (docker-buildx-shim.sh). */
export const BUILDX_SHIM = '/home/runner/.docker/cli-plugins/docker-buildx';
/** For a step that needs a warm template's Docker images at once (wait-warm-images.sh). */
export const WAIT_WARM_IMAGES = '/opt/ci/bin/wait-warm-images';
/** Test analytics in the VM (runners/tests/vm/): the uploader, and the runner's post-job hook that runs it. */
export const TESTS_UPLOAD = '/opt/platinum/tests/upload.sh';
export const TESTS_JOB_COMPLETED = '/opt/platinum/tests/job-completed.sh';
/** The static Node wrapper run-job.actions.sh puts in place of the runner's Node, and its source (built in the template). */
export const RELEASE_REDIRECT_NODE = '/opt/ci/release-redirect-node';
const RELEASE_REDIRECT_SRC = '/opt/ci/release-redirect-node.c';
/**
 * Action archives baked into the image (bake-actions.sh), where the runner's
 * ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE points: "Set up job" copies an action
 * from here instead of downloading it from GitHub when the job uses the
 * commit a seed names.
 *
 * Each seed is a commit, not a tag, so one recipe always bakes the same
 * bytes: a moved tag changes nothing until the commit here is changed.
 * bake-actions.sh stores that commit's codeload archive as
 * <owner>_<repo>/<sha>.tar.gz, the name the runner looks for; a job whose
 * tag has since moved downloads its action as before. Each archive is
 * checked (gzip, one top-level directory, as the runner requires) before it
 * is stored. The archives are an optimisation: a seed that does not
 * download is logged and skipped, and the image build goes on even when
 * none did. Its comments stay short: it rides in the spec (bundle.test.ts).
 */
export const ACTION_ARCHIVES = '/opt/ci/action-archives';
/**
 * The actions baked in: the host cache's default seeds (apps/runner-cache
 * actions.ts), each at the commit its major tag pointed at on 2026-12-04.
 * To move one, resolve the tag's commit (the peeled line of `git ls-remote`)
 * and change the sha here.
 */
export const ACTION_SEEDS: ReadonlyArray<{ action: string; tag: string; sha: string }> = [
  { action: 'actions/checkout', tag: 'v4', sha: '11d5960a326750d5838078e36cf38b85af677262' },
  { action: 'actions/checkout', tag: 'v5', sha: 'fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09' },
  { action: 'actions/setup-node', tag: 'v4', sha: '49933ea5288caeca8642d1e84afbd3f7d6820020' },
  { action: 'actions/setup-python', tag: 'v5', sha: 'a26af69be951a213d495a4c3e4e4022e16d87065' },
  { action: 'actions/setup-go', tag: 'v5', sha: '40f1582b2485089dde7abd97c1529aa768e1baff' },
  { action: 'actions/setup-java', tag: 'v4', sha: 'cf277c60eb25467037889841efdb72551f06f6c3' },
  { action: 'actions/cache', tag: 'v4', sha: '0057852bfaa89a56745cba8c7296529d2fc39830' },
  { action: 'actions/upload-artifact', tag: 'v4', sha: 'ea165f8d65b6e75b540449e92b4886f43607fa02' },
  { action: 'actions/download-artifact', tag: 'v4', sha: 'd3f86a106a0bac45b974a628896c90dbdf5c8093' },
  { action: 'actions/github-script', tag: 'v7', sha: 'f28e40c7f34bde8b3046d885e986cb6290c5673b' },
  { action: 'oven-sh/setup-bun', tag: 'v2', sha: '0c5077e51419868618aeaa5fe8019c62421857d6' },
  { action: 'pnpm/action-setup', tag: 'v4', sha: 'b906affcce14559ad1aafd4ab0e942779e9f58b1' },
  { action: 'docker/setup-buildx-action', tag: 'v3', sha: '8d2750c68a42422c14e847fe6c8ac0403b4cbd6f' },
  { action: 'docker/setup-qemu-action', tag: 'v3', sha: 'c7c53464625b32c7a7e944ae62b3e17d2b600130' },
  { action: 'docker/login-action', tag: 'v3', sha: 'c94ce9fb468520275223c153574b00df6fe4bcc9' },
  { action: 'docker/build-push-action', tag: 'v6', sha: '10e90e3645eae34f1e60eeb005ba3a3d33f178e8' },
  { action: 'docker/metadata-action', tag: 'v5', sha: 'c299e40c65443455700f0fdfc63efafe5b349051' },
];
/** bake-actions.sh's arguments: owner/repo@sha per seed. */
export const ACTION_SEED_ARGS = ACTION_SEEDS.map((s) => `${s.action}@${s.sha}`);

const PER_RELEASE: Record<string, { version: string; codename: string; imageOS: string; pkgs: string[] }> = {
  // The t64 transition in 24.04; 22.04's docker.io has no buildx or compose
  // v2 package, so those come from Docker's release binaries there.
  '2404': { version: '24.04', codename: 'noble', imageOS: 'ubuntu24', pkgs: ['libicu74', 'liblttng-ust1t64', 'docker-buildx', 'docker-compose-v2'] },
  '2204': { version: '22.04', codename: 'jammy', imageOS: 'ubuntu22', pkgs: ['libicu70', 'liblttng-ust1'] },
};

// From Ubuntu's archive, without recommends: GitHub's image is ~80 GB, this
// one has to boot in seconds.
const TOOL_PKGS = [
  'python3-dev', 'pipx', 'python-is-python3',
  'cmake', 'ninja-build', 'clang', 'clang-format', 'clang-tidy', 'lld', 'autoconf', 'automake', 'libtool', 'm4',
  'bison', 'flex', 'patchelf', 'libssl-dev', 'libffi-dev', 'zlib1g-dev', 'libyaml-dev', 'libsqlite3-dev', 'libpq-dev',
  'libreadline-dev', 'libbz2-dev', 'liblzma-dev', 'libicu-dev',
  'ruby-full', 'ruby-bundler', 'sqlite3', 'mysql-client', 'shellcheck', 'ansible-core',
  'gnupg', 'p7zip-full', 'bzip2', 'lz4', 'pigz', 'brotli', 'tree', 'parallel', 'acl', 'dnsutils', 'iputils-ping',
  'netcat-openbsd', 'net-tools', 'sshpass', 'libnss3-tools', 'gettext-base', 'file', 'time', 'uuid-runtime',
];

// The runner's PATH: sudo's secure_path plus where GitHub's image puts
// per-user tools (pip --user, pipx, cargo install).
const RUNNER_PATH = '/home/runner/.local/bin:/opt/pipx_bin:/home/runner/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin';
// Fingerprints of the apt signing keys in keys/.
const MS_KEY_FPR = 'BC528686B50D79E339D3721CEB3E94ADBE1229CF'; // gitleaks:allow (a public key's fingerprint)
const GCLOUD_KEY_FPR = '35BAA0B33E9EB396F59CA838C0BA5CE6DC6315A3'; // gitleaks:allow (a public key's fingerprint)
const GIT_PPA_KEY_FPR = 'F911AB184317630C59970973E363C90F8F1B6217'; // gitleaks:allow (a public key's fingerprint)
const GIT_PPA_URL = 'https://ppa.launchpadcontent.net/git-core/ppa/ubuntu';
/** The oldest git an image may ship: partial clones that set GIT_NO_LAZY_FETCH need 2.45 (the archive has 2.43 / 2.34). */
export const GIT_MIN: [number, number] = [2, 45];
/** pip into the system Python on 24.04 despite PEP 668, as on GitHub's image. */
const PIP_CONF = '[global]\nbreak-system-packages = true\n';
/**
 * /etc/sysctl.d/60-ci-net.conf: socket buffers and congestion control as on
 * GitHub's ubuntu-24.04 runner. Its kernel (6.17) autotunes receives up to
 * 32 MB, sends up to 4 MB; the guest's 6.8 stops receives at 6 MB, so
 * tcp_rmem is raised and tcp_wmem stays the default. The core maxima are the
 * Azure cloud image's (1 MB receive) and the kernel's (send): a 32 MB send
 * cap let a server on loopback queue 26 MB for a reader that stopped, against
 * 5 MB on GitHub. Cubic globally, as on GitHub; run-job.sh (ci_route_bbr)
 * puts BBR on the default route only. run-job.sh applies the file.
 */
export const TCP_SYSCTL = [
  'net.ipv4.tcp_rmem = 4096 131072 33554432',
  'net.ipv4.tcp_wmem = 4096 16384 4194304',
  'net.core.rmem_max = 1048576',
  'net.core.rmem_default = 1048576',
  'net.core.wmem_max = 212992',
  'net.core.wmem_default = 212992',
  'net.ipv4.tcp_congestion_control = cubic',
].join('\n') + '\n';
/** /etc/modules-load.d/ci-bbr.conf: tcp_bbr is a module on Ubuntu's kernel, for the default route's congctl. */
export const TCP_MODULES = 'tcp_bbr\n';

/** Template sizes: the smallest runner (labels.ts sizeFor(2) grows the disk per label). */
const SIZES = { default_cpu: 2, default_ram_mb: 8192, default_disk_gb: 16, size_mb: 14336 };

type Step =
  | { op: 'env'; key: string; value: string }
  | { op: 'run'; cmd: string }
  | { op: 'apt'; packages: string[] }
  | { op: 'copy'; content_b64: string; dst: string; mode: string }
  | { op: 'kernel_modules'; profile: 'container' };

export type RunnerSpec = {
  name: string; version: string; global: true; base_image: string; steps: Step[];
} & typeof SIZES;

export type Recipe = {
  image: string; arch: Arch; release: string; name: string; spec: RunnerSpec;
  /** The Actions runner version it installs. */
  runner: string;
  /** The files the image bundle unpacks (bundle.ts), in order. */
  files: BundleFile[];
};

export type RecipeOptions = {
  /** Build-time overrides (PT_RUNNER_*); none: the pinned default the control plane names. */
  env?: Record<string, string | undefined>;
  /** A rebuild stamp (e.g. 2026.11.23): part of the recipe, so an unchanged one still gets a fresh apt layer. */
  stamp?: string;
  /** Refreshed tool versions (versions.ts latestVersions, the rebuild pipeline); none: the pins. */
  versions?: ToolVersions;
};

const file = (f: string) => readFileSync(join(import.meta.dir, f));
/** A shell script as the image ships it, comments and blank lines dropped (bundle.ts stripShellComments). */
const script = (f: string) => stripShellComments(file(f).toString('utf8'));

/** The recipe for one image key of labels.ts IMAGES. */
export function recipe(image: string, o: RecipeOptions = {}): Recipe {
  const img = IMAGES[image];
  const release = image.replace(/-arm$/, '');
  const rel = PER_RELEASE[release];
  if (!img || !rel) throw new Error(`unknown runner image ${image}; one of ${Object.keys(IMAGES).join(', ')}`);
  const { stamp } = o;
  if (stamp !== undefined && !/^[0-9A-Za-z.-]{1,32}$/.test(stamp)) throw new Error(`bad stamp ${stamp}`);
  const arch = img.arch;
  const a = archNames(arch);
  const env = o.env ?? {};
  const versions = o.versions ?? PINNED;
  // A refreshed runner brings its own per-arch hash from its release; the pin
  // otherwise, and always when the build overrides the runner itself.
  const pinnedRunner = runnerChoice(env, arch);
  const fresh = versions.runner;
  const RUNNER = fresh && fresh.flavor === pinnedRunner.flavor && fresh.version !== pinnedRunner.version && !env.PT_RUNNER_VERSION && !env.PT_RUNNER_URL
    ? runnerChoice({ ...env, PT_RUNNER_VERSION: fresh.version, PT_RUNNER_SHA256: fresh.sha256[arch] ?? '' }, arch)
    : pinnedRunner;
  const caPem = cacheCaPem(env);
  if (env.PT_DOCKER_MIRROR && !caPem && needsInternalCa(env.PT_DOCKER_MIRROR)) {
    throw new Error(`PT_DOCKER_MIRROR ${env.PT_DOCKER_MIRROR} needs the cache CA (PT_CACHE_CA or PT_CACHE_CA_FILE): without it every pull fails TLS`);
  }
  const mirror = env.PT_DOCKER_MIRROR ? mirrorConfig(env.PT_DOCKER_MIRROR, !!caPem) : null;
  const T = TOOLCHAIN;
  const { node: NODE, bun: BUN, go: GO, gh: GH, supabase: SUPABASE, playwright: PLAYWRIGHT } = versions;
  const NODE_CACHE = versions.nodeCache ?? T.nodeCache;
  const GO_CACHE = versions.goCache ?? T.goCache;
  const steps: Step[] = [];
  const run = (...cmds: string[]) => steps.push({ op: 'run', cmd: cmds.join(' && ') });
  const copy = (body: Buffer | string, dst: string, mode = '0644') =>
    steps.push({ op: 'copy', content_b64: Buffer.from(body).toString('base64'), dst, mode });

  /** Download `url` to /tmp/`f` and check it against `f`'s line in the vendor's checksum list at `sums`. */
  const fetchChecked = (url: string, sums: string, f: string) => [
    `cd /tmp && curl -fsSL --retry 3 -o ${f} ${url}`,
    `curl -fsSL --retry 3 ${sums} | grep -E '[[:space:]]\\*?${f.replaceAll('.', '\\.')}$' | sha256sum -c -`,
    `echo "verified $(sha256sum ${f})"`,
  ].join(' && ');

  steps.push({ op: 'env', key: 'DEBIAN_FRONTEND', value: 'noninteractive' });
  if (stamp) steps.push({ op: 'env', key: 'CI_IMAGE_STAMP', value: stamp });
  steps.push({ op: 'apt', packages: [
    'ca-certificates', 'curl', 'wget', 'gnupg', 'jq', 'unzip', 'zip', 'zstd', 'xz-utils',
    'sudo', 'rsync', 'make', 'build-essential', 'pkg-config', 'openssh-client', 'iproute2',
    'procps', 'file', 'time', 'lsb-release', 'tzdata', 'locales', 'kmod', 'util-linux', 'socat',
    'python3', 'python3-pip', 'python3-venv', 'postgresql-client', 'nftables', 'xfsprogs',
    'docker.io', 'iptables', 'libkrb5-3', 'zlib1g', ...rel.pkgs,
  ] });

  // git from the git-core PPA, as on GitHub's images, with the PPA dropped
  // again afterwards so a job's `apt-get update` never waits on Launchpad.
  copy(file('keys/git-core-ppa.asc'), '/opt/ci/keys/git-core-ppa.asc');
  run(
    `gpg --show-keys --with-colons /opt/ci/keys/git-core-ppa.asc | grep -q "^fpr:::::::::${GIT_PPA_KEY_FPR}:"`,
    'install -d -m 0755 /usr/share/keyrings',
    'gpg --dearmor < /opt/ci/keys/git-core-ppa.asc > /usr/share/keyrings/git-core-ppa.gpg',
    `echo "deb [arch=${a.go} signed-by=/usr/share/keyrings/git-core-ppa.gpg] ${GIT_PPA_URL} ${rel.codename} main" > /etc/apt/sources.list.d/git-core-ppa.list`,
    'apt-get update -q --error-on=any -o Acquire::Retries=5',
    'apt-get install -y -q --no-install-recommends -o Acquire::Retries=5 git git-man git-lfs',
    `git --version | awk '{ split($3, v, "."); exit !(v[1] > ${GIT_MIN[0]} || (v[1] == ${GIT_MIN[0]} && v[2] >= ${GIT_MIN[1]})) }'`,
    'rm -f /etc/apt/sources.list.d/git-core-ppa.list /usr/share/keyrings/git-core-ppa.gpg',
    'rm -rf /var/lib/apt/lists/* /root/.gnupg',
    'git lfs version',
  );

  // Node 22, also in the tool cache so setup-node finds it; corepack puts
  // pnpm and yarn on PATH at the version a project's packageManager pins.
  const node = `node-v${NODE}-linux-${a.node}.tar.xz`;
  run(
    // The pinned Node by its pinned hash; a refreshed one against nodejs.org's SHASUMS256.txt.
    NODE === TOOLS.node
      ? `cd /tmp && curl -fsSL --retry 3 -o ${node} https://nodejs.org/dist/v${NODE}/${node} && echo '${NODE_SHA256[arch]}  ${node}' | sha256sum -c -`
      : fetchChecked(`https://nodejs.org/dist/v${NODE}/${node}`, `https://nodejs.org/dist/v${NODE}/SHASUMS256.txt`, node),
    `tar xJf ${node} -C /usr/local --strip-components=1`,
    `mkdir -p /opt/hostedtoolcache/node/${NODE}/${a.node}`,
    `tar xJf ${node} -C /opt/hostedtoolcache/node/${NODE}/${a.node} --strip-components=1`,
    `touch /opt/hostedtoolcache/node/${NODE}/${a.node}.complete && rm -f ${node}`,
    'corepack enable',
    'node --version && corepack --version',
  );
  const bunDir = `bun-linux-${a.bun}`;
  run(
    fetchChecked(`https://github.com/oven-sh/bun/releases/download/bun-v${BUN}/${bunDir}.zip`,
      `https://github.com/oven-sh/bun/releases/download/bun-v${BUN}/SHASUMS256.txt`, `${bunDir}.zip`),
    `unzip -q ${bunDir}.zip && install -m 0755 ${bunDir}/bun /usr/local/bin/bun`,
    `ln -sf /usr/local/bin/bun /usr/local/bin/bunx && rm -rf ${bunDir} ${bunDir}.zip`,
    'bun --version',
  );
  // Go, linked into /usr/local/bin (on sudo's secure_path, the runner's PATH).
  const go = `go${GO}.linux-${a.go}.tar.gz`;
  run(
    `cd /tmp && curl -fsSL --retry 3 -o ${go} https://dl.google.com/go/${go}`,
    `echo "$(curl -fsSL --retry 3 https://dl.google.com/go/${go}.sha256)  ${go}" | sha256sum -c -`,
    `tar xzf ${go} -C /usr/local && rm -f ${go}`,
    'ln -sf /usr/local/go/bin/go /usr/local/bin/go && ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt',
    'go version',
  );
  const gh = `gh_${GH}_linux_${a.go}`;
  run(
    fetchChecked(`https://github.com/cli/cli/releases/download/v${GH}/${gh}.tar.gz`,
      `https://github.com/cli/cli/releases/download/v${GH}/gh_${GH}_checksums.txt`, `${gh}.tar.gz`),
    `tar xzf ${gh}.tar.gz && install -m 0755 ${gh}/bin/gh /usr/local/bin/gh && rm -rf ${gh}.tar.gz ${gh}`,
    'gh --version',
  );
  // Newer Supabase releases name the tarball with the version and list it in
  // checksums.txt; older ones use supabase_linux_<arch>.tar.gz.
  run(
    `cd /tmp && sb=https://github.com/supabase/cli/releases/download/v${SUPABASE}`,
    `(curl -fsSL --retry 3 $sb/checksums.txt || curl -fsSL --retry 3 $sb/supabase_${SUPABASE}_checksums.txt) > sb.sums`,
    `f=supabase_${SUPABASE}_linux_${a.go}.tar.gz && { awk -v f="$f" '$2==f' sb.sums | grep -q . || f=supabase_linux_${a.go}.tar.gz; }`,
    `curl -fsSL --retry 3 -o "$f" "$sb/$f" && awk -v f="$f" '$2==f || $2=="*"f' sb.sums | grep . | sha256sum -c -`,
    `mkdir -p sb && tar xzf "$f" -C sb && install -m 0755 sb/supabase /usr/local/bin/supabase && rm -rf sb "$f" sb.sums`,
    'supabase --version',
  );
  if (!rel.pkgs.includes('docker-compose-v2')) {
    const bx = `buildx-v${T.buildx}.linux-${a.go}`;
    const dc = `docker-compose-linux-${a.gnu}`;
    run(
      'mkdir -p /usr/local/lib/docker/cli-plugins',
      fetchChecked(`https://github.com/docker/buildx/releases/download/v${T.buildx}/${bx}`,
        `https://github.com/docker/buildx/releases/download/v${T.buildx}/checksums.txt`, bx),
      `install -m 0755 /tmp/${bx} /usr/local/lib/docker/cli-plugins/docker-buildx && rm -f /tmp/${bx}`,
      fetchChecked(`https://github.com/docker/compose/releases/download/v${T.compose}/${dc}`,
        `https://github.com/docker/compose/releases/download/v${T.compose}/checksums.txt`, dc),
      `install -m 0755 /tmp/${dc} /usr/local/lib/docker/cli-plugins/docker-compose && rm -f /tmp/${dc}`,
    );
  }
  // Browser system libraries; the browsers are pre-warmed further down.
  run(`npx -y playwright@${PLAYWRIGHT} install-deps`, 'rm -rf /root/.npm /tmp/*');
  run(
    'apt-get update -q',
    `apt-get install -y -q --no-install-recommends ${TOOL_PKGS.join(' ')}`,
    'rm -rf /var/lib/apt/lists/*',
    'cmake --version | head -n 1 && clang --version | head -n 1 && ruby --version && shellcheck --version | head -n 2 && ansible --version | head -n 1',
  );

  // Tool cache: Pythons from actions/python-versions laid out as their
  // setup.sh does, with bin/pip written by reinstalling the bundled pip wheel
  // offline (the archive ships only pip3).
  for (const py of PYTHON_CACHE) {
    const sha = py.sha256[`${rel.version}-${a.node}`];
    if (!sha) throw new Error(`no pinned hash for Python ${py.version} on ${rel.version} ${a.node}`);
    const f = `python-${py.version}-linux-${rel.version}-${a.node}.tar.gz`;
    const mm = py.version.split('.').slice(0, 2).join('.');
    const d = `/opt/hostedtoolcache/Python/${py.version}/${a.node}`;
    run(
      `cd /tmp && curl -fsSL --retry 3 -o ${f} https://github.com/actions/python-versions/releases/download/${py.release}/${f}`,
      `echo '${sha}  ${f}' | sha256sum -c -`,
      `mkdir -p ${d} && tar xzf ${f} -C ${d} && rm -f ${f} ${d}/setup.sh && rm -rf ${d}/lib/python${mm}/test`,
      `cd ${d} && ln -sfn ./bin/python${mm} python && cd bin && ln -sfn python${mm} python${mm.replace('.', '')} && { [ -e python ] || ln -s python${mm} python; }`,
      `PIP_ROOT_USER_ACTION=ignore ${d}/python -m pip install --no-index --no-deps --force-reinstall --disable-pip-version-check --no-warn-script-location ${d}/lib/python${mm}/ensurepip/_bundled/pip-*.whl`,
      `${d}/bin/pip --version`,
      `touch ${d}.complete`,
    );
  }
  for (const v of NODE_CACHE.filter((v) => v !== NODE)) {
    const nf = `node-v${v}-linux-${a.node}.tar.xz`;
    run(
      fetchChecked(`https://nodejs.org/dist/v${v}/${nf}`, `https://nodejs.org/dist/v${v}/SHASUMS256.txt`, nf),
      `mkdir -p /opt/hostedtoolcache/node/${v}/${a.node} && tar xJf ${nf} -C /opt/hostedtoolcache/node/${v}/${a.node} --strip-components=1`,
      `rm -f ${nf} && touch /opt/hostedtoolcache/node/${v}/${a.node}.complete`,
    );
  }
  run(`mkdir -p /opt/hostedtoolcache/go/${GO} && ln -sfn /usr/local/go /opt/hostedtoolcache/go/${GO}/${a.node} && touch /opt/hostedtoolcache/go/${GO}/${a.node}.complete`);
  for (const v of GO_CACHE.filter((v) => v !== GO)) {
    const gf = `go${v}.linux-${a.go}.tar.gz`;
    const d = `/opt/hostedtoolcache/go/${v}/${a.node}`;
    run(
      `cd /tmp && curl -fsSL --retry 3 -o ${gf} https://dl.google.com/go/${gf}`,
      `echo "$(curl -fsSL --retry 3 https://dl.google.com/go/${gf}.sha256)  ${gf}" | sha256sum -c -`,
      `mkdir -p ${d} && tar xzf ${gf} -C ${d} --strip-components=1 && rm -f ${gf}`,
      `${d}/bin/go version && touch ${d}.complete`,
    );
  }

  // Java: Temurin 17 in the tool cache under setup-java's folder name and the
  // default `java`; Maven from Apache (Ubuntu's would pull in a second JDK).
  const J = T.java17;
  const jdk = `OpenJDK17U-jdk_${a.temurin}_linux_hotspot_${J.file}.tar.gz`;
  const jdkUrl = `https://github.com/adoptium/temurin17-binaries/releases/download/${J.tag.replace('+', '%2B')}/${jdk}`;
  const JAVA_HOME = `/opt/hostedtoolcache/Java_Temurin-Hotspot_jdk/${J.cache}/${a.node}`;
  const GRADLE_HOME = `/opt/gradle/gradle-${T.gradle}`;
  const mvn = `apache-maven-${T.maven}-bin.tar.gz`;
  const mvnUrl = `https://archive.apache.org/dist/maven/maven-3/${T.maven}/binaries/${mvn}`;
  run(
    fetchChecked(jdkUrl, `${jdkUrl}.sha256.txt`, jdk),
    `mkdir -p ${JAVA_HOME} && tar xzf ${jdk} -C ${JAVA_HOME} --strip-components=1 && rm -f ${jdk} && touch ${JAVA_HOME}.complete`,
    `for b in ${JAVA_HOME}/bin/*; do ln -sf "$b" /usr/local/bin/; done`,
    `cd /tmp && curl -fsSL --retry 3 -o ${mvn} ${mvnUrl}`,
    `echo "$(curl -fsSL --retry 3 ${mvnUrl}.sha512 | cut -d' ' -f1)  ${mvn}" | sha512sum -c -`,
    `tar xzf ${mvn} -C /usr/share && rm -f ${mvn} && ln -sf /usr/share/apache-maven-${T.maven}/bin/mvn /usr/local/bin/mvn`,
    'java -version && mvn --version | head -n 1',
  );
  const gradle = `gradle-${T.gradle}-bin.zip`;
  const gradleUrl = `https://services.gradle.org/distributions/${gradle}`;
  run(
    `cd /tmp && curl -fsSL --retry 3 -o ${gradle} ${gradleUrl}`,
    `echo "$(curl -fsSL --retry 3 ${gradleUrl}.sha256 | cut -d' ' -f1)  ${gradle}" | sha256sum -c -`,
    `mkdir -p /opt/gradle && unzip -q ${gradle} -d /opt/gradle && rm -f ${gradle}`,
    `ln -sf ${GRADLE_HOME}/bin/gradle /usr/local/bin/gradle`,
    'gradle --version | head -n 12',
  );

  // Cloud and deploy CLIs.
  const helm = `helm-v${T.helm}-linux-${a.go}.tar.gz`;
  const tf = `terraform_${T.terraform}_linux_${a.go}.zip`;
  const yq = `yq_linux_${a.go}`;
  const yqBase = `https://github.com/mikefarah/yq/releases/download/v${T.yq}`;
  const k8s = `https://dl.k8s.io/release/v${T.kubectl}/bin/linux/${a.go}/kubectl`;
  run(
    `cd /tmp && curl -fsSL --retry 3 -o kubectl ${k8s}`,
    `echo "$(curl -fsSL --retry 3 ${k8s}.sha256)  kubectl" | sha256sum -c -`,
    'install -m 0755 kubectl /usr/local/bin/kubectl && rm -f kubectl',
    fetchChecked(`https://get.helm.sh/${helm}`, `https://get.helm.sh/${helm}.sha256sum`, helm),
    `tar xzf ${helm} && install -m 0755 linux-${a.go}/helm /usr/local/bin/helm && rm -rf ${helm} linux-${a.go}`,
    fetchChecked(`https://releases.hashicorp.com/terraform/${T.terraform}/${tf}`, `https://releases.hashicorp.com/terraform/${T.terraform}/terraform_${T.terraform}_SHA256SUMS`, tf),
    `unzip -q -o ${tf} terraform -d /usr/local/bin && rm -f ${tf}`,
    // yq's checksum file has one column per hash; the order file says which is SHA-256.
    `cd /tmp && curl -fsSL --retry 3 -o ${yq} ${yqBase}/${yq}`,
    `col=$(curl -fsSL --retry 3 ${yqBase}/checksums_hashes_order | grep -nx 'SHA-256' | cut -d: -f1) && [ -n "$col" ]`,
    `curl -fsSL --retry 3 ${yqBase}/checksums | awk -v c=$((col + 1)) '$1 == "${yq}" { print $c "  " $1 }' | grep . | sha256sum -c -`,
    `install -m 0755 ${yq} /usr/local/bin/yq && rm -f ${yq}`,
    'kubectl version --client && helm version --short && terraform version && yq --version',
  );
  const aws = `awscli-exe-linux-${a.gnu}-${T.awscli}.zip`;
  copy(file('keys/aws-cli.asc'), '/opt/ci/keys/aws-cli.asc');
  run(
    `cd /tmp && curl -fsSL --retry 3 -o ${aws} https://awscli.amazonaws.com/${aws} && curl -fsSL --retry 3 -o ${aws}.sig https://awscli.amazonaws.com/${aws}.sig`,
    'gpg --dearmor < /opt/ci/keys/aws-cli.asc > /tmp/aws-cli.gpg',
    `gpgv --keyring /tmp/aws-cli.gpg ${aws}.sig ${aws}`,
    `unzip -q ${aws} && ./aws/install -i /usr/local/aws-cli -b /usr/local/bin && rm -rf aws ${aws} ${aws}.sig /tmp/aws-cli.gpg /root/.gnupg`,
    'aws --version',
  );
  copy(file('keys/microsoft.asc'), '/opt/ci/keys/microsoft.asc');
  copy(file('keys/google-cloud.asc'), '/opt/ci/keys/google-cloud.asc');
  run(
    'install -d -m 0755 /usr/share/keyrings',
    `for k in microsoft:${MS_KEY_FPR} google-cloud:${GCLOUD_KEY_FPR}; do n=\${k%%:*}; f=\${k##*:}; ` +
      'gpg --show-keys --with-colons /opt/ci/keys/$n.asc | grep -q "^fpr:::::::::$f:" && gpg --dearmor < /opt/ci/keys/$n.asc > /usr/share/keyrings/$n.gpg; done',
    'ls /usr/share/keyrings/microsoft.gpg /usr/share/keyrings/google-cloud.gpg',
    `echo "deb [arch=${a.go} signed-by=/usr/share/keyrings/microsoft.gpg] https://packages.microsoft.com/repos/azure-cli/ ${rel.codename} main" > /etc/apt/sources.list.d/azure-cli.list`,
    `echo "deb [arch=${a.go} signed-by=/usr/share/keyrings/google-cloud.gpg] https://packages.cloud.google.com/apt cloud-sdk main" > /etc/apt/sources.list.d/google-cloud-sdk.list`,
    'apt-get update -q',
    'apt-get install -y -q --no-install-recommends azure-cli google-cloud-cli',
    'rm -rf /var/lib/apt/lists/* /root/.gnupg /root/.azure /root/.config',
    'az version && gcloud --version | head -n 1',
  );

  // The runner user, the runner itself, and its baseline environment
  // (run-job.sh writes it into the runner's .env): what GitHub's image sets
  // that actions and scripts read.
  const runner = `actions-runner-linux-${arch}-${RUNNER.version}.tar.gz`;
  const baseEnv = [
    'LANG=C.UTF-8', 'COREPACK_ENABLE_DOWNLOAD_PROMPT=0', 'DOTNET_CLI_TELEMETRY_OPTOUT=1',
    'RUNNER_TOOL_CACHE=/opt/hostedtoolcache', 'AGENT_TOOLSDIRECTORY=/opt/hostedtoolcache',
    `ImageOS=${rel.imageOS}`, `JAVA_HOME=${JAVA_HOME}`, `GRADLE_HOME=${GRADLE_HOME}`, `JAVA_HOME_17_${a.javaEnv}=${JAVA_HOME}`,
    'PIPX_HOME=/opt/pipx', 'PIPX_BIN_DIR=/opt/pipx_bin',
    'CARGO_HOME=/home/runner/.cargo', 'RUSTUP_HOME=/home/runner/.rustup',
    'XDG_CONFIG_HOME=/home/runner/.config', 'DEBIAN_FRONTEND=noninteractive', 'ACCEPT_EULA=Y',
    `PATH=${RUNNER_PATH}`,
    // After every job: upload the test reports it wrote (a no-op without the controller's upload token).
    `ACTIONS_RUNNER_HOOK_JOB_COMPLETED=${TESTS_JOB_COMPLETED}`,
    // "Set up job" takes the baked actions from here (bake-actions.sh).
    `ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE=${ACTION_ARCHIVES}`,
  ];
  run(
    'useradd -m -s /bin/bash runner',
    'usermod -aG docker runner',
    'docker buildx version && docker compose version',
    "echo 'runner ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/runner && chmod 0440 /etc/sudoers.d/runner",
    'mkdir -p /home/runner/actions-runner && cd /home/runner/actions-runner',
    `curl -fsSL --retry 3 -o ${runner} '${RUNNER.url}'`,
    `echo '${RUNNER.sha256}  ${runner}' | sha256sum -c -`,
    `tar xzf ${runner} && rm ${runner}`,
    'chown -R runner:runner /home/runner',
    'mkdir -p /opt/ci',
    `printf '%s\\n' ${baseEnv.map((l) => `'${l}'`).join(' ')} > /opt/ci/runner-base.env`,
    'install -d -o runner -g runner /opt/pipx /opt/pipx_bin',
    'chown -R runner:runner /opt/hostedtoolcache',
  );

  // Rust: rustup in the runner's home as on GitHub's image, stable with
  // rustfmt and clippy; rustup checks every component against the manifest.
  const rustupUrl = `https://static.rust-lang.org/rustup/archive/${T.rustup}/${a.gnu}-unknown-linux-gnu/rustup-init`;
  const asRunner = 'sudo -u runner -H env RUSTUP_HOME=/home/runner/.rustup CARGO_HOME=/home/runner/.cargo';
  run(
    `mkdir -p /tmp/rustup && cd /tmp/rustup && curl -fsSL --retry 3 -o rustup-init ${rustupUrl}`,
    `curl -fsSL --retry 3 ${rustupUrl}.sha256 | sed 's|[^ ]*rustup-init$|rustup-init|' | sha256sum -c -`,
    'chmod 0755 rustup-init',
    `${asRunner} /tmp/rustup/rustup-init -y -q --no-modify-path --profile minimal --default-toolchain stable -c rustfmt -c clippy`,
    'cd / && rm -rf /tmp/rustup',
    `${asRunner} /home/runner/.cargo/bin/cargo --version`,
  );

  // Pre-warmed downloads, each where its tool looks by default for the runner
  // user, so jobs skip the download with no workflow change.
  const asRunnerHome = 'sudo -u runner -H env HOME=/home/runner';
  const pwBrowsers = [PLAYWRIGHT, ...T.playwrightBrowsers];
  // Playwright gives a download 30 s to answer, and a build host whose
  // resolver is slow from the build slice (5 s per lookup on a rig host, two
  // lookups per redirect) runs it out on every try; curl and apt get through.
  // Each browser's install location goes to /opt/ci/playwright-browsers.txt
  // for the smoke check, and each must have Playwright's INSTALLATION_COMPLETE.
  const pw = (v: string) => `${asRunnerHome} npm_config_cache=/tmp/pw-npm PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT=300000 npx -y playwright@${v}`;
  run(
    'cd /tmp && rm -f /opt/ci/playwright-browsers.txt',
    ...pwBrowsers.flatMap((v) => [
      `${pw(v)} install chromium`,
      `${pw(v)} install --dry-run chromium | sed -n 's/^ *Install location: *//p' >> /opt/ci/playwright-browsers.txt`,
    ]),
    'rm -rf /tmp/pw-npm',
    'sort -u -o /opt/ci/playwright-browsers.txt /opt/ci/playwright-browsers.txt && cat /opt/ci/playwright-browsers.txt',
    'grep -q . /opt/ci/playwright-browsers.txt && while read -r d; do test -f "$d/INSTALLATION_COMPLETE" || { echo "no browser at $d"; exit 1; }; done < /opt/ci/playwright-browsers.txt',
    'du -sh /home/runner/.cache/ms-playwright',
  );
  run(
    // One at a time, each tried twice: all at once, a slow resolver runs one
    // of the downloads out of time.
    'cd /tmp',
    ...T.packageManagers.map((pm) => `{ ${asRunnerHome} COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack install -g ${pm} || ${asRunnerHome} COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack install -g ${pm}; }`),
    ...T.packageManagers.map((pm) => `${asRunnerHome} COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack ${pm} --version`),
    // Without it a project with no packageManager gets corepack's own default, as without the warm cache.
    'rm -f /home/runner/.cache/node/corepack/lastKnownGood.json',
  );
  // setup-bun keeps a ~/.bun/bin/bun whose version is exactly the requested one.
  run(
    'install -d -o runner -g runner /home/runner/.bun /home/runner/.bun/bin',
    'ln -sfn /usr/local/bin/bun /home/runner/.bun/bin/bun && ln -sfn bun /home/runner/.bun/bin/bunx',
    'chown -h runner:runner /home/runner/.bun/bin/bun /home/runner/.bun/bin/bunx',
    `${asRunnerHome} /home/runner/.bun/bin/bun --revision`,
  );

  // The image's own files, unpacked together near the end (bundle.ts): one
  // copy step instead of one per file keeps the template spec small, and
  // nothing before the unpack reads them. Shell scripts go in without their
  // comments (script()), which were most of the bundle.
  const files: BundleFile[] = [
    // The entrypoint the controller starts, and what it sources.
    { path: RUN_JOB, mode: '0755', body: script('run-job.sh') },
    { path: '/opt/ci/run-job.sticky.sh', mode: '0644', body: script('run-job.sticky.sh') },
    { path: '/opt/ci/run-job.archive.sh', mode: '0644', body: script('run-job.archive.sh') },
    // Git warm cache: a no-op unless the controller turns it on for the VM.
    { path: '/opt/ci/run-job.git.sh', mode: '0644', body: script('run-job.git.sh') },
    // Action archive and release caches: likewise off unless turned on. The
    // Node preload and Node wrapper for JavaScript actions' release
    // downloads, used only with CI_RELEASE_REDIRECT=1; the wrapper is built
    // static below, so it runs in container jobs too (the runner mounts its
    // Node there).
    { path: '/opt/ci/run-job.actions.sh', mode: '0644', body: script('run-job.actions.sh') },
    { path: '/opt/ci/release-redirect.cjs', mode: '0644', body: file('release-redirect.cjs') },
    { path: RELEASE_REDIRECT_SRC, mode: '0644', body: file('release-redirect-node.c') },
    // ESLint result cache: the preload and its wiring; a no-op unless the controller lists the VM's repository.
    { path: '/opt/ci/eslint-cache.cjs', mode: '0644', body: file('eslint-cache.cjs') },
    { path: '/opt/ci/run-job.eslint.sh', mode: '0644', body: script('run-job.eslint.sh') },
    // Bakes the seed actions' archives in, below.
    { path: '/opt/ci/bake-actions.sh', mode: '0755', body: script('bake-actions.sh') },
    // TCP buffers and congestion control as on GitHub's runner; run-job.sh applies them.
    { path: '/etc/sysctl.d/60-ci-net.conf', mode: '0644', body: TCP_SYSCTL },
    { path: '/etc/modules-load.d/ci-bbr.conf', mode: '0644', body: TCP_MODULES },
    { path: '/opt/ci/loopback-rcvbuf.py', mode: '0755', body: file('loopback-rcvbuf.py') },
    { path: WAIT_WARM_IMAGES, mode: '0755', body: script('wait-warm-images.sh') },
    // Test analytics: the uploader and the post-job hook (ACTIONS_RUNNER_HOOK_JOB_COMPLETED) that runs it.
    { path: TESTS_UPLOAD, mode: '0755', body: script('../tests/vm/upload.sh') },
    { path: TESTS_JOB_COMPLETED, mode: '0755', body: script('../tests/vm/job-completed.sh') },
    // The runner's docker-buildx, ahead of the real one: passes everything
    // through, and on a VM with a sticky disk gives setup-buildx-action's
    // builder the disk's BuildKit state.
    { path: BUILDX_SHIM, mode: '0755', body: script('docker-buildx-shim.sh') },
    // What is in the image, for the smoke check and for anyone debugging a job.
    { path: IMAGE_JSON, mode: '0644', body: JSON.stringify({
      image, arch, release: rel.version, stamp: stamp ?? null, runner: RUNNER.version, runnerFlavor: RUNNER.flavor,
      node: NODE, bun: BUN, go: GO, gh: GH, supabase: SUPABASE, playwright: PLAYWRIGHT,
      toolchain: { ...T, nodeCache: NODE_CACHE, goCache: GO_CACHE, python: PYTHON_CACHE.map((p) => p.version), rust: 'stable' },
    }) + '\n' },
    ...(rel.version !== '22.04' ? [{ path: '/etc/pip.conf', mode: '0644', body: PIP_CONF }] : []),
  ];
  const b = bundle(files);
  // ~/.docker must stay the runner's: a root-owned buildx dir fails every
  // `docker build` and setup-buildx-action with "permission denied". The shim
  // is the runner's too: setup-buildx-action's `version:` installs over it.
  run('install -d -o runner -g runner /home/runner/.docker /home/runner/.docker/buildx /home/runner/.docker/cli-plugins');
  copy(b.gz, BUNDLE_DST);
  run(`${unpackCmd()} && chown runner:runner ${BUILDX_SHIM}`, `${RUN_JOB} </dev/null; test $? -eq 2`);
  run(`cc -O2 -static -o ${RELEASE_REDIRECT_NODE} ${RELEASE_REDIRECT_SRC}`, `rm -f ${RELEASE_REDIRECT_SRC}`, `chmod 0755 ${RELEASE_REDIRECT_NODE}`);
  // The seed actions' archives, each at its pinned commit; one that does not download is skipped.
  run(`/opt/ci/bake-actions.sh ${ACTION_ARCHIVES} ${ACTION_SEED_ARGS.join(' ')}`);

  // Docker Hub mirror for dockerd (merged into any existing daemon.json) and
  // for BuildKit builders that buildx creates. Both fall back to Docker Hub.
  if (mirror) {
    copy(mirror.daemonJson, '/opt/ci/daemon.mirror.json');
    copy(mirror.buildkitToml, '/home/runner/.docker/buildx/buildkitd.default.toml');
    run(
      'mkdir -p /etc/docker',
      'if [ -s /etc/docker/daemon.json ]; then jq -s ".[0] * .[1]" /etc/docker/daemon.json /opt/ci/daemon.mirror.json > /tmp/daemon.json; '
        + 'else cp /opt/ci/daemon.mirror.json /tmp/daemon.json; fi',
      'install -m 0644 /tmp/daemon.json /etc/docker/daemon.json && rm -f /tmp/daemon.json /opt/ci/daemon.mirror.json',
      'chown -R runner:runner /home/runner/.docker',
      'jq . /etc/docker/daemon.json',
    );
  }
  // The internal CA the mirror's certificate chains to: the system store, for dockerd and curl.
  if (caPem) {
    copy(caPem, CACHE_CA_PATH);
    run('update-ca-certificates');
  }
  // dockerd for `services:` and docker steps.
  steps.push({ op: 'kernel_modules', profile: 'container' });

  // Platinum reuses a template by name, so the name hashes the whole spec,
  // the bundle by its uncompressed tar (bundle.ts: a different zlib cannot
  // rename the template). ImageVersion (GitHub's spelling) is the stamp, or
  // that hash; it is the last step, so it is not part of what it hashes.
  const base = { base_image: `ubuntu:${rel.version}`, steps, ...SIZES };
  const hashed = steps.map((st) => (st.op === 'copy' && st.dst === BUNDLE_DST ? { ...st, content_b64: b.identity } : st));
  const hash = sha8(JSON.stringify({ ...base, steps: hashed }));
  run(`echo 'ImageVersion=${stamp ?? hash}' >> /opt/ci/runner-base.env`);
  const flavor = RUNNER.flavor === 'upstream' ? '' : `${RUNNER.flavor}-`;
  const name = `platinum-runner-${image}-${flavor}${RUNNER.version}-${NODE}-${hash}`;
  if (name.length > TEMPLATE_NAME_MAX) throw new Error(`template name ${name} is over ${TEMPLATE_NAME_MAX} chars`);
  return { image, arch, release: rel.version, name, runner: RUNNER.version, files, spec: { name, version: hash, global: true, ...base } };
}

/** Platinum refuses template names over 64 characters. */
export const TEMPLATE_NAME_MAX = 64;

/** The global template name per OS image key: what image.ts looks up and the build makes. */
export const runnerTemplateName = (image: string): string => recipe(image).name;
