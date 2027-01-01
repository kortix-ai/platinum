// Cluster admin — super-admin-only routes for managing the host fleet from
// the dashboard. Before this lived, adding a host meant:
//   ssh root@new-box, edit /etc/systemd/.../platinum-host-agent.service,
//   paste ADMIN_TOKEN, systemctl daemon-reload && start.
//
// Now: mint a one-time bootstrap token, run `curl /install.sh | sudo bash
// -s -- <TOKEN>` on the new box, host self-registers + appears in the
// dashboard.

import { publicApiUrlForHost } from '../publicUrl';
import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { and, eq, isNull, or, sql, desc } from 'drizzle-orm';
import { metadataByOperator } from '../buildVmHosts';
import { db } from '../db/client';
import { inGlobalHalf, type DbTx } from '../db/global';
import { wantsAllRegions, fanOut, mergeRows, fanoutPossible } from '../regionFanout';
import { hosts, hostBootstrapTokens, sandboxes, apiKeys } from '../db/schema';
import { metadataWithPresence } from '../hostTemplatePresence';
import { sha256Hex } from '../crypto';
import { migrationCompatReason } from '../migration';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { claimAndEnqueueSandboxStop } from '../sandboxStopAdmission';
import type { AuthCtx } from '../auth';
import { evict, authCacheKey } from '../authCache';
import { recordAuthInvalidations } from '../authInvalidation';
import { audit } from '../audit';
import { adminHostRegion } from '../adminHostRegion';
import { publicRegionForDatacenter } from '../regions';
import { GENERAL_POOL, isDedicatedPool, poolNameSchema } from '../hostPools';
import { hostGpus } from '../gpuModels';
import { REGION_SHAPE } from '../installRegion';

// Bootstrap token TTLs. Default was 1h; bumped to 24h after a real user
// case where Scaleway Elastic Metal provisioning took ~45 min, the 1h
// token expired before the host was even SSH-reachable, and the user had
// to mint a new one. 24h covers realistic "I'll set up this host later
// today" flows without weakening single-use security (token still spent
// by the FIRST /register call). MAX bumped to 7d for fleet-rollout scripts.
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;          // 24h default
const TOKEN_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;  // 7d ceiling
const HOST_ROLL_RUN_DISCOVERY_MS = 30_000;
const HOST_ROLL_RUN_POLL_MS = 1_000;

function b32(n: number): string {
  // base32-ish — alphanumeric, URL-safe, 5 bits/char. Crypto-random.
  const buf = new Uint8Array(n);
  crypto.getRandomValues(buf);
  return Array.from(buf, b => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[b & 31]).join('');
}

/** One shell word: as is when it is plainly safe, else single-quoted. */
function shellArg(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll(`'`, `'\\''`)}'`;
}

function requireAdmin(c: any) {
  const auth = c.get('auth') as AuthCtx | undefined;
  if (!auth || auth.role !== 'admin') {
    return c.json({ error: 'super-admin only' }, 403);
  }
  return null;
}

type GithubWorkflowRun = {
  id: number;
  status: string;
  conclusion: string | null;
  head_sha: string;
  html_url: string;
  event: string;
  head_branch: string;
  display_title: string;
  run_started_at: string | null;
  updated_at: string | null;
};

function hostRollCorrelation(): string {
  // This is an opaque, non-secret correlation value. It is deliberately in
  // the workflow display title because GitHub's dispatch API returns 204 and
  // otherwise offers no way to bind a later workflow run to this request.
  return `jfs-${b32(20).toLowerCase()}`;
}

function hostRollDisplayTitle(correlation: string, target: string): string {
  return `host-roll:${correlation}:${target}`;
}

function hostRollRunView(run: GithubWorkflowRun) {
  return {
    id: run.id,
    status: run.status,
    conclusion: run.conclusion,
    head_sha: run.head_sha,
    html_url: run.html_url,
    run_started_at: run.run_started_at,
    run_started_at_ms: run.run_started_at ? Date.parse(run.run_started_at) : null,
    updated_at: run.updated_at,
  };
}

async function findExactHostRollWorkflowRun(token: string, target: string, githubToken: string, ref = 'main'): Promise<GithubWorkflowRun | null> {
  const response = await fetch(`https://api.github.com/repos/kortix-ai/platinum/actions/workflows/deploy-hosts.yml/runs?event=workflow_dispatch&branch=${encodeURIComponent(ref)}&per_page=100`, {
    headers: {
      authorization: `Bearer ${githubToken}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'platinum-control-plane',
    },
  });
  if (!response.ok) throw new Error(`GitHub workflow run lookup failed (${response.status})`);
  const body = await response.json() as { workflow_runs?: unknown };
  const expectedTitle = hostRollDisplayTitle(token, target);
  const rows = Array.isArray(body.workflow_runs) ? body.workflow_runs : [];
  for (const row of rows) {
    const run = row as Partial<GithubWorkflowRun>;
    if (run.event === 'workflow_dispatch' && run.head_branch === ref && run.display_title === expectedTitle
      && Number.isSafeInteger(run.id) && typeof run.status === 'string' && typeof run.head_sha === 'string'
      && typeof run.html_url === 'string') {
      return run as GithubWorkflowRun;
    }
  }
  return null;
}

async function awaitExactHostRollWorkflowRun(token: string, target: string, githubToken: string, ref = 'main'): Promise<GithubWorkflowRun | null> {
  const deadline = Date.now() + HOST_ROLL_RUN_DISCOVERY_MS;
  while (Date.now() < deadline) {
    const run = await findExactHostRollWorkflowRun(token, target, githubToken, ref);
    if (run) return run;
    await new Promise(resolve => setTimeout(resolve, HOST_ROLL_RUN_POLL_MS));
  }
  return null;
}


// ── host-roll dispatch (shared by the one-host and region-wide rolls) ──────
//
// Both buttons kick the SAME deploy-hosts.yml; the workflow does the careful
// part (serial, health-gated, abort-on-first-failure, regional ownership check).
// This file only decides WHERE to dispatch it and for WHICH lane.
//
// Lane. The workflow's environment decides the host keys, secrets and the CP
// manifest a roll is verified against, and the CI controller only accepts
// main→Development, staging→Staging, prod→Production. The roll used to send
// environment 'Development' from EVERY control plane, so a production button
// asked for a Development roll of production hosts. The lane now comes from
// PT_SENTRY_ENV, which env.sh check pins per profile (dev|staging|production);
// PT_HOST_ROLL_LANE overrides it. Unknown ⇒ refuse, never guess.
type HostRollLane = { ref: 'main' | 'staging' | 'prod'; environment: 'Development' | 'Staging' | 'Production' };
const HOST_ROLL_LANES: Record<string, HostRollLane> = {
  main: { ref: 'main', environment: 'Development' },
  dev: { ref: 'main', environment: 'Development' },
  staging: { ref: 'staging', environment: 'Staging' },
  prod: { ref: 'prod', environment: 'Production' },
  production: { ref: 'prod', environment: 'Production' },
};
export function hostRollLane(env: Record<string, string | undefined> = process.env): HostRollLane | null {
  const raw = String(env.PT_HOST_ROLL_LANE || env.PT_SENTRY_ENV || '').trim().toLowerCase();
  return HOST_ROLL_LANES[raw] ?? null;
}

// Where. GitHub-hosted runs stopped executing when CI moved to the Platinum CI
// controller, which takes dispatches on its own POST /dispatch (the one
// infra/ci/dispatch.mjs and the promote workflows use). PLATINUM_CI_URL +
// PLATINUM_CI_TOKEN on the CP select it; otherwise the GitHub dispatch below is
// kept as the fallback so nothing that works today stops working.
type HostRollRun = { via: 'ci' | 'github'; id: string; status: string; conclusion: string | null; url: string };
type HostRollDispatch =
  | { ok: true; lane: HostRollLane; correlation: string; run: HostRollRun }
  | { ok: false; status: 400 | 502 | 503 | 504; body: Record<string, unknown> };

function ciDispatchConfig(): { base: string; token: string } | null {
  const url = process.env.PLATINUM_CI_URL, token = process.env.PLATINUM_CI_TOKEN;
  return url && token ? { base: url.replace(/\/+$/, ''), token } : null;
}

async function ciRequest(path: string, body?: unknown): Promise<Response> {
  const ci = ciDispatchConfig()!;
  return fetch(ci.base + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { authorization: `Bearer ${ci.token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function ciRunView(run: any, base: string): HostRollRun {
  return { via: 'ci', id: String(run.id), status: String(run.status ?? 'queued'), conclusion: run.conclusion ?? null, url: `${base}/logs/${run.id}` };
}

async function dispatchHostRoll(targets: string[]): Promise<HostRollDispatch> {
  const lane = hostRollLane();
  if (!lane) {
    return { ok: false, status: 503, body: { error: 'host roll lane unknown: set PT_SENTRY_ENV (dev|staging|production) or PT_HOST_ROLL_LANE on this control plane' } };
  }
  const hostsInput = targets.join(' ');
  const correlation = hostRollCorrelation();
  const inputs = { environment: lane.environment, hosts: hostsInput, roll_token: correlation };
  const ci = ciDispatchConfig();
  if (ci) {
    let resp: Response;
    try { resp = await ciRequest('/dispatch', { workflow: 'deploy-hosts.yml', ref: lane.ref, inputs }); }
    catch { return { ok: false, status: 502, body: { error: 'CI dispatch failed: controller unreachable' } }; }
    if (!resp.ok) {
      const detail = (await resp.text().catch(() => '')).trim().slice(0, 300);
      return { ok: false, status: 502, body: { error: 'CI dispatch failed', status: resp.status, detail } };
    }
    const queued = await resp.json().catch(() => ({})) as { id?: string };
    if (!/^[a-f0-9]{32}$/.test(String(queued.id ?? ''))) return { ok: false, status: 502, body: { error: 'CI dispatch returned no run id' } };
    return { ok: true, lane, correlation, run: ciRunView({ id: queued.id, status: 'queued' }, ci.base) };
  }
  const token = process.env.PT_GH_TOKEN;
  if (!token) {
    return { ok: false, status: 503, body: {
      error: 'one-click roll not configured: set PLATINUM_CI_URL + PLATINUM_CI_TOKEN (or PT_GH_TOKEN) on the control plane',
      manual: `node infra/ci/dispatch.mjs --workflow deploy-hosts.yml --ref ${lane.ref} --input environment=${lane.environment} --input hosts="${hostsInput}"`,
    } };
  }
  const resp = await fetch('https://api.github.com/repos/kortix-ai/platinum/actions/workflows/deploy-hosts.yml/dispatches', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'platinum-control-plane' },
    body: JSON.stringify({ ref: lane.ref, inputs }),
  });
  // GitHub returns 204 No Content on a successful dispatch.
  if (resp.status !== 204) {
    const detail = await resp.text().catch(() => '');
    return { ok: false, status: 502, body: { error: 'github workflow dispatch failed', status: resp.status, detail: detail.slice(0, 400) } };
  }
  let workflowRun: GithubWorkflowRun | null;
  try { workflowRun = await awaitExactHostRollWorkflowRun(correlation, hostsInput, token, lane.ref); }
  catch { return { ok: false, status: 502, body: { error: 'github workflow dispatch succeeded but exact run lookup failed; do not treat a heartbeat as roll evidence' } }; }
  if (!workflowRun) return { ok: false, status: 504, body: { error: 'github workflow dispatch succeeded but no exact correlated run became visible' } };
  return { ok: true, lane, correlation, run: { via: 'github', id: String(workflowRun.id), status: workflowRun.status, conclusion: workflowRun.conclusion, url: workflowRun.html_url } };
}

// Current state of a dispatched roll, from whichever system ran it.
async function hostRollRunStatus(run: { via?: string; id?: string }): Promise<HostRollRun | null> {
  if (run.via === 'ci' && /^[a-f0-9]{32}$/.test(String(run.id)) && ciDispatchConfig()) {
    const r = await ciRequest(`/runs/${run.id}`);
    return r.ok ? ciRunView(await r.json(), ciDispatchConfig()!.base) : null;
  }
  const token = process.env.PT_GH_TOKEN;
  if (run.via === 'github' && /^\d+$/.test(String(run.id)) && token) {
    const r = await fetch(`https://api.github.com/repos/kortix-ai/platinum/actions/runs/${run.id}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'platinum-control-plane' },
    });
    if (!r.ok) return null;
    const w = await r.json() as GithubWorkflowRun;
    return { via: 'github', id: String(w.id), status: w.status, conclusion: w.conclusion, url: w.html_url };
  }
  return null;
}

// Which of this control plane's hosts a region-wide roll would touch. Pure, so
// the selection rules are testable without a database or a dispatch.
//   - the public region must match (hosts.region is the datacenter);
//   - only 'ready' hosts with a fresh heartbeat roll; the rest are listed as
//     skipped with the reason, never silently dropped;
//   - hosts already on a current build are skipped unless includeCurrent;
//   - the least-loaded host goes first, so a bad build is caught by the health
//     gate on the machine running the fewest sandboxes.
const HOST_ROLL_FRESH_HB_S = 90;
type RegionRollCandidate = {
  id: string; region: string | null; publicRegion: string | null; state: string; hbAgeS: number | null;
  agentVersion: string | null; target: string | null; running: number;
};
function selectRegionRollHosts(
  rows: RegionRollCandidate[], region: string, currentSet: string[], includeCurrent: boolean,
) {
  const isCurrent = (v: string | null) => !!v && currentSet.length > 0
    && (currentSet.includes(v) || currentSet.includes(v.replace(/^git:/, '')));
  const roll: RegionRollCandidate[] = [];
  const skipped: { host_id: string; reason: string }[] = [];
  for (const h of rows) {
    if (h.publicRegion !== region) continue;
    if (h.state !== 'ready') { skipped.push({ host_id: h.id, reason: h.state }); continue; }
    if (h.hbAgeS == null || h.hbAgeS > HOST_ROLL_FRESH_HB_S) { skipped.push({ host_id: h.id, reason: 'no recent heartbeat' }); continue; }
    if (!h.target) { skipped.push({ host_id: h.id, reason: 'no deploy address' }); continue; }
    if (!includeCurrent && isCurrent(h.agentVersion)) { skipped.push({ host_id: h.id, reason: 'already current' }); continue; }
    roll.push(h);
  }
  roll.sort((a, b) => a.running - b.running || a.id.localeCompare(b.id));
  return { roll, skipped };
}

// A second roll must not start on hosts a first one is still restarting. The
// dispatched run is stamped on every targeted host (metadata.lastRoll, merged
// with || so heartbeats keep it); a region roll is refused while any of them
// still reports a run that has not completed.
const HOST_ROLL_INFLIGHT_MAX_MS = 4 * 60 * 60 * 1000;

async function stampHostRoll(ids: string[], d: Extract<HostRollDispatch, { ok: true }>): Promise<void> {
  const stamp = JSON.stringify({ lastRoll: { at: Date.now(), correlation: d.correlation, lane: d.lane.ref, run: { via: d.run.via, id: d.run.id } } });
  for (const id of ids) {
    await db.update(hosts).set({ metadata: sql`COALESCE(${hosts.metadata}, '{}'::jsonb) || ${stamp}::jsonb` }).where(eq(hosts.id, id));
  }
}

// A host's machine credential, revoked, and the revoke announced to every
// control-plane process (authInvalidation.ts) in the same transaction. Both
// tables are GLOBAL and `hosts` is REGIONAL (db/ownership.ts), so the host
// delete runs this through inGlobalHalf (db/global.ts) once its regional
// delete has found the row. RETURNING the PREFIX, not the id: the auth cache
// is keyed by prefix (it is what a bearer token carries), so an id is not
// something we can evict with.
async function revokeHostKeys(g: DbTx, id: string): Promise<string[]> {
  // Match on the structural api_keys.host_id binding, with the legacy
  // `host:<id>` name as a fallback for keys minted before that column existed —
  // the same pair bootstrapClaimDenied (api/hosts.ts) matches on, and gated on
  // the key actually carrying the host scope so an ordinary org key that
  // happens to be NAMED "host:…" is left alone.
  const revoked = await g.update(apiKeys).set({ revokedAt: new Date() }).where(and(
    isNull(apiKeys.revokedAt),
    or(
      eq(apiKeys.hostId, id),
      and(eq(apiKeys.name, `host:${id}`), sql`${apiKeys.scopes} @> '["host:*"]'::jsonb`),
    ),
  )).returning({ prefix: apiKeys.prefix });
  await recordAuthInvalidations(g, revoked.map((k) => authCacheKey.apiKey(k.prefix)));
  return revoked.map((k) => k.prefix);
}

export const clusterRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .use('/hosts/*', adminHostRegion)

  // Fleet spend roll-up. Per-host cumulative cost ($) since the host was
  // registered, plus a fleet total. Sampled every 60s by billing.sampleHostSpend
  // — no live AWS/Scaleway billing-API scraping needed. Hosts with price=0
  // (on-prem) report 0.00 and are skipped from the rate calc.
  .get('/spend', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const rows = await db.execute(sql`
      SELECT id, provider, provider_sku, provider_region, state,
             price_per_hour_cents,
             lifetime_cost_cents,
             extract(epoch from now() - created_at)::bigint AS uptime_s
        FROM ${hosts}
       ORDER BY lifetime_cost_cents DESC NULLS LAST, created_at
    `) as any[];
    let totalCents = 0;
    let rateCentsPerHour = 0;
    const per: any[] = [];
    for (const r of rows) {
      const c2 = Number(r.lifetime_cost_cents ?? 0);
      const pph = Number(r.price_per_hour_cents ?? 0);
      totalCents += c2;
      if (r.state !== 'lost' && r.state !== 'gone') rateCentsPerHour += pph;
      per.push({
        id: r.id, provider: r.provider, sku: r.provider_sku,
        region: r.provider_region, state: r.state,
        price_per_hour_usd: pph / 100,
        lifetime_cost_usd: c2 / 100,
        uptime_hours: Number(r.uptime_s ?? 0) / 3600,
      });
    }
    return c.json({
      hosts: per,
      total_lifetime_usd: totalCents / 100,
      current_burn_rate_usd_per_hour: rateCentsPerHour / 100,
      current_burn_rate_usd_per_day: (rateCentsPerHour / 100) * 24,
    });
  })

  // ── Hosts CRUD (admin only) ──────────────────────────────────────────
  .get('/hosts', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    // Joined with sandbox count + live freshness so the panel shows
    // everything an operator needs without N round-trips.
    const rows = (await db.execute(sql`
      SELECT h.*,
             (SELECT count(*)::int FROM ${sandboxes} s
                WHERE s.host_id = h.id AND s.deleted_at IS NULL AND s.state <> 'deleted') AS sandbox_count,
             extract(epoch from now() - h.last_heartbeat)::int AS hb_age_s
        FROM ${hosts} h
       ORDER BY h.region, h.zone, h.created_at
    `) as any[]).map(({ template_presence, ...h }) => ({
      // metadata.templatePresence as before, wherever the host's last presence beat put it (hostTemplatePresence.ts).
      ...h, metadata: metadataWithPresence(h.metadata, template_presence), gpus: hostGpus(h.metadata),
    }));
    // ?regions=all — the whole fleet, not just this region's hosts. `hosts` is
    // a regional table, so without this an operator on one control plane is
    // looking at part of the fleet and cannot tell (regionFanout.ts). Regions
    // that do not answer are named in the response rather than dropped.
    if (wantsAllRegions(c) && fanoutPossible()) {
      const replies = await fanOut(c, (body: any) => (Array.isArray(body) ? body : body?.rows ?? []));
      const merged = mergeRows(rows, replies, { sortKey: 'region' });
      if (merged.unavailable.length === 0) return c.json(merged.rows);
      return c.json({ rows: merged.rows, regions: { asked: replies.map((r) => r.region), unavailable: merged.unavailable } });
    }
    return c.json(rows);
  })

  // Operator uncordon. The host_reset cordon is derived every cycle from the
  // phantom_reaped bursts of the last 30 days, so clearing metadata.cordoned by
  // hand lasts one reconciler cycle — prod 2026-09-16 16:5x: cleared twice,
  // re-derived twice, node-5 out of placement for an hour on a false positive.
  // This is the one sanctioned way out: it stamps the host's reset events
  // acknowledged (the reconciler skips those), clears every cordon key, and
  // records who did it and why. It does NOT touch state: a draining or
  // quarantined host stays so. Auto-cordons for other reasons (slow_boot,
  // disk_pressure, edge_down) lift by themselves and need no operator.
  .post('/hosts/:id/uncordon', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const body = z.object({ reason: z.string().min(1).max(280) })
      .parse(await c.req.json().catch(() => ({})));
    const auth = c.get('auth');
    const [host] = await db.select({ id: hosts.id, metadata: hosts.metadata }).from(hosts).where(eq(hosts.id, id)).limit(1);
    if (!host) return c.json({ error: 'host not found' }, 404);
    const previousReason = ((host.metadata as any)?.cordonReason as string | undefined) ?? null;
    const acknowledged = await db.execute(sql`
      UPDATE host_events
         SET context = COALESCE(context, '{}'::jsonb) || jsonb_build_object(
               'acknowledged', true,
               'acknowledgedAt', now()::text,
               'acknowledgedBy', ${auth.userId ?? 'admin-token'}::text,
               'reason', ${body.reason}::text)
       WHERE host_id = ${id}
         AND kind = 'phantom_reaped'
         AND ts > NOW() - INTERVAL '30 days'
         AND COALESCE((context->>'acknowledged')::boolean, false) = false
       RETURNING id`) as any[];
    await db.execute(sql`
      UPDATE ${hosts}
         SET metadata = (COALESCE(metadata, '{}'::jsonb) - 'cordoned' - 'cordonReason' - 'cordonedAt' - 'cordonAlertedAt' - 'autoDrainedAt'
                         - 'probationBlocked' - 'probationBlockedAt')
       WHERE id = ${id}`);
    const { recordHostEvent } = await import('../hostEvents');
    recordHostEvent({
      hostId: id, kind: 'host_uncordoned', severity: 'info',
      message: `operator uncordon: ${body.reason} (was ${previousReason ?? 'not cordoned'}; ${acknowledged.length} reset event(s) acknowledged)`,
      context: { previousReason, acknowledgedResetEvents: acknowledged.length, by: auth.userId ?? 'admin-token' },
    });
    await audit(c, 'host.uncordoned', { resourceType: 'host', resourceId: id,
      metadata: { reason: body.reason, previous_reason: previousReason, acknowledged_reset_events: acknowledged.length } });
    return c.json({ id, previous_reason: previousReason, acknowledged_reset_events: acknowledged.length });
  })

  // Move a host between host pools (src/hostPools.ts). Takes effect on the
  // next placement: the scheduler reads hosts.pool on every attempt (and
  // re-checks it inside the allocating UPDATE). Sandboxes already on the host
  // stay where they are — a pool decides where NEW work goes, it never evicts;
  // drain the host first if its current tenants must leave. Their placed_pool
  // keeps the pool they landed in.
  .patch('/hosts/:id/pool', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const parsed = z.object({ pool: poolNameSchema }).safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'invalid pool', code: 'bad_request' }, 400);
    const id = c.req.param('id');
    const [prev] = await db.select({ pool: hosts.pool }).from(hosts).where(eq(hosts.id, id)).limit(1);
    if (!prev) return c.json({ error: 'host not found' }, 404);
    const [r] = await db.update(hosts).set({ pool: parsed.data.pool })
      .where(eq(hosts.id, id)).returning({ id: hosts.id, pool: hosts.pool });
    if (!r) return c.json({ error: 'host not found' }, 404);
    const [{ residents }] = await db.execute(sql`
      SELECT count(*)::int AS residents FROM ${sandboxes}
       WHERE host_id = ${id} AND deleted_at IS NULL AND state <> 'deleted'`) as any[];
    await audit(c, 'host.pool_changed', { resourceType: 'host', resourceId: id,
      metadata: { pool: r.pool, previous_pool: prev.pool } });
    return c.json({ id: r.id, pool: r.pool, previous_pool: prev.pool, dedicated: isDedicatedPool(r.pool), resident_sandboxes: Number(residents ?? 0) });
  })

  .post('/hosts/:id/state', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const body = z.object({ state: z.enum(['ready', 'draining', 'quarantined']) }).parse(await c.req.json());
    const id = c.req.param('id');
    // An operator's state is the operator's: drop the host's self-quarantine
    // mark so the agent cannot lift a quarantine set (or kept) here.
    const r = await db.update(hosts)
      .set({ state: body.state, metadata: metadataByOperator(body.state) })
      .where(eq(hosts.id, id)).returning({ id: hosts.id, state: hosts.state });
    if (!r[0]) return c.json({ error: 'host not found' }, 404);
    // Un-draining cancels any scheduled maintenance — clear the notice so the
    // user dashboard stops showing a restart that's no longer happening.
    if (body.state === 'ready') {
      await db.update(sandboxes).set({ metadata: sql`${sandboxes.metadata} - 'maintenance'` })
        .where(sql`${sandboxes.hostId} = ${id} AND jsonb_exists(${sandboxes.metadata}, 'maintenance')`);
    }
    await audit(c, 'host.state_changed', { resourceType: 'host', resourceId: id,
      metadata: { state: body.state } });
    return c.json(r[0]);
  })

  // Regional L2 cache canary toggle. hosts.regionalCacheEnabled (schema.ts)
  // gates whether THIS host's heartbeat gets real endpoints or an explicit
  // empty topology — see hosts.ts's /:id/heartbeat. The only writer of that
  // column: never derived from anything a host reports.
  .post('/hosts/:id/regional-cache', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const body = z.object({ enabled: z.boolean() }).parse(await c.req.json());
    const id = c.req.param('id');
    const [row] = await db.update(hosts).set({ regionalCacheEnabled: body.enabled })
      .where(eq(hosts.id, id)).returning({ id: hosts.id, regionalCacheEnabled: hosts.regionalCacheEnabled });
    if (!row) return c.json({ error: 'host not found' }, 404);
    await audit(c, 'host.regional_cache_toggled', { resourceType: 'host', resourceId: id,
      metadata: { enabled: body.enabled } });
    return c.json({ id: row.id, regional_cache_enabled: row.regionalCacheEnabled });
  })

  // Region-wide variant — the "enable l2 on all <region> hosts" primary
  // action once a cache node reports ready but l2 is dark on every host.
  .post('/hosts/regional-cache', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const body = z.object({ region: z.string().trim().min(1).max(64), enabled: z.boolean() }).parse(await c.req.json());
    const rows = await db.update(hosts).set({ regionalCacheEnabled: body.enabled })
      .where(eq(hosts.region, body.region)).returning({ id: hosts.id });
    await audit(c, 'host.regional_cache_toggled_region', { resourceType: 'host', resourceId: body.region,
      metadata: { enabled: body.enabled, host_count: rows.length } });
    return c.json({ region: body.region, regional_cache_enabled: body.enabled, host_count: rows.length });
  })

  // Drain a host for maintenance/reboot, SEAMLESSLY. Sets the host 'draining'
  // (scheduler stops placing new work) and lets the reconciler cold-migrate its
  // STOPPED sandboxes off to a compatible peer as they appear — a stopped
  // sandbox has no connected user, so the move is invisible (it auto-resumes on
  // the new host on next access, the same cold start ephemeral users already
  // see). Sandboxes auto-stop on inactivity, so the host empties on its OWN;
  // RUNNING ones are deliberately left alone (live-migrating them would be
  // user-visible). Reboot/update the host once it's empty.
  //   mode='lazy' (default) → set draining; reconciler evacuates STOPPED
  //        sandboxes; running ones drain as they idle. Seamless, slow.
  //   mode='now' (or force:true) → also STOP running sandboxes immediately so
  //        they evacuate now (auto-resume elsewhere on next access — seamless
  //        for idle, a brief cold-cycle for actively-connected ones).
  //   mode='scheduled' {deadline_minutes, reason} → POSTPONE WITH NOTICE: set
  //        draining + stamp each running sandbox with a maintenance notice
  //        (metadata.maintenance = {reason, restartAfter}) that shows on the
  //        user dashboard. STOPPED ones still evacuate now. At restartAfter the
  //        reconciler force-cycles the running ones (so the user got warned).
  //   {dry_run:true} → report only, don't change state.
  // Rebalance the fleet NOW: move stopped sandboxes from the fullest host to the
  // emptiest. The reconciler already does this continuously; this is the manual
  // handle for an operator who just added a host and does not want to wait for
  // the gradient to drain on its own.
  //
  // {dry_run:true} reports what WOULD move without moving it.
  // {force:true} bypasses the trigger threshold and the cooldown — for use right
  //   after adding a host, when the fleet is technically "not full enough" to
  //   trigger but an operator wants the new box populated now. It does NOT
  //   bypass the safety floor: it still refuses to move onto a host that is not
  //   meaningfully emptier, still requires snapshot compatibility, and still
  //   moves only stopped sandboxes with S3 snapshots.
  .post('/rebalance', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const body = z.object({ dry_run: z.boolean().optional(), force: z.boolean().optional() })
      .parse(await c.req.json().catch(() => ({})));

    const fleet = await db.execute(sql`
      SELECT h.id, h.public_ip, h.state, (h.metadata->>'cordoned') = 'true' AS cordoned,
             COALESCE((1 - (h.metadata->'diskUsage'->>'fsAvailBytes')::float
                          / NULLIF((h.metadata->'diskUsage'->>'fsTotalBytes')::float, 0)) * 100, 0) AS disk_pct,
             (SELECT count(*) FROM sandboxes s
               WHERE s.host_id = h.id AND s.deleted_at IS NULL AND s.state = 'stopped'
                 AND s.snap_refs_rootfs_key IS NOT NULL AND s.snap_refs_mem_key IS NOT NULL
                 AND (s.metadata->>'pool') IS NULL)::int AS movable
        FROM hosts h WHERE h.state IN ('ready','draining')
       ORDER BY disk_pct DESC`) as any[];
    const view = fleet.map((h) => ({
      host_id: h.id, ip: h.public_ip, state: h.state, cordoned: !!h.cordoned,
      disk_pct: Math.round(Number(h.disk_pct)), movable_sandboxes: Number(h.movable),
    }));

    if (body.dry_run) {
      const live = fleet.filter((h) => h.state === 'ready' && !h.cordoned);
      const spread = live.length >= 2
        ? Number(live[0].disk_pct) - Number(live[live.length - 1].disk_pct) : 0;
      return c.json({ dry_run: true, fleet: view, spread_pct: Math.round(spread),
        would_move: live.length >= 2 && spread >= 6 ? `${live[0].public_ip} → ${live[live.length - 1].public_ip}` : null });
    }

    const { rebalanceFleet } = await import('../reconciler');
    const res = await rebalanceFleet({ force: body.force });
    audit(c, 'cluster.rebalance', {
      resourceType: 'host', resourceId: res.source ?? null,
      metadata: { moved: res.moved, target: res.target, spreadPct: res.spreadPct, reason: res.reason, force: !!body.force },
    });
    return c.json({ ...res, fleet: view });
  })

  .post('/hosts/:id/drain', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const body = z.object({
      dry_run: z.boolean().optional(),
      force: z.boolean().optional(),
      mode: z.enum(['lazy', 'now', 'scheduled']).optional(),
      deadline_minutes: z.number().int().min(1).max(43200).optional(), // ≤30d
      reason: z.string().max(280).optional(),
    }).parse(await c.req.json().catch(() => ({})));
    const mode = body.mode ?? (body.force ? 'now' : 'lazy');

    const [host] = await db.select().from(hosts).where(eq(hosts.id, id)).limit(1);
    if (!host) return c.json({ error: 'host not found' }, 404);

    const all = await db.select().from(hosts);
    const fresh = (h: any) => Date.now() - new Date(h.lastHeartbeat as any).getTime() < 30_000;
    const targets = all.filter((h) => h.id !== id && h.state === 'ready' && fresh(h) && migrationCompatReason(host, h) === null);

    const onHost = await db.select().from(sandboxes).where(sql`
      ${sandboxes.hostId} = ${id} AND ${sandboxes.deletedAt} IS NULL
        AND ${sandboxes.state} IN ('running','stopped') AND (${sandboxes.metadata}->>'pool') IS NULL
    `);
    const stopped = onHost.filter((s) => s.state === 'stopped');
    const running = onHost.filter((s) => s.state === 'running');

    if (body.dry_run) {
      return c.json({ host: id, dry_run: true, mode, state: host.state,
        compatible_targets: targets.map((h) => h.id),
        stopped_will_evacuate: stopped.length, running: running.map((s) => s.id),
        note: targets.length ? 'set draining to begin; stopped sandboxes evacuate automatically (reconciler)' : 'NO compatible ready target — host cannot be drained yet' });
    }

    await db.update(hosts).set({ state: 'draining', metadata: metadataByOperator('draining') }).where(eq(hosts.id, id));

    const forced: string[] = [];
    const notified: string[] = [];
    let restartAfter: number | undefined;
    if (mode === 'now') {
      // stop running sandboxes now → reconciler cold-migrates them off.
      for (const s of running) {
        try {
          const commandId = await claimAndEnqueueSandboxStop(db, {
            sandboxId: s.id,
            hostId: id,
            extraWhere: eq(sandboxes.hostId, id),
          });
          if (commandId) forced.push(s.id);
        } catch { /* best-effort */ }
      }
    } else if (mode === 'scheduled') {
      // postpone-with-notice: stamp a maintenance notice the user dashboard
      // surfaces; the reconciler force-cycles each at restartAfter.
      const deadlineMin = body.deadline_minutes ?? 1440; // default 24h
      restartAfter = Math.floor(Date.now() / 1000) + deadlineMin * 60;
      const maint = JSON.stringify({
        reason: body.reason ?? 'scheduled host maintenance',
        restartAfter, scheduledAt: Math.floor(Date.now() / 1000), host: id,
      });
      for (const s of running) {
        try {
          await db.update(sandboxes).set({
            metadata: sql`jsonb_set(coalesce(${sandboxes.metadata}, '{}'::jsonb), '{maintenance}', ${maint}::jsonb)`,
          }).where(eq(sandboxes.id, s.id));
          notified.push(s.id);
        } catch { /* best-effort */ }
      }
    }

    await audit(c, 'host.drain', { resourceType: 'host', resourceId: id,
      metadata: { mode, stopped_evacuating: stopped.length, running_remaining: running.length, force_stopped: forced } });
    return c.json({
      host: id, state: 'draining', mode,
      compatible_targets: targets.map((h) => h.id),
      stopped_evacuating: stopped.length,
      running_remaining: running.map((s) => s.id),
      force_stopped: forced,
      notified, restart_after: restartAfter,
      note: !targets.length
        ? 'WARNING: no compatible ready target host — sandboxes cannot evacuate until one exists'
        : mode === 'now' ? 'draining: stopped + running (force-stopped) all evacuating now'
        : mode === 'scheduled' ? `draining: stopped evacuate now; ${notified.length} running notified, auto-restart at ${restartAfter ? new Date(restartAfter * 1000).toISOString() : '?'}`
        : 'draining: stopped evacuate now; running drain as they idle (pass mode=now or mode=scheduled to handle them)',
    });
  })

  // One-click host-agent roll (update this host to the latest build). Fires the
  // existing `deploy-hosts.yml` GitHub Action via workflow_dispatch — that
  // workflow builds the version-stamped linux binaries and rolls the host
  // health-gated + abort-on-failure. The roll itself is 0-downtime: the systemd
  // unit is KillMode=process so the VMs' cloud-hypervisor processes survive the
  // host-agent restart and are re-adopted (proven 6997/6997 across a roll). We
  // only KICK the workflow; GitHub Actions does the gated rollout, so this stays
  // a thin, safe trigger.
  //
  // Requires PT_GH_TOKEN on the control plane (a fine-grained PAT with
  // actions:write on the repo) — absent ⇒ 503 with the manual fallback. The
  // host's ssh alias (what deploy-hosts.yml maps to an IP) lives in
  // metadata.sshAlias; absent ⇒ 400.
  .post('/hosts/:id/roll', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const [host] = await db.select().from(hosts).where(eq(hosts.id, id)).limit(1);
    if (!host) return c.json({ error: 'host not found' }, 404);
    // Deploy target = the host's public IP (schema: public_ip is NOT NULL, so
    // every registered host has one). deploy-hosts.yml ssh-keyscans it and uses
    // a `Host *` deploy-key block, so ANY host is rollable with zero per-host
    // config — a new host is rollable the moment it registers. metadata.sshAlias
    // stays an optional override for a host only reachable via a named alias.
    const target = ((host.metadata as any)?.sshAlias as string | undefined) || host.publicIp;
    if (!target) {
      return c.json({ error: 'host has no public_ip or metadata.sshAlias — cannot map it to a deploy target' }, 400);
    }
    const d = await dispatchHostRoll([target]);
    if (!d.ok) return c.json(d.body, d.status);
    await stampHostRoll([id], d);
    const auth = c.get('auth');
    console.log(`[cluster] host-roll dispatched host=${id} target=${target} via=${d.run.via} lane=${d.lane.ref} by=${auth?.userId ?? 'admin-token'}`);
    await audit(c, 'host.roll', { resourceType: 'host', resourceId: id,
      metadata: { target, ref: d.lane.ref, environment: d.lane.environment, via: d.run.via, run_id: d.run.id, correlation: d.correlation } });
    return c.json({
      ok: true, host: id, target, ref: d.lane.ref, environment: d.lane.environment, runs_url: d.run.url, correlation: d.correlation,
      workflow_run: d.run,
      note: 'deploy-hosts dispatched. Poll this host-roll receipt until its conclusion is success before accepting a host heartbeat.',
    });
  })

  // Region-wide roll: every ready host of ONE public region that is behind, in
  // ONE deploy-hosts run. The workflow already rolls a host list serially,
  // health-gated, stopping at the first failure; this only picks the list.
  // Routed like every /hosts/* action: ?region=<public region> reaches the
  // control plane that owns those hosts (adminHostRegion).
  //   {region, dry_run:true}         → the hosts it would roll + the ones skipped
  //   {region, confirm:<region>}     → dispatch (confirm must repeat the region)
  //   include_current:true           → also re-roll hosts already current
  .post('/hosts/roll-region', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const body = z.object({
      region: z.string().trim().min(1).max(64),
      dry_run: z.boolean().optional(),
      include_current: z.boolean().optional(),
      confirm: z.string().optional(),
    }).parse(await c.req.json().catch(() => ({})));
    const rows = await db.execute(sql`
      SELECT h.id, h.region, h.state, h.agent_version, h.public_ip, h.metadata,
             extract(epoch from now() - h.last_heartbeat)::int AS hb_age_s,
             (SELECT count(*)::int FROM ${sandboxes} s
                WHERE s.host_id = h.id AND s.deleted_at IS NULL AND s.state = 'running') AS running
        FROM ${hosts} h
       ORDER BY h.created_at`) as any[];
    const candidates: RegionRollCandidate[] = rows.map((r) => ({
      id: r.id, region: r.region ?? null, publicRegion: publicRegionForDatacenter(r.region ?? null),
      state: String(r.state), hbAgeS: r.hb_age_s == null ? null : Number(r.hb_age_s),
      agentVersion: r.agent_version ?? null, target: (r.metadata?.sshAlias as string | undefined) || r.public_ip || null,
      running: Number(r.running ?? 0),
    }));
    // Same "current" rule as the admin badge: any build in
    // PT_HOST_SOURCE_VERSIONS, else PT_SOURCE_VERSION. Neither ⇒ unknown, so
    // nothing is skipped as current and the response says so.
    const set = (process.env.PT_HOST_SOURCE_VERSIONS ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const currentSet = set.length ? set : [process.env.PT_SOURCE_VERSION ?? ''].filter(Boolean);
    const { roll, skipped } = selectRegionRollHosts(candidates, body.region, currentSet, !!body.include_current);
    const view = {
      region: body.region, lane: hostRollLane(), version_known: currentSet.length > 0,
      hosts: roll.map((h) => ({ host_id: h.id, datacenter: h.region, agent_version: h.agentVersion, running_sandboxes: h.running })),
      skipped,
    };
    if (body.dry_run) return c.json({ dry_run: true, ...view });
    if (body.confirm !== body.region) return c.json({ error: 'confirm must repeat the region name', ...view }, 400);
    if (!roll.length) return c.json({ error: 'no host in this region needs a roll', ...view }, 409);

    // One roll at a time: refuse while a previous roll on any of these hosts
    // has not finished (or cannot be checked). Stale stamps age out.
    const inflight = candidates.filter((h) => h.publicRegion === body.region)
      .map((h) => (rows.find((r) => r.id === h.id)?.metadata as any)?.lastRoll)
      .filter((lr) => lr?.run && Date.now() - Number(lr.at ?? 0) < HOST_ROLL_INFLIGHT_MAX_MS);
    for (const runId of [...new Set(inflight.map((lr) => `${lr.run.via}:${lr.run.id}`))]) {
      const [via, rid] = runId.split(':');
      const status = await hostRollRunStatus({ via, id: rid }).catch(() => null);
      if (!status || status.status !== 'completed') {
        return c.json({ error: 'a roll is already running for this region; wait for it to finish', run: status ?? { via, id: rid }, ...view }, 409);
      }
    }

    const d = await dispatchHostRoll(roll.map((h) => h.target!));
    if (!d.ok) return c.json({ ...d.body, ...view }, d.status);
    await stampHostRoll(roll.map((h) => h.id), d);
    await audit(c, 'host.roll_region', { resourceType: 'host', resourceId: body.region,
      metadata: { hosts: roll.map((h) => h.id), skipped, ref: d.lane.ref, environment: d.lane.environment,
        via: d.run.via, run_id: d.run.id, correlation: d.correlation, include_current: !!body.include_current } });
    return c.json({ ok: true, ...view, run: d.run, correlation: d.correlation });
  })

  // Status of a dispatched roll for the admin panel's progress line. Same
  // routing as the dispatch; reads the run from whichever system ran it.
  .get('/hosts/roll-runs/:via/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const via = c.req.param('via'), id = c.req.param('id');
    if (!(via === 'ci' && /^[a-f0-9]{32}$/.test(id)) && !(via === 'github' && /^\d+$/.test(id))) return c.json({ error: 'invalid run' }, 400);
    const run = await hostRollRunStatus({ via, id }).catch(() => null);
    return run ? c.json(run) : c.json({ error: 'run status unavailable' }, 502);
  })

  // The acceptance verifier deliberately polls the CP rather than GitHub with
  // its organization token. It can observe only the workflow title minted by
  // the preceding dispatch, never an arbitrary run or a raw GitHub token.
  .get('/hosts/:id/rolls/:correlation', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const correlation = c.req.param('correlation');
    if (!/^jfs-[a-z2-7]{20}$/.test(correlation)) return c.json({ error: 'invalid host-roll correlation' }, 400);
    const [host] = await db.select().from(hosts).where(eq(hosts.id, id)).limit(1);
    if (!host) return c.json({ error: 'host not found' }, 404);
    // A CI-controller dispatch is found through the stamp the dispatch left.
    const last = (host.metadata as any)?.lastRoll;
    if (last?.correlation === correlation && last?.run?.via === 'ci') {
      const run = await hostRollRunStatus(last.run).catch(() => null);
      return run ? c.json({ host: id, correlation, state: 'tracked', workflow_run: run }) : c.json({ error: 'CI run lookup failed' }, 502);
    }
    const target = ((host.metadata as any)?.sshAlias as string | undefined) || host.publicIp;
    const token = process.env.PT_GH_TOKEN;
    if (!token) return c.json({ error: 'one-click roll not configured: PT_GH_TOKEN absent on the control plane' }, 503);
    let workflowRun: GithubWorkflowRun | null;
    try {
      workflowRun = await findExactHostRollWorkflowRun(correlation, target, token, hostRollLane()?.ref ?? 'main');
    } catch {
      return c.json({ error: 'github workflow run lookup failed' }, 502);
    }
    if (!workflowRun) return c.json({ host: id, correlation, state: 'dispatching' }, 202);
    return c.json({ host: id, correlation, state: 'tracked', workflow_run: hostRollRunView(workflowRun) });
  })

  // Admin-editable host pricing. Lets ops set the real $/h cost when a host
  // joined without provider metadata (legacy on-prem boxes, or a cloud host
  // whose provision script didn't carry SKU pricing). Used by the billing
  // sampler to accrue lifetime_cost_cents.
  // SKU is purely informational; price is the source of truth for spend.
  .patch('/hosts/:id/pricing', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const body = z.object({
      // price_per_hour_cents — integer USD cents. 0 = unknown/on-prem,
      // billing sampler skips. Cap at 100 USD/h ($876k/yr) for sanity.
      pricePerHourCents: z.number().int().min(0).max(10_000).optional(),
      // SKU label as the provider names it ("g4dn.metal", "L4-1-24G").
      providerSku:       z.string().max(120).optional(),
      // Whether to reset lifetime_cost_cents to 0 (useful after switching
      // pricing tiers — start the meter fresh from this point).
      resetLifetime:     z.boolean().optional(),
    }).parse(await c.req.json());
    const updates: any = {};
    if (body.pricePerHourCents !== undefined) updates.pricePerHourCents = body.pricePerHourCents;
    if (body.providerSku       !== undefined) updates.providerSku       = body.providerSku;
    if (body.resetLifetime) updates.lifetimeCostCents = 0;
    if (Object.keys(updates).length === 0) return c.json({ error: 'no fields to update' }, 400);
    const r = await db.update(hosts).set(updates).where(eq(hosts.id, c.req.param('id'))).returning({
      id: hosts.id, pricePerHourCents: hosts.pricePerHourCents,
      providerSku: hosts.providerSku, lifetimeCostCents: hosts.lifetimeCostCents,
    });
    if (!r[0]) return c.json({ error: 'host not found' }, 404);
    await audit(c, 'host.pricing_changed', { resourceType: 'host', resourceId: c.req.param('id'),
      metadata: { fields: Object.keys(updates) } });
    return c.json(r[0]);
  })

  // Hard-remove a host from the registry. Refuses if any live sandbox OR
  // any live volume still references the host — operator must drain those
  // first. host_commands cascade away (queue, not audit). Without the
  // volume check we'd 500 on the FK (volumes.host_id has no cascade — the
  // backing files are host-local and shouldn't be orphaned by a host
  // removal).
  //
  // Removing the row also REVOKES the host's machine credential, in the same
  // transaction. api_keys has no FK to hosts (deliberately — see the hostId
  // column note in db/schema.ts), so deleting the registry row used to leave
  // the `host:*` key on the decommissioned box fully live: the agent is still
  // running, and its next POST /internal/hosts/register re-inserts the row it
  // is bound to. The host reappears in the fleet minutes after an operator
  // deleted it, schedulable, with no second action from anyone. A decommission
  // that does not take the credential away is not a decommission.
  //
  // Ordered so a partial failure cannot leave the asymmetry that matters: a
  // revoked key with the row still present is a host an operator can see and
  // re-bootstrap (and a retried delete finishes), while a deleted row with a
  // live key is the silent-resurrection bug above. In one database both writes
  // are one transaction. On a regional control plane they cannot be — `hosts`
  // is REGIONAL, api_keys GLOBAL — so the revoke commits in the home database
  // first and the row delete commits here after it (inGlobalHalf, db/global.ts).
  // Until that split the revoke rode the regional transaction and failed 42501
  // there, and every host delete on us-east answered 409 with the host and its
  // key both still in place (machineCredentials.regional.int.test.ts). The 409
  // guards run BEFORE the transaction, so refusing the delete never touches
  // the credential — the host is still carrying sandboxes and must keep
  // talking to the CP — and the credential half runs only once THIS region's
  // delete found the row, so an id that is not a host here never revokes
  // another region's machine.
  .delete('/hosts/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    // ARCHIVED is excluded, and only archived. An archived sandbox's bytes are
    // in object storage (sandboxes.archive_s3_key / _bucket) and unarchive
    // re-places it through the scheduler — api/sandboxes.ts sets
    // `{ hostId: targetHostId, state: 'unarchiving' }`, so the old host_id is
    // never read. Counting them made a host undeletable by anything an operator
    // could do: production keeps 24,500 archived rows and retains them
    // indefinitely, so ANY box that ever served a sandbox is blocked forever.
    // One production host has sat `gone` since 2026-08-05 for exactly this —
    // 30 archived rows from two orgs, 0 cpu and 0 ram booked, still in the
    // fleet list and still re-firing host_lost every reconciler pass.
    //
    // This grants nothing the schema did not already allow: sandboxes.host_id
    // is `references(() => hosts.id, { onDelete: 'set null' })`, so the column
    // is nulled by the delete itself and every reader already handles null.
    //
    // RUNNING and STOPPED still block. A stopped box can be re-placed from its
    // S3 stop-snap, but only when it carries complete snap_refs — without them
    // the local jaildir on that host is the only copy, and 'failed-start' is
    // what a resume without one produces.
    const [{ n: sbxN }] = await db.execute(sql`
      SELECT count(*)::int AS n FROM ${sandboxes}
       WHERE host_id = ${id} AND deleted_at IS NULL
         AND state <> 'deleted' AND state <> 'archived'
    `) as any;
    if (Number(sbxN) > 0) {
      return c.json({ error: `host still has ${sbxN} sandbox(es); drain + delete first`, sandbox_count: Number(sbxN) }, 409);
    }
    const [{ n: volN }] = await db.execute(sql`
      SELECT count(*)::int AS n FROM volumes
       WHERE host_id = ${id} AND deleted_at IS NULL
    `) as any;
    if (Number(volN) > 0) {
      return c.json({ error: `host still has ${volN} volume(s); delete or migrate them first`, volume_count: Number(volN) }, 409);
    }
    try {
      const outcome = await db.transaction(async (tx) => {
        const r = await tx.delete(hosts).where(eq(hosts.id, id)).returning({ id: hosts.id });
        if (!r[0]) return { missing: true as const };
        // Every other control-plane process drops the key too
        // (authInvalidation.ts) — not only this one.
        const prefixes = await inGlobalHalf(tx, (g) => revokeHostKeys(g, id));
        return { missing: false as const, prefixes };
      });
      if (outcome.missing) return c.json({ error: 'host not found' }, 404);
      // AFTER commit, never before: evicting inside the transaction lets a
      // concurrent request re-populate the cache from the pre-commit row, which
      // would keep the revoked key authenticating for the full 30s TTL — the
      // exact window the agent's 1s command poll would land in.
      for (const pfx of outcome.prefixes) evict(authCacheKey.apiKey(pfx));
      // Its direct-routing name goes before the answer does, then its certificate row
      // (directCert.ts): the record first, retried, within 20 s in all (the API's idle limit is 60 s,
      // Cloudflare's proxy 100 s). 'kept' (no DNS configuration, Cloudflare failing, or out of time)
      // keeps the row, and the region leader's reconciler removes both; the answer says so.
      const directDns = await import('../directCert').then(({ forgetDirectHost }) => forgetDirectHost(id, { deadlineMs: 20_000 }))
        .catch((e) => { console.error(`[direct-cert] ${id}: not forgotten: ${(e as Error).message}`); return 'kept' as const; });
      await audit(c, 'host.deleted', { resourceType: 'host', resourceId: id,
        metadata: { revoked_api_keys: outcome.prefixes.length, direct_dns: directDns } });
      return c.json({ ok: true, id, revoked_api_keys: outcome.prefixes.length, direct_dns: directDns });
    } catch (e: any) {
      // FK violation from a table we didn't account for — surface the
      // actual reason instead of a generic 500.
      return c.json({ error: 'host has other dependencies', detail: String(e?.message ?? e) }, 409);
    }
  })

  // ── Bootstrap tokens (admin only) ────────────────────────────────────
  .post('/hosts/bootstrap-tokens', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const body = z.object({
      label:        z.string().min(1).max(120).optional(),
      // Both land as positional args of the install command: the installer's
      // shape (lowercase, digits, dashes), so neither can be an option like
      // --gpu or carry shell syntax.
      region:       z.string().regex(REGION_SHAPE, 'region: lowercase letters, digits and dashes').optional(),
      // Zone is a separate axis from region on this fleet (eu-west / nl-ams-2).
      // Without it the command lands the host in "<region> <region>", which
      // registers a real machine under a zone that exists nowhere else.
      zone:         z.string().regex(REGION_SHAPE, 'zone: lowercase letters, digits and dashes').optional(),
      // Host pool the new host joins (src/hostPools.ts). Omitted/'general' =
      // the shared fleet; anything else is a DEDICATED pool that only creates
      // naming it are placed into (e.g. 'fast' for the CI-runner hosts).
      pool:         poolNameSchema.optional(),
      ttl_seconds:  z.number().int().min(60).max(TOKEN_MAX_TTL_MS / 1000).optional(),
      // GPU host: the install command carries --gpu, which binds the host's
      // GPUs to vfio-pci before its reboot (infra/scripts/prep-gpu-vfio.sh).
      gpu:          z.boolean().optional(),
    }).parse(await c.req.json().catch(() => ({})));
    const gpu = body.gpu === true;
    const pool = body.pool && body.pool !== GENERAL_POOL ? body.pool : null;
    const id = `htok_${ulid()}`;
    // 16 bytes of entropy → 26 base32 chars. Prefix lets log scrapers spot
    // a leaked token by shape alone, the same pattern as `pt_live_…` keys.
    const secret = `htok_${b32(16)}`;
    const tokenHash = await sha256Hex(secret);
    const ttlMs = (body.ttl_seconds ?? TOKEN_TTL_MS / 1000) * 1000;
    const expiresAt = new Date(Date.now() + ttlMs);
    const auth = c.get('auth');
    await db.insert(hostBootstrapTokens).values({
      id, tokenHash,
      label: body.label ?? null,
      region: body.region ?? null,
      pool,
      createdBy: auth.userId ?? 'admin-token',
      expiresAt,
    });
    // Build the install command the operator copy-pastes onto the new box.
    // Single curl + bash, token + control plane URL as args so the script
    // never has to ship an embedded secret. Region/zone go as positional
    // args (sudo strips env vars by default — see install.sh comment).
    // The token appears twice by design: once in the Authorization header to
    // AUTHORIZE the download (the script body embeds fleet S3 + vsock secrets,
    // so it is not a public asset), and once as $1 for the script itself to
    // register with. Header, not ?token=, so the secret stays out of proxy
    // and access logs.
    const apiUrl = publicApiUrlForHost(c.req.header('host'));
    const rgnSuffix = body.region
      ? ` ${shellArg(body.region)} ${shellArg(body.zone ?? body.region)}` // zone defaults to the region name (waw-3 → waw-3 in scaleway's flat naming)
      : '';
    const installCmd = `curl -fsSL -H 'Authorization: Bearer ${secret}' ${shellArg(`${apiUrl}/install.sh`)} | sudo bash -s -- ${shellArg(secret)} ${shellArg(apiUrl)}${rgnSuffix}${gpu ? ' --gpu' : ''}`;
    await audit(c, 'host.bootstrap_token_created', { resourceType: 'host', resourceId: id,
      metadata: { label: body.label ?? null, region: body.region ?? null, zone: body.zone ?? null, pool, gpu, expires_at: expiresAt.toISOString() } });
    return c.json({
      id, expires_at: expiresAt.toISOString(),
      label: body.label ?? null, region: body.region ?? null, zone: body.zone ?? null,
      pool: pool ?? GENERAL_POOL,
      gpu,
      // ONLY chance to see plaintext — same posture as POST /v1/auth/api-keys.
      token_returned_once: secret,
      install_command: installCmd,
    }, 201);
  })

  .get('/hosts/bootstrap-tokens', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const rows = await db.select({
      id: hostBootstrapTokens.id,
      label: hostBootstrapTokens.label,
      region: hostBootstrapTokens.region,
      pool: hostBootstrapTokens.pool,
      createdBy: hostBootstrapTokens.createdBy,
      expiresAt: hostBootstrapTokens.expiresAt,
      usedAt: hostBootstrapTokens.usedAt,
      usedByHostId: hostBootstrapTokens.usedByHostId,
      createdAt: hostBootstrapTokens.createdAt,
    }).from(hostBootstrapTokens).orderBy(desc(hostBootstrapTokens.createdAt)).limit(100);
    return c.json(rows);
  })

  .delete('/hosts/bootstrap-tokens/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const r = await db.delete(hostBootstrapTokens).where(eq(hostBootstrapTokens.id, c.req.param('id'))).returning({ id: hostBootstrapTokens.id });
    if (!r[0]) return c.json({ error: 'token not found' }, 404);
    await audit(c, 'host.bootstrap_token_deleted', { resourceType: 'host', resourceId: c.req.param('id'),
      metadata: {} });
    return c.json({ ok: true });
  })

  // ── Scaleway integration: design-stage stub ──────────────────────────
  // Hidden by default so the dashboard doesn't surface a button that always
  // 501s. Set PT_SCALEWAY_PREVIEW=1 to expose the planned-shape JSON for
  // SDK wiring; see docs/SCALEWAY-INTEGRATION.md for the build-out plan.
  .post('/hosts/providers/scaleway/provision', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    if (process.env.PT_SCALEWAY_PREVIEW !== '1') {
      return c.json({ error: 'scaleway provisioning not enabled — use the bootstrap-token flow (curl /install.sh)' }, 404);
    }
    return c.json({
      error: 'not yet implemented — design ready, see docs/SCALEWAY-INTEGRATION.md',
      planned_shape: {
        zone:          'fr-par-2 | nl-ams-1 | pl-waw-1',
        commercial_type: 'EM-B112X-SSD | EM-B130E-NVMe-64G | EM-A115X-SSD | …',
        scaleway_api_key: '(SCW_SECRET_KEY — encrypted at rest)',
        scaleway_project_id: 'optional, default project',
        label:         'optional',
      },
      flow: [
        '1. CP encrypts SCW_SECRET_KEY with PT_SIG_PRIVATE_KEY-derived KEK + stores per-org',
        '2. POST baremetal/v1/zones/<zone>/servers with cloud-init user_data',
        '3. user_data calls /install.sh with a freshly-minted bootstrap token',
        '4. CP polls /servers/{id} until status=ready (~3-8 min for bare metal)',
        '5. host self-registers via the bootstrap token',
        '6. dashboard surfaces the new host within 5s',
      ],
    }, 501);
  });
