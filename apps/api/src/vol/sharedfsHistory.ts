// A shared volume's history: commits, tags, restore and fork, in the shapes
// block volumes answer with, backed by the metadata service's snapshots
// (hosts/sharedfs/internal/metad/retain.go, served by the file API's
// /snapshots, /restore, /fork and /retain).
//
// Every write to a shared volume already keeps its earlier versions (the
// metadata service's history rows), so a version is a stamp (20 hex
// digits) and a commit is a snapshot: a name that pins one stamp, made in
// one small transaction whatever the volume holds. A commit's id IS its
// stamp, so `at=<commit id>` reads files as of it, as `at=<stamp>` already
// did. Each files API write is a commit as it lands, and mounted writers'
// work one once it settles (sharedfsCheckpoint.ts). A tag is a snapshot
// named `tag:<name>`. Restore and fork never copy
// a chunk: restore republishes the earlier chunk lists, a fork reads its
// source as of the stamp (the source keeps those rows pinned).
//
// Retention is the block volumes' (vol.retention_commits newest commits,
// everything younger than vol.retention_days, thinned to one per 10
// minutes after an hour; tags until removed), applied by the metadata
// service in a pass this control plane runs every 10 minutes per volume
// (runSharedfsRetention), which also takes an automatic commit when the
// volume changed since its newest one. History older than the horizon that
// no retained commit or fork reads is collected (at most hourly).
//
// A drive moved onto a shared volume (vol/driveToShared.ts) keeps its block
// history: head_commit_id still names the drive's last commit and its
// commits stay in volume_commits under the same retention. Such a volume has
// one timeline, its shared commits (newest) then its block commits: a list
// pages through both, a block commit id resolves as before, reads at one go
// to the block side (blockRef), and a restore to one writes that tree into
// the shared volume as a new commit. A volume made shared has no head
// commit, so none of this applies to it.

import { and, eq, isNull, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { db } from '../db/client';
import { volumes } from '../db/schema';
import { historyPolicy, maxTags } from './policy';
import { VolConflict, type VolumeRecord } from './commits';
import { call, sfsFiles, STAMP_RE, type SfsEntry, type SfsFiles } from './sharedfsFiles';
import { mintSharedfsForkCred } from './sharedfsAccess';
import { dropAbandonedFork } from './sharedfsDrop';
import { COMMIT_ID_RE, TAG_NAME_RULE, validTagName } from './paths';

/** One snapshot as the metadata service lists it (wire2.Snap). */
export type SfsSnap = { name: string; stamp: string; ns?: number; kind?: string; files?: number; bytes?: number };
export type SfsRestore = {
  stamp: string; created: number; updated: number; removed: number; unchanged: number; skipped: number;
  chunks_referenced: number; bytes_referenced: number;
};
export type SfsRetain = {
  auto?: SfsSnap; expired?: string[]; kept: number; cutoff?: string; gc_ran?: boolean;
  scanned?: number; deleted?: number; collapsed?: number;
};

/** The file API's history calls; a test swaps in its own. */
export interface SfsHistory {
  snapshots(vol: string): Promise<{ head: string | null; snapshots: SfsSnap[] }>;
  snapshot(vol: string, o: { name: string; kind: string; at?: string; replace?: boolean }): Promise<SfsSnap>;
  unsnapshot(vol: string, name: string): Promise<boolean>;
  /** files, bytes: what the fork holds (absent from a metadata service that predates them). */
  fork(vol: string, child: string, at?: string): Promise<{ stamp: string; files?: number; bytes?: number }>;
  restore(vol: string, at: string, path: string): Promise<SfsRestore>;
  retain(vol: string, rules: { keep_last: number; days: number; auto?: boolean; gc_every_s?: number; now_ns?: number }): Promise<SfsRetain>;
}

const json = async <T>(r: Promise<Response>): Promise<T> => (await r).json() as Promise<T>;

export const sfsHistory: SfsHistory = {
  snapshots(vol) { return json(call('GET', vol, 'snapshots', {})); },
  snapshot(vol, o) { return json(call('POST', vol, 'snapshots', { name: o.name, kind: o.kind, at: o.at, replace: o.replace })); },
  async unsnapshot(vol, name) {
    try { await call('DELETE', vol, 'snapshots', { name }); return true; } catch (e) {
      if (e instanceof VolConflict && e.code === 'snapshot_not_found') return false;
      throw e;
    }
  },
  fork(vol, child, at) {
    // the fork's own credential (vol read, child written) next to the
    // one-volume one call() sends: a file API that predates it ignores it
    const cred = mintSharedfsForkCred(vol, child);
    return json(call('POST', vol, 'fork', { child, at }, cred ? { headers: { 'x-sfs-fork-access': cred.token } } : {}));
  },
  // a restore writes every changed entry: as long as the volume is big
  restore(vol, at, path) { return json(call('POST', vol, 'restore', { at, path }, { timeoutMs: 30 * 60_000 })); },
  retain(vol, rules) {
    return json(call('POST', vol, 'retain', {}, {
      body: new TextEncoder().encode(JSON.stringify(rules)), headers: { 'content-type': 'application/json' }, timeoutMs: 30 * 60_000,
    }));
  },
};

let impl: SfsHistory = sfsHistory;
/** Test seam (null = the file API). */
export function __setSfsHistoryForTests(h: SfsHistory | null): void { impl = h ?? sfsHistory; }

const TAG = 'tag:';
const isTag = (s: SfsSnap) => s.name.startsWith(TAG);
const tagName = (s: SfsSnap) => s.name.slice(TAG.length);
const nsIso = (ns?: number) => (ns ? new Date(Math.floor(ns / 1e6)).toISOString() : null);
const snapName = (kind: string) => `${kind}-${Date.now()}-${randomBytes(4).toString('hex')}`;

/** A commit of a shared volume: one stamp, with every snapshot naming it. */
type Group = { stamp: string; snaps: SfsSnap[] };

/** When a commit was made: its earliest snapshot's time (null: none recorded one). */
function groupTime(g: Group): string | null {
  const ns = g.snaps.map((s) => s.ns ?? 0).filter((n) => n > 0);
  return ns.length ? nsIso(Math.min(...ns)) : null;
}

function groups(snaps: SfsSnap[]): Group[] {
  const by = new Map<string, Group>();
  for (const s of snaps) {
    const g = by.get(s.stamp) ?? { stamp: s.stamp, snaps: [] };
    g.snaps.push(s);
    by.set(s.stamp, g);
  }
  return [...by.values()].sort((a, b) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : 0)); // newest first
}

/**
 * Who a commit's kind says made it, in the block commit's author.kind words:
 * an automatic commit is the system's, a checkpoint of mounted writers' work
 * ('sync') is a sandbox's, and one made by an API call (a write, a commit, a
 * restore, a tag) is the API key's.
 */
const AUTHOR: Record<string, string> = { auto: 'system', sync: 'sandbox' };

/**
 * A ref that names the block history of a drive moved onto a shared volume:
 * a block commit id, on a volume that kept its block head. Reads, commit
 * look-ups and restores of it go to the block side.
 */
export function blockRef(vol: { headCommitId?: string | null }, ref: string | null | undefined): boolean {
  return !!vol.headCommitId && !!ref && COMMIT_ID_RE.test(ref);
}

/**
 * What changed between two states of a shared volume, as a commit's stats
 * count it: changed (entries made, written or moved) and deleted. From the
 * volume's own log (the file API's /changes, metad changes.go): the cost is
 * the number of changes, whatever the volume holds. Only when the log no
 * longer reaches back to `from` (GC trimmed it), or the file API or metad
 * predates /changes, are the two states' listings compared instead, up to
 * CHANGES_MAX entries (past that: truncated, counts 0). `from` null: every
 * entry at `to` is new (listings).
 */
export const CHANGES_MAX = 20_000;
export type Changes = { changed: number; deleted: number; truncated: boolean };
export async function sfsChanges(vol: string, from: string | null, to: string, files: SfsFiles = sfsFiles): Promise<Changes> {
  if (from) {
    try {
      const r = await (await call('GET', vol, 'changes', { from, to })).json() as { changed: number; deleted: number; truncated?: boolean };
      return { changed: Number(r.changed ?? 0), deleted: Number(r.deleted ?? 0), truncated: !!r.truncated };
    } catch {
      // trimmed past from, or a file API / metad without /changes: compare the two states
    }
  }
  return listingChanges(vol, from, to, files);
}

async function listingChanges(vol: string, from: string | null, to: string, files: SfsFiles): Promise<Changes> {
  const list = async (at: string) => {
    try {
      return new Map((await files.list(vol, { path: '/', at, recursive: true, max: CHANGES_MAX })).entries.map((e) => [e.path, e] as const));
    } catch (e) {
      if (e instanceof VolConflict && (e.code === 'too_many_entries' || e.code === 'read_point_gone')) return null;
      throw e;
    }
  };
  const [a, b] = await Promise.all([from ? list(from) : Promise.resolve(new Map<string, SfsEntry>()), list(to)]);
  if (!a || !b) return { changed: 0, deleted: 0, truncated: true };
  let changed = 0, deleted = 0;
  for (const [p, y] of b) {
    const x = a.get(p);
    if (!x) changed++;
    else if (x.type !== y.type || (y.type !== 'dir' && (x.fp !== y.fp || x.size !== y.size || x.mtime !== y.mtime))) changed++;
  }
  for (const p of a.keys()) if (!b.has(p)) deleted++;
  return { changed, deleted, truncated: false };
}

/** A commit's name carries its change counts (a snapshot has no stats of its own): `<name>~c<changed>~d<deleted>[~t]`. */
export function withChanges(name: string, c: Changes): string {
  return `${name}~c${c.changed}~d${c.deleted}${c.truncated ? '~t' : ''}`;
}
const CHANGES_RE = /~c(\d+)~d(\d+)(~t)?$/;

/**
 * What a shared volume held at a commit: its entries (files, folders and
 * links, as the metadata service's counter counts them) and the bytes of its
 * files. The metadata service records both on the snapshots it makes (metad
 * retain.go snapshotOpt); a commit none of whose snapshots carries them (made
 * by a metadata service before that, or at a point it could not count) is
 * measured here once from a listing as of its stamp, and kept: a commit never
 * changes. One past SFS_SIZE_MAX_ENTRIES entries stays unmeasured (0).
 */
export type SfsSize = { files: number; bytes: number };
export const SFS_SIZE_MAX_ENTRIES = 20_000;
const SIZE_CACHE_MAX = 20_000;
const sizeCache = new Map<string, Promise<SfsSize | null>>();
const hasSize = (g: Group) => g.snaps.some((s) => s.files || s.bytes);

export function sfsSizeAt(vol: string, stamp: string, files: SfsFiles = sfsFiles): Promise<SfsSize | null> {
  const key = `${vol}:${stamp}`;
  const hit = sizeCache.get(key);
  if (hit) return hit;
  const v = (async (): Promise<SfsSize | null> => {
    try {
      const ls = await files.list(vol, { path: '/', at: stamp, recursive: true, max: SFS_SIZE_MAX_ENTRIES });
      let bytes = 0;
      for (const e of ls.entries) if (e.type === 'file') bytes += Number(e.size ?? 0);
      return { files: ls.entries.length, bytes };
    } catch (e) {
      if (e instanceof VolConflict && (e.code === 'too_many_entries' || e.code === 'read_point_gone' || e.code === 'path_not_found')) return null;
      throw e;
    }
  })();
  sizeCache.set(key, v);
  v.catch(() => { if (sizeCache.get(key) === v) sizeCache.delete(key); });
  if (sizeCache.size > SIZE_CACHE_MAX) sizeCache.delete(sizeCache.keys().next().value!);
  return v;
}

/** The sizes of the commits of `gs` that carry none, measured a few at a time; one that fails is left out. */
async function measureMissing(vol: string, gs: Group[], files: SfsFiles = sfsFiles): Promise<Map<string, SfsSize>> {
  const todo = gs.filter((g) => !hasSize(g));
  const out = new Map<string, SfsSize>();
  for (let i = 0; i < todo.length; i += 4) {
    await Promise.all(todo.slice(i, i + 4).map(async (g) => {
      const z = await sfsSizeAt(vol, g.stamp, files).catch(() => null);
      if (z) out.set(g.stamp, z);
    }));
  }
  return out;
}

/** The block commit shape (vol/service.ts serializeCommit) of a shared-volume commit. */
export function serializeSfsCommit(vol: { id: string }, g: Group, parent: string | null, extra: { changed?: number; deleted?: number; size?: SfsSize } = {}) {
  const commits = g.snaps.filter((s) => !isTag(s));
  const main = commits.find((s) => s.kind && s.kind !== 'auto') ?? commits[0] ?? g.snaps[0]!;
  // a checkpoint of mounted writers' work is an 'api' snapshot named sync-… (sharedfsCheckpoint.ts)
  const kind = isTag(main) ? 'tag' : main.name.startsWith('sync-') ? 'sync' : (main.kind || 'api');
  const withStats = g.snaps.find((s) => s.files || s.bytes);
  const counted = g.snaps.map((s) => CHANGES_RE.exec(s.name)).find(Boolean);
  return {
    id: g.stamp, volume_id: vol.id, seq: null, on_head: true, kind,
    parent_id: parent, base_id: null, merged_from: [],
    author: { kind: AUTHOR[kind] ?? 'api_key', id: null, mount_id: null },
    // A shared volume's version is a snapshot of its file system, with no
    // commit record to hold them: its writes refuse both (422).
    on_behalf_of: null, message: null,
    created_at: groupTime(g),
    logical_bytes: Number(withStats?.bytes ?? extra.size?.bytes ?? 0), file_count: Number(withStats?.files ?? extra.size?.files ?? 0),
    overwritten_count: 0, tags: g.snaps.filter(isTag).map(tagName).sort(),
    stats: {
      changed_paths: extra.changed ?? Number(counted?.[1] ?? 0), deleted_paths: extra.deleted ?? Number(counted?.[2] ?? 0),
      dirty_blocks: 0, uploaded_blocks: 0, uploaded_bytes: 0, duration_ms: 0,
      ...(counted?.[3] ? { truncated: true } : {}),
    },
    stamp: g.stamp,
  };
}

/** The stamp a ref names: head (null for a volume never written), a commit id (a stamp) or a tag. */
export async function sfsResolve(vol: VolumeRecord, ref: string | undefined | null, h: SfsHistory = impl): Promise<{ stamp: string | null; head: string | null; snaps: SfsSnap[] }> {
  const ls = await h.snapshots(vol.id);
  const head = ls.head;
  if (!ref || ref.toLowerCase() === 'head') return { stamp: head, head, snaps: ls.snapshots };
  if (STAMP_RE.test(ref)) return { stamp: ref, head, snaps: ls.snapshots };
  const t = ls.snapshots.find((s) => s.name === TAG + ref);
  if (!t) throw new VolConflict(404, 'commit_not_found', `volume ${vol.name} has no commit or tag ${JSON.stringify(ref)}`, { ref });
  return { stamp: t.stamp, head, snaps: ls.snapshots };
}

export async function sfsHistoryPage(vol: VolumeRecord, opts: { limit: number; before?: string | null }) {
  // Past the shared commits: the drive's block history, newest first.
  if (blockRef(vol, opts.before)) return (await import('./service')).history(vol, { limit: opts.limit, before: opts.before, includeSide: false });
  if (opts.before && !STAMP_RE.test(opts.before)) {
    throw new VolConflict(400, 'bad_request', 'before must be a commit id of this volume (the next_cursor of a previous page)', { before: opts.before });
  }
  const all = groups((await impl.snapshots(vol.id)).snapshots);
  const from = opts.before ? all.findIndex((g) => g.stamp < opts.before!) : 0;
  const page = from < 0 ? [] : all.slice(from, from + opts.limit);
  // the oldest shared commit's parent is the drive's last block commit
  const parentOf = (g: Group) => all[all.indexOf(g) + 1]?.stamp ?? vol.headCommitId ?? null;
  const sizes = await measureMissing(vol.id, page);
  const commits: unknown[] = page.map((g) => serializeSfsCommit(vol, g, parentOf(g), { size: sizes.get(g.stamp) }));
  const sharedMore = from >= 0 && all.length > from + opts.limit;
  if (sharedMore || !vol.headCommitId) return { commits, next_cursor: sharedMore ? page[page.length - 1]!.stamp : null };
  if (commits.length === opts.limit) return { commits, next_cursor: page[page.length - 1]!.stamp };
  const blk = await (await import('./service')).history(vol, { limit: opts.limit - commits.length, before: null, includeSide: false });
  return { commits: [...commits, ...blk.commits], next_cursor: blk.next_cursor };
}

export async function sfsCommitOf(vol: VolumeRecord, ref: string) {
  if (blockRef(vol, ref)) {
    const svc = await import('./service');
    const c = await svc.resolveRef(vol, ref);
    if (!c) throw new VolConflict(404, 'commit_not_found', `volume ${vol.name} has no commit or tag ${JSON.stringify(ref)}`, { ref });
    const tags = await svc.tagsFor(vol.id, [c.id]);
    return svc.serializeCommit(c, tags.get(c.id) ?? [], true);
  }
  const r = await sfsResolve(vol, ref);
  const all = groups(r.snaps);
  const i = all.findIndex((g) => g.stamp === r.stamp);
  if (i < 0) throw new VolConflict(404, 'commit_not_found', `volume ${vol.name} has no commit or tag ${JSON.stringify(ref)}`, { ref });
  const sizes = await measureMissing(vol.id, [all[i]!]);
  return serializeSfsCommit(vol, all[i]!, all[i + 1]?.stamp ?? vol.headCommitId ?? null, { size: sizes.get(all[i]!.stamp) });
}

/**
 * A shared volume's newest commit, in the block volume's head fields:
 * head_commit_id (its stamp, what `at=` and restore take) and
 * last_commit_at. null when it has none (a drive moved onto a shared volume
 * then keeps its block head).
 */
export async function sfsHeadCommit(vol: { id: string }, h: SfsHistory = impl): Promise<{ id: string; at: string | null } | null> {
  const newest = groups((await h.snapshots(vol.id)).snapshots)[0];
  if (!newest) return null;
  return { id: newest.stamp, at: groupTime(newest) };
}

/** POST /v1/volumes/:v/commit: a commit of the volume as it is now. */
export async function sfsCommitNow(vol: VolumeRecord) {
  const s = await impl.snapshot(vol.id, { name: snapName('api'), kind: 'api' });
  return { commit_id: s.stamp, head_commit_id: s.stamp, outcome: 'committed', stamp: s.stamp, commits: [] as unknown[] };
}

export async function sfsListTags(vol: VolumeRecord) {
  const ls = await impl.snapshots(vol.id);
  return ls.snapshots.filter(isTag).map((s) => ({ name: tagName(s), commit_id: s.stamp, created_at: nsIso(s.ns) }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

export async function sfsPutTag(vol: VolumeRecord, name: string, ref: string | undefined) {
  if (!validTagName(name) || STAMP_RE.test(name)) throw new VolConflict(400, 'bad_request', `${TAG_NAME_RULE} (and is not a commit id)`, { tag: name });
  const r = await sfsResolve(vol, ref);
  const max = maxTags();
  const n = r.snaps.filter((s) => isTag(s) && s.name !== TAG + name).length;
  if (n >= max) throw new VolConflict(403, 'quota_exceeded', `a volume may have at most ${max} tags`, { limit: 'tags', max, used: n, requested: 1 });
  // a tag of head names the point now, as a commit would
  const s = await impl.snapshot(vol.id, { name: TAG + name, kind: 'tag', at: r.stamp ?? undefined, replace: true });
  return { name, commit_id: s.stamp, created_at: nsIso(s.ns) };
}

export function sfsDeleteTag(vol: VolumeRecord, name: string): Promise<boolean> {
  return impl.unsnapshot(vol.id, TAG + name);
}

/**
 * Volumes with a restore running on this server. One at a time per volume: a
 * restore from a block commit copies the whole tree (8 files at once), and
 * nothing else bounded how many of those ran side by side.
 */
const restoring = new Set<string>();

/**
 * Restore the volume, or one path of it, to `to`. The state before is kept
 * as an automatic commit and the result is a `restore` commit, so the
 * restore can itself be undone. 409 while another restore of it runs here.
 */
export async function sfsRestore(vol: VolumeRecord, to: string, path: string) {
  if (restoring.has(vol.id)) {
    throw new VolConflict(409, 'restore_in_progress', `volume ${vol.name} has a restore in progress; retry when it finishes`, { retryable: true });
  }
  restoring.add(vol.id);
  try {
    if (blockRef(vol, to)) return await restoreFromBlock(vol, to, path);
    const r = await sfsResolve(vol, to);
    if (!r.stamp) throw new VolConflict(404, 'commit_not_found', `volume ${vol.name} has no commit or tag ${JSON.stringify(to)}`, { ref: to });
    if (r.head) await impl.snapshot(vol.id, { name: snapName('pre-restore'), kind: 'auto' });
    const res = await impl.restore(vol.id, r.stamp, path);
    const s = await impl.snapshot(vol.id, { name: withChanges(snapName('restore'), { changed: res.created + res.updated, deleted: res.removed, truncated: false }), kind: 'restore' });
    const g: Group = { stamp: s.stamp, snaps: [s] };
    return { commit: serializeSfsCommit(vol, g, r.head, { changed: res.created + res.updated, deleted: res.removed }), restore: res };
  } finally {
    restoring.delete(vol.id);
  }
}

/**
 * Restore a drive moved onto a shared volume to one of its block commits: the
 * commit's tree is written into the shared volume (what differs: files,
 * links, folders, removals), as ordinary writes every mount sees live, and
 * the result is a `restore` commit. The whole volume only.
 */
async function restoreFromBlock(vol: VolumeRecord, to: string, path: string) {
  if (path !== '/' && path !== '') throw new VolConflict(422, 'bad_request', 'a restore to a commit from before the volume was shared restores the whole volume: restore without path');
  const svc = await import('./service');
  const c = await svc.resolveRef(vol, to);
  if (!c || c.volumeId !== vol.id) throw new VolConflict(404, 'commit_not_found', `volume ${vol.name} has no commit or tag ${JSON.stringify(to)}`, { ref: to });
  const ls = await impl.snapshots(vol.id);
  if (ls.head) await impl.snapshot(vol.id, { name: snapName('pre-restore'), kind: 'auto' });
  const { copyPass } = await import('./driveToShared');
  const { gatewayVolumeSide } = await import('./source/volumeSide');
  const p = await copyPass(vol.id, gatewayVolumeSide(vol.id, vol.orgId, { kind: 'system', id: 'restore' }), c.id, null, 8);
  const s = await impl.snapshot(vol.id, { name: withChanges(snapName('restore'), { changed: p.files + p.links + p.dirs, deleted: p.removed, truncated: false }), kind: 'restore' });
  const res: SfsRestore = {
    stamp: s.stamp, created: 0, updated: p.files + p.links + p.dirs, removed: p.removed, unchanged: 0, skipped: p.skipped,
    chunks_referenced: 0, bytes_referenced: p.bytes,
  };
  return { commit: serializeSfsCommit(vol, { stamp: s.stamp, snaps: [s] }, ls.head, { changed: res.updated, deleted: res.removed }), restore: res };
}

/** Fork a shared volume at `at`: a new shared volume reading the source as of it; nothing copied. */
export async function sfsFork(src: VolumeRecord, at: string | undefined, create: (forkedFrom: { volumeId: string; stamp: string; mappedKeys?: string[] }) => Promise<VolumeRecord>): Promise<VolumeRecord> {
  const r = await sfsResolve(src, at);
  if (at && at.toLowerCase() !== 'head' && !r.stamp) throw new VolConflict(404, 'commit_not_found', `volume ${src.name} has no commit ${JSON.stringify(at)}`, { ref: at });
  const fork = await create({ volumeId: src.id, stamp: r.stamp ?? '', ...(src.s3Config?.mapped_keys ? { mappedKeys: src.s3Config.mapped_keys } : {}) });
  try {
    // the fork credential covers both volumes: both are the caller's org's
    if (fork.orgId !== src.orgId) throw new VolConflict(403, 'forbidden', 'a fork stays in its source\'s organization');
    const f = await impl.fork(src.id, fork.id, at && at.toLowerCase() !== 'head' ? r.stamp ?? undefined : undefined);
    // the point the fork was made at is a commit of the source
    await impl.snapshot(src.id, { name: `fork-${fork.id}`, kind: 'fork', at: f.stamp }).catch(() => undefined);
    const { publishSharedfsFork } = await import('./service');
    return await publishSharedfsFork(fork, f);
  } catch (e) {
    // Never live: dropped at the metadata service too, where the fork may
    // exist (no answer is not a refusal) and would hold its source's history.
    await dropAbandonedFork(fork.id).catch((x: any) => console.warn(`[sharedfs] fork ${fork.id} left for the reapers: ${x?.message ?? x}`));
    if (e instanceof VolConflict && e.code === 'fork_refused') throw new VolConflict(422, 'fork_refused', e.message);
    throw e;
  }
}

/**
 * The retention pass of every live shared volume (every 10 minutes): an
 * automatic commit when it changed, expiry by the block rules, and history
 * GC at most hourly. One volume's failure costs only itself.
 */
export async function runSharedfsRetention(h: SfsHistory = impl): Promise<{ volumes: number; auto: number; expired: number; collected: number; failed: string[] }> {
  const rows = await db.select({ id: volumes.id }).from(volumes)
    .where(and(eq(volumes.fsType, 'sharedfs'), isNull(volumes.deletedAt)));
  const { retentionCommits: keepLast, retentionDays: days } = historyPolicy();
  const out = { volumes: rows.length, auto: 0, expired: 0, collected: 0, failed: [] as string[] };
  for (const r of rows) {
    try {
      const x = await h.retain(r.id, { keep_last: keepLast, days, auto: true, gc_every_s: 3600 });
      if (x.auto) out.auto++;
      out.expired += x.expired?.length ?? 0;
      out.collected += x.deleted ?? 0;
    } catch (e: any) {
      out.failed.push(r.id);
      if (out.failed.length <= 3) console.warn(`[sharedfs] retention ${r.id}: ${e?.message ?? e}`);
    }
  }
  return out;
}
