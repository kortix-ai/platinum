// An app prints to one file on its own VM's disk (APP_LOG), which nothing in
// the VM rotates: at 100 KB/s that is 8.6 GB a day, until the disk is full and
// the app with it.
//
// The region leader asks each running VM of an app how long that file is, at
// least every 10 s. Past `maxBytes`, one command in the VM gives the disk back
// all but the last `keepBytes`, by punching a hole where the old lines were.
// The file keeps its length and every byte left its position, so the app writes
// on through the file it holds open (`>` or `>>`) and nobody who reads by
// position notices. The file is never truncated, copied or replaced: what the
// app printed between the two steps would be lost.
//
// So the file is trimmed after the fact, not capped: until the next look it
// grows by whatever the app prints, and an app that prints faster than its disk
// has room for 10 s of it still fills it. A VM without a `fallocate` that can
// punch holes is left alone: Alpine and Fedora images get one with util-linux
// when a template is made of them (infra/scripts/template-from-docker.sh), an
// image without a shell has none. An app that moves or deletes its log writes on
// to a file this does not follow. The hourly line names both.
//
// The VM is not trusted: it can hang, or say anything about its file. What it
// says decides about its own file only, and one that hangs is asked less often.
import { sql } from 'drizzle-orm';
import { cfgBool, K } from '../config';
import { db } from '../db/client';
import { upkeepInvm, type ReadinessProxyRow } from '../invmAgent';
import { regionScope } from '../regionSql';
import { APP_LOG } from '../sandboxLogs';
import { Places } from './places';

export const LOG_TRIM = {
  /** Every VM is looked at once a tick: 10 s apart at most, its wait for a slot (statMs) included. */
  tickMs: 8_000,
  maxBytes: 64 * 1024 * 1024,
  keepBytes: 32 * 1024 * 1024,
  /** How many are asked at once: of all, and of those that hang or drag. */
  slots: { look: [64, 8], trim: [16, 4] },
  slowMs: 1_000,
  /** How often a short file is opened, only to see that it still is the one the VM started with. */
  checkMs: 600_000,
  /** How long an image that could not punch the hole is not asked again. */
  cannotMs: 3600_000,
  /** One that failed again and took t is not asked for this many t. */
  rest: 20,
  statMs: 2_000,
  trimMs: 5_000,
};

/** Exits: the file is not one to trim; the image cannot punch holes; another file took its place meanwhile. */
const NOT_OURS = 4, CANNOT = 3, MOVED = 5;
// The owner can put another file in the log's place at any moment, and what is known of one says nothing of another. So
// the control plane remembers nothing that decides: the file is opened once, and what is checked, measured and punched is
// what was opened ($f), whatever its path leads to by then: a plain file with this one name, that is still the log (a
// link has an inode of its own), with more than $3 on disk. The first line it prints says which file that was.
const TRIM = `[ ! -L "$1" ] && [ -f "$1" ] || exit ${NOT_OURS}
exec 3<"$1"
f=/proc/$$/fd/3
set -- "$1" "$2" "$3" $(stat -L -c '%d:%i %h %s %b' "$f")
[ $# = 7 ] || exit ${CANNOT}
[ "$(stat -c %d:%i "$1")" = "$4" ] || exit ${MOVED}
echo "$4"
[ "$5" = 1 ] || exit ${NOT_OURS}
[ "$(( $7 * 512 ))" -gt "$3" ] || exit 0
n=$(( ($6 - $2) / 4096 * 4096 ))
[ "$n" -gt 0 ] || exit 0
fallocate -p -o 0 -l "$n" "$f" || exit ${CANNOT}
echo trimmed`;
const trimArgv = (): string[] => ['sh', '-c', TRIM, 'pt-log-trim', APP_LOG, String(LOG_TRIM.keepBytes), String(LOG_TRIM.maxBytes)];

type Vm = { id: string; app: string; startedAt: string } & ReadinessProxyRow;
/** One of the two things asked of a VM. `busy`: lined up or under way. */
type Turn = { busy: boolean; slow: boolean; dueAt: number; failures: number };
/** What is known of a VM's file since the VM last started. A new leader starts from nothing. */
type Seen = {
  vm: Vm; look: Turn; trim: Turn; cannotUntil: number;
  size: number | null; grew: number;
  /** Which file it was when first seen. */
  file: string | null;
  /** When to ask next whether it still is that one. */
  checkAt: number;
  /** The app moved or deleted it. */
  gone: boolean;
};
const seen = new Map<string, Seen>();
const newTurn = (): Turn => ({ busy: false, slow: false, dueAt: 0, failures: 0 });

/**
 * The apps' VMs in this region that run, those of a release under way or being replaced as well, each with its host's
 * address: to look that up again at every look would be a query for each. Only the database is asked, so none is woken.
 */
async function running(): Promise<Vm[]> {
  return await db.execute(sql`
    SELECT s.id, v.app, COALESCE(s.started_at, s.created_at)::text AS "startedAt",
           h.public_ip, h.internal_ip, h.region, h.proxy_via, (h.last_heartbeat > now() - interval '60 seconds') AS host_alive
      FROM (SELECT sandbox_id, app_id AS app FROM app_vms
             UNION SELECT current_sandbox_id, id FROM apps WHERE deleted_at IS NULL) v
      JOIN sandboxes s ON s.id = v.sandbox_id
      LEFT JOIN hosts h ON h.id = s.host_id
     WHERE s.state = 'running' AND s.deleted_at IS NULL
       AND (s.region IS NULL OR s.region = '' OR ${regionScope(sql`s.region`)})`) as unknown as Vm[];
}

/** How long one VM's file is, and whether it has to be opened: it may be due for a trim, or be another one than before. */
async function look(at: Seen): Promise<void> {
  const said = await upkeepInvm<{ ok: boolean; size?: number }>(at.vm.id, { op: 'stat_file', path: APP_LOG }, LOG_TRIM.statMs, at.vm);
  if (!said.ok) { Object.assign(at, { gone: at.size !== null, checkAt: 0 }); return; } // never there: not written yet
  const size = said.size ?? 0;
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('not a file length');
  if (at.size !== null && size < at.size) at.checkAt = 0;
  at.grew = at.size === null ? 0 : Math.max(size - at.size, 0);
  at.size = size;
  if (at.grew) hour.printed.set(at.vm.app, (hour.printed.get(at.vm.app) ?? 0) + at.grew);
  const now = Date.now();
  if ((size > LOG_TRIM.maxBytes || at.checkAt <= now) && at.cannotUntil <= now && at.trim.dueAt <= now && !at.trim.busy) pump(lineUp('trim', at));
}

async function trim(at: Seen): Promise<void> {
  const r = await upkeepInvm<{ ok: boolean; exit_code?: number; stdout?: string }>(at.vm.id,
    { op: 'exec', cmd: trimArgv(), timeout_ms: LOG_TRIM.trimMs - 500, max_output_bytes: 4096 }, LOG_TRIM.trimMs, at.vm);
  const [file, trimmed] = (r.stdout ?? '').split('\n');
  if (file) {
    at.file ??= file;
    Object.assign(at, { checkAt: Date.now() + LOG_TRIM.checkMs, gone: at.file !== file });
  }
  if (r.exit_code === 0) { at.cannotUntil = 0; if (trimmed) hour.trims++; }
  else if (r.exit_code === CANNOT || r.exit_code === NOT_OURS || r.exit_code === 127) at.cannotUntil = Date.now() + LOG_TRIM.cannotMs; // 127: no sh
  else if (r.exit_code !== MOVED) throw new Error(`exit ${r.exit_code}`);
}

// ── whose turn it is ──────────────────────────────────────────────────────
//
// Each VM has turns of its own, and none waits for a round of the others to end, nor a look for a trim: a file that
// grows fast is looked at while it is trimmed. VMs that hang or drag have few slots, so that however many they are, the
// rest are looked at in time. Until that is known of them they come last: only right after another control plane became
// leader, or many VMs stopped answering at once, can the first round take longer, by 1 s for each 32 that hang.

type Kind = keyof typeof LOG_TRIM.slots;
type Lane = { kind: Kind; slow: 0 | 1; queue: Seen[]; busy: number };
const work = { look, trim };
const lane = (kind: Kind, slow: 0 | 1): Lane => ({ kind, slow, queue: [], busy: 0 });
const lanes = { look: [lane('look', 0), lane('look', 1)], trim: [lane('trim', 0), lane('trim', 1)] };
/** What is under way. */
export const underWay = new Set<Promise<void>>();
let leads = () => true;

function lineUp(kind: Kind, at: Seen): Lane {
  at[kind].busy = true;
  const to = lanes[kind][at[kind].slow ? 1 : 0]!;
  to.queue.push(at);
  return to;
}

function pump(to: Lane): void {
  while (to.busy < LOG_TRIM.slots[to.kind][to.slow]! && to.queue.length && leads()) {
    const at = to.queue.shift()!;
    if (seen.get(at.vm.id) !== at) continue;
    to.busy++;
    const turn = takeTurn(at[to.kind], () => work[to.kind](at)).finally(() => {
      to.busy--;
      underWay.delete(turn);
      pump(to);
    });
    underWay.add(turn);
  }
}

async function takeTurn(turn: Turn, run: () => Promise<void>): Promise<void> {
  const t0 = Date.now();
  // Asleep, gone or out of reach since it was listed: its next turn finds out.
  try { await run(); turn.failures = 0; } catch { hour.failed++; turn.failures++; }
  const took = Date.now() - t0, again = turn.failures > 1; // to fail once can happen to any
  Object.assign(turn, { busy: false, slow: again || (!turn.failures && took > LOG_TRIM.slowMs), dueAt: again ? Date.now() + took * LOG_TRIM.rest : 0 });
}

const lists = new Places();
/** Lines up a look at every VM whose time has come, and starts what there is room for. Waits for none of them. */
export async function logTrimTick(isLeader: () => boolean = () => true): Promise<void> {
  leads = isLeader;
  if (!isLeader()) return;
  const [place] = lists.take();
  if (!place) return;
  try {
    const vms = await running(), ids = new Set(vms.map((v) => v.id)), now = Date.now();
    if (!place.keep()) return;
    for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id);
    for (const vm of vms) {
      let at = seen.get(vm.id);
      if (at?.vm.startedAt !== vm.startedAt) seen.set(vm.id, at = { vm, look: newTurn(), trim: newTurn(), cannotUntil: 0, size: null, grew: 0, file: null, checkAt: 0, gone: false });
      at!.vm = vm; // its host's address can have changed
      if (!at!.look.busy && at!.look.dueAt <= now) lineUp('look', at!);
    }
    // Those that failed last, those that grow most first.
    for (const to of lanes.look) { to.queue.sort((a, b) => a.look.failures - b.look.failures || a.look.dueAt - b.look.dueAt || b.grew - a.grew); pump(to); }
    hour.since ||= now;
    report();
  } finally { place.leave(); }
}

// ── once an hour: how much the apps print, and whose log is not trimmed ───

const mib = (n: number) => Math.round(n / 1024 / 1024 * 10) / 10;
const newHour = () => ({ since: 0, printed: new Map<string, number>(), trims: 0, failed: 0 });
let hour = newHour();

function report(): void {
  if (Date.now() - hour.since < 3600_000) return;
  const most = [...hour.printed].sort((a, b) => b[1] - a[1]), total = most.reduce((n, [, b]) => n + b, 0);
  const all = [...seen.values()].sort((a, b) => (b.size ?? 0) - (a.size ?? 0));
  const largest = (of: Seen[]) => `(largest: ${of.slice(0, 3).map((s) => `${s.vm.id} ${mib(s.size ?? 0)}`).join(', ') || 'none'})`;
  const cannot = all.filter((s) => s.cannotUntil), gone = all.filter((s) => s.gone);
  console.log(`[apps] logs: ${mib(total)} MiB printed in the last hour (most: ${most.slice(0, 3).map(([a, b]) => `${a} ${mib(b)}`).join(', ') || 'none'}); ` +
    `${hour.trims} trims, ${hour.failed} failures; of ${seen.size} VMs, ${cannot.length} cannot be trimmed ${largest(cannot)}, ` +
    `${gone.length} had their log moved or deleted by the app, which writes on to a file that is not trimmed ${largest(gone)}`);
  hour = newHour();
}

let started = false;
/** Region leader only. */
export function startAppLogTrim(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  setInterval(() => { if (cfgBool(K.APPS_ENABLED)) void logTrimTick(isLeader).catch((e) => console.warn(`[apps] log trim: ${e?.message ?? e}`)); }, LOG_TRIM.tickMs).unref?.();
}
