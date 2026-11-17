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
//
// THIS FILE IS THE ONE PLACE THAT DECIDES A BOX'S HEALTH AND ITS REMEDIATION.
// Every remedy is a step of the same record, so two triggers (a user's
// restart, the heal, a lost host) never race: requestRestart is idempotent
// while one is active, `advanceRestart` steps a record at most once at a time
// in this process, and each DB write is a guarded compare-and-set. The state
// machine, with every transition bounded in time:
//
//   stopping ──host stopped it──────────────▶ starting ──running──▶ done
//      │  └─host refused (running again)──▶ restop once ─┘    │
//      │                                                       ├─ 6 refused starts / deadline ─▶ failed (pages)
//      └─not stopped after STOP_FENCE_S, guest hung or host     │
//        down──▶ FENCE: the row leaves the host (stopped,       │
//        billed to now), its stop command is abandoned, and     │
//        the start goes elsewhere; the root mount's next        │
//        generation fences any late write from the old host ───┘
//
// Triggers: 'user' (POST /:id/restart), 'heal' (a silent guest, healTick),
// 'host_lost' (its host stopped reporting past the grace: recoverLostHostBoxes).
// A start onto a host that lists the box in wedgedSandboxes (its last CH could
// not exit) always goes elsewhere. What the user keeps is the data statement:
// 'saved', 'crash_consistent' (all that reached the disk), or 'lost' since the
// last save (a fenced or lost host's unsaved writes), never a guess.
import { sql, type SQL } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes } from './db/schema';
import { claimAndEnqueueSandboxStop } from './sandboxStopAdmission';
import { capabilityLost } from './capabilityLoss';
import { isRootSandbox } from './vol/rootVolume';
import { ROOT_PRECONVERT_KEY } from './vol/convert';
import { hostReportsWedged } from './wedgedSandbox';
import type { AuthCtx } from './auth';

export type RestartReason = 'user' | 'heal' | 'host_lost';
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
  /** The stop never finished and the box was taken off its host (see FENCE above). */
  fenced?: boolean;
  /** Mounts released without their last writes (a fenced or lost host): where, and the last save kept. */
  losses?: Array<{ mount_path: string; saved_at: string | null }>;
  /** What the host said the stop kept ('saved' | 'crash_consistent'), when it said. */
  host_saved?: string | null;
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
/** A stop of a hung guest (or on a host that stopped reporting) still going after this is fenced. */
export const STOP_FENCE_S = () => env('PT_BOX_STOP_FENCE_S', 180);
/** Heal on unless PT_BOX_HEAL=0. */
export const healEnabled = () => process.env.PT_BOX_HEAL !== '0';

/** The host must have reported the guest this recently (it is alive and reporting). */
const HOST_FRESH_MS = 3 * 60_000;
/** A box this young is still booting: never healed. */
const BOOT_GRACE_MS = 5 * 60_000;

/** A mount error that says the guest could not be frozen or thawed (vold commit.go). */
export function isFreezeTrouble(error: string | null | undefined): boolean {
  // A write storm only: the guest is writing faster than its device takes it
  // (vold, #2615: guest_writing_hard / "writes faster than its device", the
  // guest's own sync timed out). That drains by itself, so the heal waits
  // longer. A freeze or thaw that timed out is NOT one: a guest whose agent
  // or kernel is hung fails every freeze the same way, and counting those
  // held every hung box to the 15 min storm wait (prod e2e 2026-11-04: a
  // SIGSTOPped agent healed after 1025 s instead of ~5 min). Since #2615 a
  // storm no longer freezes the guest, so its signature is the sync timeout.
  return /writing[_ ]hard|writes faster than its device/i.test(error ?? '');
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
  | { do: 'fence'; why: string }
  | { do: 'done' }
  | { do: 'fail'; error: string };

/** What the step knows about the box's host. */
export interface HostFacts {
  /** The host has not reported for longer than a heartbeat gap (it cannot complete the stop). */
  down?: boolean;
}

/**
 * A record's time in ms. ISO is what this file writes; Postgres's text form
 * ('2026-11-04 17:32:00.92+00', a hand edit) is read too. A time that still
 * does not parse is long past: a restart whose clock cannot be read fails at
 * once instead of never reaching its deadline.
 */
export function recordTime(t: string | null | undefined): number {
  const ms = Date.parse(t ?? '');
  if (Number.isFinite(ms)) return ms;
  const pg = Date.parse(String(t ?? '').replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'));
  return Number.isFinite(pg) ? pg : 0;
}

/** What a restart in `r` does next, the row being in `state`. */
export function restartStep(r: RestartRecord, state: string, now = Date.now(), host: HostFacts = {}): RestartStep {
  if (!isActive(r)) return { do: 'wait' };
  if (now - recordTime(r.requested_at) > RESTART_DEADLINE_S() * 1000) return { do: 'fail', error: `did not finish within ${Math.round(RESTART_DEADLINE_S() / 60)} min (state ${state})` };
  if (state === 'deleted' || state === 'lost') return { do: 'fail', error: `the machine is ${state}` };
  if (r.phase === 'stopping') {
    if (state === 'stopped' || state === 'failed-start') return { do: 'start' };
    // A stop that cannot finish: the guest is hung and the host's own bounded
    // stop did not end it (a CH that cannot exit), or the host stopped
    // reporting. Waiting is all the old path did, for the whole deadline.
    if ((state === 'stopping' || state === 'running') && (r.hung || host.down)
        && now - recordTime(r.requested_at) > STOP_FENCE_S() * 1000) {
      return { do: 'fence', why: host.down ? 'its host stopped reporting' : `its host did not stop it within ${STOP_FENCE_S()} s` };
    }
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
export function dataStatement(r: Pick<RestartRecord, 'hung' | 'hung_since'> & Partial<Pick<RestartRecord, 'losses' | 'host_saved' | 'reason'>>, mounts: Array<{ error: string | null; lastCommitAt: Date | string | null }>): Pick<RestartRecord, 'data' | 'saved_at' | 'note'> {
  // A release is recorded on the record when it happens (the start's repoint
  // clears the mount's error right after), and read from the mounts too.
  const lost = [
    ...mounts.filter((m) => /^lost\b/i.test(m.error ?? '')).map((m) => ({ saved_at: m.lastCommitAt ? new Date(m.lastCommitAt).toISOString() : null })),
    ...(r.losses ?? []),
  ];
  if (lost.length) {
    const at = lost.map((m) => m.saved_at).filter(Boolean).sort()[0] ?? null;
    return { data: 'lost', saved_at: at, note: `changes after ${at ? at.slice(11, 19) + ' UTC' : 'the last save'} could not be saved; the disk is as it was then` };
  }
  if (r.reason === 'host_lost') {
    // Every disk it wrote ran at the peer level: what was fsynced is kept.
    return { data: 'crash_consistent', saved_at: null, note: 'everything fsynced to disk is kept; writes not fsynced, running programs and memory are gone with its host' };
  }
  if (r.hung || r.host_saved === 'crash_consistent') {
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
    const cmd = await claimAndEnqueueSandboxStop(db, { sandboxId: sbx.id, hostId: sbx.hostId, hints: { guestHung: hung } });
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

/** The step in flight per box: steps of one box never overlap. */
const driving = new Map<string, Promise<RestartRecord | null>>();

/**
 * One step of the restart of `id`. Safe to call from anywhere, any time:
 * steps of one box run one after another, never two at once. A direct call
 * (a request, a test) behind a step in flight waits for it and then takes its
 * own, so it acts on the record as that step left it (it used to return the
 * record unstepped: a flaky "done" in boxRestart.int.test.ts, whose own call
 * raced requestRestart's kick). The reconciler's pass (`skipIfBusy`) leaves a
 * box whose step is in flight to the next tick, so a slow step never queues
 * up behind itself.
 */
export async function advanceRestart(id: string, opts: { skipIfBusy?: boolean } = {}): Promise<RestartRecord | null> {
  const prev = driving.get(id);
  if (prev && opts.skipIfBusy) {
    const [row] = (await db.execute(sql`SELECT metadata FROM ${sandboxes} WHERE id = ${id}`)) as any[];
    return row ? restartOf(row.metadata) : null;
  }
  const run = (prev ?? Promise.resolve(null)).catch(() => null).then(() => stepOnce(id));
  driving.set(id, run);
  try {
    return await run;
  } finally {
    if (driving.get(id) === run) driving.delete(id);
  }
}

async function stepOnce(id: string): Promise<RestartRecord | null> {
  {
    const [row] = (await db.execute(sql`
      SELECT s.id, s.org_id, s.created_by, s.state, s.host_id, s.metadata, s.deleted_at, s.cpu, s.ram_mb, s.disk_gb, s.gpus,
             h.state AS host_state, h.metadata AS host_metadata,
             (h.last_heartbeat IS NULL OR h.last_heartbeat < NOW() - (${HOST_DOWN_S} || ' seconds')::interval) AS host_down
        FROM ${sandboxes} s LEFT JOIN hosts h ON h.id = s.host_id
       WHERE s.id = ${id}`)) as any[];
    if (!row) return null;
    const r = restartOf(row.metadata);
    if (!r || !isActive(r)) return r;
    const state = row.deleted_at ? 'deleted' : String(row.state);
    const step = restartStep(r, state, Date.now(), { down: !!row.host_id && (!!row.host_down || row.host_state === 'lost') });
    switch (step.do) {
      case 'wait':
        return r;
      case 'fence': {
        // A lost host took the writes its disks had not saved.
        const lost = row.host_state === 'lost' ? await lostWithHost(id, row.host_id) : [];
        return await fence(id, row, lost.length ? { ...r, losses: [...(r.losses ?? []), ...lost] } : r, step.why);
      }
      case 'restop': {
        if (row.host_id) await claimAndEnqueueSandboxStop(db, { sandboxId: id, hostId: row.host_id, hints: { guestHung: r.hung } });
        const next = { ...r, attempts: r.attempts + 1 };
        await setRestart(id, next);
        return next;
      }
      case 'start': {
        const next: RestartRecord = { ...r, phase: 'starting', attempts: r.attempts + 1 };
        // Its last host still holds a CH of it that could not exit (it lists
        // the box as wedged): that host keeps its tap and address, so the
        // start goes elsewhere. The root mount moves with it at head.
        if (!next.move && hostReportsWedged({ metadata: row.host_metadata }, id)) next.move = true;
        if (!next.host_saved) next.host_saved = await stopSaved(id);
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
  }
}

/** A heartbeat older than this is a host that cannot be waited on. */
const HOST_DOWN_S = 120;

/** What the last finished stop of `id` reported it kept (the host's result.saved). */
async function stopSaved(id: string): Promise<string | null> {
  const [c] = (await db.execute(sql`
    SELECT result->>'saved' AS saved FROM host_commands
     WHERE sandbox_id = ${id} AND op = 'sandbox.stop' AND status = 'done'
     ORDER BY created_at DESC LIMIT 1`)) as any[];
  return c?.saved ?? null;
}

/**
 * FENCE: a restart whose stop cannot finish takes the box off its host. One
 * guarded statement moves the row from that host's stopping/running to
 * stopped (so a late completion of the old stop is no longer the row's: the
 * completion path requires the row to be 'stopping' on that host), billed to
 * now; the old stop command is abandoned; the restart goes on elsewhere. Its
 * root and work mounts are released by the start (rootVolume.ts settles a
 * fenced restart's mounts without the host's answer), and the generation the
 * start opens fences any commit the old host still makes. The old host's
 * heartbeat then lists the box as no longer its own, and it reaps whatever it
 * can of the old VM.
 */
async function fence(id: string, row: any, r: RestartRecord, why: string): Promise<RestartRecord> {
  const moved = (await db.execute(sql`
    WITH prev AS (SELECT state FROM ${sandboxes} WHERE id = ${id})
    UPDATE ${sandboxes} SET state = 'stopped', stopped_at = NOW(),
           error_message = ${`restart: ${why}; taken off host ${row.host_id}`}
     WHERE id = ${id} AND host_id = ${row.host_id} AND state IN ('stopping', 'running', 'starting', 'resuming') AND deleted_at IS NULL
    RETURNING stopped_at, (SELECT state FROM prev) AS prev_state`)) as any[];
  if (!moved.length) return r; // it moved meanwhile: the next step sees where
  // The fence's outcome first (the stop abandoned, the record), so the restart
  // never waits on billing; then the bill and the capacity it frees. A
  // settlement that fails here is logged; the sampler meters every 60 s, so at
  // most the residual since its last sample goes unsettled.
  await db.execute(sql`
    UPDATE host_commands SET status = 'failed', attempts = max_attempts, finished_at = NOW(), error_message = ${`fenced: ${why}`}
     WHERE sandbox_id = ${id} AND op = 'sandbox.stop' AND status IN ('pending', 'in_progress')`);
  const next: RestartRecord = { ...r, phase: 'starting', move: true, fenced: true, hung: true };
  await setRestart(id, next);
  const { releaseCapacity } = await import('./scheduler');
  await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
  const { finalizeInterval, isComputeState } = await import('./billingFinalize');
  await finalizeInterval({
    spec: { sandboxId: id, orgId: row.org_id, userId: row.created_by ?? null, cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb },
    endAt: new Date(moved[0].stopped_at), computeUntil: isComputeState(moved[0].prev_state), terminal: false,
  }).catch((e: any) => console.warn(`[restart] ${id}: fence billing: ${e?.message ?? e}`));
  capabilityLost('ptxp.box.fenced', `${id}'s restart could not stop it on ${row.host_id} (${why}); it was taken off that host and starts elsewhere. Writes not saved by then are reported lost on its restart record. TRIAGE: host-diagnostics.yml hosts=<ip of ${row.host_id}> sandbox=${id}; look for a CH stuck exiting (chStuckExits) or a dead host.`, { sandboxId: id, hostId: row.host_id, why }, 'error');
  console.warn(`[restart] ${id}: fenced off ${row.host_id}: ${why}`);
  return next;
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
export async function advanceRestarts(scope: SQL = sql`TRUE`, step: typeof advanceRestart = advanceRestart): Promise<void> {
  const rows = (await db.execute(sql`
    SELECT s.id, s.metadata FROM ${sandboxes} s
     WHERE s.metadata->'restart'->>'phase' IN ('stopping', 'starting')
       AND ${scope}
     LIMIT 200
  `)) as any[];
  for (const r of rows) {
    const stepped = step(r.id, { skipIfBusy: true }).catch((e) => console.warn(`[restart] ${r.id}: ${e?.message ?? e}`));
    // Its start may hold for a conversion (vol/convert.ts HOLD_MS): the
    // reconciler's pass must not wait on it. The next pass finds the step
    // still in flight and leaves it (skipIfBusy).
    if (!r.metadata?.[ROOT_PRECONVERT_KEY]) await stepped;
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

/**
 * The root and work mounts of `id` that its lost host `hostId` served: what
 * they wrote after their last save went with the host, whatever state the
 * minute reaper has moved their rows to since (markHostMountsLost). Under the
 * commit durability that includes fsynced writes. A peer mount's fsynced
 * writes are replayed onto its next generation, so it is not one of them.
 */
async function lostWithHost(id: string, hostId: string): Promise<NonNullable<RestartRecord['losses']>> {
  const rows = (await db.execute(sql`
    SELECT mount_path, last_commit_at FROM volume_mounts
     WHERE sandbox_id = ${id} AND host_id = ${hostId} AND unmounted_at IS NULL AND NOT read_only
       AND (mount_path = '/' OR exclusive) AND opened_durability IS DISTINCT FROM 'peer'
       AND state IN ('mounted', 'pulling', 'unmounting', 'lost')`)) as any[];
  return rows.map((m) => ({ mount_path: m.mount_path, saved_at: m.last_commit_at ? new Date(m.last_commit_at).toISOString() : null }));
}

/**
 * HOST LOSS. A PTXP box on a root volume whose host has stopped reporting for
 * longer than `graceMs` (the reconciler's HOST_LOST_GRACE_MS) comes back on
 * another host by itself, with the same volumes: it is fenced off the dead
 * host (stopped, billed to now) and its restart record (reason 'host_lost')
 * starts it elsewhere at its volumes' last commits. RPO: what the volumes had
 * not committed when the host died (the root disk's cadence, about a minute;
 * the work volume's ≤ 60 s); the record's data statement says since when.
 * Runs before the generic host-loss pass, which would otherwise leave such a
 * box failed-start for good (its mounts read busy on a host that never answers).
 */
export async function recoverLostHostBoxes(graceMs: number, scope: SQL = sql`TRUE`, opts: { kick?: boolean } = {}): Promise<number> {
  const rows = (await db.execute(sql`
    SELECT s.id, s.org_id, s.created_by, s.state, s.host_id, s.metadata, s.started_at AS "startedAt", s.cpu, s.ram_mb, s.disk_gb, s.gpus
      FROM ${sandboxes} s JOIN hosts h ON h.id = s.host_id
     WHERE s.state IN ('running', 'starting', 'resuming', 'stopping')
       AND s.deleted_at IS NULL
       AND s.metadata->>'pt.experience' = 'box'
       AND h.state = 'lost'
       AND h.last_heartbeat < NOW() - (${Math.round(graceMs / 1000)} || ' seconds')::interval
       AND EXISTS (SELECT 1 FROM volume_mounts m WHERE m.sandbox_id = s.id AND m.mount_path = '/' AND m.unmounted_at IS NULL)
       AND ${scope}
     LIMIT 50
  `)) as any[];
  let n = 0;
  for (const row of rows) {
    const cur = restartOf(row.metadata);
    // A restart already going on: its own step fences it (host.down).
    if (isActive(cur)) continue;
    const agent = row.metadata?.agent;
    const rec: RestartRecord = {
      id: `rst_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      reason: 'host_lost', phase: 'stopping', requested_at: iso(), move: true, hung: true,
      hung_since: agent?.at ?? null, host_from: row.host_id, attempts: 0,
      losses: await lostWithHost(row.id, row.host_id),
    };
    await setRestart(row.id, rec);
    const next = await fence(row.id, row, rec, 'its host stopped reporting');
    if (next.fenced) {
      n++;
      if (opts.kick !== false) void advanceRestart(row.id).catch((e) => console.warn(`[restart] ${row.id}: ${e?.message ?? e}`));
    }
  }
  return n;
}
