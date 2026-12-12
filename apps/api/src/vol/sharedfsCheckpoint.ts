// Versions of a shared volume as people work, the way a drive commits per
// save: a commit (a metad snapshot, vol/sharedfsHistory.ts) once its writes
// settle. Without this a shared volume's history moved only when the
// retention pass took an automatic commit, every 10 minutes at best.
//
// A files API write is a version of its own as it lands
// (versionSharedfsWrite), as a block volume's write is a commit: a client
// that saves a file and lists its history at once sees the save. Mounted
// sandboxes' writes, and API writes past a per-volume rate, settle here.
//
// Every CHECK_MS the leader reads the head stamp of each shared volume that
// can be changing (a read/write mount is live, a files API write was noted,
// or a change is not versioned yet), all in one usage batch of the file API.
// A volume whose files changed since its last version gets one when no
// file has changed for IDLE_MS, or MAX_MS after its first unversioned change
// while writes keep coming. A head that moves with no file changed (a
// mounted client's bookkeeping) is not a change: each move is counted from
// the log (sfsChanges), which costs what changed. The version is at the head that was read, so it
// names exactly the state that settled.
//
// It carries what it changed since the previous version (sharedfsHistory.ts
// sfsChanges: changed and deleted path counts from the volume's log, so the
// cost is the changes, not the tree).
//
// Its kind says who wrote: 'api' when a files API write was noted since the
// last version (CompanyOS shows it as an edit by the drive), else 'sync' (a
// mounted sandbox's work: a session's sync). Retention bounds the count (the
// newest vol.retention_commits, then one per 10 minutes after an hour).
//
// Today's drives commit a mount's writes 5 s after they start and merge
// each, about 13 commits per hour per active drive (prod, 2026-11-15..22:
// 866k commits from 390 active drives in 7 days). A burst here is one
// version, and continuous writing makes at most 60 an hour.
//
// State is in memory: a leader that starts takes the newest snapshot of each
// volume it meets as versioned, so a restart costs at most the versions of
// changes made while no leader ran (the retention pass versions those).

import { sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { db } from '../db/client';
import { sfsMeterBatch } from './sharedfsFiles';
import { sfsChanges, sfsHistory, withChanges, type SfsHistory } from './sharedfsHistory';

export const CHECK_MS = 5_000;
export const IDLE_MS = 10_000;
export const MAX_MS = 60_000;
const BATCH = 1000;

type St = {
  /** The head as last read, and since when it stood there. */
  head: string | null; since: number;
  /** The stamp of the newest version. */
  done: string | null;
  /** When the first change not yet versioned was seen. */
  dirtySince: number | null;
  /** A files API write was noted since the last version. */
  api: boolean;
};

const state = new Map<string, St>();
const noted = new Set<string>();

/** A files API write to a shared volume (api/volumes.ts): it is versioned as an edit once it settles. */
export function noteSharedfsWrite(volumeId: string): void {
  noted.add(volumeId);
  const st = state.get(volumeId);
  if (st) st.api = true;
}

/** Files API writes per volume per minute that are versions of their own; the rest of a burst is one version once it settles. */
export const WRITE_VERSIONS_PER_MIN = 30;
const writeWindow = new Map<string, { since: number; n: number }>();

/**
 * A files API write to a shared volume is a version of its own, as each
 * write to a block volume is a commit: a snapshot at the write's stamp, made
 * before the write answers, so a history listed right after it shows it
 * (a page saved twice lists both saves). Past WRITE_VERSIONS_PER_MIN writes
 * to one volume in a minute (a bulk upload), the rest are versioned by the
 * pass above as one version once they settle; so is a write whose snapshot
 * failed. `changes` is what the write changed, as its commit counts it.
 */
export async function versionSharedfsWrite(
  volumeId: string, stamp: string | null, changes: { changed: number; deleted: number; truncated?: boolean },
  h: SfsHistory = sfsHistory, now = Date.now(),
): Promise<boolean> {
  noteSharedfsWrite(volumeId);
  if (!stamp) return false;
  const w = writeWindow.get(volumeId);
  if (!w || now - w.since >= 60_000) {
    if (writeWindow.size >= 10_000) for (const [id, x] of writeWindow) if (now - x.since >= 60_000) writeWindow.delete(id);
    writeWindow.set(volumeId, { since: now, n: 1 });
  } else if (w.n >= WRITE_VERSIONS_PER_MIN) {
    return false;
  } else {
    w.n++;
  }
  const name = withChanges(`api-${now}-${randomBytes(4).toString('hex')}`, { truncated: false, ...changes });
  // A stamp can run ahead of the head an instant (PostgreSQL xid mode: an
  // older transaction still committing): such a snapshot is refused, so retry.
  for (let i = 0; ; i++) {
    try {
      await h.snapshot(volumeId, { name, kind: 'api', at: stamp });
      break;
    } catch (e: any) {
      if (i >= 2) {
        console.warn(`[sharedfs] version of a write to ${volumeId}: ${e?.message ?? e}`);
        return false;
      }
      await Bun.sleep(50 * (i + 1));
    }
  }
  // the pass versions from here: what was written up to the stamp has its version
  const st = state.get(volumeId);
  if (st && (st.done === null || stamp > st.done)) st.done = stamp;
  return true;
}

export type Deps = { batch: typeof sfsMeterBatch; history: SfsHistory; live: () => Promise<string[]>; changes: typeof sfsChanges };

async function liveWriters(): Promise<string[]> {
  const rows = await db.execute(sql`
    SELECT DISTINCT m.volume_id AS id FROM volume_mounts m JOIN volumes v ON v.id = m.volume_id
     WHERE m.unmounted_at IS NULL AND m.state = 'mounted' AND NOT m.read_only
       AND v.fs_type = 'sharedfs' AND v.deleted_at IS NULL`) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

const defaults: Deps = { batch: sfsMeterBatch, history: sfsHistory, live: liveWriters, changes: sfsChanges };

/** One pass. Returns how many volumes it read and how many versions it made. */
export async function runSharedfsCheckpoints(now = Date.now(), d: Deps = defaults): Promise<{ read: number; versioned: number; failed: number }> {
  const out = { read: 0, versioned: 0, failed: 0 };
  const live = new Set(await d.live());
  const due = new Set<string>([...live, ...noted, ...[...state].filter(([, s]) => s.dirtySince !== null).map(([id]) => id)]);
  const api = new Set(noted);
  noted.clear();
  // a volume gone quiet and versioned is forgotten: the map holds what can change
  for (const [id, s] of state) if (!due.has(id) && s.dirtySince === null) state.delete(id);
  const ids = [...due];
  for (let i = 0; i < ids.length; i += BATCH) {
    const part = ids.slice(i, i + BATCH);
    let heads: Record<string, { head?: string; exists?: boolean }>;
    try {
      heads = (await d.batch(part.map((id) => ({ id })))).volumes as any;
    } catch {
      out.failed += part.length;
      continue;
    }
    for (const id of part) {
      const head = heads[id]?.head ?? null;
      if (heads[id] === undefined) { out.failed++; continue; }
      out.read++;
      try {
        if (await step(id, head, now, api.has(id), d)) out.versioned++;
      } catch (e: any) {
        out.failed++;
        if (out.failed <= 3) console.warn(`[sharedfs] checkpoint ${id}: ${e?.message ?? e}`);
      }
    }
  }
  return out;
}

async function step(id: string, head: string | null, now: number, wrote: boolean, d: Deps): Promise<boolean> {
  const h = d.history;
  let st = state.get(id);
  if (!st) {
    // first sight: what is already versioned is the newest snapshot
    const ls = await h.snapshots(id);
    const done = ls.snapshots.reduce<string | null>((m, s) => (m === null || s.stamp > m ? s.stamp : m), null);
    st = { head: done, since: now, done, dirtySince: null, api: false };
    state.set(id, st);
  }
  if (wrote) st.api = true;
  if (!head || head === st.done) { st.head = head; st.dirtySince = null; st.api = false; return false; }
  if (head !== st.head) {
    // A mounted client moves the head with bookkeeping that changes no file:
    // only a real change restarts the idle clock or makes the volume dirty.
    const c = await d.changes(id, st.head, head);
    st.head = head;
    if (c.changed + c.deleted > 0 || c.truncated) {
      st.since = now;
      st.dirtySince ??= now;
    }
  }
  if (st.dirtySince === null) return false;
  if (now - st.since < IDLE_MS && now - st.dirtySince < MAX_MS) return false;
  // a commit already names this state (a restore, a commit through the API): it is the version
  if ((await h.snapshots(id)).snapshots.some((s) => s.stamp === head)) {
    st.done = head; st.dirtySince = null; st.api = false;
    return false;
  }
  const kind = st.api ? 'api' : 'sync';
  // what this version changed since the last, as a block commit reports it
  const changes = await d.changes(id, st.done, head);
  // metad's snapshot kind is 'api' for both: kept like a block commit (every
  // one younger than the retention days, the newest N always), never thinned
  // as the retention pass's 'auto' ones are; the name says which it is
  await h.snapshot(id, { name: withChanges(`${kind}-${now}-${randomBytes(4).toString('hex')}`, changes), kind: 'api', at: head });
  st.done = head;
  st.dirtySince = null;
  st.api = false;
  return true;
}

/** Test seam: forget every volume. */
export function __resetCheckpointsForTests(): void { state.clear(); noted.clear(); writeWindow.clear(); }

