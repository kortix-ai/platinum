// Deploy to Platinum: a public GitHub repository's platinum.json, read at one
// commit and turned into the exact requests that start it.
//
// GET /v1/deploy/plan is the only place the manifest is parsed. The /deploy
// page, `pt deploy` and an agent all read this plan and send its requests to
// the routes that already exist (POST /v1/secrets, POST /v1/sandboxes, POST
// /v1/sandboxes/:id/expose), so quotas, billing, audit and every refusal are
// those routes' own. The repository and its manifest are untrusted input: the
// plan names only fields this file allows, reads only github.com and
// raw.githubusercontent.com, and changes nothing.

import { z } from 'zod';
import { readRef, GitSourceError } from './apps/git';
import { ALIAS_RE, parseAllow } from './api/secrets';
import { placeholderEnvNameRefusal } from './orgSecrets/placeholderEnv';
import { floatingImageRefusal } from './imageTag';
import { cfgNumber, K } from './config';

/** The file a repository adds to be deployable. */
export const MANIFEST_FILE = 'platinum.json';
/** A manifest is a few hundred bytes; anything near this is not one. */
const MANIFEST_MAX_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 8_000;
/** A private link that lasts as long as one can (POST /v1/sandboxes/:id/expose ttl_seconds max). */
export const LINK_TTL_SECONDS = 31_536_000;
const DEFAULTS = { cpu: 1, ram_mb: 1024, disk_gb: 4, sleep_after_minutes: 10 } as const;

/** Why a plan could not be made, as a status and a code the clients show. */
export class PlanError extends Error {
  constructor(
    public status: 400 | 404 | 422 | 502 | 503,
    public code: 'invalid_repo' | 'repo_not_found' | 'ref_not_found' | 'manifest_missing' | 'manifest_invalid' | 'github_unreachable' | 'busy',
    message: string,
    public issues?: { path: string; message: string }[],
  ) { super(message); }
}

// GitHub's own rules: an owner is 1-39 of [A-Za-z0-9-], not starting with -;
// a repository name is [A-Za-z0-9._-], and never "." or "..".
const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const REF_RE = /^(?![-/.])(?!.*(?:\.\.|\/\/|@\{|\.lock(?:\/|$)))[A-Za-z0-9._\/-]{1,200}(?<![/.])$/;
// No segment starts with -: the page prints `pt deploy … --dir <dir>`, and a -flag there would be read as a flag.
const DIR_SEGMENT_RE = /^(?!\.{1,2}$)(?!-)[A-Za-z0-9._-]{1,100}$/;

/** `owner/name` or its github.com URL, as `owner/name`. */
export function parseRepo(raw: string | undefined | null): { owner: string; name: string } {
  const s = String(raw ?? '').trim()
    .replace(/^https:\/\/github\.com\//i, '')
    .replace(/(?:\.git)?\/*$/, '');
  const [owner, name, ...rest] = s.split('/');
  if (rest.length || !owner || !name || !OWNER_RE.test(owner) || !NAME_RE.test(name) || name === '.' || name === '..') {
    throw new PlanError(400, 'invalid_repo', 'repo must be a GitHub repository as owner/name, for example kubet/kap');
  }
  return { owner, name };
}

/**
 * A branch or a tag; blank is the default branch. Never a commit: raw.githubusercontent.com serves a fork's or
 * a pull request's commit under the upstream repository's name, so a link with a commit could show
 * "Deploy owner/name" over a stranger's manifest. A branch or tag is one only the repository's writers make.
 */
export function parseRef(raw: string | undefined | null): string | undefined {
  const s = String(raw ?? '').trim();
  if (!s) return undefined;
  if (!REF_RE.test(s) || /^[0-9a-f]{40}$/i.test(s)) throw new PlanError(400, 'invalid_repo', 'ref must be a branch or a tag of the repository');
  return s;
}

/** A folder of the repository that holds platinum.json; blank is its root. */
export function parseDir(raw: string | undefined | null): string | undefined {
  const s = String(raw ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!s) return undefined;
  const parts = s.split('/');
  if (parts.length > 10 || !parts.every((p) => DIR_SEGMENT_RE.test(p))) {
    throw new PlanError(400, 'invalid_repo', 'dir must be a folder of the repository, such as apps/web');
  }
  return parts.join('/');
}

const host = z.string().min(1).max(253);
const EnvKey = z.string().regex(ALIAS_RE, 'an environment variable name: letters, digits and _, not starting with a digit')
  .refine((k) => !k.includes('-'), 'an environment variable name has no -');

/** platinum.json. Unknown fields are refused, so a typo is reported, not ignored. */
export const ManifestZ = z.object({
  $schema: z.string().max(200).optional(),
  name: z.string().regex(/^[a-z][a-z0-9-]{0,29}$/, 'lowercase letters, digits and -, starting with a letter, at most 30').optional(),
  description: z.string().max(300).optional(),
  image: z.string().min(1).max(256).regex(/^[^\s\p{Cc}\p{Cf}]+$/u, 'an image reference has no spaces or control characters')
    .superRefine((ref, ctx) => { const no = floatingImageRefusal(ref); if (no) ctx.addIssue({ code: 'custom', message: no.error }); }),
  port: z.number().int().min(1).max(65535),
  // The command the sandbox runs at boot instead of the image's own CMD (a template's `entrypoint`).
  command: z.string().min(1).max(4096).regex(/^[^\0]*$/, 'no NUL characters').optional(),
  cpu: z.number().int().min(1).max(16).optional(),
  ram_mb: z.number().int().min(256).max(32768).optional(),
  disk_gb: z.number().int().min(1).max(100).optional(),
  sleep_after_minutes: z.number().int().min(0).max(1440).optional(),
  env: z.record(EnvKey, z.string().max(4096)).refine((e) => Object.keys(e).length <= 64, 'at most 64 variables').optional(),
  secrets: z.array(z.object({
    // At most 28 characters: the secret's name is the sandbox's (≤ 35) and this, in at most 64.
    env: EnvKey.refine((k) => k.length <= 28, 'at most 28 characters').superRefine((k, ctx) => {
      const no = placeholderEnvNameRefusal(k);
      if (no) ctx.addIssue({ code: 'custom', message: no });
    }),
    hosts: z.array(host).min(1).max(16),
    description: z.string().max(200).optional(),
    optional: z.boolean().optional(),
  }).strict()).max(16).optional(),
  residential_proxy: z.object({
    country: z.string().regex(/^[a-z]{2}$/, 'a two-letter country code in lowercase, such as us').optional(),
    // The sandbox's own defaults take room in the same list (residential bypass, at most 64 together).
    bypass: z.array(host).max(32).optional(),
  }).strict().optional(),
}).strict().superRefine((m, ctx) => {
  const seen = new Set<string>();
  (m.secrets ?? []).forEach((s, i) => {
    // Secret names are lowercase: OPENAI_KEY and openai_key would be one secret.
    if (seen.has(s.env.toLowerCase())) ctx.addIssue({ code: 'custom', path: ['secrets', i, 'env'], message: `${s.env} is listed twice` });
    seen.add(s.env.toLowerCase());
    if (m.env && s.env in m.env) ctx.addIssue({ code: 'custom', path: ['secrets', i, 'env'], message: `${s.env} is also in env: a key is a secret or a value, not both` });
    try { parseAllow(s.hosts); } catch (e) { ctx.addIssue({ code: 'custom', path: ['secrets', i, 'hosts'], message: (e as Error).message }); }
  });
});
export type Manifest = z.infer<typeof ManifestZ>;

export type DeployPlan = {
  repo: string; ref: string | null; commit: string; dir: string | null;
  manifest_url: string; source_url: string;
  name: string; description: string | null;
  image: string; command: string | null; port: number; cpu: number; ram_mb: number; disk_gb: number; sleep_after_minutes: number;
  env: Record<string, string>;
  secrets: { env: string; hosts: string[]; description: string | null; optional: boolean }[];
  residential_proxy: { country: string | null; bypass: string[] } | null;
  /** USD at list price: while it runs, and per month while it sleeps (its disk only). */
  estimate: { running_usd_per_hour: number; asleep_usd_per_month: number };
  /** POST /v1/sandboxes, less `name` and `secrets`, which the client adds. */
  sandbox: Record<string, unknown>;
  /** POST /v1/sandboxes/:id/expose once it runs: a private link. */
  expose: { port: number; ttl_seconds: number };
};

const HOURS_PER_MONTH = 730;
const round = (usd: number) => Math.round(usd * 10_000) / 10_000;

/** A validated manifest as the plan, at one commit. Pure. */
export function planOf(m: Manifest, at: { owner: string; name: string; ref?: string; commit: string; dir?: string }): DeployPlan {
  const repo = `${at.owner}/${at.name}`;
  const cpu = m.cpu ?? DEFAULTS.cpu, ram_mb = m.ram_mb ?? DEFAULTS.ram_mb, disk_gb = m.disk_gb ?? DEFAULTS.disk_gb;
  const sleep = m.sleep_after_minutes ?? DEFAULTS.sleep_after_minutes;
  const residential = m.residential_proxy ? { country: m.residential_proxy.country ?? null, bypass: m.residential_proxy.bypass ?? [] } : null;
  const path = at.dir ? `${at.dir}/${MANIFEST_FILE}` : MANIFEST_FILE;
  // µ$ per second and per GB-hour, the meters' own prices (billing.md).
  const runningPerHour = (cpu * cfgNumber(K.CPU_PRICE) + (ram_mb / 1024) * cfgNumber(K.RAM_PRICE)) * 3600 / 1e6
    + disk_gb * cfgNumber(K.STORAGE_PRICE) / 1e6;
  return {
    repo, ref: at.ref ?? null, commit: at.commit, dir: at.dir ?? null,
    manifest_url: `https://github.com/${repo}/blob/${at.commit}/${path}`,
    source_url: `https://github.com/${repo}/tree/${at.commit}${at.dir ? `/${at.dir}` : ''}`,
    name: m.name ?? (at.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^[^a-z]+|-+$/g, '').slice(0, 30) || 'app'),
    description: m.description ?? null,
    image: m.image, command: m.command ?? null, port: m.port, cpu, ram_mb, disk_gb, sleep_after_minutes: sleep,
    env: m.env ?? {},
    secrets: (m.secrets ?? []).map((s) => ({ env: s.env, hosts: parseAllow(s.hosts), description: s.description ?? null, optional: !!s.optional })),
    residential_proxy: residential,
    estimate: { running_usd_per_hour: round(runningPerHour), asleep_usd_per_month: round(disk_gb * cfgNumber(K.STORAGE_PRICE) * HOURS_PER_MONTH / 1e6) },
    sandbox: {
      image: { base_image: m.image, ...(m.command ? { entrypoint: m.command } : {}) },
      cpu, ram_mb, disk_gb,
      auto_stop_minutes: sleep,
      ...(Object.keys(m.env ?? {}).length ? { env: m.env } : {}),
      ...(residential ? { network: { residential_proxy: { ...(residential.country ? { country: residential.country } : {}), ...(residential.bypass.length ? { bypass: residential.bypass } : {}) } } } : {}),
      metadata: { deploy: { repo, commit: at.commit, ...(at.dir ? { dir: at.dir } : {}) } },
    },
    expose: { port: m.port, ttl_seconds: LINK_TTL_SECONDS },
  };
}

/** platinum.json as the repository holds it at `commit`: text, or null when there is none. */
async function fetchManifest(owner: string, name: string, commit: string, dir: string | undefined): Promise<string | null> {
  const path = dir ? `${dir}/${MANIFEST_FILE}` : MANIFEST_FILE;
  let res: Response;
  try {
    res = await fetch(`https://raw.githubusercontent.com/${owner}/${name}/${commit}/${path}`, {
      redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { 'user-agent': 'Platinum-Deploy' },
    });
  } catch (e: any) {
    throw new PlanError(502, 'github_unreachable', `GitHub could not be reached: ${e?.name === 'TimeoutError' ? 'no answer in time' : 'the request failed'}`);
  }
  if (res.status === 404) { void res.body?.cancel().catch(() => {}); return null; }
  if (!res.ok) { void res.body?.cancel().catch(() => {}); throw new PlanError(502, 'github_unreachable', `GitHub answered ${res.status}`); }
  // Counted as read, after decoding: content-length is the compressed size, and a small gzip can hold a lot.
  const reader = res.body!.getReader(), parts: Uint8Array[] = [];
  let read = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((read += value.length) > MANIFEST_MAX_BYTES) throw tooBig();
      parts.push(value);
    }
  } finally { void reader.cancel().catch(() => {}); }
  return new TextDecoder().decode(Buffer.concat(parts));
}
const tooBig = () => new PlanError(422, 'manifest_invalid', `${MANIFEST_FILE} is larger than ${MANIFEST_MAX_BYTES / 1024} KiB`);

/** Parse and validate a manifest's text, with every problem it has. */
export function readManifest(text: string): Manifest {
  let raw: unknown;
  try { raw = JSON.parse(text); }
  catch (e) { throw new PlanError(422, 'manifest_invalid', `${MANIFEST_FILE} is not valid JSON: ${(e as Error).message.slice(0, 200)}`); }
  const r = ManifestZ.safeParse(raw);
  if (r.success) return r.data;
  // Kept for an hour per commit, so bounded: the first 10 problems, each cut short.
  const all = r.error.issues, issues = all.slice(0, 10).map((i) => ({ path: (i.path.join('.') || '(root)').slice(0, 100), message: i.message.slice(0, 200) }));
  const more = all.length > issues.length ? `; and ${all.length - issues.length} more` : '';
  throw new PlanError(422, 'manifest_invalid', `${MANIFEST_FILE} has ${all.length} problem${all.length === 1 ? '' : 's'}: ${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}${more}`, issues);
}

// A commit's manifest never changes, so its plan is kept; a branch moves, so its commit is kept briefly. A ref that
// is not there is kept briefly too: reading it again means reading the whole ref list again.
const REF_TTL_MS = 60_000, PLAN_TTL_MS = 60 * 60_000, CACHE_MAX = 2_000;
/** GitHub reads in flight at once on this node: past it the plan answers 503 busy, never queues. */
const READS_MAX = 16;
let reading = 0;
const refs = new Map<string, { sha?: string; error?: PlanError; until: number }>();
const plans = new Map<string, { plan?: DeployPlan; error?: PlanError; until: number }>();
function keep<V>(m: Map<string, V>, k: string, v: V) { if (m.size >= CACHE_MAX) m.delete(m.keys().next().value as string); m.set(k, v); }

async function github<T>(read: () => Promise<T>): Promise<T> {
  if (reading >= READS_MAX) throw new PlanError(503, 'busy', 'too many repositories are being read right now; try again in a few seconds');
  reading++;
  try { return await read(); } finally { reading--; }
}

/** The plan for a repository at a branch or tag (the default branch when none), resolved to its commit. */
export async function readPlan(q: { repo?: string | null; ref?: string | null; dir?: string | null }, now = Date.now()): Promise<DeployPlan> {
  const { owner, name } = parseRepo(q.repo);
  const ref = parseRef(q.ref), dir = parseDir(q.dir);
  // GitHub's owner and repository names ignore case; refs and paths do not.
  const repoKey = `${owner}/${name}`.toLowerCase();
  const rk = `${repoKey}@${ref ?? ''}`, hit = refs.get(rk);
  let commit: string;
  if (hit && hit.until > now) {
    if (hit.error) throw hit.error;
    commit = hit.sha!;
  } else {
    try { commit = (await github(() => readRef(`https://github.com/${owner}/${name}`, ref))).sha; }
    catch (e) {
      if (!(e instanceof GitSourceError)) throw e;
      if (e.code === 'git_unreachable') throw new PlanError(502, 'github_unreachable', e.message.slice(0, 300));
      const err = e.code === 'ref_not_found' ? new PlanError(400, 'ref_not_found', e.message.slice(0, 300))
        : new PlanError(400, 'repo_not_found', `${owner}/${name} is not a public GitHub repository`);
      keep(refs, rk, { error: err, until: now + REF_TTL_MS });
      throw err;
    }
    keep(refs, rk, { sha: commit, until: now + REF_TTL_MS });
  }
  const pk = `${repoKey}@${commit}:${dir ?? ''}:${ref ?? ''}`, kept = plans.get(pk);
  if (kept && kept.until > now) { if (kept.error) throw kept.error; return kept.plan!; }
  try {
    const text = await github(() => fetchManifest(owner, name, commit, dir));
    if (text === null) {
      throw new PlanError(404, 'manifest_missing',
        `${owner}/${name} has no ${dir ? `${dir}/` : ''}${MANIFEST_FILE} at ${commit.slice(0, 12)}: add one to make it deployable (https://platinum.dev/docs/deploy-button)`);
    }
    const plan = planOf(readManifest(text), { owner, name, ref, commit, dir });
    keep(plans, pk, { plan, until: now + PLAN_TTL_MS });
    return plan;
  } catch (e) {
    // A missing or invalid manifest at a commit stays so; GitHub being down or busy does not.
    if (e instanceof PlanError && e.status !== 502 && e.status !== 503) keep(plans, pk, { error: e, until: now + PLAN_TTL_MS });
    throw e;
  }
}

/** Test seam: forget every kept answer. */
export function forgetPlans(): void { refs.clear(); plans.clear(); }
