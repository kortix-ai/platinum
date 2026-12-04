// Runners as compute: the `runner` shorthand on POST /v1/sandboxes, and the
// create's `ttl_seconds`. Both wrap the sandbox create (api/sandboxes.ts POST /)
// rather than live inside it: the create itself is unchanged, so every rule it
// applies (scopes, the credit gate, quotas, org caps, placement, metering,
// audit) applies to a runner VM exactly as to any sandbox.
//
//   before   the body is read once (capped as the create caps it), the caller's
//            reserved `metadata.runner` is dropped, ttl_seconds is checked, and
//            a body with `runner` is expanded into an ordinary create: the
//            promoted runner template for its image, its size's cpu/ram/disk
//            (labels.ts sizeFor), runners.host_pool with fallback to the
//            general fleet, no auto stop/archive/backups, the mining-pool
//            deny_out (image.ts runnerNetwork), metadata {runner: "api"}, and a
//            copy of each named cache mounted at its path (apiCaches.ts).
//   after    on a created sandbox: the caches' copies are bound to it, its
//            expires_at is stamped, and the response gains expires_at (and
//            `runner`). On any refusal the copies are discarded.
//
// metadata.runner is reserved: only this wrapper writes it, so the guards that
// key on runner = "api" (abuse, the free allowance) cannot be claimed or
// dodged by a caller's tag.

import { z } from 'zod';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { apiRunnerCaps, orgMaxRunners, orgVolumesEnabled, runnersOn, volumesAvailable, VOLUMES_UNAVAILABLE_MESSAGE } from '../config';
import { apiRunnerAdmission, apiRunnerPool, liveApiRunners } from './apiRunners';
import { readTextCapped } from '../jsonBodyCap';
import { scopedSandboxIds } from '../sandboxScope';
import { servedHere } from '../crossRegionProxy';
import { normalizeToPublicRegion } from '../regions';
import { parseSandboxVolumes } from '../vol/mounts';
import { expiresAtFor, expiresAtJson, stampExpiry, ttlRefusal, TTL_MAX_S } from '../sandboxTtl';
import { DENY_OUT_MAX, readyRunnerTemplates, runnerNetwork } from './image';
import { sizeFor, type Vcpu } from './labels';
import { LIVE_STATES, ORG_MAX_RUNNERS } from './vm';
import {
  CACHE_TAG_RE, CacheError, MAX_CACHES_PER_RUNNER, bindCaches, cacheJson, cachesOf, cleanStopScript, copyGroupName, dropCaches, leaseCaches,
  markFinished, openCopiesOf, type CacheCopy,
} from './apiCaches';

/** The reserved metadata key a runner VM made through the API carries, and its value. */
export const RUNNER_META_KEY = 'runner';
export const RUNNER_META_API = 'api';
export const RUNNER_SIZES = ['2vcpu', '4vcpu', '8vcpu', '16vcpu', '32vcpu'] as const;
export type RunnerSize = (typeof RUNNER_SIZES)[number];
/** The images a runner boots, by API name, to their image key (labels.ts IMAGES). */
export const RUNNER_IMAGES: Readonly<Record<string, string>> = { 'ubuntu-2404': '2404', 'ubuntu-2204': '2204' };
export const RUNNER_DEFAULT_IMAGE = 'ubuntu-2404';
/** A runner VM's lifetime when the create names none. */
export const RUNNER_TTL_DEFAULT_S = 3600;
/** The create's own body cap (api/sandboxes.ts SPAWN_BODY_MAX). */
const CREATE_BODY_MAX = 1024 * 1024;
/** Attempts at stamping expires_at before the create fails closed. */
const STAMP_ATTEMPTS = 3;

/** Fields the shorthand fills: a body with `runner` may not also set them. */
const FILLED = [
  'template', 'templateID', 'image', 'cpu', 'ram_mb', 'ramMb', 'disk_gb', 'diskGb', 'gpus', 'pool', 'pool_fallback',
  'auto_stop_minutes', 'auto_archive_days', 'auto_delete_days', 'root_volume', 'runtime', 'worker', 'scratch_gb', 'scratch_from',
] as const;

const RunnerSpec = z.object({
  size: z.enum(RUNNER_SIZES),
  image: z.enum(Object.keys(RUNNER_IMAGES) as [string, ...string[]]).default(RUNNER_DEFAULT_IMAGE),
  caches: z.array(z.object({
    tag: z.string().regex(CACHE_TAG_RE, 'a cache tag is 1-63 of [A-Za-z0-9._-], starting with a letter or digit'),
    path: z.string().min(2).max(255).startsWith('/', 'a cache path is absolute'),
    size_gb: z.number().int().min(1).max(1000).optional(),
  }).strict()).max(MAX_CACHES_PER_RUNNER).default([]),
  ttl_seconds: z.number().int().optional(),
}).strict();
export type RunnerSpecInput = z.input<typeof RunnerSpec>;

/** What the create route keeps of a runner create (SandboxRouteVars.runnerCreate). */
export type RunnerCreateCtx = {
  /** The caller's own body, before expansion: the Idempotency-Key fingerprint (two retries fork different copies). */
  hashBody: unknown;
  /** The pool the shorthand chose: the create places there without the org's per-pool grant. */
  pool: string | null;
};

export type Refusal = { status: number; body: Record<string, unknown> };
const refuse = (status: number, code: string, error: string, extra: Record<string, unknown> = {}): Refusal => ({ status, body: { error, code, ...extra } });

/** The size's vCPUs. */
export const vcpuOf = (size: RunnerSize): Vcpu => Number(size.replace('vcpu', '')) as Vcpu;

/** Live runner VMs of the org: its API runners and its GitHub runner VMs, counted together against orgMaxRunners. */
export async function liveRunners(orgId: string): Promise<number> {
  const rows = await db.execute(sql`
    SELECT (SELECT count(*) FROM sandboxes
             WHERE org_id = ${orgId} AND deleted_at IS NULL AND state NOT IN ('deleted', 'failed-start')
               AND metadata ->> ${RUNNER_META_KEY} = ${RUNNER_META_API})::int
         + (SELECT count(*) FROM runner_vms WHERE org_id = ${orgId}
             AND state IN (${sql.join(LIVE_STATES.map((s) => sql`${s}`), sql`, `)}))::int AS n`) as unknown as Array<{ n: number }>;
  return Number(rows[0]?.n ?? 0);
}

/**
 * The mining-pool deny list on top of the caller's network policy: appended to
 * its deny_out (the caller's entries first, at most DENY_OUT_MAX in all), or
 * the runner's own policy when the caller sent none. A policy this cannot
 * read is left as it is for the create to judge.
 */
export function withRunnerDeny(network: unknown): unknown {
  const deny = runnerNetwork().network?.deny_out ?? [];
  if (network === undefined || network === null) return deny.length ? { deny_out: deny } : undefined;
  if (typeof network !== 'object' || Array.isArray(network)) return network;
  const n = network as Record<string, unknown>;
  if (n.deny_out !== undefined && !Array.isArray(n.deny_out)) return network;
  const mine = (n.deny_out as unknown[] | undefined) ?? [];
  const merged = [...mine, ...deny.filter((d) => !mine.includes(d))].slice(0, Math.max(DENY_OUT_MAX, mine.length));
  return { ...n, deny_out: merged };
}

export type RunnerPlan = {
  body: Record<string, unknown>;
  spec: { size: RunnerSize; image: string; ttlSeconds: number };
  copies: CacheCopy[];
  pool: string | null;
};

/** What planRunner asks of the world: the copy maker and the volume gates (tests replace them). */
export type PlanDeps = {
  lease: typeof leaseCaches;
  /** null when volumes (so caches) can be used by the org, else the refusal. */
  volumesRefusal: (orgId: string) => Refusal | null;
};
export const planDeps: PlanDeps = {
  lease: leaseCaches,
  volumesRefusal: (orgId) => {
    if (!volumesAvailable()) return refuse(503, 'unavailable', VOLUMES_UNAVAILABLE_MESSAGE);
    if (!orgVolumesEnabled(orgId)) return refuse(404, 'not_found', 'volumes are not enabled for this organization, so runner caches are not either');
    return null;
  },
};

/**
 * Expand a create body with `runner` into an ordinary create, or say why not.
 * Validates everything before the first copy is made, so a refused create
 * leaves nothing behind.
 */
export async function planRunner(auth: AuthCtx, json: Record<string, unknown>, deps: PlanDeps = planDeps): Promise<RunnerPlan | Refusal> {
  if (!runnersOn()) return refuse(404, 'runners_disabled', 'runners are not enabled on this deployment');
  const parsed = RunnerSpec.safeParse(json.runner);
  if (!parsed.success) {
    return refuse(400, 'bad_request', parsed.error.issues.map((i) => `runner.${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  }
  const r = parsed.data;
  const clash = FILLED.filter((k) => json[k] !== undefined);
  if (clash.length) {
    return refuse(400, 'runner_field_conflict', `runner fills ${clash.join(', ')}: leave ${clash.length === 1 ? 'it' : 'them'} out of a runner create`, { fields: clash });
  }
  if (r.ttl_seconds !== undefined && json.ttl_seconds !== undefined && r.ttl_seconds !== json.ttl_seconds) {
    return refuse(400, 'invalid_ttl', 'runner.ttl_seconds and ttl_seconds disagree: send one');
  }
  const ttlSeconds = r.ttl_seconds ?? (json.ttl_seconds as number | undefined) ?? RUNNER_TTL_DEFAULT_S;
  const ttlBad = ttlRefusal(ttlSeconds);
  if (ttlBad) return refuse(400, 'invalid_ttl', `runner ${ttlBad}`);

  // Caches: unique tags, and paths the volume layer takes beside the caller's own mounts.
  const tags = new Set<string>();
  for (const c of r.caches) {
    if (tags.has(c.tag)) return refuse(400, 'bad_request', `runner.caches names tag ${c.tag} twice`);
    tags.add(c.tag);
  }
  const userVols = json.volumes;
  if (r.caches.length && Array.isArray(userVols) && userVols.length) {
    return refuse(400, 'bad_request', 'with runner.caches, volumes must use the map form: {"/path": {"volume": "name"}}');
  }
  const userMap = userVols && typeof userVols === 'object' && !Array.isArray(userVols) ? userVols as Record<string, unknown> : {};
  if (r.caches.length) {
    for (const c of r.caches) {
      if (Object.hasOwn(userMap, c.path)) return refuse(400, 'bad_request', `runner.caches path ${c.path} is also in volumes`);
    }
    try {
      parseSandboxVolumes({ ...userMap, ...Object.fromEntries(r.caches.map((c) => [c.path, { volume: 'cache-check' }])) });
    } catch (e: any) {
      return refuse(400, 'bad_request', `runner.caches: ${String(e?.message ?? e)}`);
    }
    // A `sandbox:<id>` key is one box's credential: it never reads or writes the organization's caches.
    if (scopedSandboxIds(auth.scopes).length) return refuse(403, 'insufficient_scope', 'a key scoped to a sandbox cannot use runner caches');
    const off = deps.volumesRefusal(auth.orgId);
    if (off) return off;
  }

  const imageKey = RUNNER_IMAGES[r.image]!;
  const templateId = (await readyRunnerTemplates()).get(imageKey);
  if (!templateId) return refuse(503, 'runner_image_unavailable', `no ${r.image} runner template is ready on this deployment`, { retry_after: 60 });

  const live = await liveRunners(auth.orgId);
  const max = orgMaxRunners(auth.orgId, ORG_MAX_RUNNERS);
  if (live >= max) {
    return refuse(429, 'runner_limit', `this organization has ${live} live runner VMs, its limit is ${max}: finish or delete one first`, { limit: max, live });
  }

  const vcpu = vcpuOf(r.size);
  // The self-serve runner caps (apiRunners.ts): live API runners and vCPUs per VM, raised per org or tier.
  const capped = await apiRunnerAdmission(auth.orgId, vcpu, auth.role === 'admin');
  if (capped) return refuse(capped.status, capped.code, capped.error, { cap: capped.cap });
  const size = sizeFor(vcpu);
  // runners.host_pool for a paying org, the general fleet for a restricted one (apiRunners.ts apiRunnerPool).
  const pool = apiRunnerPool(auth.orgId)?.pool ?? null;
  let copies: CacheCopy[] = [];
  try {
    copies = await deps.lease(auth.orgId, r.caches.map((c) => ({ tag: c.tag, path: c.path, size_gb: c.size_gb })), copyGroupName());
  } catch (e) {
    if (e instanceof CacheError) return refuse(e.status, e.code, e.message);
    throw e;
  }
  const { runner: _r, ttl_seconds: _t, ...rest } = json;
  const userMeta = json.metadata && typeof json.metadata === 'object' && !Array.isArray(json.metadata) ? json.metadata as Record<string, unknown> : {};
  const network = withRunnerDeny(json.network);
  const body: Record<string, unknown> = {
    ...rest,
    template: templateId,
    cpu: size.vcpu, ram_mb: size.ramMb, disk_gb: size.diskGb,
    ...(pool ? { pool, pool_fallback: 'any' } : {}),
    auto_stop_minutes: 0, auto_archive_days: 0, auto_delete_days: 0,
    backup_interval_min: json.backup_interval_min ?? 0,
    auto_resume: json.auto_resume ?? false,
    ttl_seconds: ttlSeconds,
    metadata: { ...userMeta, [RUNNER_META_KEY]: RUNNER_META_API, runner_size: r.size, runner_image: r.image },
    ...(network !== undefined ? { network } : {}),
    ...(copies.length ? { volumes: { ...userMap, ...Object.fromEntries(copies.map((c) => [c.path, { volume: c.forkVolumeId }])) } } : {}),
  };
  return { body, spec: { size: r.size, image: r.image, ttlSeconds }, copies, pool };
}

/** The caller's metadata without the reserved runner key. Mutates and returns whether it dropped one. */
function dropReservedMeta(json: Record<string, unknown>): boolean {
  const m = json.metadata;
  if (!m || typeof m !== 'object' || Array.isArray(m) || !Object.hasOwn(m, RUNNER_META_KEY)) return false;
  const { [RUNNER_META_KEY]: _x, ...rest } = m as Record<string, unknown>;
  json.metadata = rest;
  return true;
}

const reseed = (c: any, json: unknown) => { (c.req as any).bodyCache = { text: Promise.resolve(JSON.stringify(json)) }; };

/**
 * The caps planRunner checked, asked again once the new VM's row exists. The
 * admission count is read, not reserved, so creates racing for the last slot
 * all pass it; counted again here, with every committed create in, a VM that
 * finds its org over a cap is deleted and its create refused. Every racer that
 * keeps its VM saw the org within its caps after its own row committed, so the
 * last of them saw every survivor: the caps hold. (Racers may all refuse each
 * other; a retry then gets in.)
 */
export async function overCapAfterCreate(auth: AuthCtx): Promise<Refusal | null> {
  const max = orgMaxRunners(auth.orgId, ORG_MAX_RUNNERS);
  const live = await liveRunners(auth.orgId);
  if (live > max) {
    return refuse(429, 'runner_limit', `this organization has ${live - 1} live runner VMs, its limit is ${max}: finish or delete one first`, { limit: max, live: live - 1 });
  }
  if (auth.role === 'admin') return null;
  const cap = apiRunnerCaps(auth.orgId).maxConcurrent;
  const api = await liveApiRunners(auth.orgId);
  if (api > cap) {
    return refuse(429, 'runner_limit_reached', `this organization has ${api - 1} live runners, its limit is ${cap}; finish or delete one, or ask support to raise it`, { cap });
  }
  return null;
}

/** Delete a sandbox this wrapper cannot vouch for (its lifetime could not be stamped, or it put its org over a runner cap). Best effort. */
async function failClosed(auth: AuthCtx, id: string, why = 'its lifetime failed to stamp'): Promise<void> {
  try {
    const { internalRequest } = await import('../compat/core/dispatch');
    await internalRequest(auth, 'DELETE', `/${id}`);
  } catch (e: any) {
    console.error(`[runners] ${id}: could not delete after ${why}: ${e?.message ?? e}`);
  }
}

/**
 * POST /v1/sandboxes around the create itself (`inner`). Bodies with neither
 * `runner` nor `ttl_seconds` pass through untouched, but for the reserved
 * metadata key.
 */
export async function withRunnerCreate(c: any, inner: () => Promise<Response>): Promise<Response> {
  const auth = c.get('auth') as AuthCtx;
  if (Object.keys((c.req as any).bodyCache).length === 0) {
    (c.req as any).bodyCache.text = readTextCapped(c.req.raw, CREATE_BODY_MAX);
  }
  let json: unknown;
  try { json = await c.req.json(); } catch { return inner(); }   // the create answers a bad or oversized body its own way
  if (!json || typeof json !== 'object' || Array.isArray(json)) return inner();
  const original = structuredClone(json) as Record<string, unknown>;
  const body = json as Record<string, unknown>;
  const dropped = dropReservedMeta(body);
  const hasRunner = body.runner !== undefined && body.runner !== null;
  if (!hasRunner && body.ttl_seconds === undefined) {
    if (dropped) reseed(c, body);
    return inner();
  }
  // A create for a region another control plane serves is forwarded as sent
  // (regionalCreate.ts): that region's create runs this wrapper on it, makes the
  // copies there and stamps its own row.
  const asked = typeof body.region === 'string' ? normalizeToPublicRegion(body.region) : null;
  if (asked && !servedHere(asked)) {
    if (dropped) reseed(c, body);
    return inner();
  }
  const ttlBad = ttlRefusal(body.ttl_seconds);
  if (ttlBad) return c.json({ error: ttlBad, code: 'invalid_ttl', max: TTL_MAX_S }, 400);

  const t0 = Date.now();
  let plan: RunnerPlan | null = null;
  if (hasRunner) {
    const p = await planRunner(auth, body);
    if ('status' in p) return c.json(p.body, p.status);
    plan = p;
    c.set('runnerCreate', { hashBody: original, pool: p.pool } satisfies RunnerCreateCtx);
  }
  reseed(c, plan ? plan.body : body);
  // Volumes the shorthand made for this VM: the caller's mount scope is not asked for them (asCaller's grants).
  if (plan?.copies.length) c.set('volumeGrants', [...(c.get('volumeGrants') ?? []), ...plan.copies.map((x) => x.forkVolumeId)]);
  const leaseIds = plan?.copies.map((x) => x.leaseId) ?? [];

  let res: Response;
  try { res = await inner(); }
  catch (e) {
    await dropCaches(auth.orgId, leaseIds, 'the create failed').catch(() => {});
    throw e;
  }
  let out: any = null;
  if (res.status < 300) { try { out = await res.clone().json(); } catch { out = null; } }
  const id = typeof out?.id === 'string' ? out.id as string : null;
  if (!id) {
    await dropCaches(auth.orgId, leaseIds, `the create answered ${res.status}`).catch(() => {});
    return res;
  }
  const ttlSeconds = plan ? plan.spec.ttlSeconds : body.ttl_seconds as number;
  let caches: CacheCopy[] = plan?.copies ?? [];
  let expiresAt: Date | null = null;
  if (out.replayed) {
    // A retry of a create that already made its sandbox: these copies were for nothing.
    await dropCaches(auth.orgId, leaseIds, 'the create was an idempotent replay').catch(() => {});
    caches = plan ? await cachesOf(auth.orgId, id) : [];
  } else {
    await bindCaches(auth.orgId, leaseIds, id).catch((e: any) => console.warn(`[runners] ${id}: binding cache copies failed: ${e?.message ?? e}`));
  }
  let stamped = false;
  for (let i = 0; i < STAMP_ATTEMPTS; i++) {
    try { expiresAt = await stampExpiry(auth.orgId, id, expiresAtFor(ttlSeconds, t0)); stamped = true; break; }
    catch (e: any) {
      console.warn(`[ttl] ${id}: stamping expires_at failed (attempt ${i + 1}): ${e?.message ?? e}`);
      if (i + 1 < STAMP_ATTEMPTS) await Bun.sleep(200 * (i + 1));
    }
  }
  // No row here (a create another region answered, or one already deleted): its own answer stands.
  if (stamped && !expiresAt && typeof out.expires_at === 'string') expiresAt = new Date(out.expires_at);
  if (!stamped && !out.replayed) {
    // A sandbox that asked for a lifetime never outlives it: one whose stamp did not land is removed.
    await failClosed(auth, id);
    return c.json({ error: 'the sandbox was created but its lifetime could not be recorded, so it was deleted; retry', code: 'ttl_unavailable', sandbox_id: id }, 503);
  }
  if (plan && !out.replayed) {
    let over: Refusal | null = null;
    try { over = await overCapAfterCreate(auth); }
    catch (e: any) { console.warn(`[runners] ${id}: the cap recheck failed, the create stands: ${e?.message ?? e}`); }
    if (over) {
      await failClosed(auth, id, 'it put its org over a runner cap');
      return c.json({ ...over.body, sandbox_id: id }, over.status as any);
    }
  }
  const exp = expiresAtJson(expiresAt);
  const augmented = {
    ...out, expires_at: exp,
    ...(plan ? { runner: { size: plan.spec.size, image: plan.spec.image, expires_at: exp, caches: caches.map(cacheJson) } } : {}),
  };
  const headers = new Headers(res.headers);
  headers.delete('content-length');
  headers.set('content-type', 'application/json');
  return new Response(JSON.stringify(augmented), { status: res.status, headers });
}

// ── POST /v1/sandboxes/:id/runner/finish ────────────────────────────────────

const FinishBody = z.object({ success: z.boolean() }).strict();
/** The guest's clean stop of the caches: a marker, a sync and a freeze per path. */
const CLEAN_STOP_TIMEOUT_MS = 60_000;

type Dispatch = (auth: AuthCtx, method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
const dispatch: Dispatch = async (auth, method, path, body) => {
  const { internalRequest } = await import('../compat/core/dispatch');
  return internalRequest<any>(auth, method, path, body);
};
/** Test seam: the in-process sandbox calls finish makes (exec, delete). */
export const __finishTest: { dispatch: Dispatch } = { dispatch };

/**
 * End a runner VM: its caches' copies are kept (success, once it stopped
 * writing cleanly) or discarded, then the VM is deleted. A finish of a VM
 * already finished, or with no caches, just deletes it. Answers 200 once the
 * VM is deleted, 502 when the delete was refused (the verdict on its caches
 * stands; its TTL still deletes it).
 */
export async function runnerFinish(c: any): Promise<Response> {
  const auth = c.get('auth') as AuthCtx;
  const id = c.req.param('id') as string;
  const parsed = FinishBody.safeParse(await c.req.json().catch(() => null));
  const refused = async (status: 400 | 404 | 409, code: string, error: string) => {
    await audit(c, 'sandbox.runner.finish', { resourceType: 'sandbox', resourceId: id, status: 'error', metadata: { code } });
    return c.json({ error, code }, status);
  };
  if (!parsed.success) return refused(400, 'bad_request', 'body: { "success": boolean }');
  const success = parsed.data.success;
  const [s] = await db.select({ state: sandboxes.state, deletedAt: sandboxes.deletedAt, metadata: sandboxes.metadata }).from(sandboxes)
    .where(and(eq(sandboxes.id, id), eq(sandboxes.orgId, auth.orgId))).limit(1);
  if (!s || s.deletedAt || s.state === 'deleted') return refused(404, 'sandbox_not_found', 'sandbox not found');
  if ((s.metadata as Record<string, unknown> | null)?.[RUNNER_META_KEY] !== RUNNER_META_API) {
    return refused(409, 'not_a_runner', 'this sandbox is not a runner VM (POST /v1/sandboxes with `runner`)');
  }
  const copies = await openCopiesOf(auth.orgId, id);
  let kept = success;
  let why: string | undefined;
  if (success && copies.length) {
    if (s.state !== 'running') {
      kept = false; why = `the VM was ${s.state}, so its caches could not be stopped cleanly`;
    } else {
      try {
        const r = await __finishTest.dispatch(auth, 'POST', `/${id}/exec`, {
          cmd: ['sh', '-c', cleanStopScript(copies.map((x) => x.mountPath ?? '').filter(Boolean))], timeout_ms: CLEAN_STOP_TIMEOUT_MS,
        });
        const code = r.body?.result?.exit_code ?? r.body?.exit_code;
        if (r.status >= 300 || code !== 0) {
          kept = false;
          why = `the caches' clean stop failed (${r.status}${code !== undefined ? `, exit ${code}` : ''}${r.body?.code ? ` ${r.body.code}` : ''})`;
        }
      } catch (e: any) {
        kept = false; why = `the caches' clean stop failed: ${String(e?.message ?? e).slice(0, 200)}`;
      }
    }
  }
  const finishedAt = new Date();
  await markFinished(auth.orgId, copies.map((x) => x.id), kept, finishedAt, why);
  let deleted = false;
  let answer: { status: number; body: any } = { status: 0, body: null };
  try {
    answer = await __finishTest.dispatch(auth, 'DELETE', `/${id}`);
    deleted = answer.status < 300 || answer.status === 404;
  } catch (e: any) {
    answer = { status: 0, body: { error: String(e?.message ?? e) } };
  }
  await audit(c, 'sandbox.runner.finish', {
    resourceType: 'sandbox', resourceId: id, status: deleted ? 'ok' : 'error',
    metadata: { success, caches_kept: kept && copies.length > 0, caches: copies.map((x) => x.key), ...(why ? { why } : {}) },
  });
  const body = {
    id, success, deleted, finished_at: finishedAt.toISOString(),
    caches: copies.map((x) => ({
      tag: x.key, path: x.mountPath, fork_volume_id: x.volumeId,
      // promoting: the cache's next version once the VM's mount has saved, unless a later finish already won.
      outcome: kept ? 'promoting' : 'discarding',
      ...(!kept ? { reason: why ?? 'the runner finished with success: false' } : {}),
    })),
    ...(deleted ? {} : {
      error: `the VM could not be deleted (${answer.status}${answer.body?.code ? ` ${answer.body.code}` : ''}): ${answer.body?.error ?? 'no detail'}; its ttl still deletes it`,
      code: 'delete_failed',
    }),
  };
  return c.json(body, deleted ? 200 : 502);
}
