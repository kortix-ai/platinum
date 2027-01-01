// A session's image: the agent's own sandbox image with the worker added. A
// session's differences are its agent version (fetched at boot) and its state
// volume; its image depends only on the agent's `sandbox.image` and `setup`.
// The spec is content-addressed (inline image specs dedupe to one template per
// hash, docs/declarative-builder), so each distinct image is built once per
// worker release and every later session boots the cached template.

import { WORKER_BUNDLE_DIGEST, WORKER_JS_B64, WORKER_PACKAGE_JSON_B64 } from './workerImage.generated';

export const WORKER_PORT = 7700;
export const WORKER_STATE_DIR = '/state';
export const WORKER_DIR = '/opt/pi-worker';
/** The unprivileged user the agent's tools run as. */
export const AGENT_USER = 'agent';
const AGENT_UID = 1100;
// Pinned: the template build refuses floating tags.
export const BUN_VERSION = '1.3.14';
/** The default image: Debian with Bun, plus what a coding agent reaches for. */
export const DEFAULT_AGENT_BASE_IMAGE = `oven/bun:${BUN_VERSION}`;
const DEFAULT_PACKAGES = [
  'git', 'curl', 'ca-certificates', 'openssh-client', 'ripgrep', 'fd-find', 'jq', 'unzip', 'zip', 'procps', 'less', 'file',
  'build-essential', 'python3', 'python3-pip', 'python3-venv', 'nodejs', 'npm',
];

/**
 * Bumped when the spec changes in a field its content hash leaves out (sizes,
 * which become the template's minimums), so no session boots a template cached
 * from the old spec.
 */
const IMAGE_LAYOUT = '2';

/** A session's sandbox size when the agent names none: big enough to build and test a real project. */
export const DEFAULT_SIZE = { cpu: 2, ram_mb: 4096, disk_gb: 10 };

const HEALTH = `bun -e "fetch('http://127.0.0.1:${WORKER_PORT}/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"`;

// An image that has no Bun gets it from the official installer. apt or apk
// brings what the installer needs; an image with neither must already have
// Bun on its PATH.
// The worker is compiled with the pinned Bun: an image's own may be too old to.
// An image without one gets it for good; one with another keeps its own.
const BUILD_BUN = '/opt/pt-build-bun';
const ENSURE_BUN = [
  'set -e',
  'if ! command -v bun >/dev/null 2>&1; then',
  '  if command -v apt-get >/dev/null 2>&1; then apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends curl unzip ca-certificates bash && rm -rf /var/lib/apt/lists/*;',
  '  elif command -v apk >/dev/null 2>&1; then apk add --no-cache curl unzip ca-certificates bash libstdc++ libgcc;',
  '  fi',
  `  curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash -s "bun-v${BUN_VERSION}"`,
  `elif [ "$(bun --version)" != "${BUN_VERSION}" ]; then`,
  // Its own bun fetches it, from npm: no curl or package mirror needed.
  `  mkdir -p ${BUILD_BUN}/bin && cd ${BUILD_BUN} && echo '{}' > package.json && bun add bun@${BUN_VERSION}`,
  // One build per libc and CPU level comes down: the one that runs here.
  `  for b in node_modules/@oven/*/bin/bun; do if [ "$($b --version 2>/dev/null || true)" = "${BUN_VERSION}" ]; then cp "$b" bin/bun; break; fi; done`,
  '  bin/bun --version',
  'fi',
  'bun --version',
].join('\n');

// The user the tools run as, and its working directory. setpriv (util-linux)
// drops to it; useradd on Debian-like images, adduser on Alpine.
function agentUser(cwd: string) {
  return [
    'set -e',
    `if ! id -u ${AGENT_USER} >/dev/null 2>&1; then`,
    `  if command -v useradd >/dev/null 2>&1; then useradd -m -u ${AGENT_UID} -s /bin/bash ${AGENT_USER} 2>/dev/null || useradd -m -s /bin/sh ${AGENT_USER};`,
    `  else adduser -D -u ${AGENT_UID} -s /bin/sh ${AGENT_USER}; fi`,
    'fi',
    'command -v setpriv >/dev/null 2>&1 || { command -v apk >/dev/null 2>&1 && apk add --no-cache setpriv; } || { echo "the image needs setpriv (util-linux)" >&2; exit 1; }',
    `mkdir -p '${cwd}' && chown ${AGENT_USER}: '${cwd}'`,
  ].join('\n');
}

// One executable with PI in it and its bytecode, made when the image is built.
// Started from its packages the worker read 15,000 small files from a cold
// disk on every boot. PI in an executable hands its own modules to the
// extensions it loads, so nothing needs node_modules afterwards. PI's image
// resizing runs in a worker thread of its own entry point and reads its wasm
// from beside the executable.
const PI = './node_modules/@earendil-works/pi-coding-agent/dist';
const COMPILE_WORKER = [
  'set -e',
  `cd ${WORKER_DIR}`,
  `if [ -x ${BUILD_BUN}/bin/bun ]; then PATH=${BUILD_BUN}/bin:$PATH; fi`,
  'bun install --production',
  `bun build --compile --bytecode --format=esm --minify-syntax --no-compile-autoload-bunfig --no-compile-autoload-dotenv ./worker.js ${PI}/utils/image-resize-worker.js --outfile pi-worker`,
  'cp node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm .',
  `rm -rf node_modules worker.js "$HOME/.bun/install/cache" ${BUILD_BUN}`,
].join('\n');

export interface SessionImage {
  /** An OCI image; absent for the default agent image. */
  image?: string;
  setup: string[];
  cwd: string;
}

export function sessionImageSpec(s: SessionImage) {
  const base = s.image
    ? [{ op: 'run', cmd: ENSURE_BUN }]
    : [{ op: 'run', cmd: `apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ${DEFAULT_PACKAGES.join(' ')} && ln -sf /usr/bin/fdfind /usr/local/bin/fd && rm -rf /var/lib/apt/lists/*` }];
  return {
    base_image: s.image ?? DEFAULT_AGENT_BASE_IMAGE,
    steps: [
      ...base,
      ...s.setup.map((cmd) => ({ op: 'run', cmd })),
      { op: 'run', cmd: agentUser(s.cwd) },
      { op: 'env', key: 'PI_WORKER_IMAGE_LAYOUT', value: IMAGE_LAYOUT },
      { op: 'env', key: 'PI_WORKER_BUNDLE', value: WORKER_BUNDLE_DIGEST },
      { op: 'copy', content_b64: WORKER_PACKAGE_JSON_B64, dst: `${WORKER_DIR}/package.json` },
      { op: 'copy', content_b64: WORKER_JS_B64, dst: `${WORKER_DIR}/worker.js` },
      { op: 'run', cmd: COMPILE_WORKER },
    ],
    entrypoint: `cd ${WORKER_DIR} && PI_WORKER_STATE_DIR=${WORKER_STATE_DIR} PI_WORKER_PORT=${WORKER_PORT} PI_WORKER_RUN_AS=${AGENT_USER} exec ./pi-worker`,
    ready_cmd: HEALTH,
    // No default_cpu / default_ram_mb: a template's defaults are also its
    // minimums, and each session passes its own size (sessionSize).
  };
}
