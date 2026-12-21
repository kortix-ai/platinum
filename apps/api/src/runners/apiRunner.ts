// Runners as compute: the `runner` shorthand on POST /v1/sandboxes. It wraps
// the sandbox create (api/sandboxes.ts POST /) rather than live inside it: the
// create itself is unchanged, so every rule it
// applies (scopes, the credit gate, quotas, org caps, placement, metering,
// audit) applies to a runner VM exactly as to any sandbox.
//
//   before   the body is read once (capped as the create caps it), the caller's
//            reserved `metadata.runner` is dropped, and a body with `runner`
//            is expanded into an ordinary create: the
//            promoted runner template for its image, its size's cpu/ram/disk
//            (labels.ts sizeFor), runners.host_pool with fallback to the
//            general fleet, no auto stop/archive/backups, the mining-pool
//            deny_out (image.ts runnerNetwork), metadata {runner: "api"}, its
//            ttl_seconds (the create's INSERT writes expires_at, in the create
//            transaction), and a copy of each named cache mounted at its path
//            (apiCaches.ts).
//   after    on a created sandbox: the caches' copies are bound to it, the
//            caps are counted again, and the response gains `runner`. On any
//            refusal the copies are discarded.
//   replay   a retry with an Idempotency-Key that already made a live
//            sandbox skips the plan, so no cap or copy stands between the
//            caller and its own sandbox: the create answers the replay (or
//            422 for a different body under the same key).
//
// The runner caps are the org's, across its regions (runnerPeers.ts).
//
// metadata.runner is reserved: only this wrapper writes it, so the guards that
// key on runner = "api" (abuse, the free allowance) cannot be claimed or
// dodged by a caller's tag.

import { markCreateSent } from '../createCommit';
import { z } from 'zod';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { apiRunnerCaps, orgMaxRunners, orgVolumesEnabled, runnersOn, volumesAvailable, VOLUMES_UNAVAILABLE_MESSAGE } from '../config';
import { apiRunnerAdmission, apiRunnerPool, regionRunnerCounts } from './apiRunners';
import { NO_PEERS, peerRunnerCounts, type PeerCounts } from './runnerPeers';
import { idemActorKey, idemKeyInvalid } from '../idempotency';
import { sandboxIdempotencyKeys } from '../db/schema';
import { readTextCapped } from '../jsonBodyCap';
import { scopedSandboxIds } from '../sandboxScope';
import { servedHere } from '../crossRegionProxy';
import { normalizeToPublicRegion } from '../regions';
import { parseSandboxVolumes } from '../vol/mounts';
import { ttlRefusal, TTL_MAX_S, TTL_MIN_S } from '../sandboxTtl';
import { DENY_OUT_MAX, readyRunnerTemplates, runnerNetwork } from './image';
import { cidrCoversIpv4 } from './cidr';
import { sizeFor, type Vcpu } from './labels';
import { ORG_MAX_RUNNERS } from './vm';
import { returnSpawn, takeSpawn } from './abuseResponse';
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

/** Fields the shorthand fills: a body with `runner` may not also set them. */
const FILLED = [
  'template', 'templateID', 'image', 'cpu', 'ram_mb', 'ramMb', 'disk_gb', 'diskGb', 'gpus', 'gpu_type', 'pool', 'pool_fallback',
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
  /**
   * The wrapper found this request's Idempotency-Key on a live sandbox and did
   * not plan it: the create may only answer the replay (or 422), never create.
   */
  replayOnly?: true;
};

export type Refusal = { status: number; body: Record<string, unknown> };
const refuse = (status: number, code: string, error: string, extra: Record<string, unknown> = {}): Refusal => ({ status, body: { error, code, ...extra } });

/** The size's vCPUs. */
export const vcpuOf = (size: RunnerSize): Vcpu => Number(size.replace('vcpu', '')) as Vcpu;

/**
 * The mining-pool entries (image.ts runnerNetwork) merged into a runner's own
 * deny list, or why they cannot be. They come first and are never dropped: a
 * caller deny list that leaves no room for them is refused, never cut, and so
 * is an allow entry that covers one of them (the host accepts allow before
 * deny, egresspolicy/policy.go). `allowField` names the caller's field in a refusal.
 */
function mergeMandatory(pool: string[], theirs: unknown[], allow: unknown, allowField: string): { deny: unknown[] } | Refusal {
  const own = theirs.filter((e) => typeof e !== 'string' || !pool.includes(asCidr(e)));
  if (pool.length + own.length > DENY_OUT_MAX) {
    return refuse(400, 'runner_network_full',
      `a runner's network policy denies ${pool.length} mining-pool addresses, so at most ${DENY_OUT_MAX - pool.length} deny entries of your own fit (you sent ${own.length})`,
      { max: DENY_OUT_MAX - pool.length, mandatory: pool.length });
  }
  if (Array.isArray(allow)) {
    for (const a of allow) {
      const hit = typeof a === 'string' ? pool.find((d) => cidrCoversIpv4(a, d)) : undefined;
      if (hit) return refuse(400, 'runner_network_conflict', `${allowField} ${JSON.stringify(a)} would let a runner reach a mining pool's address (${hit}), which a runner never may`);
    }
  }
  return { deny: [...pool, ...own] };
}

/**
 * The runner's network policy at create: the mining-pool deny list on top of
 * the caller's (mergeMandatory). The caller's list may be deny_out or denyOut
 * (api/network.ts normalizeNetwork reads either); the answer always says
 * deny_out. A policy that is not an object, or a deny list that is not an
 * array, is left as it is for the create to refuse.
 */
export function withRunnerDeny(network: unknown): { network: unknown } | Refusal {
  const pool = runnerNetwork().network?.deny_out ?? [];
  if (network === undefined || network === null) return { network: pool.length ? { deny_out: pool } : undefined };
  if (typeof network !== 'object' || Array.isArray(network) || !pool.length) return { network };
  const { denyOut, ...n } = network as Record<string, unknown>;
  const theirs = n.deny_out !== undefined ? n.deny_out : denyOut;
  if (theirs !== undefined && !Array.isArray(theirs)) return { network };
  const m = mergeMandatory(pool, (theirs as unknown[] | undefined) ?? [], n.allow_out !== undefined ? n.allow_out : n.allowOut, 'allow_out');
  if ('status' in m) return m;
  return { network: { ...n, deny_out: m.deny } };
}

/**
 * A runner's network policy after create (api/sandboxes.ts applyNetworkPolicy,
 * behind POST /:id/network and /:id/egress-policy), as normalized: the same
 * mandatory entries as at create (mergeMandatory). Both routes replace the
 * whole policy, so without this a `{}` took the pool entries off a runner.
 */
export function runnerPolicy<P extends { allow: string[]; deny: string[] }>(policy: P): P | Refusal {
  const pool = runnerNetwork().network?.deny_out ?? [];
  if (!pool.length) return policy;
  const m = mergeMandatory(pool, policy.deny, policy.allow, 'allow');
  if ('status' in m) return m;
  return { ...policy, deny: m.deny as string[] };
}

/** Whether a sandbox row is a runner VM made with `runner` (its reserved metadata key). */
export const isApiRunner = (metadata: unknown): boolean =>
  !!metadata && typeof metadata === 'object' && (metadata as Record<string, unknown>)[RUNNER_META_KEY] === RUNNER_META_API;

/** A bare IPv4 address as the /32 the create stores it as; anything else as written. */
const asCidr = (e: string) => (/^\d+\.\d+\.\d+\.\d+$/.test(e.trim()) ? `${e.trim()}/32` : e.trim());

/** The refusal when another region's runners could not be counted: the cap is not applied as if they were none. */
const unverified = (regions: string[]): Refusal => refuse(503, 'runner_limit_unverified',
  `this organization's runners in ${regions.join(', ')} could not be counted against its runner limits; retry shortly`,
  { regions, retry_after: 5 });

/** The refusals that come from counting the org's runners: a retry whose own sandbox is now counted gets its replay instead. */
const CAP_CODES = new Set(['runner_limit', 'runner_limit_reached', 'runner_limit_unverified']);

export type RunnerPlan = {
  body: Record<string, unknown>;
  spec: { size: RunnerSize; image: string; ttlSeconds: number };
  copies: CacheCopy[];
  pool: string | null;
};

/** What planRunner asks of the world: the copy maker and the volume gates (tests replace them). */
export type PlanDeps = {
  lease: typeof leaseCaches;
  /** The org's runners in its other regions, asked with this request's credential (runnerPeers.ts). */
  peers: (c: any, orgId: string) => Promise<PeerCounts>;
  /** null when volumes (so caches) can be used by the org, else the refusal. */
  volumesRefusal: (orgId: string) => Refusal | null;
};
export const planDeps: PlanDeps = {
  lease: leaseCaches,
  peers: peerRunnerCounts,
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
export async function planRunner(
  auth: AuthCtx, json: Record<string, unknown>, deps: Pick<PlanDeps, 'lease' | 'volumesRefusal'> = planDeps,
  /** The org's runners in its other regions; none by default. */
  peers: () => Promise<PeerCounts> = async () => NO_PEERS,
  /** Called just before the first cache copy is made: from there a re-send of this create would fork
   *  another set (withRunnerCreate marks the create sent, createCommit.ts). */
  beforeLease?: () => void,
): Promise<RunnerPlan | Refusal> {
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
  if (ttlBad) return refuse(400, 'invalid_ttl', `runner ${ttlBad}`, { min: TTL_MIN_S, max: TTL_MAX_S });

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

  // The org's runners in every region it may use: this one's rows, and what its others answer.
  const [here, there] = await Promise.all([regionRunnerCounts(auth.orgId), peers()]);
  if (there.unavailable.length) return unverified(there.unavailable);
  const live = here.all + there.counts.all;
  const max = orgMaxRunners(auth.orgId, ORG_MAX_RUNNERS);
  if (live >= max) {
    return refuse(429, 'runner_limit', `this organization has ${live} live runner VMs, its limit is ${max}: finish or delete one first`, { limit: max, live });
  }

  const vcpu = vcpuOf(r.size);
  // The self-serve runner caps (apiRunners.ts): live API runners and vCPUs per VM, raised per org or tier.
  const capped = await apiRunnerAdmission(auth.orgId, vcpu, auth.role === 'admin', there.counts.api);
  if (capped) return refuse(capped.status, capped.code, capped.error, { cap: capped.cap });
  const size = sizeFor(vcpu);
  // runners.host_pool for a paying org, the general fleet for a restricted one (apiRunners.ts apiRunnerPool).
  const placed = apiRunnerPool(auth.orgId);
  const pool = placed?.pool ?? null;
  // The region's runner VM starts per minute (runners.spawns_per_min_global, and
  // runners.spawns_per_min_restricted for a restricted org): the budget the
  // controller's GitHub runner VMs take (abuseResponse.ts spawnRoom). Taken
  // last, before anything is made; withRunnerCreate gives it back when no VM
  // starts.
  const spawn = takeSpawn(auth.orgId);
  if (!spawn.ok) {
    return refuse(429, 'runner_spawn_rate', `too many runner VMs started in the last minute; retry in ${spawn.retryAfterS}s`,
      { retry_after: spawn.retryAfterS });
  }
  let copies: CacheCopy[] = [];
  try {
    if (r.caches.length) beforeLease?.();
    copies = await deps.lease(auth.orgId, r.caches.map((c) => ({ tag: c.tag, path: c.path, size_gb: c.size_gb })), copyGroupName());
  } catch (e) {
    returnSpawn(auth.orgId);
    if (e instanceof CacheError) return refuse(e.status, e.code, e.message);
    throw e;
  }
  const { runner: _r, ttl_seconds: _t, ...rest } = json;
  const userMeta = json.metadata && typeof json.metadata === 'object' && !Array.isArray(json.metadata) ? json.metadata as Record<string, unknown> : {};
  const net = withRunnerDeny(json.network);
  if ('status' in net) { returnSpawn(auth.orgId); return net; }
  const network = net.network;
  const body: Record<string, unknown> = {
    ...rest,
    template: templateId,
    cpu: size.vcpu, ram_mb: size.ramMb, disk_gb: size.diskGb,
    ...(placed ?? {}),
    auto_stop_minutes: 0, auto_archive_days: 0, auto_delete_days: 0,
    backup_interval_min: 0, // single-use: never a backup, so deleteApiRunner destroys nothing restorable
    auto_resume: json.auto_resume ?? false,
    ttl_seconds: ttlSeconds,
    metadata: { ...userMeta, [RUNNER_META_KEY]: RUNNER_META_API, runner_size: r.size, runner_image: r.image },
    ...(network !== undefined ? { network } : {}),
    ...(copies.length ? { volumes: { ...userMap, ...Object.fromEntries(copies.map((c) => [c.path, { volume: c.forkVolumeId }])) } } : {}),
  };
  return { body, spec: { size: r.size, image: r.image, ttlSeconds }, copies, pool };
}

/** A replayed runner create's size, image and lifetime, read from its request (its plan was made by the first call). */
function replaySpec(json: Record<string, unknown>): RunnerPlan['spec'] | null {
  const r = RunnerSpec.safeParse(json.runner);
  if (!r.success) return null;
  return { size: r.data.size, image: r.data.image, ttlSeconds: r.data.ttl_seconds ?? (json.ttl_seconds as number | undefined) ?? RUNNER_TTL_DEFAULT_S };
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
 * all pass it; counted again here, with every committed create in (this
 * region's rows and the other regions' answers), a VM that finds its org over
 * a cap is deleted and its create refused. Every racer that keeps its VM saw
 * the org within its caps after its own row committed, so the last of them saw
 * every survivor: the caps hold. (Racers may all refuse each other; a retry
 * then gets in.) Another region that does not answer here leaves the create
 * standing: admission already counted it moments before.
 */
export async function overCapAfterCreate(auth: AuthCtx, peers: () => Promise<PeerCounts> = async () => NO_PEERS): Promise<Refusal | null> {
  const [here, there] = await Promise.all([regionRunnerCounts(auth.orgId), peers()]);
  if (there.unavailable.length) console.warn(`[runners] ${auth.orgId}: the cap recheck could not count ${there.unavailable.join(', ')}; the create stands`);
  const max = orgMaxRunners(auth.orgId, ORG_MAX_RUNNERS);
  const live = here.all + there.counts.all;
  if (live > max) {
    return refuse(429, 'runner_limit', `this organization has ${live - 1} live runner VMs, its limit is ${max}: finish or delete one first`, { limit: max, live: live - 1 });
  }
  if (auth.role === 'admin') return null;
  const cap = apiRunnerCaps(auth.orgId).maxConcurrent;
  const api = here.api + there.counts.api;
  if (api > cap) {
    return refuse(429, 'runner_limit_reached', `this organization has ${api - 1} live runners, its limit is ${cap}; finish or delete one, or ask support to raise it`, { cap });
  }
  return null;
}

/**
 * Whether this caller's Idempotency-Key already names a live sandbox, so the
 * create will answer it as a replay (api/sandboxes.ts, the replay lookup). The
 * key is the caller's own (sandbox_idempotency_keys: org, actor, key).
 */
export async function replayIsLive(auth: AuthCtx, key: string): Promise<boolean> {
  const [hit] = await db.select({ state: sandboxes.state, deletedAt: sandboxes.deletedAt }).from(sandboxIdempotencyKeys)
    .innerJoin(sandboxes, eq(sandboxes.id, sandboxIdempotencyKeys.sandboxId))
    .where(and(eq(sandboxIdempotencyKeys.orgId, auth.orgId), eq(sandboxIdempotencyKeys.actorKey, idemActorKey(auth)), eq(sandboxIdempotencyKeys.key, key)))
    .limit(1);
  return !!hit && !hit.deletedAt && !['failed-start', 'deleted', 'lost'].includes(hit.state);
}

/**
 * Delete a sandbox this wrapper cannot vouch for (it put its org over a runner
 * cap). True only when the delete route said it is gone (2xx or 404): the
 * caller is told which, never "deleted" on a refusal.
 */
/** Test seam: the binding of a create's cache copies (apiCaches.ts bindCaches). */
export const __bindTest: { bind: typeof bindCaches } = { bind: bindCaches };
const BIND_ATTEMPTS = 3;

/** Bind the copies to the VM, retrying what is left; answers the lease ids still unbound. */
async function bindAll(orgId: string, leaseIds: string[], id: string): Promise<string[]> {
  let left = leaseIds;
  for (let i = 0; i < BIND_ATTEMPTS && left.length; i++) {
    if (i) await new Promise((r) => setTimeout(r, 100 * 2 ** i));
    try { left = await __bindTest.bind(orgId, left, id); }
    catch (e: any) { console.warn(`[runners] ${id}: binding cache copies failed (try ${i + 1}): ${e?.message ?? e}`); }
  }
  return left;
}

async function failClosed(auth: AuthCtx, id: string, why: string): Promise<boolean> {
  try {
    // DESTROY(api-runner-over-cap): the sandbox this owner's own create just made (over a cap, or its caches unbound), deleted before that create answers.
    const r = await __finishTest.dispatch(auth, 'DELETE', `/${id}`);
    if (r.status < 300 || r.status === 404) return true;
    console.error(`[runners] ${id}: delete after ${why} refused: ${r.status} ${r.body?.code ?? ''}`);
  } catch (e: any) {
    console.error(`[runners] ${id}: could not delete after ${why}: ${e?.message ?? e}`);
  }
  return false;
}

/**
 * POST /v1/sandboxes around the create itself (`inner`). A body without
 * `runner` passes through untouched, but for the reserved metadata key (its
 * ttl_seconds is the create's own: api/sandboxes.ts writes it in the INSERT).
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
  // A create for a region another control plane serves is forwarded as sent
  // (regionalCreate.ts): that region's create runs this wrapper on it and makes
  // the copies there.
  const asked = typeof body.region === 'string' ? normalizeToPublicRegion(body.region) : null;
  if (!hasRunner || (asked && !servedHere(asked))) {
    if (dropped) reseed(c, body);
    return inner();
  }

  const peers = () => planDeps.peers(c, auth.orgId);
  // A retry of a runner create whose sandbox is live: its own VM may hold the
  // last slot, so the caps (and a second set of copies) never come before the
  // replay. The create answers it; a key whose sandbox went meanwhile is
  // refused there, never created from the unexpanded body (replayOnly).
  const idemKey = c.req.header('idempotency-key')?.trim() || null;
  const keyed = !!idemKey && !idemKeyInvalid(idemKey);
  let replay = keyed && await replayIsLive(auth, idemKey!);
  let plan: RunnerPlan | null = null;
  if (!replay) {
    // Its cache copies are made before the create runs: once they are, a database failure is never
    // answered retryable (createCommit.ts), or a re-send would fork another set.
    const p = await planRunner(auth, body, planDeps, peers, () => markCreateSent(c));
    if ('status' in p) {
      // A cap refusal for a key whose sandbox went live meanwhile (the first
      // try of this create committed while this one counted): its replay,
      // not a cap. Nothing was made: planRunner leases copies after the caps.
      if (!(keyed && CAP_CODES.has(String(p.body.code)) && await replayIsLive(auth, idemKey!))) return c.json(p.body, p.status as any);
      replay = true;
    } else {
      plan = p;
    }
  }
  c.set('runnerCreate', (plan ? { hashBody: original, pool: plan.pool } : { hashBody: original, pool: null, replayOnly: true }) satisfies RunnerCreateCtx);
  reseed(c, plan ? plan.body : body);
  // Volumes the shorthand made for this VM: the caller's mount scope is not asked for them (asCaller's grants).
  if (plan?.copies.length) c.set('volumeGrants', [...(c.get('volumeGrants') ?? []), ...plan.copies.map((x) => x.forkVolumeId)]);
  const leaseIds = plan?.copies.map((x) => x.leaseId) ?? [];

  let res: Response;
  try { res = await inner(); }
  catch (e) {
    if (plan) returnSpawn(auth.orgId);
    await dropCaches(auth.orgId, leaseIds, 'the create failed').catch(() => {});
    throw e;
  }
  let out: any = null;
  if (res.status < 300) { try { out = await res.clone().json(); } catch { out = null; } }
  const id = typeof out?.id === 'string' ? out.id as string : null;
  // No VM started (refused, or an idempotent replay of one already counted): its spawn goes back.
  if (plan && (!id || out.replayed)) returnSpawn(auth.orgId);
  if (!id) {
    await dropCaches(auth.orgId, leaseIds, `the create answered ${res.status}`).catch(() => {});
    return res;
  }
  // A replay's shape is its request's: the same key with another body was answered 422 above.
  const spec = plan?.spec ?? replaySpec(body);
  let caches: CacheCopy[] = plan?.copies ?? [];
  if (out.replayed) {
    // A retry of a create that already made its sandbox: these copies were for nothing.
    await dropCaches(auth.orgId, leaseIds, 'the create was an idempotent replay').catch(() => {});
    caches = spec ? await cachesOf(auth.orgId, id) : [];
  } else if (leaseIds.length) {
    // Every copy must be bound to this VM before the create answers: an unbound
    // copy is one the sweep discards and the VM's finish never finds, so its
    // writes would be lost. Binding is retryable for the same VM; a copy that
    // still is not bound fails the create, and the VM goes with it.
    const unbound = await bindAll(auth.orgId, leaseIds, id);
    if (unbound.length) {
      await dropCaches(auth.orgId, leaseIds, 'its copies could not be bound to the runner VM').catch(() => {});
      const deleted = await failClosed(auth, id, 'its cache copies could not be bound');
      const error = `the runner's cache copies could not be attached to it (${unbound.length} of ${leaseIds.length}); create it again (with a new Idempotency-Key if you sent one)`;
      return c.json({
        error: deleted ? error : `${error}; the sandbox this create made could not be deleted: delete it (DELETE /v1/sandboxes/${id})`,
        code: 'cache_bind_failed', sandbox_id: id, deleted,
      }, 503);
    }
  }
  if (plan && !out.replayed) {
    let over: Refusal | null = null;
    try { over = await overCapAfterCreate(auth, peers); }
    catch (e: any) { console.warn(`[runners] ${id}: the cap recheck failed, the create stands: ${e?.message ?? e}`); }
    if (over) {
      const deleted = await failClosed(auth, id, 'it put its org over a runner cap');
      return c.json({
        ...over.body, sandbox_id: id, deleted,
        ...(deleted ? {} : { error: `${over.body.error}; the sandbox this create made could not be deleted: delete it (DELETE /v1/sandboxes/${id})` }),
      }, over.status as any);
    }
  }
  // The lifetime is the create's answer (written by its INSERT; a replay answers it as it is now).
  const exp = typeof out.expires_at === 'string' ? out.expires_at as string : null;
  const augmented = {
    ...out, expires_at: exp,
    ...(spec ? { runner: { size: spec.size, image: spec.image, expires_at: exp, caches: caches.map(cacheJson) } } : {}),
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
/** Test seam: the in-process sandbox calls finish (exec, delete) and the create's fail-closed delete make. */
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
    // DESTROY(api-runner-finish): the owner's POST /v1/sandboxes/:id/runner/finish deletes the runner it names.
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
