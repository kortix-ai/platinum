// Runners: what happens when the guard (abuse.ts) sees abuse, the spawn rate
// limits, and operator notices.
//
//   response   a mining-pool connection (onEgressSample) is conclusive: the
//              job's run is cancelled on GitHub, the runner VM is stopped
//              (reaping; the controller deletes it) and the org is
//              suspended. The CPU pattern is a heuristic, so it acts the same
//              way only on a restricted org (the free tier: never deposited,
//              where the abuse is); on any other org it is flagged and the
//              operators told, and a person decides. A stratum port with no
//              listed host is only flagged.
//   suspended  every live runner VM of a suspended org is stopped (a
//              suspension also catches a miner's other matrix jobs).
//   api        an API runner VM (apiRunners.ts, a sandbox with metadata
//              runner=api and no runner_vms row) gets the same response;
//              stopping one deletes its sandbox (there is no GitHub run).
//   rate       spawnRoom/grantSpawns: runner VMs a restricted org, and the
//              whole region, may start per minute. The controller asks
//              before it starts VMs (it owns the spawn; this module only
//              counts).
//   notices    an email to runners.abuse_notify_emails through Platinum's
//              mailer and a POST to runners.abuse_notify_url, when set; the
//              log line always.
//
// Everything runs on the region leader (the guard, the controller), so the
// rate windows live in memory; a new leader starts them empty, which errs
// towards allowing one minute of spawns.

import { and, eq, inArray } from 'drizzle-orm';
import { db, sql } from '../db/client';
import { cfgNumber, cfgString, K, orgTierName } from '../config';
import { sendEmail } from '../email/client';
import { auditRaw } from '../audit';
import { GitHubError } from '../github/client';
import { invalidateOrgSuspension } from '../orgSuspension';
import { installationGh, repoPath, type GhFn } from './github';
import { egressHits, poolAddresses, type Egress } from './blocklist';
import { runnerAbuseFlags, runnerVms } from './schema';
import { apiRunnerVm, deleteApiRunner } from './apiRunners';
import { ulid } from 'ulid';

const RATE_WINDOW_MS = 60_000;
/** How long an automatic suspension lasts unless an operator lifts it sooner. */
export const AUTO_SUSPEND_MS = 30 * 86_400_000;
const LIVE = ['booting', 'idle', 'busy'];

/** A restricted org: on the free tier (it never deposited), where the abuse is. */
export function restrictedOrg(orgId: string): boolean {
  const t = orgTierName(orgId);
  return t === null || t === 'free';
}

// ── spawn rate ─────────────────────────────────────────────────────────────

const granted = new Map<string, number[]>(); // 'org:<id>' | 'global' -> grant times, one per VM

function recent(key: string, now: number): number[] {
  const xs = (granted.get(key) ?? []).filter(t => t > now - RATE_WINDOW_MS);
  granted.set(key, xs);
  return xs;
}

/**
 * VMs this org may start now: what is left of the last minute's window for
 * it (restricted orgs only) and for the region. The controller asks before a
 * scale-up and grants what it starts.
 */
export function spawnRoom(orgId: string, now = Date.now()): number {
  const global = cfgNumber(K.RUNNERS_SPAWNS_PER_MIN_GLOBAL);
  let room = Math.max(0, global - recent('global', now).length);
  if (restrictedOrg(orgId)) room = Math.min(room, Math.max(0, cfgNumber(K.RUNNERS_SPAWNS_PER_MIN_RESTRICTED) - recent(`org:${orgId}`, now).length));
  return room;
}

/** Forget the spawn rate windows, as a new leader's process starts (the controller's reset). */
export const resetSpawnRate = () => granted.clear();

/**
 * A granted spawn that started nothing (its sandbox create was paced: no
 * room, no VM): its grant goes back, so retrying a paced spawn does not use
 * up the org's minute.
 */
export function returnSpawn(orgId: string, now = Date.now()): void {
  for (const key of [`org:${orgId}`, 'global']) {
    const xs = recent(key, now);
    if (xs.length) xs.pop();
  }
}

/**
 * Take one VM start from this org's spawn budget now (an API runner create),
 * or say how long until the minute's window has room: the oldest grant in
 * each full window leaving it. Synchronous, so two creates cannot both take
 * the last one.
 */
export function takeSpawn(orgId: string, now = Date.now()): { ok: true } | { ok: false; retryAfterS: number } {
  if (spawnRoom(orgId, now) >= 1) { grantSpawns(orgId, 1, now); return { ok: true }; }
  const full: Array<[string, number]> = [['global', cfgNumber(K.RUNNERS_SPAWNS_PER_MIN_GLOBAL)]];
  if (restrictedOrg(orgId)) full.push([`org:${orgId}`, cfgNumber(K.RUNNERS_SPAWNS_PER_MIN_RESTRICTED)]);
  let waitMs = 0;
  for (const [key, limit] of full) {
    const xs = recent(key, now);
    if (xs.length < limit) continue;
    // A limit of 0 never opens: a full minute is the honest wait.
    const oldest = limit > 0 ? xs[xs.length - limit]! : now;
    waitMs = Math.max(waitMs, oldest + RATE_WINDOW_MS - now);
  }
  return { ok: false, retryAfterS: Math.max(1, Math.ceil(waitMs / 1000)) };
}

/** Count `n` VMs the controller started for this org. */
export function grantSpawns(orgId: string, n: number, now = Date.now()): void {
  for (const key of [`org:${orgId}`, 'global']) {
    const xs = recent(key, now);
    for (let i = 0; i < n; i++) xs.push(now);
  }
}

// ── notices ────────────────────────────────────────────────────────────────

export type Notice = { subject: string; orgId: string; kind: string; detail: Record<string, unknown> };
export type Notifier = (n: Notice) => Promise<void>;

const defaultNotifier: Notifier = async (n) => {
  console.error(JSON.stringify({ t: new Date().toISOString(), level: 'error', msg: 'runner abuse notice', ...n }));
  const sends: Array<Promise<void>> = [];
  const to = cfgString(K.RUNNERS_ABUSE_NOTIFY_EMAILS).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const subject = `[runners abuse] ${n.subject} (org ${n.orgId})`;
  const text = `${n.subject}\n\norg: ${n.orgId}\nkind: ${n.kind}\n${JSON.stringify(n.detail, null, 2)}\n\nReview: /_admin (Runners, Abuse)`;
  const esc = (s: string) => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
  for (const addr of to) {
    sends.push(sendEmail({ to: addr, subject, text, html: `<pre>${esc(text)}</pre>`, category: 'runner_abuse' }).then((r) => {
      if (!r.sent && !r.skipped) throw new Error(`email to ${addr}: ${r.error ?? r.status}`);
    }));
  }
  const url = cfgString(K.RUNNERS_ABUSE_NOTIFY_URL);
  if (url) sends.push(postNotice(url, { text: subject, ...n }));
  const results = await Promise.allSettled(sends);
  const failed = results.filter(r => r.status === 'rejected') as PromiseRejectedResult[];
  if (failed.length && failed.length === results.length) throw failed[0]!.reason;
};

async function postNotice(url: string, body: unknown): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
      if (r.ok) return;
      if (r.status < 500 && r.status !== 429) throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      if (attempt === 3) throw e;
    }
    await new Promise(r => setTimeout(r, 300 * attempt));
  }
}

let notifier: Notifier = defaultNotifier;
/** Tests: record notices instead of sending them (null restores the default). */
export const setNotifier = (fn: Notifier | null) => { notifier = fn ?? defaultNotifier; };

export async function notify(n: Notice): Promise<void> {
  await notifier(n).catch(e => console.warn(`[runners] abuse notice not delivered: ${String(e).slice(0, 200)}`));
}

// ── stopping a job ─────────────────────────────────────────────────────────

let ghFor: (installationId: number) => GhFn = installationGh;
/** Tests: GitHub as a fake. */
export const setAbuseGitHub = (fn: ((installationId: number) => GhFn) | null) => { ghFor = fn ?? installationGh; };

/**
 * Cancel the VM's job's workflow run on GitHub (there is no per-job cancel),
 * then stop the VM (reaping: the controller deletes it). In that order: the
 * runner hears the cancellation and the run shows "cancelled" rather than a
 * lost runner. 409 means the run already finished. Returns the run it
 * cancelled, if any.
 */
export async function stopRunnerJob(sandboxId: string, why: string): Promise<{ stopped: boolean; runId: number | null }> {
  // The run is the job's, so its repository is the job's (an organization's
  // runner takes any of its repositories' jobs): the org's row for it by
  // GitHub's id, else (no id on record) by the name the job carries.
  const [vm] = await sql<Array<{ org_id: string; repo: string; repo_id: string | null; job_id: string | null; run_id: string | null; installation_id: string | null }>>`
    SELECT v.org_id, COALESCE(j.repo, v.repo) AS repo, COALESCE(j.repo_id, r.repo_id) AS repo_id, v.job_id, j.run_id, r.installation_id
    FROM runner_vms v
    LEFT JOIN runner_jobs j ON j.org_id = v.org_id AND j.id = v.job_id
    LEFT JOIN LATERAL (
      SELECT r.repo_id, r.installation_id FROM runner_repos r
      WHERE r.org_id = v.org_id AND (r.repo_id = COALESCE(j.repo_id, v.repo_id)
        OR (r.full_name = COALESCE(j.repo, v.repo) AND (r.repo_id IS NULL OR COALESCE(j.repo_id, v.repo_id) IS NULL)))
      ORDER BY r.repo_id = COALESCE(j.repo_id, v.repo_id) IS TRUE DESC LIMIT 1) r ON TRUE
    WHERE v.sandbox_id = ${sandboxId}`;
  if (!vm) return { stopped: false, runId: null };
  const runId = vm.run_id == null ? null : Number(vm.run_id);
  if (runId !== null && vm.installation_id) {
    try { await ghFor(Number(vm.installation_id))('POST', `${repoPath(vm.repo, vm.repo_id)}/actions/runs/${runId}/cancel`); }
    catch (e) {
      if (!(e instanceof GitHubError && e.status === 409)) console.warn(`[runners] abuse: cancelling run ${runId} of ${vm.repo} failed: ${String(e).slice(0, 200)}`);
    }
  }
  const moved = await db.update(runnerVms).set({ state: 'reaping', reason: why.slice(0, 500) })
    .where(and(eq(runnerVms.sandboxId, sandboxId), inArray(runnerVms.state, LIVE))).returning({ k: runnerVms.sandboxId });
  return { stopped: moved.length > 0, runId };
}

/** Suspend the org for AUTO_SUSPEND_MS. An existing, active suspension (an operator's) is left as it is. */
export async function suspendForAbuse(orgId: string, reason: string, now = Date.now()): Promise<boolean> {
  const rows = await sql`
    INSERT INTO org_suspensions (org_id, reason, suspended_by, expires_at)
    VALUES (${orgId}, ${reason.slice(0, 500)}, 'runners_abuse', ${new Date(now + AUTO_SUSPEND_MS).toISOString()}::timestamptz)
    ON CONFLICT (org_id) DO UPDATE SET reason = EXCLUDED.reason, suspended_by = EXCLUDED.suspended_by,
      expires_at = EXCLUDED.expires_at, suspended_at = now(), cleanup_grace_hours = NULL
      WHERE org_suspensions.expires_at <= now()
    RETURNING org_id`;
  invalidateOrgSuspension(orgId);
  if (rows.length) {
    await auditRaw({ orgId, action: 'runner.abuse.suspend', resourceType: 'org', resourceId: orgId, actorType: 'system', status: 'ok',
      metadata: { reason, expires_at: new Date(now + AUTO_SUSPEND_MS).toISOString() } }, { sync: true });
  }
  return rows.length > 0;
}

// ── the response ───────────────────────────────────────────────────────────

export type AbuseVm = { sandbox_id: string; org_id: string; repo: string; repo_id?: string | number | null; label: string; job_id: string | number | null; api?: boolean };

/**
 * A detection on one VM, already recorded as a flag (abuse.ts). Conclusive
 * (`egress`) or on a restricted org: stop it and suspend the org. Otherwise:
 * leave it for an operator. The operators are told either way.
 */
export async function respond(vm: AbuseVm, kind: 'cpu' | 'egress', why: string): Promise<'stopped' | 'flagged'> {
  const restricted = restrictedOrg(vm.org_id);
  const enforce = kind === 'egress' || restricted;
  let runId: number | null = null;
  if (enforce) {
    if (vm.api) await deleteApiRunner(vm.org_id, vm.sandbox_id, `abuse: ${why}`);
    else ({ runId } = await stopRunnerJob(vm.sandbox_id, `abuse: ${why}`));
    await suspendForAbuse(vm.org_id, `automatic: ${kind === 'egress' ? 'mining-pool egress' : 'sustained mining-like CPU'} on runner ${vm.sandbox_id}`);
  }
  await notify({
    subject: enforce ? `${kind} abuse: job stopped, org suspended` : `possible ${kind} abuse on a ${restricted ? 'restricted' : 'paying'} org: review`,
    orgId: vm.org_id, kind,
    detail: { why, sandbox: vm.sandbox_id, repo: vm.repo, label: vm.label, job: vm.job_id == null ? null : Number(vm.job_id), run: runId },
  });
  return enforce ? 'stopped' : 'flagged';
}

/** One flag per (VM, kind); true when this call made it. */
export async function flagOnce(vm: AbuseVm, kind: string, detail: string): Promise<boolean> {
  const rows = await db.insert(runnerAbuseFlags).values({
    id: `raf_${ulid()}`, orgId: vm.org_id, sandboxId: vm.sandbox_id, repo: vm.repo, repoId: vm.repo_id == null ? null : Number(vm.repo_id), label: vm.label,
    jobId: vm.job_id == null ? null : Number(vm.job_id), kind, detail: detail.slice(0, 1000),
  }).onConflictDoNothing().returning({ id: runnerAbuseFlags.id });
  return rows.length > 0;
}

/**
 * Connections a producer saw a runner VM make (the host's flow sampler,
 * egressFlows.ts). A listed pool host or one of its addresses is
 * conclusive; a stratum port alone is flagged for review. Returns what it did.
 */
export async function onEgressSample(sandboxId: string, egress: readonly Egress[]): Promise<'stopped' | 'flagged' | 'none'> {
  if (!egress.length) return 'none';
  const hits = egressHits(egress, poolAddresses());
  if (!hits.length) return 'none';
  const [ghVm] = await sql<AbuseVm[]>`
    SELECT v.sandbox_id, v.org_id, v.repo, COALESCE(v.repo_id, CASE WHEN j.repo = v.repo THEN j.repo_id END) AS repo_id, v.label, v.job_id
    FROM runner_vms v LEFT JOIN runner_jobs j ON j.org_id = v.org_id AND j.id = v.job_id WHERE v.sandbox_id = ${sandboxId}`;
  const vm = ghVm ?? await apiRunnerVm(sandboxId);
  if (!vm) return 'none';
  const conclusive = hits.filter(h => h.match !== 'port');
  if (conclusive.length) {
    const h = conclusive[0]!;
    const why = `connected to a mining pool (${h.host ?? h.ip})`;
    if (!await flagOnce(vm, 'egress', `${why}; ${conclusive.length} connection(s)`)) return 'none';
    return respond(vm, 'egress', why);
  }
  if (await flagOnce(vm, 'egress_port', `connections on stratum ports: ${hits.slice(0, 5).map(h => `${h.ip ?? h.host}:${h.port}`).join(', ')}`)) {
    await notify({ subject: 'stratum-port egress: review', orgId: vm.org_id, kind: 'egress_port', detail: { sandbox: sandboxId, hits: hits.slice(0, 10) } });
    return 'flagged';
  }
  return 'none';
}

/**
 * The live API runner VMs of these orgs, by sandboxes_live_api_runner_idx: its
 * predicate with the runner key and value as SQL literals (a parameter can
 * never match a partial index), keyed by org. Exported with its client as an
 * argument so the tests plan this exact statement.
 */
export const liveApiRunnersOfOrgs = (q: typeof sql, orgIds: readonly string[]) => q<Array<{ id: string; org_id: string }>>`
    SELECT x.id, x.org_id FROM sandboxes x
    WHERE x.org_id = ANY(${[...orgIds]}::text[])
      AND x.deleted_at IS NULL AND x.state NOT IN ('deleted', 'failed-start') AND (x.metadata->>'runner') = 'api'
      AND NOT EXISTS (SELECT 1 FROM runner_vms v WHERE v.sandbox_id = x.id)`;

/**
 * Every live runner VM of a suspended org is stopped, API runner VMs deleted.
 * Returns the sandboxes it stopped.
 *
 * The active suspensions are read first, and with none (the usual case) the
 * pass reads nothing else. Prod 2026-12-07: the join from sandboxes walked all
 * ~80k live rows and detoasted their metadata, 27 s every 30 s, for 3
 * suspensions none of whose orgs had a live API runner.
 */
export async function stopSuspendedOrgs(): Promise<string[]> {
  const suspended = await sql<Array<{ org_id: string; reason: string }>>`
    SELECT org_id, reason FROM org_suspensions WHERE expires_at > now()`;
  if (!suspended.length) return [];
  const reasons = new Map(suspended.map(s => [s.org_id, s.reason]));
  const orgIds = [...reasons.keys()];
  const rows = await sql<Array<{ sandbox_id: string; org_id: string }>>`
    SELECT v.sandbox_id, v.org_id FROM runner_vms v
    WHERE v.org_id = ANY(${orgIds}::text[]) AND v.state IN ('booting', 'idle', 'busy')`;
  const out: string[] = [];
  for (const r of rows) if ((await stopRunnerJob(r.sandbox_id, `org suspended: ${reasons.get(r.org_id)}`)).stopped) out.push(r.sandbox_id);
  for (const r of await liveApiRunnersOfOrgs(sql, orgIds)) {
    if (await deleteApiRunner(r.org_id, r.id, `org suspended: ${reasons.get(r.org_id)}`)) out.push(r.id);
  }
  return out;
}

/** Tests: empty rate windows, the default notifier and GitHub. */
export function resetAbuseResponse(): void {
  granted.clear(); setNotifier(null); setAbuseGitHub(null);
}
