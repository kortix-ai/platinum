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

import { createHash } from 'node:crypto';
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
