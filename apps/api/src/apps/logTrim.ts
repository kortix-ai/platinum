// An app prints to one file on its own VM's disk (APP_LOG), which nothing in
// the VM rotates: at 100 KB/s that is 8.6 GB a day, until the disk is full and
// the app with it.
//
// Every minute the region leader asks each running VM of an app how long that
// file is. Past `maxBytes` still on disk, one command in the VM gives the disk
// back all but the last `keepBytes`, by punching a hole where the old lines
// were. The file keeps its length and every byte left its position, so the app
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
import { execInvm, statFile } from '../invmAgent';
import { APP_LOG } from '../sandboxLogs';

export const LOG_TRIM = {
  everyMs: 60_000,
  /** A file growing by more than `fastBytesPerS` is looked at this often, which is also how often the loop ticks. */
  fastMs: 5_000,
  fastBytesPerS: 5e6,
  maxBytes: 64 * 1024 * 1024,
  keepBytes: 32 * 1024 * 1024,
  /** VMs looked at at once. */
  width: 16,
  /** How long an image that could not punch the hole is not asked again. */
  cannotMs: 3600_000,
  /** A look that took t is not repeated within this many t: a VM that hangs or drags holds up no other. */
  rest: 20,
  statMs: 5_000,
  /** With what the call may take around it, under the 30 s after which a command counts as activity (invmAgent.ts EXEC_HEARTBEAT_MS). */
  punchMs: 10_000,
};

/** Exits when the file is not one to trim (a link leads to something of the owner's), and when the image cannot punch holes. */
const NOT_OURS = 4, CANNOT = 3;
// The hole ends where the file's length NOW puts it, not where the control plane last saw it: a VM that booted again
// meanwhile started the file over.
const PUNCH = `[ -f "$1" ] && [ ! -L "$1" ] || exit ${NOT_OURS}
s=$(stat -c %s "$1") || exit ${CANNOT}
n=$(( (s - $2) / 4096 * 4096 ))
[ "$n" -le 0 ] || fallocate -p -o 0 -l "$n" "$1" || exit ${CANNOT}`;
const punchArgv = (path: string, keep: number): string[] => ['sh', '-c', PUNCH, 'pt-log-trim', path, String(keep)];

/** What is known of a VM's file since the VM last started. A new leader starts from nothing: to punch the same hole again does no harm. */
type Seen = { startedAt: string; dueAt: number; size: number | null; at: number; punched: number; cannotUntil: number };
const seen = new Map<string, Seen>();

type Vm = { id: string; app: string; startedAt: string };
/** The apps' VMs in this region that run, those of a release under way or being replaced as well. Only the database is asked, so none is woken. */
async function running(): Promise<Vm[]> {
  return await db.execute(sql`
    SELECT s.id, v.app_id AS app, COALESCE(s.started_at, s.created_at)::text AS "startedAt"
      FROM app_vms v JOIN sandboxes s ON s.id = v.sandbox_id WHERE s.state = 'running' AND s.deleted_at IS NULL
    UNION
    SELECT s.id, a.id, COALESCE(s.started_at, s.created_at)::text
      FROM apps a JOIN sandboxes s ON s.id = a.current_sandbox_id WHERE a.deleted_at IS NULL AND s.state = 'running' AND s.deleted_at IS NULL`) as unknown as Vm[];
}

/** One look at one VM's file. */
async function look(vm: Vm, at: Seen): Promise<void> {
  const said = await statFile(vm.id, APP_LOG, LOG_TRIM.statMs), size = said.size ?? 0, now = Date.now();
  if (!said.ok) return;
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('not a file length');
  // Shorter than before: started over by the owner.
  if (at.size !== null && size < at.size) Object.assign(at, { size: null, punched: 0 });
  const grew = at.size === null ? 0 : size - at.size;
  count(vm.app, grew);
  const cannot = now < at.cannotUntil;
  if (!cannot && at.size !== null && grew / Math.max(now - at.at, 1) * 1000 > LOG_TRIM.fastBytesPerS) at.dueAt = 0;
  Object.assign(at, { size, at: now });
  if (cannot || size - at.punched <= LOG_TRIM.maxBytes) return;

  const r = await execInvm(vm.id, punchArgv(APP_LOG, LOG_TRIM.keepBytes), LOG_TRIM.punchMs);
  if (r.exit_code === 0) {
    // What was asked for, whatever it says: the next hole is due when the file has grown by as much again.
    Object.assign(at, { punched: Math.max(size - LOG_TRIM.keepBytes, 0), cannotUntil: 0 });
    hour.punches++;
  } else if (r.exit_code === CANNOT || r.exit_code === NOT_OURS || r.exit_code === 127) at.cannotUntil = now + LOG_TRIM.cannotMs; // 127: no sh
  else throw new Error(`exit ${r.exit_code}`);
}

let passing = false;
/** One turn: every VM whose time has come. */
export async function logTrimPass(isLeader: () => boolean = () => true): Promise<void> {
  if (passing) return;
  passing = true;
  try {
    const vms = await running(), ids = new Set(vms.map((v) => v.id));
    for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id);
    const due = vms.filter((v) => {
      if (seen.get(v.id)?.startedAt !== v.startedAt) seen.set(v.id, { startedAt: v.startedAt, dueAt: 0, size: null, at: 0, punched: 0, cannotUntil: 0 });
      return seen.get(v.id)!.dueAt <= Date.now();
    });
    await Promise.all(Array.from({ length: Math.min(LOG_TRIM.width, due.length) }, async () => {
      for (let v = due.shift(); v && isLeader(); v = due.shift()) {
        const at = seen.get(v.id)!, t0 = Date.now();
        at.dueAt = t0 + LOG_TRIM.everyMs;
        // Asleep, gone or out of reach since it was listed: its next turn finds out.
        try { await look(v, at); } catch { hour.failed++; }
        at.dueAt = Math.max(at.dueAt, Date.now() + (Date.now() - t0) * LOG_TRIM.rest);
      }
    }));
    hour.since ||= Date.now();
    report();
  } finally { passing = false; }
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
  setInterval(() => { if (isLeader() && cfgBool(K.APPS_ENABLED)) void logTrimPass(isLeader).catch((e) => console.warn(`[apps] log trim: ${e?.message ?? e}`)); }, LOG_TRIM.fastMs).unref?.();
}
