// An app prints to one file on its own VM's disk (APP_LOG), which nothing in
// the VM rotates: at 100 KB/s that is 8.6 GB a day, until the disk is full and
// the app with it.
//
// Every minute the region leader asks each running VM of an app how long that
// file is, and every 5 s one whose file grows fast. Past `maxBytes` still on
// disk, one command in the VM gives the disk back all but the last `keepBytes`,
// by punching a hole where the old lines were. The file keeps its length and every byte left its position, so the app
// writes on through the file it holds open (`>` or `>>`) and nobody who reads by
// position notices. The file is never truncated, copied or replaced: what the
// app printed between the two steps would be lost.
//
// So the file is trimmed after the fact, not capped: until the next look it
// grows by whatever the app prints. An image whose `fallocate` cannot punch
// holes (Alpine's), or that has none, is left alone, and the hourly line says so.
//
// The VM is not trusted: it can hang, or say anything about its file. What it
// says decides about its own file only, and one that hangs is asked less often.
import { sql } from 'drizzle-orm';
import { cfgBool, K } from '../config';
import { db } from '../db/client';
import { upkeepInvm } from '../invmAgent';
import { regionScope } from '../regionSql';
import { APP_LOG } from '../sandboxLogs';

export const LOG_TRIM = {
  everyMs: 60_000,
  /** How often the loop ticks: a file growing by more than `fastBytesPerS` is looked at at every tick. */
  tickMs: 5_000,
  fastBytesPerS: 5e6,
  maxBytes: 64 * 1024 * 1024,
  keepBytes: 32 * 1024 * 1024,
  /** How many VMs of each kind are looked at at once (laneOf). */
  slots: { fast: 16, usual: 64, slow: 8 },
  slowMs: 1_000,
  /** How long an image that could not punch the hole is not asked again. */
  cannotMs: 3600_000,
  /** A look that took t is not repeated within this many t. */
  rest: 20,
  statMs: 2_000,
  punchMs: 5_000,
};

/** Exits: the file is not one to trim; the image cannot punch holes; another file took its place meanwhile. */
const NOT_OURS = 4, CANNOT = 3, MOVED = 5;
// The owner can put another file in the log's place at any moment, and the length of one says nothing of another. So the
// file is opened once, and what is checked, measured and punched is what was opened ($f), whatever its path leads to by
// then: a plain file with this one name, that is still the log (a link has an inode of its own), and no shorter than the
// control plane saw it ($3), or it was started over. The hole ends where its length NOW puts it.
const PUNCH = `[ ! -L "$1" ] && [ -f "$1" ] || exit ${NOT_OURS}
exec 3<"$1"
f=/proc/$$/fd/3
set -- "$1" "$2" "$3" $(stat -L -c '%d:%i %h %s' "$f")
[ $# = 6 ] || exit ${CANNOT}
[ "$(stat -c %d:%i "$1")" = "$4" ] && [ "$6" -ge "$3" ] || exit ${MOVED}
[ "$5" = 1 ] || exit ${NOT_OURS}
n=$(( ($6 - $2) / 4096 * 4096 ))
[ "$n" -le 0 ] || fallocate -p -o 0 -l "$n" "$f" || exit ${CANNOT}`;
const punchArgv = (path: string, keep: number, seen: number): string[] => ['sh', '-c', PUNCH, 'pt-log-trim', path, String(keep), String(seen)];

type Vm = { id: string; app: string; startedAt: string };
/** What is known of a VM's file since the VM last started. A new leader starts from nothing: to punch the same hole again does no harm. */
type Seen = {
  vm: Vm; dueAt: number; size: number | null; at: number; punched: number; cannotUntil: number;
  fast: boolean; slow: boolean; failures: number; busy: boolean;
};
const seen = new Map<string, Seen>();

const inRegion = () => sql`(s.region IS NULL OR s.region = '' OR ${regionScope(sql`s.region`)})`;
/** The apps' VMs in this region that run, those of a release under way or being replaced as well. Only the database is asked, so none is woken. */
async function running(): Promise<Vm[]> {
  return await db.execute(sql`
    SELECT s.id, v.app_id AS app, COALESCE(s.started_at, s.created_at)::text AS "startedAt"
      FROM app_vms v JOIN sandboxes s ON s.id = v.sandbox_id WHERE s.state = 'running' AND s.deleted_at IS NULL AND ${inRegion()}
    UNION
    SELECT s.id, a.id, COALESCE(s.started_at, s.created_at)::text
      FROM apps a JOIN sandboxes s ON s.id = a.current_sandbox_id
     WHERE a.deleted_at IS NULL AND s.state = 'running' AND s.deleted_at IS NULL AND ${inRegion()}`) as unknown as Vm[];
}

/** One look at one VM's file. */
async function look(at: Seen): Promise<void> {
  const { vm } = at;
  const said = await upkeepInvm<{ ok: boolean; size?: number }>(vm.id, { op: 'stat_file', path: APP_LOG }, LOG_TRIM.statMs);
  const size = said.size ?? 0, now = Date.now();
  if (!said.ok) return;
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('not a file length');
  // Shorter than before: started over by the owner.
  if (at.size !== null && size < at.size) Object.assign(at, { size: null, punched: 0 });
  const grew = at.size === null ? 0 : size - at.size;
  count(vm.app, grew);
  const cannot = now < at.cannotUntil;
  at.fast = !cannot && at.size !== null && grew / Math.max(now - at.at, 1) * 1000 > LOG_TRIM.fastBytesPerS;
  Object.assign(at, { size, at: now });
  if (cannot || size - at.punched <= LOG_TRIM.maxBytes) return;

  const r = await upkeepInvm<{ ok: boolean; exit_code?: number }>(vm.id,
    { op: 'exec', cmd: punchArgv(APP_LOG, LOG_TRIM.keepBytes, size), timeout_ms: LOG_TRIM.punchMs - 500, max_output_bytes: 4096 }, LOG_TRIM.punchMs);
  if (r.exit_code === 0) {
    // What was asked for, whatever it says: the next hole is due when the file has grown by as much again.
    Object.assign(at, { punched: Math.max(size - LOG_TRIM.keepBytes, 0), cannotUntil: 0 });
    hour.punches++;
  } else if (r.exit_code === CANNOT || r.exit_code === NOT_OURS || r.exit_code === 127) at.cannotUntil = now + LOG_TRIM.cannotMs; // 127: no sh
  else if (r.exit_code !== MOVED) throw new Error(`exit ${r.exit_code}`);
}

// ── whose turn it is ──────────────────────────────────────────────────────
//
// Each VM has turns of its own, and none waits for a round of the others to end. VMs that hang or drag have few slots,
// so that however many they are, the rest are looked at in time: 2,000 of them take the others' slots for a minute, twice,
// after another control plane became leader, and never those of a file known to grow fast.

type Lane = keyof typeof LOG_TRIM.slots;
const LANES: Lane[] = ['fast', 'usual', 'slow'];
const laneOf = (s: Seen): Lane => (s.slow ? 'slow' : s.fast ? 'fast' : 'usual');
const queues: Record<Lane, Seen[]> = { fast: [], usual: [], slow: [] };
const busy: Record<Lane, number> = { fast: 0, usual: 0, slow: 0 };
/** The looks under way. */
export const looking = new Set<Promise<void>>();

function pump(lane: Lane, isLeader: () => boolean): void {
  while (busy[lane] < LOG_TRIM.slots[lane] && queues[lane].length && isLeader()) {
    const at = queues[lane].shift()!;
    if (at.busy || seen.get(at.vm.id) !== at) continue;
    at.busy = true;
    busy[lane]++;
    const turn = takeTurn(at).finally(() => {
      at.busy = false;
      busy[lane]--;
      looking.delete(turn);
      pump(lane, isLeader);
    });
    looking.add(turn);
  }
}

async function takeTurn(at: Seen): Promise<void> {
  const t0 = Date.now();
  // Asleep, gone or out of reach since it was listed: its next turn finds out.
  try { await look(at); at.failures = 0; } catch { hour.failed++; at.failures++; }
  const took = Date.now() - t0;
  at.slow = at.failures ? at.failures > 1 : took > LOG_TRIM.slowMs; // to fail once can happen to any
  at.dueAt = Math.max(at.fast ? 0 : t0 + LOG_TRIM.everyMs, Date.now() + took * LOG_TRIM.rest);
}

let ticking = false;
/** Lines up every VM whose time has come, and starts what there is room for. Waits for none of them. */
export async function logTrimTick(isLeader: () => boolean = () => true): Promise<void> {
  if (ticking || !isLeader()) return;
  ticking = true;
  try {
    const vms = await running(), ids = new Set(vms.map((v) => v.id)), now = Date.now();
    for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id);
    for (const lane of LANES) queues[lane] = [];
    for (const vm of vms) {
      let at = seen.get(vm.id);
      if (at?.vm.startedAt !== vm.startedAt) seen.set(vm.id, at = { vm, dueAt: 0, size: null, at: 0, punched: 0, cannotUntil: 0, fast: false, slow: false, failures: 0, busy: false });
      if (!at!.busy && at!.dueAt <= now) queues[laneOf(at!)].push(at!);
    }
    // One that failed for a while goes before those that fail every time.
    for (const lane of LANES) { queues[lane].sort((a, b) => a.failures - b.failures || a.dueAt - b.dueAt); pump(lane, isLeader); }
    hour.since ||= now;
    report();
  } finally { ticking = false; }
}

// ── once an hour: how much the apps print ─────────────────────────────────

const mib = (n: number) => Math.round(n / 1024 / 1024 * 10) / 10;
const newHour = () => ({ since: 0, printed: new Map<string, number>(), punches: 0, failed: 0 });
let hour = newHour();
const count = (app: string, bytes: number) => { if (bytes) hour.printed.set(app, (hour.printed.get(app) ?? 0) + bytes); };

function report(): void {
  if (Date.now() - hour.since < 3600_000) return;
  const most = [...hour.printed].sort((a, b) => b[1] - a[1]), total = most.reduce((n, [, b]) => n + b, 0);
  const cannot = [...seen].filter(([, s]) => s.cannotUntil).sort((a, b) => b[1].size! - a[1].size!);
  console.log(`[apps] logs: ${mib(total)} MiB printed in the last hour (most: ${most.slice(0, 3).map(([a, b]) => `${a} ${mib(b)}`).join(', ') || 'none'}); ` +
    `${hour.punches} trims, ${hour.failed} looks failed, ${cannot.length} of ${seen.size} VMs cannot be trimmed (largest: ${cannot.slice(0, 3).map(([id, s]) => `${id} ${mib(s.size!)}`).join(', ') || 'none'})`);
  hour = newHour();
}

let started = false;
/** Region leader only. */
export function startAppLogTrim(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  setInterval(() => { if (cfgBool(K.APPS_ENABLED)) void logTrimTick(isLeader).catch((e) => console.warn(`[apps] log trim: ${e?.message ?? e}`)); }, LOG_TRIM.tickMs).unref?.();
}
