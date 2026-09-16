// Cluster admin — super-admin-only routes for managing the host fleet from
// the dashboard. Before this lived, adding a host meant:
//   ssh root@new-box, edit /etc/systemd/.../platinum-host-agent.service,
//   paste ADMIN_TOKEN, systemctl daemon-reload && start.
//
// Now: mint a one-time bootstrap token, run `curl /install.sh | sudo bash
// -s -- <TOKEN>` on the new box, host self-registers + appears in the
// dashboard.

import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { and, eq, isNull, or, sql, desc } from 'drizzle-orm';
import { db } from '../db/client';
import { hosts, hostBootstrapTokens, sandboxes, apiKeys, volumes, volumeAttachments, juicefsVolumeOperations } from '../db/schema';
import { sha256Hex } from '../crypto';
import { migrationCompatReason } from '../migration';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { claimAndEnqueueSandboxStop } from '../sandboxStopAdmission';
import type { AuthCtx } from '../auth';
import { evict, authCacheKey } from '../authCache';
import { audit } from '../audit';
import { wakeHost } from '../commandWake';
import { canonicalJson, sha256hex } from '../idempotency';
import { JUICEFS_GIB } from '../juicefsVolumeQuota';
import { hostSupportsJuicefs, juicefsHostSqlGate, readyJuicefsConfigFingerprint } from '../juicefsHostCapability';
import { publicJuicefsOperation } from './volumes';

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

async function findExactHostRollWorkflowRun(token: string, target: string, githubToken: string): Promise<GithubWorkflowRun | null> {
  const response = await fetch('https://api.github.com/repos/kortix-ai/platinum/actions/workflows/deploy-hosts.yml/runs?event=workflow_dispatch&branch=main&per_page=100', {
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
    if (run.event === 'workflow_dispatch' && run.head_branch === 'main' && run.display_title === expectedTitle
      && Number.isSafeInteger(run.id) && typeof run.status === 'string' && typeof run.head_sha === 'string'
      && typeof run.html_url === 'string') {
      return run as GithubWorkflowRun;
    }
  }
  return null;
}

async function awaitExactHostRollWorkflowRun(token: string, target: string, githubToken: string): Promise<GithubWorkflowRun | null> {
  const deadline = Date.now() + HOST_ROLL_RUN_DISCOVERY_MS;
  while (Date.now() < deadline) {
    const run = await findExactHostRollWorkflowRun(token, target, githubToken);
    if (run) return run;
    await new Promise(resolve => setTimeout(resolve, HOST_ROLL_RUN_POLL_MS));
  }
  return null;
}

export const clusterRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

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
    const rows = await db.execute(sql`
      SELECT h.*,
             (SELECT count(*)::int FROM ${sandboxes} s
                WHERE s.host_id = h.id AND s.deleted_at IS NULL AND s.state <> 'deleted') AS sandbox_count,
             extract(epoch from now() - h.last_heartbeat)::int AS hb_age_s
        FROM ${hosts} h
       ORDER BY h.region, h.zone, h.created_at
    `);
    return c.json(rows as any[]);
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
         SET metadata = (COALESCE(metadata, '{}'::jsonb) - 'cordoned' - 'cordonReason' - 'cordonedAt' - 'cordonAlertedAt' - 'autoDrainedAt')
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

  .post('/hosts/:id/state', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const body = z.object({ state: z.enum(['ready', 'draining', 'quarantined']) }).parse(await c.req.json());
    const id = c.req.param('id');
    const r = await db.update(hosts).set({ state: body.state }).where(eq(hosts.id, id)).returning({ id: hosts.id, state: hosts.state });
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

    await db.update(hosts).set({ state: 'draining' }).where(eq(hosts.id, id));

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
    const token = process.env.PT_GH_TOKEN;
    const repo = 'kortix-ai/platinum';
    const wf = 'deploy-hosts.yml';
    const runsUrl = `https://github.com/${repo}/actions/workflows/${wf}`;
    if (!token) {
      return c.json({
        error: 'one-click roll not configured: PT_GH_TOKEN absent on the control plane',
        manual: `gh workflow run ${wf} -f hosts="${target}"`,
        runs_url: runsUrl,
      }, 503);
    }
    const correlation = hostRollCorrelation();
    const resp = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${wf}/dispatches`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'platinum-control-plane',
      },
      body: JSON.stringify({ ref: 'main', inputs: { environment: 'Development', hosts: target, roll_token: correlation } }),
    });
    // GitHub returns 204 No Content on a successful dispatch.
    if (resp.status !== 204) {
      const detail = await resp.text().catch(() => '');
      return c.json({ error: 'github workflow dispatch failed', status: resp.status, detail: detail.slice(0, 400), runs_url: runsUrl }, 502);
    }
    let workflowRun: GithubWorkflowRun | null;
    try {
      workflowRun = await awaitExactHostRollWorkflowRun(correlation, target, token);
    } catch {
      return c.json({ error: 'github workflow dispatch succeeded but exact run lookup failed; do not treat a heartbeat as roll evidence', runs_url: runsUrl }, 502);
    }
    if (!workflowRun) {
      return c.json({ error: 'github workflow dispatch succeeded but no exact correlated run became visible', runs_url: runsUrl }, 504);
    }
    const auth = c.get('auth');
    console.log(`[cluster] host-roll dispatched host=${id} target=${target} by=${auth?.userId ?? 'admin-token'}`);
    await audit(c, 'host.roll', { resourceType: 'host', resourceId: id,
      metadata: { target, ref: 'main', workflow_run_id: workflowRun.id, correlation } });
    return c.json({
      ok: true, host: id, target, ref: 'main', runs_url: runsUrl, correlation,
      workflow_run: hostRollRunView(workflowRun),
      note: 'deploy-hosts workflow dispatched and exactly correlated. Poll this host-roll receipt until its workflow conclusion is success before accepting a host heartbeat.',
    });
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
    const target = ((host.metadata as any)?.sshAlias as string | undefined) || host.publicIp;
    const token = process.env.PT_GH_TOKEN;
    if (!token) return c.json({ error: 'one-click roll not configured: PT_GH_TOKEN absent on the control plane' }, 503);
    let workflowRun: GithubWorkflowRun | null;
    try {
      workflowRun = await findExactHostRollWorkflowRun(correlation, target, token);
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
  // Both writes in one transaction, so a partial failure cannot leave the
  // asymmetry that matters: a revoked key with the row still present is a host
  // an operator can see and re-bootstrap, while a deleted row with a live key
  // is the silent-resurrection bug above. The 409 guards run BEFORE the
  // transaction, so refusing the delete never touches the credential — the
  // host is still carrying sandboxes and must keep talking to the CP.
  .delete('/hosts/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const [{ n: sbxN }] = await db.execute(sql`
      SELECT count(*)::int AS n FROM ${sandboxes}
       WHERE host_id = ${id} AND deleted_at IS NULL AND state <> 'deleted'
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
        // Match on the structural api_keys.host_id binding, with the legacy
        // `host:<id>` name as a fallback for keys minted before that column
        // existed — the same pair bootstrapClaimDenied (api/hosts.ts) matches
        // on, and gated on the key actually carrying the host scope so an
        // ordinary org key that happens to be NAMED "host:…" is left alone.
        // RETURNING the PREFIX, not the id: the auth cache is keyed by prefix
        // (it is what a bearer token carries), so an id is not something we can
        // evict with.
        const revoked = await tx.update(apiKeys).set({ revokedAt: new Date() }).where(and(
          isNull(apiKeys.revokedAt),
          or(
            eq(apiKeys.hostId, id),
            and(eq(apiKeys.name, `host:${id}`), sql`${apiKeys.scopes} @> '["host:*"]'::jsonb`),
          ),
        )).returning({ prefix: apiKeys.prefix });
        return { missing: false as const, prefixes: revoked.map((k) => k.prefix) };
      });
      if (outcome.missing) return c.json({ error: 'host not found' }, 404);
      // AFTER commit, never before: evicting inside the transaction lets a
      // concurrent request re-populate the cache from the pre-commit row, which
      // would keep the revoked key authenticating for the full 30s TTL — the
      // exact window the agent's 1s command poll would land in.
      for (const pfx of outcome.prefixes) evict(authCacheKey.apiKey(pfx));
      await audit(c, 'host.deleted', { resourceType: 'host', resourceId: id,
        metadata: { revoked_api_keys: outcome.prefixes.length } });
      return c.json({ ok: true, id, revoked_api_keys: outcome.prefixes.length });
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
      region:       z.string().min(1).max(64).optional(),
      // Zone is a separate axis from region on this fleet (eu-west / nl-ams-2).
      // Without it the command lands the host in "<region> <region>", which
      // registers a real machine under a zone that exists nowhere else.
      zone:         z.string().min(1).max(64).optional(),
      ttl_seconds:  z.number().int().min(60).max(TOKEN_MAX_TTL_MS / 1000).optional(),
    }).parse(await c.req.json().catch(() => ({})));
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
    const apiUrl = process.env.PT_PUBLIC_API_URL ?? `https://${c.req.header('host') ?? 'api.platinum.dev'}`;
    const rgnSuffix = body.region
      ? ` ${body.region} ${body.zone ?? body.region}` // zone defaults to the region name (waw-3 → waw-3 in scaleway's flat naming)
      : '';
    const installCmd = `curl -fsSL -H 'Authorization: Bearer ${secret}' ${apiUrl}/install.sh | sudo bash -s -- ${secret} ${apiUrl}${rgnSuffix}`;
    await audit(c, 'host.bootstrap_token_created', { resourceType: 'host', resourceId: id,
      metadata: { label: body.label ?? null, region: body.region ?? null, zone: body.zone ?? null, expires_at: expiresAt.toISOString() } });
    return c.json({
      id, expires_at: expiresAt.toISOString(),
      label: body.label ?? null, region: body.region ?? null, zone: body.zone ?? null,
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

  // ── JuiceFS operator escape hatch ─────────────────────────────────────
  // A detach/delete/snapshot_delete that goes `uncertain` with
  // `manual_required_at` set has already had its side effect on the host
  // proven unrecoverable by the normal reconciler path (reconciler.ts's
  // replayUncertainJuicefsOperations() deliberately refuses any row where
  // manual_required_at IS NOT NULL -- "safe" automatic replay stops exactly
  // where the prior host effect can no longer be proven, and re-issuing past
  // that point is a human decision, not a retry). This endpoint is that
  // human decision, made explicit and audited instead of hand-written SQL.
  .post('/juicefs/operations/:id/resolve', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const opId = c.req.param('id');
    const Body = z.object({ action: z.enum(['resume', 'abandon']).default('resume') });
    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json().catch(() => ({}))); }
    catch (e: any) { return c.json({ error: e?.message ?? 'invalid body', code: 'bad_request' }, 400); }

    const [op] = await db.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, opId)).limit(1);
    if (!op) return c.json({ error: 'operation not found' }, 404);
    if (op.state !== 'uncertain' || !op.manualRequiredAt) {
      return c.json({
        error: 'operation is not an uncertain, manual-required JuiceFS operation',
        code: 'juicefs_operation_not_manual', state: op.state,
      }, 409);
    }
    if (op.kind !== 'detach' && op.kind !== 'delete' && op.kind !== 'snapshot_delete') {
      return c.json({
        error: `resolve does not support operation kind '${op.kind}'`,
        code: 'juicefs_operation_kind_unsupported',
      }, 409);
    }

    if (body.action === 'abandon') {
      // Only for the exact case Fix 3 leaves behind: a detach that was never
      // even dispatched (or went uncertain) because its sandbox is already
      // gone. There is no guest left to unmount and no future retry target,
      // but the host-side JuiceFS attachment state (state file, virtiofsd
      // export, cross-host RW marker) is NOT known to be cleaned up -- that
      // cleanup command does not exist on the host-agent yet. So this marks
      // the CP side detached (unblocking DELETE /v1/volumes/:id) and says so
      // plainly, rather than pretending the volume is actually clean.
      if (op.kind !== 'detach') {
        return c.json({ error: 'abandon is only supported for a stuck detach operation', code: 'juicefs_abandon_kind_unsupported' }, 409);
      }
      if (!op.attachmentId) return c.json({ error: 'operation has no attachment to abandon', code: 'juicefs_operation_missing_attachment' }, 409);
      const [attachment] = await db.select().from(volumeAttachments).where(eq(volumeAttachments.id, op.attachmentId)).limit(1);
      if (!attachment) return c.json({ error: 'attachment not found' }, 404);
      const [sbx] = await db.select({ deletedAt: sandboxes.deletedAt }).from(sandboxes).where(eq(sandboxes.id, attachment.sandboxId)).limit(1);
      if (!sbx || !sbx.deletedAt) {
        return c.json({
          error: 'abandon is only allowed once the attachment\'s sandbox has been deleted',
          code: 'juicefs_abandon_sandbox_not_deleted',
        }, 409);
      }
      const resolved = await db.transaction(async (tx) => {
        await tx.update(volumeAttachments).set({
          state: 'detached', detachedAt: new Date(), updatedAt: new Date(),
          error: 'operator-abandoned after sandbox deletion; host-side JuiceFS attachment state was not verified cleaned up',
        }).where(and(eq(volumeAttachments.id, attachment.id), isNull(volumeAttachments.detachedAt)));
        const [updated] = await tx.update(juicefsVolumeOperations).set({
          // `manual_resolution` carries a DB-enforced fixed taxonomy
          // (bootstrap_identity | attachment_transport | namespace_mutation
          // | git_workspace | usage_evidence) for what a HOST receipt proved
          // -- an operator decision is not one of those, so it is recorded
          // in `result` instead of forcing a schema change onto this fix.
          state: 'cancelled', updatedAt: new Date(), completedAt: new Date(),
          result: { resolved_by: 'operator_abandon' },
          error: 'operator abandoned: sandbox already deleted, host-side cleanup not confirmed',
        }).where(eq(juicefsVolumeOperations.id, op.id)).returning();
        return updated!;
      });
      await audit(c, 'juicefs.admin_operation_abandoned', {
        orgId: op.orgId, resourceType: 'juicefs_volume_operation', resourceId: op.id,
        metadata: { attachment_id: attachment.id, sandbox_id: attachment.sandboxId, volume_id: op.volumeId },
        sync: true,
      });
      return c.json({
        ok: true,
        action: 'abandon',
        operation: publicJuicefsOperation(resolved),
        warning: 'the attachment is marked detached on the control plane only -- host-side JuiceFS export/attachment state may still be live, and a subsequent host volume delete may still refuse until that residue is cleaned up',
      });
    }

    // resume: re-issue the same logical operation as a NEW operation/command,
    // carrying the SAME fence the original admission recorded (attachment id
    // + attach_epoch + volume generation come from `expected`, never
    // recomputed from current rows -- a stale fence fails closed on the
    // host's own check rather than racing whatever changed since).
    const expected = (op.expected ?? {}) as Record<string, unknown>;
    const namespaceFingerprint = await readyJuicefsConfigFingerprint();
    if (!namespaceFingerprint) return c.json({ error: 'JuiceFS storage configuration is unavailable', code: 'juicefs_storage_mismatch' }, 503);

    let volumeId: string | null = op.volumeId;
    let targetHostId: string | null = null;
    let commandOp: 'volume.juicefs_detach' | 'volume.juicefs_delete' | 'volume.juicefs_snapshot_delete';
    let payload: Record<string, unknown>;
    let sandboxIdForCommand: string | null = null;

    if (op.kind === 'detach') {
      if (!op.attachmentId || !volumeId) return c.json({ error: 'operation has no attachment/volume to resume', code: 'juicefs_operation_missing_attachment' }, 409);
      const [attachment] = await db.select().from(volumeAttachments).where(eq(volumeAttachments.id, op.attachmentId)).limit(1);
      if (!attachment || attachment.detachedAt) return c.json({ error: 'attachment is no longer live', code: 'juicefs_attachment_not_attached' }, 409);
      const [v] = await db.select().from(volumes).where(eq(volumes.id, volumeId)).limit(1);
      if (!v || v.driver !== 'juicefs') return c.json({ error: 'volume not found' }, 404);
      // A detach must land on the SAME host that holds the live export --
      // it cannot be relocated like delete/snapshot_delete can.
      const hostId = attachment.hostId;
      if (!hostId) return c.json({ error: 'attachment has no host to resume onto', code: 'juicefs_host_incompatible' }, 409);
      const [host] = await db.select({ id: hosts.id, juicefsVolumeV: hosts.juicefsVolumeV, juicefsConfigFingerprint: hosts.juicefsConfigFingerprint })
        .from(hosts).where(and(eq(hosts.id, hostId), eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsHostSqlGate(namespaceFingerprint))).limit(1);
      if (!host || !hostSupportsJuicefs(host, namespaceFingerprint)) return c.json({ error: 'the attachment\'s host is not fresh or lacks a matching JuiceFS capability', code: 'juicefs_host_incompatible' }, 409);
      targetHostId = host.id;
      commandOp = 'volume.juicefs_detach';
      sandboxIdForCommand = attachment.sandboxId;
      payload = {
        attachmentId: attachment.id, volumeId: v.id, organizationId: v.orgId, sandboxId: attachment.sandboxId,
        mountPath: typeof expected.mountPath === 'string' ? expected.mountPath : attachment.mountPath,
        quotaBytes: v.sizeGb * JUICEFS_GIB, inodeQuota: v.inodeQuota,
        volumeGeneration: expected.volumeGeneration ?? v.generation,
        attachEpoch: expected.attachEpoch ?? attachment.attachEpoch,
        namespaceFingerprint,
      };
    } else {
      if (!volumeId) return c.json({ error: 'operation has no volume to resume', code: 'juicefs_operation_missing_attachment' }, 409);
      const [v] = await db.select().from(volumes).where(eq(volumes.id, volumeId)).limit(1);
      if (!v || v.driver !== 'juicefs') return c.json({ error: 'volume not found' }, 404);
      const [host] = await db.select({ id: hosts.id, juicefsVolumeV: hosts.juicefsVolumeV, juicefsConfigFingerprint: hosts.juicefsConfigFingerprint })
        .from(hosts).where(and(eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsHostSqlGate(namespaceFingerprint)))
        .orderBy(desc(hosts.lastHeartbeat)).limit(1);
      if (!host || !hostSupportsJuicefs(host, namespaceFingerprint)) return c.json({ error: 'no fresh host advertises the required JuiceFS filesystem', code: 'juicefs_host_incompatible' }, 503);
      targetHostId = host.id;
      if (op.kind === 'delete') {
        commandOp = 'volume.juicefs_delete';
        payload = {
          volumeId: v.id, organizationId: v.orgId, quotaBytes: v.sizeGb * JUICEFS_GIB, inodeQuota: v.inodeQuota,
          volumeGeneration: expected.volumeGeneration ?? v.generation, namespaceFingerprint,
        };
      } else {
        commandOp = 'volume.juicefs_snapshot_delete';
        if (!op.snapshotId) return c.json({ error: 'operation has no snapshot to resume', code: 'juicefs_operation_missing_attachment' }, 409);
        payload = {
          volumeId: v.id, organizationId: v.orgId, quotaBytes: v.sizeGb * JUICEFS_GIB, inodeQuota: v.inodeQuota,
          volumeGeneration: expected.volumeGeneration ?? v.generation, namespaceFingerprint, snapshotId: op.snapshotId,
        };
      }
    }

    const newOpId = `jfop_${ulid()}`;
    const idempotencyKey = `admin-resume:${op.id}:${ulid()}`;
    const request = { ...payload, resumedFrom: op.id };
    const created = await db.transaction(async (tx) => {
      await tx.insert(juicefsVolumeOperations).values({
        id: newOpId, orgId: op.orgId, kind: op.kind, idempotencyKey,
        requestHash: sha256hex(canonicalJson(request)),
        expected: { ...expected, resumedFrom: op.id },
        volumeId: op.volumeId, targetVolumeId: op.targetVolumeId, attachmentId: op.attachmentId,
        snapshotId: op.snapshotId, hostId: targetHostId, state: 'pending',
      });
      const commandId = await enqueueHostCommand({
        hostId: targetHostId!, sandboxId: sandboxIdForCommand, op: commandOp,
        payload: { ...payload, operationId: newOpId, ...(op.kind === 'delete' ? { deleteLeaseId: newOpId } : {}), ...(op.kind === 'snapshot_delete' ? { checkpointLeaseId: newOpId } : {}) },
      }, tx);
      const [dispatched] = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() })
        .where(eq(juicefsVolumeOperations.id, newOpId)).returning();
      if (op.attachmentId) {
        await tx.update(volumeAttachments).set({ operationCommandId: commandId, updatedAt: new Date() })
          .where(eq(volumeAttachments.id, op.attachmentId));
      }
      // Link the old operation as superseded rather than deleting it -- it
      // remains the durable record of the first attempt and why it needed a
      // human decision.
      await tx.update(juicefsVolumeOperations).set({
        // See the `abandon` branch above for why this does not set
        // `manual_resolution`.
        state: 'cancelled', updatedAt: new Date(), completedAt: new Date(),
        result: { resolved_by: 'operator_resume', superseded_by: newOpId },
      }).where(eq(juicefsVolumeOperations.id, op.id));
      return dispatched!;
    });
    wakeHost(targetHostId!);
    await audit(c, 'juicefs.admin_operation_resumed', {
      orgId: op.orgId, resourceType: 'juicefs_volume_operation', resourceId: op.id,
      metadata: { new_operation_id: newOpId, kind: op.kind, host_id: targetHostId },
      sync: true,
    });
    return c.json({ ok: true, action: 'resume', operation: publicJuicefsOperation(created), superseded_operation_id: op.id }, 202);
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
