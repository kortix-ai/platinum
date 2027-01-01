// Runners: build-time choices for the runner image (recipe.ts), free of side
// effects so tests check them without building anything.
//
// The Actions runner comes in two flavours. Upstream actions/runner takes the
// job's results URL from the job message and ignores any override, so the
// host's actions/cache service (apps/runner-cache, reached from the VM at the
// bridge gateway) would go unused. The default flavour is upstream plus the
// CUSTOM_ACTIONS_RESULTS_URL override (falcondev-oss/github-actions-runner,
// MIT): run-job.sh writes that variable into the runner's .env once the host
// cache answers, and the runner sends the job's cache calls there.
//
// A Docker Hub mirror (PT_DOCKER_MIRROR) is baked into dockerd's daemon.json
// and BuildKit's default config from the templates next to this file
// (mirrorConfig), with the internal CA its certificate needs (cacheCaPem).
// Those read the two template files and nothing else.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Arch } from './versions';

export type RunnerFlavor = 'upstream' | 'falcondev';

// sha256 per version and architecture, checked against the release's asset
// digests (GitHub shows them on the release page) before being pinned here.
const RUNNERS: Record<RunnerFlavor, { version: string; url: (v: string, arch: Arch) => string; sha256: Record<string, Partial<Record<Arch, string>>> }> = {
  upstream: {
    version: '2.338.0',
    url: (v, arch) => `https://github.com/actions/runner/releases/download/v${v}/actions-runner-linux-${arch}-${v}.tar.gz`,
    sha256: {
      '2.338.0': {
        x64: 'af4b794c1bc41d73d40535e3fe092a39f9679cd8d965954c2aca25a05ca41d32',
        arm64: '628b4a7258487b80c1d3c221095a7ded349f5ae0175fd3dfab708d07428f041b',
      },
    },
  },
  falcondev: {
    version: '2.338.0',
    url: (v, arch) => `https://github.com/falcondev-oss/github-actions-runner/releases/download/v${v}/actions-runner-linux-${arch}-${v}.tar.gz`,
    // Upstream plus the CUSTOM_ACTIONS_RESULTS_URL override. Checked:
    // Runner.Worker.dll and Runner.Listener.dll carry the variable.
    sha256: {
      '2.338.0': {
        x64: '6e7b24b3fffd1ce377f7d2f83a36db4d13fb465ce8da2af88c914d8368312822',
        arm64: '9d42f78d791a67db10e5738b117404ec536492903df4b588f8d89caf79d6e4f6',
      },
    },
  },
};

/** The flavour the images are built with unless PT_RUNNER_FLAVOR says otherwise. */
export const DEFAULT_RUNNER_FLAVOR: RunnerFlavor = 'falcondev';

export type RunnerChoice = { flavor: RunnerFlavor; version: string; url: string; sha256: string };

/**
 * The runner to install. `env` is the build's overrides (PT_RUNNER_FLAVOR,
 * PT_RUNNER_VERSION, PT_RUNNER_URL, PT_RUNNER_SHA256); the control plane
 * names templates with none, so an override is a template of its own name.
 * Throws rather than build an unpinned download.
 */
export function runnerChoice(env: Record<string, string | undefined> = {}, arch: Arch = 'x64'): RunnerChoice {
  const flavor = (env.PT_RUNNER_FLAVOR || DEFAULT_RUNNER_FLAVOR) as RunnerFlavor;
  const r = RUNNERS[flavor];
  if (!r) throw new Error(`PT_RUNNER_FLAVOR must be one of ${Object.keys(RUNNERS).join(', ')}`);
  const version = env.PT_RUNNER_VERSION || r.version;
  const url = env.PT_RUNNER_URL || r.url(version, arch);
  const sha256 = (env.PT_RUNNER_SHA256 || (env.PT_RUNNER_URL ? '' : r.sha256[version]?.[arch]) || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error(`no sha256 pinned for the ${flavor} runner ${version} ${arch} (${url}); set PT_RUNNER_SHA256`);
  }
  if (!/^https:\/\/[^\s'"]+$/.test(url)) throw new Error(`PT_RUNNER_URL must be an https URL: ${url}`);
  return { flavor, version, url, sha256 };
}

/** The first 8 hex of sha256 over the parts, each followed by a NUL. */
export const sha8 = (...parts: Array<string | Buffer>) => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p).update('\0');
  return h.digest('hex').slice(0, 8);
};

/** Where the template installs the internal CA a mirror's certificate chains to (PT_CACHE_CA / PT_CACHE_CA_FILE). */
export const CACHE_CA_PATH = '/usr/local/share/ca-certificates/runner-cache.crt';
const MIRROR_PLACEHOLDER = 'mirror.placeholder.invalid';

/**
 * daemon.json and buildkitd.default.toml for a Docker Hub mirror, from the
 * templates next to this file. `withCa`: the mirror's certificate comes from
 * the template's internal CA. dockerd trusts it through the system store, but
 * a buildx docker-container builder does not see that store, so BuildKit is
 * pointed at the file (buildx copies it into the builder).
 */
export function mirrorConfig(mirror: string, withCa = false): { daemonJson: string; buildkitToml: string } {
  const u = new URL(mirror);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`PT_DOCKER_MIRROR must be http(s): ${mirror}`);
  const base = JSON.parse(readFileSync(join(import.meta.dir, 'daemon.json'), 'utf8')) as Record<string, unknown>;
  // dockerd only talks plain http to a registry it is told is insecure.
  const insecure = u.protocol === 'http:' ? { 'insecure-registries': [u.host] } : {};
  const daemonJson = JSON.stringify({ ...base, 'registry-mirrors': [u.origin], ...insecure }, null, 2) + '\n';
  const toml = readFileSync(join(import.meta.dir, 'buildkitd.default.toml'), 'utf8');
  if (!toml.includes(MIRROR_PLACEHOLDER)) throw new Error(`buildkitd.default.toml changed: no ${MIRROR_PLACEHOLDER} placeholder`);
  // BuildKit's mirrors are hosts, and plain http needs `http = true` on that host.
  let buildkitToml = toml.replaceAll(MIRROR_PLACEHOLDER, u.host);
  if (u.protocol === 'http:') buildkitToml += `\n[registry."${u.host}"]\n  http = true\n`;
  else if (withCa) buildkitToml += `\n[registry."${u.host}"]\n  ca = ["${CACHE_CA_PATH}"]\n`;
  return { daemonJson, buildkitToml };
}

/** An internal CA certificate, refusing anything that is not one (a private key, say). */
export function readCa(path: string): string {
  return checkCa(readFileSync(path, 'utf8'), path);
}

function checkCa(pem: string, from: string): string {
  if (!/^-----BEGIN CERTIFICATE-----$/m.test(pem) || /PRIVATE KEY/.test(pem)) throw new Error(`${from} is not a PEM certificate`);
  return pem;
}

/**
 * The internal CA a mirror's certificate chains to (public): PT_CACHE_CA, the
 * PEM itself (`\n` for newlines), else the file PT_CACHE_CA_FILE. Null: none.
 */
export function cacheCaPem(env: Record<string, string | undefined> = {}): string | null {
  const inline = env.PT_CACHE_CA?.replaceAll('\\n', '\n').trim();
  if (inline) return checkCa(`${inline}\n`, 'PT_CACHE_CA');
  return env.PT_CACHE_CA_FILE ? readCa(env.PT_CACHE_CA_FILE) : null;
}

/**
 * Whether an https mirror can only be trusted through the internal CA: an IP
 * address or a name no public CA issues for. A template baking such a mirror
 * without the CA fails TLS on every pull and silently goes to Docker Hub.
 */
export function needsInternalCa(mirror: string): boolean {
  const u = new URL(mirror);
  if (u.protocol !== 'https:') return false;
  const h = u.hostname.replace(/^\[|\]$/g, '');
  return /^[0-9.]+$/.test(h) || h.includes(':') || /\.(int|internal|local|lan|test)$/.test(h);
}
