// Runners: warm per-repository templates, the pure half: what goes into one,
// its content-addressed name, and the runners.caches `warm` settings. The
// leader builds them (warm.ts) only from a default-branch (or configured
// branch) commit; the name changes exactly when an input changes, so an
// unchanged repository never rebuilds.
//
// What a warm template is: the promoted runner image plus one layer,
// prebake.sh running `pnpm fetch --frozen-lockfile` from the branch's
// lockfile into WARM_STORE_DIR and, when the repository has WARM_IMAGES_FILE,
// copying the images it lists into WARM_IMAGES_DIR. run-job.sh points pnpm at
// the store and loads the images into the job's Docker daemon only when those
// directories exist, so every other template, repository and job is unchanged.
// It is the org's own template, never a global one, and holds no credential:
// .npmrc goes in without its auth lines and the images are public pulls.

import { createHash } from 'node:crypto';
import { runnerCaches } from '../caches';

/** Where a warm template keeps the repository's pnpm store (run-job.sh WARM_STORE). On the root disk, as the job's workspace is, so `pnpm install` hardlinks from it. */
export const WARM_STORE_DIR = '/opt/ci/warm/pnpm-store';
/** The files `pnpm fetch` reads, from the repository root. Only the lockfile is required. */
export const WARM_INPUT_FILES = ['pnpm-lock.yaml', 'package.json', 'pnpm-workspace.yaml', '.npmrc'] as const;
/**
 * The repository's own list of Docker images to bake into its warm template
 * (optional): one reference per line, `#` starts a comment. Read at the warm
 * branch like the lockfile; its blob sha is part of the template's name.
 */
export const WARM_IMAGES_FILE = '.github/runner-images.txt';
/** At most this many images per warm template; the lines after the cap are skipped. */
export const MAX_WARM_IMAGES = 16;
/** Where prebake.sh leaves the images (OCI archives) and run-job.sh loads them from. */
export const WARM_IMAGES_DIR = '/opt/ci/warm/images';
/** What prebake.sh baked: one `ok <ref>` or `skipped <ref>` line each; the warm boot check reads it. */
export const WARM_IMAGES_LIST = '/opt/ci/warm/images.txt';

export type WarmConfig = {
  on: boolean;
  /** GitHub repository id -> the image keys it has a warm template for. */
  repos: Map<number, Set<string>>;
  /** Repository id -> the branch its store is built from, when not the default one. */
  branches: Map<number, string>;
  /** The store plus the images may not exceed this (the build fails); also what a warm VM's disk grows by (x 1.05). */
  maxGb: number;
  /** At most one build per (repository, image) this often, however often the lockfile changes. */
  minIntervalMs: number;
};

/** runners.caches `warm` (config.ts RunnerCaches), as the warm loop and the controller read it. */
export function warmConfig(): WarmConfig {
  const w = runnerCaches().warm;
  return {
    on: w.on,
    repos: new Map(Object.entries(w.repos).map(([id, images]) => [Number(id), new Set(images)])),
    branches: new Map(Object.entries(w.branches).map(([id, b]) => [Number(id), b])),
    maxGb: w.maxGb,
    minIntervalMs: w.minHours * 3600_000,
  };
}

/** What a VM booted from a warm template gets on top of its label's disk: room for the store and the loaded images. */
export const warmDiskGb = (cfg: Pick<WarmConfig, 'maxGb'>) => Math.ceil(cfg.maxGb * 1.05);

/**
 * The runner_images key of an org's warm template for one repository and
 * image: by GitHub's repository id, so a renamed repository keeps its
 * template and a new repository that takes an old name never gets it.
 */
export const warmKey = (orgId: string, repoId: number, image: string) => `warm:${orgId}:${repoId}:${image}`;
export const isWarmKey = (key: string) => key.startsWith('warm:');
export function parseWarmKey(key: string): { orgId: string; repoId: number; image: string } | null {
  const m = /^warm:([^:]+):([0-9]+):([^:]+)$/.exec(key);
  return m ? { orgId: m[1]!, repoId: Number(m[2]), image: m[3]! } : null;
}

const sha8 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 8);

/** platinum-warm-<repo id>-<image>-<runner version>-<sha8(inputs)>: the base template, the input files' blob shas, the prebake script. */
export function warmTemplateName(i: { repoId: number; image: string; runnerVersion: string; parts: unknown[] }): string {
  return `platinum-warm-${i.repoId}-${i.image}-${i.runnerVersion}-${sha8(JSON.stringify(i.parts))}`;
}

/** Environment for prebake.sh (warm.ts warmRecipe runs it with this). */
export function prebakeEnv(i: { repoDir: string; storeDir: string; maxGb: number; images?: string[]; imagesDir?: string }): Record<string, string> {
  const env: Record<string, string> = { REPO_DIR: i.repoDir, PNPM: '1', STORE_DIR: i.storeDir, MAX_GB: String(i.maxGb) };
  // Space-separated: a reference has no whitespace (parseImagesFile), and the step stays one line.
  if (i.images?.length) {
    env.PREBAKE_IMAGES = i.images.join(' ');
    if (i.imagesDir) env.IMAGES_DIR = i.imagesDir;
  }
  return env;
}

// Docker's reference grammar (distribution/reference), lowercase only:
// [domain[:port]/]path[:tag][@sha256:digest]. A domain needs a dot or is localhost.
const PATH_COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const DOMAIN = '(?:localhost|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?::[0-9]{1,5})?';
const NAME = `(?:${DOMAIN}/)?${PATH_COMPONENT}(?:/${PATH_COMPONENT})*`;
const TAG = '[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}';
const DIGEST = 'sha256:[a-f0-9]{64}';
/** name:tag or name:tag@sha256:<digest>. */
export const IMAGE_REF = new RegExp(`^${NAME}:(${TAG})(@${DIGEST})?$`);
const DIGEST_ONLY = new RegExp(`^${NAME}@${DIGEST}$`);

/** Why a line of WARM_IMAGES_FILE is not baked, or null when it is a reference prebake.sh can bake. */
export function imageRefProblem(ref: string): string | null {
  if (ref.length > 255) return 'longer than 255 characters';
  // `docker load` restores tags, not registry digests: an image named only by digest would be baked and never found.
  if (DIGEST_ONLY.test(ref)) return 'a digest alone is never found after loading; write name:tag@sha256:<digest>';
  const m = IMAGE_REF.exec(ref);
  if (!m) return 'not an image reference (registry/name:tag or registry/name:tag@sha256:<digest>, lowercase)';
  if (m[1] === 'latest' && !m[2]) return 'the tag latest moves; pin a version or add @sha256:<digest>';
  return null;
}

/**
 * WARM_IMAGES_FILE: the references to bake, in file order, and the lines
 * skipped (with why). Blank lines and `#` comments are ignored; a line that is
 * not a reference, a repeat, or a line past MAX_WARM_IMAGES is skipped, never
 * failing the build.
 */
export function parseImagesFile(text: string | null | undefined): { images: string[]; skipped: Array<{ line: number; text: string; why: string }> } {
  const images: string[] = [];
  const skipped: Array<{ line: number; text: string; why: string }> = [];
  (text ?? '').split('\n').forEach((raw, i) => {
    const ref = raw.replace(/#.*/, '').trim();
    if (!ref) return;
    const why = imageRefProblem(ref)
      ?? (images.includes(ref) ? 'listed twice' : null)
      ?? (images.length >= MAX_WARM_IMAGES ? `over the limit of ${MAX_WARM_IMAGES} images` : null);
    if (why) skipped.push({ line: i + 1, text: ref.slice(0, 300), why });
    else images.push(ref);
  });
  return { images, skipped };
}

/** .npmrc without credentials: a template is shared by every job of the repository and must hold no secret. */
export const npmrcWithoutAuth = (text: string) =>
  text.split('\n').filter((l) => !/(_auth|_authToken|_password|username|certfile|keyfile|\$\{)/i.test(l)).join('\n');

/** At most this many patch files go into a warm template's inputs. */
export const MAX_PATCH_FILES = 64;

/** A clean relative path inside the repository (no absolute, no `..`, no odd characters). */
export const safeRepoPath = (p: string) =>
  /^[A-Za-z0-9@._+-][A-Za-z0-9@._+/-]*$/.test(p) && !p.split('/').some((s) => s === '..' || s === '' || s === '.');

/**
 * The patch files pnpm needs to accept the lockfile (`pnpm fetch` fails with
 * ERR_PNPM_PATCH_NOT_FOUND without them): package.json's
 * pnpm.patchedDependencies (pnpm 7-9) and pnpm-workspace.yaml's
 * patchedDependencies (pnpm 10). Only clean relative paths; capped.
 */
export function patchFiles(packageJson: string | null | undefined, workspaceYaml: string | null | undefined): string[] {
  const out = new Set<string>();
  try {
    const pd = (JSON.parse(packageJson ?? '{}') as { pnpm?: { patchedDependencies?: Record<string, unknown> } }).pnpm?.patchedDependencies ?? {};
    for (const v of Object.values(pd)) if (typeof v === 'string') out.add(v);
  } catch { /* not JSON: no patches from it */ }
  // The block under a top-level `patchedDependencies:`: indented `key: value` lines.
  const lines = (workspaceYaml ?? '').split('\n');
  const at = lines.findIndex((l) => /^patchedDependencies:\s*$/.test(l));
  if (at >= 0) {
    for (const l of lines.slice(at + 1)) {
      if (/^\S/.test(l)) break;
      const m = /^\s+(?:'[^']*'|"[^"]*"|[^:\s]+(?::[^:\s]+)?):\s*['"]?([^'"#\s]+)['"]?\s*(?:#.*)?$/.exec(l);
      if (m) out.add(m[1]!);
    }
  }
  return [...out].map((p) => p.replace(/^\.\//, '')).filter(safeRepoPath).sort().slice(0, MAX_PATCH_FILES);
}
