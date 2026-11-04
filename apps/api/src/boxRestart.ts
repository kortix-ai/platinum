// Restart and auto-heal for a box whose guest stopped answering.
//
// 2026-11-04 03:49, main2: the guest agent stopped answering vsock for ~9
// minutes (a freeze storm: vold's commit freezes held every filesystem while a
// heavy write burst drained). Cloud Hypervisor and the host were healthy. Every
// exec 504'd, the disk did not save, and the only remedy the product offered
// was "do not stop the box until this clears". A user without bare-metal access
// had no way out.
//
// What a restart is, for a root-volume box (the host's stopRootVolume, proven
// on main2 twice): a best-effort guest `sync`, a freeze+commit that fails on a
// hung guest, SIGKILL of CH, then vold commits what is on the block device
// without a freeze — crash-consistent, the state a power cut leaves — and a
// start refuses (root_volume_flushing / root_volume_unsaved) until that commit
// lands, so a restart can never boot a stale disk. RAM and running programs
// are lost; everything already written to the disk is kept.
//
// A restart is a record on the row (`metadata.restart`) that the reconciler
// drives (`advanceRestarts`): stopping → starting → done | failed. The record
// survives a CP restart, and the request path only writes it and kicks the
// driver once, so `POST /v1/sandboxes/:id/restart` answers at once and any
// client (ptxp, the web app, an agent) follows `GET /v1/sandboxes/:id`
// `.restart`.
//
// Auto-heal (`healTick`) writes the same record with reason 'heal' when a PTXP
// box's guest has not answered the host's probe for HEAL_AFTER while the host
// keeps reporting (so CH and the host are alive). It waits longer while the
// box's disks report freeze trouble: a freeze storm drains by itself, and a
// kill then loses RAM for nothing (11-04 recovered at 03:58:55). Bounded: one
// heal per HEAL_GAP per box, HEAL_MAX_PER_DAY, then it pages and leaves the box
// to its user (`ptxp restart`). The reconciler's invm-ping reaper skips the
// boxes heal owns, so a live hung VM is never phantom-reaped to failed-start
// under it.
import { sql, type SQL } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes } from './db/schema';
import { claimAndEnqueueSandboxStop } from './sandboxStopAdmission';
import { capabilityLost } from './capabilityLoss';
import { isRootSandbox } from './vol/rootVolume';
import type { AuthCtx } from './auth';

export type RestartReason = 'user' | 'heal';
export type RestartPhase = 'stopping' | 'starting' | 'done' | 'failed';

/** `metadata.restart`, as stored and as served (GET /v1/sandboxes/:id `.restart`). */
export interface RestartRecord {
  id: string;
  reason: RestartReason;
  phase: RestartPhase;
  requested_at: string;
  /** Start elsewhere (?move=1): set by the caller, or after a start on the same host failed. */
  move: boolean;
  /** The guest was not answering when the restart was asked for (then the save is crash-consistent). */
  hung: boolean;
  /** Since when the guest has not answered (the host's probe), when known. */
  hung_since: string | null;
  host_from: string | null;
  host_to?: string | null;
  /** Start attempts made. */
  attempts: number;
  finished_at?: string | null;
  /** What happened to the data: 'saved' (nothing lost), 'crash_consistent' (what reached the disk is kept), 'lost'. */
  data?: 'saved' | 'crash_consistent' | 'lost' | null;
  /** For 'lost': the last save that is kept. */
  saved_at?: string | null;
  /** One line for a person. */
  note?: string | null;
  error?: string | null;
}

const env = (k: string, d: number) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && v > 0 ? v : d;
};

/** The guest has not answered this long (CH and host alive): heal. */
export const HEAL_AFTER_S = () => env('PT_BOX_HEAL_AFTER_S', 300);
/** The same while the box's disks report freeze trouble (a storm drains by itself). */
export const HEAL_AFTER_STORM_S = () => env('PT_BOX_HEAL_AFTER_STORM_S', 900);
/** At most one heal per box this often… */
export const HEAL_GAP_S = () => env('PT_BOX_HEAL_GAP_S', 1800);
/** …and this many per box per 24 h. */
export const HEAL_MAX_PER_DAY = () => env('PT_BOX_HEAL_MAX_PER_DAY', 3);
/** A restart that has not finished in this long failed (it pages). */
export const RESTART_DEADLINE_S = () => env('PT_BOX_RESTART_DEADLINE_S', 1200);
/** Heal on unless PT_BOX_HEAL=0. */
export const healEnabled = () => process.env.PT_BOX_HEAL !== '0';

/** The host must have reported the guest this recently (it is alive and reporting). */
const HOST_FRESH_MS = 3 * 60_000;
/** A box this young is still booting: never healed. */
const BOOT_GRACE_MS = 5 * 60_000;

/** A mount error that says the guest could not be frozen or thawed (vold commit.go). */
export function isFreezeTrouble(error: string | null | undefined): boolean {
  // vold's strings (commit.go; #2615 adds guest_writing_hard / "writes faster than its device").
  return /frozen|freeze|thaw|writing[_ ]hard|writes faster than its device|committed .* late/i.test(error ?? '');
}

/** The restart record of a row, when it has one. */
export function restartOf(metadata: unknown): RestartRecord | null {
  const r = (metadata as any)?.restart;
  return r && typeof r === 'object' && typeof r.phase === 'string' ? (r as RestartRecord) : null;
}

export function isActive(r: RestartRecord | null): boolean {
  return !!r && (r.phase === 'stopping' || r.phase === 'starting');
}

// ── the decisions (pure: the int tests drive the DB side) ──────────────────

export interface HealInput {
  state: string;
  experience: string | null;
  rootVolume: boolean;
  startedAt: Date | null;
  agent: { ready?: boolean; at?: string; misses?: number; unreadySince?: string } | null;
  restart: RestartRecord | null;
  /** ISO times of earlier heals (metadata.heals). */
  heals: string[];
  /** Errors on the box's mounts now. */
  mountErrors: string[];
  /** Another command is in flight for the box (resize, snapshot…). */
  busy: boolean;
}

export type HealDecision =
  | { heal: true; hungSince: string; storm: boolean }
  | { heal: false; why: 'not_eligible' | 'answering' | 'host_silent' | 'booting' | 'restarting' | 'busy' | 'waiting' | 'budget'; inS?: number };

/**
 * Whether to heal a box now. Only PTXP boxes on a root volume (a restart of
 * one can never boot a stale disk); only while the host keeps reporting (a
 * silent host is the host's problem, not the guest's); never while booting,
 * restarting or another command runs; after HEAL_AFTER (HEAL_AFTER_STORM
 * during freeze trouble) of continuous silence; within the budget.
 */
export function healDecision(h: HealInput, now = Date.now()): HealDecision {
  if (h.state !== 'running' || h.experience !== 'box' || !h.rootVolume) return { heal: false, why: 'not_eligible' };
  const a = h.agent;
  if (!a?.at || a.ready !== false || (Number(a.misses) || 0) < 2) return { heal: false, why: 'answering' };
  if (now - Date.parse(a.at) > HOST_FRESH_MS) return { heal: false, why: 'host_silent' };
  if (h.startedAt && now - h.startedAt.getTime() < BOOT_GRACE_MS) return { heal: false, why: 'booting' };
  if (isActive(h.restart)) return { heal: false, why: 'restarting' };
  if (h.busy) return { heal: false, why: 'busy' };
  const since = a.unreadySince && Number.isFinite(Date.parse(a.unreadySince)) ? Date.parse(a.unreadySince) : Date.parse(a.at) - (Number(a.misses) || 0) * 30_000;
  const storm = h.mountErrors.some(isFreezeTrouble);
  const after = (storm ? HEAL_AFTER_STORM_S() : HEAL_AFTER_S()) * 1000;
  if (now - since < after) return { heal: false, why: 'waiting', inS: Math.ceil((after - (now - since)) / 1000) };
  const recent = h.heals.map((t) => Date.parse(t)).filter((t) => Number.isFinite(t) && now - t < 24 * 3600_000);
  if (recent.length >= HEAL_MAX_PER_DAY() || recent.some((t) => now - t < HEAL_GAP_S() * 1000)) return { heal: false, why: 'budget' };
  return { heal: true, hungSince: new Date(since).toISOString(), storm };
}

export type RestartStep =
  | { do: 'wait' }
  | { do: 'start' }
  | { do: 'restop' }
  | { do: 'done' }
  | { do: 'fail'; error: string };

/** What a restart in `r` does next, the row being in `state`. */
export function restartStep(r: RestartRecord, state: string, now = Date.now()): RestartStep {
  if (!isActive(r)) return { do: 'wait' };
  if (now - Date.parse(r.requested_at) > RESTART_DEADLINE_S() * 1000) return { do: 'fail', error: `did not finish within ${Math.round(RESTART_DEADLINE_S() / 60)} min (state ${state})` };
  if (state === 'deleted' || state === 'lost') return { do: 'fail', error: `the machine is ${state}` };
  if (r.phase === 'stopping') {
    if (state === 'stopped' || state === 'failed-start') return { do: 'start' };
    // The host answered the stop with an error and left it running: once more.
    if (state === 'running') return r.attempts < 1 ? { do: 'restop' } : { do: 'fail', error: 'the host could not stop it' };
    return { do: 'wait' };
  }
  // starting
  if (state === 'running') return { do: 'done' };
  if (state === 'stopped' || state === 'failed-start') return r.attempts >= 6 ? { do: 'fail', error: 'it did not start' } : { do: 'start' };
  return { do: 'wait' };
}

/**
 * The data statement for a finished restart. Root and work mounts of a
 * restarted box that carry a `lost:` error (settleStrandedMount: the host no
 * longer held unsaved writes) lost what came after their last save; else
 * everything on the disk is kept, and a hung guest's restart is
 * crash-consistent (what was only in its memory is gone).
 */
export function dataStatement(r: Pick<RestartRecord, 'hung' | 'hung_since'>, mounts: Array<{ error: string | null; lastCommitAt: Date | string | null }>): Pick<RestartRecord, 'data' | 'saved_at' | 'note'> {
  const lost = mounts.filter((m) => /^lost\b/i.test(m.error ?? ''));
  if (lost.length) {
    const at = lost.map((m) => (m.lastCommitAt ? new Date(m.lastCommitAt).toISOString() : null)).filter(Boolean).sort()[0] ?? null;
    return { data: 'lost', saved_at: at, note: `changes after ${at ? at.slice(11, 19) + ' UTC' : 'the last save'} could not be saved; the disk is as it was then` };
  }
  if (r.hung) {
    const since = r.hung_since ? ` (it stopped answering at ${r.hung_since.slice(11, 16)} UTC)` : '';
    return { data: 'crash_consistent', saved_at: null, note: `everything written to disk is kept; running programs, and writes still in its memory${since}, are gone` };
  }
  return { data: 'saved', saved_at: null, note: 'nothing on disk was lost; running programs were restarted' };
}

// ── the DB side ─────────────────────────────────────────────────────────────

const iso = (d = new Date()) => d.toISOString();

async function setRestart(id: string, rec: RestartRecord, extra = sql`'{}'::jsonb`): Promise<void> {
  await db.execute(sql`
    UPDATE ${sandboxes}
       SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('restart', ${JSON.stringify(rec)}::jsonb) || ${extra}
     WHERE id = ${id}
  `);
  try {
    const { invalidateSbx } = await import('./api/sandboxes');
    invalidateSbx(id);
  } catch {
    // The cache ages out by itself.
  }
}

export class RestartRefused extends Error {
  constructor(public status: 409 | 422, public code: string, message: string) {
    super(message);
  }
}

/**
 * Asks for a restart of `sbx`: records it and starts its stop (or its start,
 * when it is already down). Idempotent while one is going on: that one is
 * returned. Kicks the driver once; the reconciler carries it from there.
 */
export async function requestRestart(
  sbx: { id: string; state: string; hostId: string | null; metadata: unknown; startedAt?: Date | null },
  opts: { reason: RestartReason; move?: boolean; hungSince?: string | null },
): Promise<RestartRecord> {
  const cur = restartOf(sbx.metadata);
  if (isActive(cur)) return cur!;
  if (!(await isRootSandbox(sbx.id))) {
    throw new RestartRefused(422, 'restart_unsupported', 'only a machine on a root volume can be restarted this way; stop and start it instead');
  }
  const agent = (sbx.metadata as any)?.agent;
  const hung = opts.reason === 'heal' || (agent?.ready === false && (Number(agent?.misses) || 0) >= 2);
  const rec: RestartRecord = {
    id: `rst_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    reason: opts.reason,
    phase: 'stopping',
    requested_at: iso(),
    move: !!opts.move,
    hung,
    hung_since: opts.hungSince ?? (hung ? (agent?.unreadySince ?? null) : null),
    host_from: sbx.hostId,
    attempts: 0,
  };
  if (sbx.state === 'running') {
    if (!sbx.hostId) throw new RestartRefused(409, 'invalid_state', 'the machine has no host');
    const cmd = await claimAndEnqueueSandboxStop(db, { sandboxId: sbx.id, hostId: sbx.hostId });
    if (!cmd) {
      // A stop is going on already: the restart follows it.
      const [now] = (await db.execute(sql`SELECT state FROM ${sandboxes} WHERE id = ${sbx.id}`)) as any[];
      if (now?.state !== 'stopping') throw new RestartRefused(409, 'in_progress', 'the machine is changing state; try again in a moment');
    }
  } else if (sbx.state === 'stopping') {
    // Joins the stop.
  } else if (sbx.state === 'stopped' || (sbx.state === 'failed-start' && sbx.startedAt)) {
    rec.phase = 'starting';
  } else {
    throw new RestartRefused(409, 'invalid_state', `the machine is ${sbx.state}`);
  }
  const heals = opts.reason === 'heal'
    ? sql`jsonb_build_object('heals', (SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) FROM (SELECT t FROM jsonb_array_elements(COALESCE(metadata->'heals', '[]'::jsonb)) t ORDER BY t DESC LIMIT 9) x) || jsonb_build_array(${rec.requested_at}::text))`
    : sql`'{}'::jsonb`;
  await setRestart(sbx.id, rec, heals);
  void advanceRestart(sbx.id).catch((e) => console.warn(`[restart] ${sbx.id}: ${e?.message ?? e}`));
  return rec;
}

/** The start, in-process through the route (credit gate, placement, the root_volume_* settles). */
async function startOnce(row: { id: string; orgId: string }, move: boolean): Promise<{ status: number; code?: string; body: any }> {
  const { sandboxesRoute } = await import('./api/sandboxes');
  const { Hono } = await import('hono');
  // The box's own org, acting for its owner: never an operator's powers.
  const auth: AuthCtx = { orgId: row.orgId, apiKeyId: null, role: 'org', orgRole: 'owner', scopes: ['*'] };
  const w = new Hono();
  w.use('*', async (cc: any, n: any) => { cc.set('auth', auth); await n(); });
  w.route('/', sandboxesRoute as any);
  const res = await w.request(`/${row.id}/start${move ? '?move=1' : ''}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const body: any = await res.json().catch(() => ({}));
  return { status: res.status, code: body?.code, body };
}

const driving = new Set<string>();

/** One step of the restart of `id`. Safe to call from anywhere, any time. */
export async function advanceRestart(id: string): Promise<RestartRecord | null> {
  // Another call is stepping it now (the request's kick, the reconciler): the
  // record as it stands, never a second step.
  if (driving.has(id)) {
    const [row] = (await db.execute(sql`SELECT metadata FROM ${sandboxes} WHERE id = ${id}`)) as any[];
    return row ? restartOf(row.metadata) : null;
  }
  driving.add(id);
  try {
    const [row] = (await db.execute(sql`SELECT id, org_id, state, host_id, metadata, deleted_at FROM ${sandboxes} WHERE id = ${id}`)) as any[];
    if (!row) return null;
    const r = restartOf(row.metadata);
    if (!r || !isActive(r)) return r;
    const state = row.deleted_at ? 'deleted' : String(row.state);
    const step = restartStep(r, state);
    switch (step.do) {
      case 'wait':
        return r;
      case 'restop': {
        if (row.host_id) await claimAndEnqueueSandboxStop(db, { sandboxId: id, hostId: row.host_id });
        const next = { ...r, attempts: r.attempts + 1 };
        await setRestart(id, next);
        return next;
      }
      case 'start': {
        const next: RestartRecord = { ...r, phase: 'starting', attempts: r.attempts + 1 };
        await setRestart(id, next);
        const s = await startOnce({ id, orgId: row.org_id }, next.move);
        if (s.status < 300) return next;
        // Still saving the last session's disk, or no room this second: next tick.
        if (s.status === 409 && /^root_volume_(flushing|busy)$|^exclusive_volume_(flushing|busy)$|^in_progress$|^invalid_state$/.test(s.code ?? '')) return next;
        if (s.status === 503 || s.code === 'capacity') {
          // Its host has no room for it again: start it elsewhere.
          if (!next.move && next.attempts >= 2) {
            const moved = { ...next, move: true };
            await setRestart(id, moved);
            return moved;
          }
          return next;
        }
        return await finish(id, row, next, { do: 'fail', error: `start refused: ${s.body?.error ?? s.status}${s.code ? ` (${s.code})` : ''}` });
      }
      case 'done':
      case 'fail':
        return await finish(id, row, r, step);
    }
  } finally {
    driving.delete(id);
  }
}

async function finish(id: string, row: any, r: RestartRecord, step: { do: 'done' } | { do: 'fail'; error: string }): Promise<RestartRecord> {
  const mounts = (await db.execute(sql`SELECT error, last_commit_at AS "lastCommitAt" FROM volume_mounts WHERE sandbox_id = ${id} AND unmounted_at IS NULL AND (mount_path = '/' OR exclusive)`)) as any[];
  const [now] = (await db.execute(sql`SELECT host_id FROM ${sandboxes} WHERE id = ${id}`)) as any[];
  const done: RestartRecord = step.do === 'done'
    ? { ...r, phase: 'done', finished_at: iso(), host_to: now?.host_id ?? null, ...dataStatement(r, mounts) }
    : { ...r, phase: 'failed', finished_at: iso(), error: step.error, note: `the restart did not finish: ${step.error}` };
  await setRestart(id, done);
  const took = Math.round((Date.parse(done.finished_at!) - Date.parse(r.requested_at)) / 1000);
  const ctx = { sandboxId: id, orgId: row.org_id, reason: r.reason, hostFrom: r.host_from, hostTo: done.host_to ?? null, tookS: took, data: done.data ?? null, hungSince: r.hung_since };
  if (done.phase === 'failed') {
    capabilityLost('ptxp.box.restart_failed', `the ${r.reason === 'heal' ? 'auto-heal' : 'user'} restart of ${id} failed after ${took}s: ${step.do === 'fail' ? step.error : ''}. The machine may be down; its user sees "the restart did not finish" and the fix command. TRIAGE: host-diagnostics.yml sandbox=${id}; the stop/start host_commands of the box.`, ctx, 'error');
  } else if (r.reason === 'heal') {
    // A heal that worked is the mitigation reporting itself: recorded, never a page.
    capabilityLost('ptxp.box.healed', `${id}'s guest stopped answering${r.hung_since ? ` at ${r.hung_since}` : ''}; Platinum restarted it on ${done.host_to ?? 'its host'} in ${took}s (${done.data}). Its frequency is the health signal: a box healed again and again has a guest-side cause to find.`, ctx, 'warning');
  }
  console.log(`[restart] ${id} ${done.phase} (${r.reason}, ${took}s, ${done.data ?? done.error})`);
  return done;
}

/** The reconciler's pass: every restart still going on, one step each. */
export async function advanceRestarts(scope: SQL = sql`TRUE`): Promise<void> {
  const rows = (await db.execute(sql`
    SELECT s.id FROM ${sandboxes} s
     WHERE s.metadata->'restart'->>'phase' IN ('stopping', 'starting')
       AND ${scope}
     LIMIT 200
  `)) as any[];
  for (const r of rows) {
    await advanceRestart(r.id).catch((e) => console.warn(`[restart] ${r.id}: ${e?.message ?? e}`));
  }
}

/** The reconciler's pass: PTXP boxes whose guest stopped answering, healed when it is time. */
export async function healTick(now = Date.now(), scope: SQL = sql`TRUE`): Promise<void> {
  if (!healEnabled()) return;
  const rows = (await db.execute(sql`
    SELECT s.id, s.state, s.host_id AS "hostId", s.started_at AS "startedAt", s.metadata,
           EXISTS (SELECT 1 FROM volume_mounts m WHERE m.sandbox_id = s.id AND m.mount_path = '/' AND m.unmounted_at IS NULL) AS "rootVolume",
           COALESCE((SELECT array_agg(m.error) FROM volume_mounts m WHERE m.sandbox_id = s.id AND m.unmounted_at IS NULL AND m.error IS NOT NULL), '{}') AS "mountErrors",
           EXISTS (SELECT 1 FROM host_commands hc WHERE hc.sandbox_id = s.id AND hc.status IN ('pending', 'in_progress')) AS busy
      FROM ${sandboxes} s
     WHERE s.state = 'running' AND s.deleted_at IS NULL
       AND s.metadata->>'pt.experience' = 'box'
       AND (s.metadata->'agent'->>'ready') = 'false'
       AND ${scope}
     LIMIT 100
  `)) as any[];
  for (const row of rows) {
    const md = row.metadata ?? {};
    const d = healDecision({
      state: row.state,
      experience: md['pt.experience'] ?? null,
      rootVolume: !!row.rootVolume,
      startedAt: row.startedAt ? new Date(row.startedAt) : null,
      agent: md.agent ?? null,
      restart: restartOf(md),
      heals: Array.isArray(md.heals) ? md.heals : [],
      mountErrors: row.mountErrors ?? [],
      busy: !!row.busy,
    }, now);
    if (d.heal) {
      try {
        const rec = await requestRestart({ id: row.id, state: row.state, hostId: row.hostId, metadata: md, startedAt: row.startedAt }, { reason: 'heal', hungSince: d.hungSince });
        console.log(`[heal] ${row.id}: guest silent since ${d.hungSince}${d.storm ? ' (through a freeze storm)' : ''}: restarting (${rec.id})`);
      } catch (e: any) {
        console.warn(`[heal] ${row.id}: ${e?.message ?? e}`);
      }
    } else if (d.why === 'budget' && !recentlyPaged(md)) {
      await db.execute(sql`UPDATE ${sandboxes} SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('healExhaustedAt', ${iso(new Date(now))}::text) WHERE id = ${row.id}`);
      capabilityLost('ptxp.box.heal_exhausted', `${row.id}'s guest is not answering again and its auto-heal budget is spent (${HEAL_MAX_PER_DAY()}/24h, one per ${Math.round(HEAL_GAP_S() / 60)} min): Platinum will NOT restart it. Its user sees "ptxp restart". A box that hangs this often has a guest-side cause: look at vold's journal for freeze storms and ch.log for fd exhaustion.`, { sandboxId: row.id, hostId: row.hostId }, 'error');
    }
  }
}

function recentlyPaged(md: any): boolean {
  const t = Date.parse(md?.healExhaustedAt ?? '');
  return Number.isFinite(t) && Date.now() - t < 6 * 3600_000;
}

/** The public view: `restart` and `agent_unready_since` on GET /v1/sandboxes/:id. */
/**
 * `heal_after_s`: how long a silent guest waits for the heal (null: this box
 * is not healed by itself); `heal_after_storm_s` while its disks report
 * freeze trouble (root_disk/work_disk `detail`).
 */
export function publicRestartFields(row: { state?: string; metadata?: unknown }): { restart: RestartRecord | null; agent_unready_since: string | null; heal_after_s: number | null; heal_after_storm_s: number | null } {
  const md: any = row.metadata ?? {};
  const a = md.agent;
  const unready = row.state === 'running' && a?.ready === false && (Number(a?.misses) || 0) >= 2;
  const heals = unready && md['pt.experience'] === 'box' && healEnabled();
  return {
    restart: restartOf(md),
    agent_unready_since: unready ? (a?.unreadySince ?? null) : null,
    heal_after_s: heals ? HEAL_AFTER_S() : null,
    heal_after_storm_s: heals ? HEAL_AFTER_STORM_S() : null,
  };
}
