// The sandbox response's `root_disk`: whether a box that boots from a volume is
// actually saving its disk.
//
// WHY THIS EXISTS. On 2026-10-27 a PTXP dev box's root disk stopped saving for
// about four hours. The host's vold reported the mount as `mounted` with error
// `tree_too_large: degraded: ...`, the control plane stored it on the
// volume_mounts row, and nothing showed it to anyone: not GET /v1/sandboxes,
// not `ptxp ls`, not the agent context inside the box. When the box was stopped
// its unsaved changes were lost. A disk that is not saving has to be LOUD, so
// every sandbox response carries this field and its `warning` leads with the
// consequence.
//
// The shape is a stable contract (PTXP reads it):
//
//   root_disk: null | {
//     volume_id, mount_id,
//     state,          // the mount row state as-is
//     saved_at,       // last_commit_at, ISO, or null
//     unsaved_bytes,  // dirty_bytes, net of the thaw noise (THAW_NOISE_BYTES)
//     warning: null | { code, message, detail }
//     // its size (2026-10-27, live grow; diskGrow.ts): absent from older control planes
//     size_gb,          // disk_gb: the filesystem's size once its grow has landed
//     max_gb,           // the largest it may grow to (its plan's root disk cap)
//     autogrow_max_gb,  // it grows by itself up to this when nearly full; 0 = off
//     used_pct, free_bytes, // the guest's last report of its root filesystem, or null
//     // the work RPO (ptxp-v2 P1, flags.vol_rpo_enabled for the org): absent otherwise
//     unsaved_age_s,    // seconds since the oldest write not yet saved; 0 = all saved, null = its host does not report it
//     backpressure,     // the host is slowing the disk's writes until a save lands
//     rpo_target_s,     // M0: the bounded RPO, the most seconds of saved work a host loss may cost (vol.rpo_target_s)
//   }
// and `warning.code` "unsaved_age" when unsaved_age_s passes vol.rpo_warn_s.

import { and, eq, inArray, isNull, like, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { ATTACHED_MOUNT_STATES } from './volumeMountState';
import { hosts, sandboxes, volumeMounts } from '../db/schema';
import { diskAutogrowMaxGb as autogrowMaxGb, rootDiskCapGb, volRpoEnabled, volRpoLimits } from '../config';
import { VOL_V_ASYNC_INDEX } from './meta';

/** The mount row fields root_disk is derived from. */
export type RootMountLike = {
  id: string;
  volumeId: string;
  state: string;
  lastCommitAt: Date | string | null;
  dirtyBytes: number | string | bigint | null;
  error: string | null;
  unsavedSince?: Date | string | null;
  backpressure?: boolean | null;
  /** Its host's vol_v; undefined when not looked up. Below VOL_V_ASYNC_INDEX the host never reports the unsaved age. */
  hostVolV?: number | null;
};

export type RootDiskWarning = { code: string; message: string; detail: string | null };

export type RootDisk = {
  volume_id: string;
  mount_id: string;
  state: string;
  saved_at: string | null;
  unsaved_bytes: number;
  warning: RootDiskWarning | null;
  size_gb?: number;
  max_gb?: number;
  autogrow_max_gb?: number;
  used_pct?: number | null;
  free_bytes?: number | null;
  unsaved_age_s?: number | null;
  backpressure?: boolean;
  rpo_target_s?: number;
};

/** The RPO half's inputs (flags.vol_rpo_enabled for the org); null when off. */
export type RpoView = { warnS: number; targetS?: number; now?: number } | null;

/** The sandbox fields the size half of root_disk is derived from. */
export type RootSandboxLike = { orgId: string; diskGb: number; metadata: unknown };

/** The size half of root_disk: how big the disk is, may become, and grows by itself to. */
export function rootDiskSize(s: RootSandboxLike): Pick<RootDisk, 'size_gb' | 'max_gb' | 'autogrow_max_gb' | 'used_pct' | 'free_bytes'> {
  const vm = (s.metadata as any)?.vmDisk;
  const num = (v: unknown) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  return {
    size_gb: s.diskGb,
    max_gb: Math.max(rootDiskCapGb(s.orgId), s.diskGb),
    autogrow_max_gb: autogrowMaxGb(s.orgId, s.metadata, true),
    used_pct: num(vm?.usedPct),
    free_bytes: num(vm?.availBytes),
  };
}

/** States in which the disk is live or still being saved, so an error means changes are at risk now. */
const LIVE_STATES = new Set<string>([...ATTACHED_MOUNT_STATES, 'unflushed']);

const CODE_RE = /^([a-z_]+):/;

/** What to do about a known failure, after the consequence. */
const REMEDY: Record<string, { reason: string; remedy: string }> = {
  tree_too_large: {
    reason: 'the folder tree is too large to save',
    remedy: 'delete files (node_modules, caches, docker data) or move them to a scratch path to recover',
  },
};

/**
 * Every other failure. Saving retries by itself, and nothing unsaved is
 * dropped when the box stops: the host keeps the writes and the box starts
 * again only once its disk has saved (rootVolume.ts repointRootMount). The old
 * "do not stop the box until this clears" left a user with no way out
 * (2026-11-04, main2).
 */
const GENERIC_REMEDY = 'saving retries by itself; stopping or restarting the box is safe: it starts again only once its disk has saved';

/**
 * A guest that cannot be frozen for a save (vold commit.go: a freeze that
 * timed out, a thaw that never answered): the box is not answering. A restart
 * saves the disk from the host as it stands (crash-consistent) and boots again;
 * PTXP boxes do it by themselves after a while (boxRestart.ts).
 */
const FREEZE_RE = /could not be frozen|freeze|thaw/i;
/**
 * The guest writes faster than its device takes them, so vold does not freeze
 * it for a save (#2615: a freeze then stalled every writer for minutes,
 * 2026-11-04). The box answers; saving catches up when the burst ends.
 */
const WRITING_HARD_RE = /writing[_ ]hard|writes faster than its device/i;
const WRITING_HARD_REMEDY = 'the box is writing faster than its disk can be saved (an install or a build); saving catches up by itself once that burst ends, and stopping or restarting is safe';
const FREEZE_REMEDY = 'the box is not answering, so it cannot be paused for a save; it heals by itself, or `ptxp restart` now saves the disk as it stands and starts it again (running programs restart)';

function iso(v: Date | string | null): string | null {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/** Human size: "14.6 GB", "312 MB", "4 KB". Decimal units. */
export function humanBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return `${i === 0 || v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** "2026-10-27 00:43 UTC" from an ISO timestamp. */
function humanTime(isoTs: string): string {
  return `${isoTs.slice(0, 10)} ${isoTs.slice(11, 16)} UTC`;
}

/**
 * The reason clause of a raw error: its leading `<code>:` and `degraded:`
 * tokens dropped, cut at the first ';' or '(' so the sentence stays short.
 */
function reasonOf(error: string): string {
  let s = error.trim();
  for (;;) {
    const m = s.match(CODE_RE);
    if (!m) break;
    s = s.slice(m[0].length).trimStart();
  }
  s = s.split(/[;(]/)[0]!.trim();
  if (s.length > 160) s = `${s.slice(0, 157)}...`;
  return s || 'saving failed';
}

/**
 * The warning for a root mount, or null when its disk is saving normally.
 * Non-null when the row carries an error while the disk is live or still
 * being saved, or when it is unflushed (changes that have not reached storage).
 */
export function rootDiskWarning(m: Pick<RootMountLike, 'state' | 'lastCommitAt' | 'dirtyBytes' | 'error' | 'unsavedSince'>, what = 'disk'): RootDiskWarning | null {
  const error = (m.error ?? '').trim();
  const hasError = error.length > 0 && LIVE_STATES.has(m.state);
  if (!hasError && m.state !== 'unflushed') return null;
  const savedAt = iso(m.lastCommitAt);
  const bytes = unsavedBytes(m);
  const since = savedAt ? `changes since ${humanTime(savedAt)}` : 'changes since the last save';
  const size = bytes > 0 ? ` (${humanBytes(bytes)})` : '';
  if (!hasError) {
    return {
      code: 'unflushed',
      message: `This box's ${what} has not finished saving: ${since}${size} have not reached storage yet and are kept on its host until they do.`,
      detail: null,
    };
  }
  const code = error.match(CODE_RE)?.[1] ?? 'commit_failed';
  if (code === 'fast_commits_lost') {
    // Saved, but one commit lacks the guest's last fsynced changes (vold
    // replayloss.go): not a disk that is not saving.
    return { code, message: `This box's ${what} was saved once without pausing it, and that save is missing the changes fsynced in the seconds before it; the next save saves them if the box is still running.`, detail: error };
  }
  const known = REMEDY[code];
  const reason = known?.reason ?? reasonOf(error);
  const remedy = known?.remedy ?? (WRITING_HARD_RE.test(error) ? WRITING_HARD_REMEDY : FREEZE_RE.test(error) ? FREEZE_REMEDY : GENERIC_REMEDY);
  return {
    code,
    message: `This box's ${what} is not being saved: ${reason}; ${since}${size} are not saved — ${remedy}.`,
    detail: error,
  };
}

/**
 * The bytes a root or work disk always shows dirty with nothing changed: the
 * ext4 superblock, rewritten by every freeze, thaw and mount, and the jbd2
 * journal superblock a mount rewrites too. Two 4 KiB dirty-tracking units,
 * the most vold's onlyThawNoise (vold/commit.go) treats as noise. A commit
 * of only these is skipped, so an idle box keeps them for good: every idle
 * box reported 4096 unsaved bytes, and the client read that as "saving is
 * behind" (Development, 2026-10-28). alert-cron's vol_live_save_stalled uses
 * the same figure.
 */
export const THAW_NOISE_BYTES = 8192;

/**
 * The unsaved bytes a person should see: dirty_bytes, except that the thaw
 * noise alone reads as 0. Kept as is when the host reports an unsaved write
 * (unsaved_since): its age already leaves the noise out (vold UnsavedSince).
 */
export function unsavedBytes(m: Pick<RootMountLike, 'dirtyBytes' | 'unsavedSince'>): number {
  const n = Math.max(0, Number(m.dirtyBytes ?? 0) || 0);
  if (n <= THAW_NOISE_BYTES && !iso(m.unsavedSince ?? null)) return 0;
  return n;
}

/**
 * Seconds since the oldest unsaved write; 0 when all is saved, null when the
 * host does not report it: not live, or a host older than VOL_V_ASYNC_INDEX
 * (it is never sent the policy that makes it report, so a missing
 * unsaved_since there says nothing, and 0 would read as "all saved").
 */
export function unsavedAgeS(m: Pick<RootMountLike, 'unsavedSince' | 'state' | 'hostVolV'>, now = Date.now()): number | null {
  if (!LIVE_STATES.has(m.state) && m.state !== 'unflushed') return null;
  if (m.hostVolV !== undefined && Number(m.hostVolV ?? 0) < VOL_V_ASYNC_INDEX) return null;
  const since = iso(m.unsavedSince ?? null);
  if (!since) return 0;
  return Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
}

/** "4 min", "75 s", "2 h". */
function humanAge(s: number): string {
  if (s < 120) return `${s} s`;
  if (s < 7200) return `${Math.round(s / 60)} min`;
  return `${Math.round(s / 3600)} h`;
}

/** The RPO warning: the oldest unsaved write is older than the limit. */
export function unsavedAgeWarning(age: number | null, warnS: number, backpressure: boolean, what = 'disk'): RootDiskWarning | null {
  if (age == null || age <= warnS) return null;
  const slowed = backpressure ? ' Its writes are slowed until a save lands.' : '';
  return {
    code: 'unsaved_age',
    message: `This box's ${what} has changes from ${humanAge(age)} ago that are not saved yet (the limit is ${humanAge(warnS)}); a host failure now would lose them.${slowed}`,
    detail: null,
  };
}

/** The `root_disk` view of a root mount row. */
export function rootDiskView(m: RootMountLike, rpo: RpoView = null, what = 'disk'): RootDisk {
  const view: RootDisk = {
    volume_id: m.volumeId,
    mount_id: m.id,
    state: m.state,
    saved_at: iso(m.lastCommitAt),
    unsaved_bytes: unsavedBytes(m),
    warning: rootDiskWarning(m, what),
  };
  if (rpo) {
    const age = unsavedAgeS(m, rpo.now);
    view.unsaved_age_s = age;
    view.backpressure = m.backpressure === true;
    if (rpo.targetS) view.rpo_target_s = rpo.targetS;
    view.warning ??= unsavedAgeWarning(age, rpo.warnS, view.backpressure, what);
  }
  return view;
}

const ROOT_COLUMNS = {
  sandboxId: volumeMounts.sandboxId,
  id: volumeMounts.id,
  volumeId: volumeMounts.volumeId,
  state: volumeMounts.state,
  lastCommitAt: volumeMounts.lastCommitAt,
  dirtyBytes: volumeMounts.dirtyBytes,
  error: volumeMounts.error,
  unsavedSince: volumeMounts.unsavedSince,
  backpressure: volumeMounts.backpressure,
  hostVolV: hosts.volV,
};

/**
 * `root_disk` for a page of sandboxes, in ONE query (the live root mount is
 * unique per sandbox: volume_mounts_live_sandbox_path_uq). Sandboxes without a
 * root volume are absent from the map; callers answer null for them.
 */
export async function rootDisksFor(sandboxIds: readonly string[]): Promise<Map<string, RootDisk>> {
  const ids = [...new Set(sandboxIds.filter(Boolean))];
  if (!ids.length) return new Map<string, RootDisk>();
  const rows = await db.select({ ...ROOT_COLUMNS, orgId: sandboxes.orgId, diskGb: sandboxes.diskGb, metadata: sandboxes.metadata })
    .from(volumeMounts)
    .innerJoin(sandboxes, eq(sandboxes.id, volumeMounts.sandboxId))
    .leftJoin(hosts, eq(hosts.id, volumeMounts.hostId))
    .where(and(inArray(volumeMounts.sandboxId, ids), eq(volumeMounts.mountPath, '/'), isNull(volumeMounts.unmountedAt)));
  return rootDisksFromRows(rows);
}

export function rootDisksFromRows(rows: RootPageRow[]): Map<string, RootDisk> {
  const out = new Map<string, RootDisk>();
  const { warnS, targetS } = volRpoLimits();
  for (const r of rows) {
    const rpo: RpoView = volRpoEnabled(r.orgId) ? { warnS, targetS } : null;
    out.set(r.sandboxId!, { ...rootDiskView(r, rpo), ...rootDiskSize(r as RootSandboxLike) });
  }
  return out;
}

/** `root_disk` for one sandbox. */
export async function rootDiskFor(sandboxId: string): Promise<RootDisk | null> {
  return (await rootDisksFor([sandboxId])).get(sandboxId) ?? null;
}

/**
 * Attach `root_disk` to each serialized sandbox of a page, one batched query.
 * A failed lookup answers null rather than failing the listing: the field is
 * an annotation, and a list that 500s hides every box, not just the warning.
 */
export async function withRootDisks<T extends { id: string }>(rows: T[]): Promise<Array<T & { root_disk: RootDisk | null; work_disk: WorkDisk | null; home_disk: WorkDisk | null }>> {
  let disks = new Map<string, RootDisk>();
  let work = new Map<string, WorkDisk>();
  let home = new Map<string, WorkDisk>();
  const ids = rows.map((r) => r.id);
  const [d, w, h] = await Promise.allSettled([rootDisksFor(ids), workDisksFor(ids), homeDisksFor(ids)]);
  if (d.status === 'fulfilled') disks = d.value; else console.warn('[root_disk] lookup failed', (d.reason as Error)?.message);
  if (w.status === 'fulfilled') work = w.value; else console.warn('[work_disk] lookup failed', (w.reason as Error)?.message);
  if (h.status === 'fulfilled') home = h.value; else console.warn('[home_disk] lookup failed', (h.reason as Error)?.message);
  return rows.map((r) => ({ ...r, root_disk: disks.get(r.id) ?? null, work_disk: work.get(r.id) ?? null, home_disk: home.get(r.id) ?? null }));
}

// ── work_disk (ptxp-v2 P1) ────────────────────────────────────────────────
//
// The sandbox response's `work_disk`: the box's exclusive (single-writer)
// data volume, the precious /work of the v2 layout. Shaped like root_disk
// without the size half, plus its mount path:
//
//   work_disk: null | { volume_id, mount_id, path, state, saved_at,
//                       unsaved_bytes, warning, unsaved_age_s?, backpressure? }

export type WorkDisk = Omit<RootDisk, 'size_gb' | 'max_gb' | 'autogrow_max_gb' | 'used_pct' | 'free_bytes'> & { path: string };

/** `work_disk` for a page of sandboxes, in one query: each one's exclusive non-root mount (at most one per path; /work first). */
export async function workDisksFor(sandboxIds: readonly string[]): Promise<Map<string, WorkDisk>> {
  const out = new Map<string, WorkDisk>();
  const ids = [...new Set(sandboxIds.filter(Boolean))];
  if (!ids.length) return out;
  const rows = await db.select({ ...ROOT_COLUMNS, path: volumeMounts.mountPath, orgId: sandboxes.orgId })
    .from(volumeMounts)
    .innerJoin(sandboxes, eq(sandboxes.id, volumeMounts.sandboxId))
    .leftJoin(hosts, eq(hosts.id, volumeMounts.hostId))
    .where(and(inArray(volumeMounts.sandboxId, ids), eq(volumeMounts.exclusive, true), isNull(volumeMounts.unmountedAt)));
  return workDisksFromRows(rows);
}

export function workDisksFromRows(rows: WorkPageRow[]): Map<string, WorkDisk> {
  const out = new Map<string, WorkDisk>();
  rows.sort((a: any, b: any) => (a.path === '/work' ? -1 : b.path === '/work' ? 1 : String(a.path).localeCompare(String(b.path))));
  const { warnS, targetS } = volRpoLimits();
  for (const r of rows) {
    if (r.path === '/' || out.has(r.sandboxId!)) continue;
    const rpo: RpoView = volRpoEnabled(r.orgId) ? { warnS, targetS } : null;
    out.set(r.sandboxId!, { ...rootDiskView(r, rpo, 'work volume'), path: r.path });
  }
  return out;
}

/** `work_disk` for one sandbox. */
export async function workDiskFor(sandboxId: string): Promise<WorkDisk | null> {
  return (await workDisksFor([sandboxId])).get(sandboxId) ?? null;
}

// ── home_disk (M0) ────────────────────────────────────────────────────────
//
// The sandbox response's `home_disk`: the box's writable mount of a shared
// volume under /home (PTXP's /home/dev: many writers, per-file merges), the
// same shape as work_disk. It carries the same bounded RPO, so a home that is
// behind on saving is as loud as a work volume.

/** `home_disk` for a page of sandboxes, in one query: each one's writable whole-volume, non-exclusive mount under /home (/home/dev first). */
export async function homeDisksFor(sandboxIds: readonly string[]): Promise<Map<string, WorkDisk>> {
  const out = new Map<string, WorkDisk>();
  const ids = [...new Set(sandboxIds.filter(Boolean))];
  if (!ids.length) return out;
  const rows = await db.select({ ...ROOT_COLUMNS, path: volumeMounts.mountPath, orgId: sandboxes.orgId, exclusive: volumeMounts.exclusive })
    .from(volumeMounts)
    .innerJoin(sandboxes, eq(sandboxes.id, volumeMounts.sandboxId))
    .leftJoin(hosts, eq(hosts.id, volumeMounts.hostId))
    .where(and(inArray(volumeMounts.sandboxId, ids), eq(volumeMounts.readOnly, false), eq(volumeMounts.subPath, ''),
      like(volumeMounts.mountPath, '/home%'), isNull(volumeMounts.unmountedAt)));
  return homeDisksFromRows(rows);
}

export function homeDisksFromRows(rows: WorkPageRow[]): Map<string, WorkDisk> {
  const out = new Map<string, WorkDisk>();
  rows.sort((a: any, b: any) => (a.path === '/home/dev' ? -1 : b.path === '/home/dev' ? 1 : String(a.path).localeCompare(String(b.path))));
  const { warnS, targetS } = volRpoLimits();
  for (const r of rows) {
    if (r.exclusive === true || out.has(r.sandboxId!)) continue;
    const rpo: RpoView = volRpoEnabled(r.orgId) ? { warnS, targetS } : null;
    out.set(r.sandboxId!, { ...rootDiskView(r, rpo, 'home volume'), path: r.path });
  }
  return out;
}

/** `home_disk` for one sandbox. */
export async function homeDiskFor(sandboxId: string): Promise<WorkDisk | null> {
  return (await homeDisksFor([sandboxId])).get(sandboxId) ?? null;
}

// LIST uses the same row inputs/renderers, correlated only to its bounded page.
// Arrays retain every candidate so work/home selection stays in the same JS sort.
type RootPageRow = RootMountLike & RootSandboxLike & { sandboxId: string | null };
type WorkPageRow = RootMountLike & { sandboxId: string | null; orgId: string; path: string; exclusive?: boolean };
export function pageDiskColumns() {
  const inputs = { ...ROOT_COLUMNS, orgId: sql<string>`${sandboxes.orgId}` };
  // SQL aliases are required: json_agg uses database column labels, not
  // Drizzle's result mapper (which does not run inside JSON).
  const aliasedRows = (predicate: SQL) => {
    const columns = { ...inputs, path: volumeMounts.mountPath, exclusive: volumeMounts.exclusive };
    const projection = Object.fromEntries(Object.entries(columns).map(([key, value]) => [key, sql`${value}`.as(key)]));
    return db.select(projection).from(volumeMounts).leftJoin(hosts, eq(hosts.id, volumeMounts.hostId))
      .where(and(eq(volumeMounts.sandboxId, sandboxes.id), isNull(volumeMounts.unmountedAt), predicate));
  };
  const json = <T>(query: ReturnType<typeof aliasedRows>) => sql<T[]>`(SELECT coalesce(json_agg(annotation), '[]'::json) FROM (${query}) annotation)`;
  return {
    __rootInputs: json<Omit<RootPageRow, 'diskGb' | 'metadata'>>(aliasedRows(eq(volumeMounts.mountPath, '/'))),
    __workInputs: json<WorkPageRow>(aliasedRows(eq(volumeMounts.exclusive, true))),
    __homeInputs: json<WorkPageRow>(aliasedRows(and(eq(volumeMounts.readOnly, false), eq(volumeMounts.subPath, ''), like(volumeMounts.mountPath, '/home%'))!)),
  };
}
