// Drive to shared: moves a block volume in drive mode (sync_mode 'drive',
// fs_type 'block') onto a shared volume (fs_type 'sharedfs'), in place: the
// same row, id, name, size and mount paths, so a caller of /v1/volumes or a
// mount spec naming the volume sees no change but the type. Admin-driven
// (api/admin.ts /vol/drive-to-shared), one volume at a time or in batches;
// every step is idempotent and a rerun resumes. docs/internal/drive-to-shared.md
// has the design and the runbook.
//
// One volume, forward (convertDrive):
//
//   1. copy   the drive's head into the shared namespace of the same id
//             (metad names a volume by volumes.id), while every sandbox keeps
//             writing to the drive. The tree comes from the head commit's
//             file index (the gateway's listing of index.bin); file bytes
//             come from driveContent, the one seam for content (see there).
//             A pass is a reconcile of the two listings, so it is resumable
//             and idempotent: what already matches is skipped.
//   2. catch  passes again from each newer head, forcing the paths the
//             drive's commit diff names, until a pass is small.
//   3. fence  the running sandboxes' drive mounts are detached
//             (volume.unmount with its final commit). A busy mount (a process
//             with a file or cwd on it) refuses: the volume stays block, the
//             mounts that did come off are put back, and the volume converts
//             on a later run, when its sandbox has stopped (its mount parked).
//   4. final  the last pass, from the head after the final commits.
//   5. flip   one transaction: the head is still the one copied, the move
//             still holds the volume's move lease, the shared copy is still
//             what the final pass left, and nothing holds a device, so
//             fs_type turns 'sharedfs'; parked and held
//             rows become node shares (their next boot mounts the shared
//             volume); each detached sandbox gets a shared attachment at the
//             same path (volume.share.attach).
//
// The writers' pause is step 3 to the attach's answer. Between the guest's
// unmount and the shared mount the path is the root disk's own directory: a
// write there would succeed and then be hidden by the shared mount. So before
// any detach the directory under each mount is sealed (immutable, through the
// guest exec, as the guest agent seals a share's mount point): in the pause a
// create there fails (EPERM) instead of vanishing. A mount whose directory
// cannot be sealed (no chattr in the image, exec refused) is not switched
// live: the volume waits for that sandbox to stop.
//
// Rollback (rollbackDrive): the reverse flip. Shared attachments are
// detached, the changes made on the shared side since the flip are written
// back to the block volume (files newer than the block head, files and
// folders added or removed), fs_type turns 'block' again and the detached
// sandboxes get their block mount back at the head. The block history is
// never touched: head_commit_id keeps naming the drive's last commit through
// the whole shared life and its commits stay retained, readable and
// restorable (vol/sharedfsHistory.ts, one timeline with the shared commits);
// the block sweep stops billing the volume (it bills fs_type 'block' only)
// while the shared meter starts (it meters fs_type 'sharedfs').

import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { volLimits } from '../config';
import { sandboxes, volumeMounts, volumes } from '../db/schema';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { wakeHost } from '../commandWake';
import { waitForCommand } from '../api/_helpers';
import { execInvm } from '../invmAgent';
import { commitById, VolConflict, type CommitRecord, type VolumeRecord } from './commits';
import { factsSql } from './convertSyncMode';
import { diffCommits, mutateFiles, readFile, statFile, writeFile } from './files';
import { GatewayError } from './gateway';
import { hostVolV } from './fastack';
import { assertMountedImagesCurrent, mountedImages, prepareMountSet, volMountPayload, type MountRow } from './mounts';
import { newMountId } from './paths';
import { volumeFormat, type Author } from './service';
import { admitSharedfsWriter, fleetMovesAgents, GUEST_SHARE_CAP, GUEST_UPGRADE_CAP, hostSharedfsV, SHAREDFS_V_MOVES_AGENT, sharedfsAttachPayload, sharedfsServed, SHAREDFS_SHARE_COLUMNS, SHARE_ATTACH_OP, SHARE_DETACH_OP } from './sharedfs';
import { sfsFiles, sharedfsFilesConfigured, type SfsEntry } from './sharedfsFiles';
import { sfsChanges } from './sharedfsHistory';
import { gatewayVolumeSide, type VolEntry, type VolumeSide } from './source/volumeSide';

const AUTHOR: Author = { kind: 'system', id: 'drive-to-shared' };
const GIB = 1024 ** 3;
/** The most entries one drive may hold; prod's largest is ~150k. */
const MAX_ENTRIES = 1_000_000;
/** Catch-up passes before the fence; a write-heavy drive is fenced after the last one anyway. */
const MAX_PASSES = 4;
/** A pass that copied at most this many files is small enough to fence after. */
const SMALL_PASS = 200;
/** How long the fence waits for each detach (its final commit) and each attach. */
const COMMAND_WAIT_MS = 120_000;
/** How long the final commits may take to land on the head after the detaches. */
const SETTLE_WAIT_MS = 60_000;

// ── the tree ───────────────────────────────────────────────────────────────

/** One file, folder or link, relative path (no leading '/'), mtime in unix ms. */
export type TreeEntry = { path: string; type: string; size: number; mtime: number; mode?: number; target?: string };

export type TreePlan = {
  /** Paths to remove from the target (top-most only: a folder takes what is under it). */
  removes: string[];
  /** Folders to make, parents first. */
  dirs: TreeEntry[];
  files: TreeEntry[];
  links: TreeEntry[];
  /** Folders whose mode or mtime to set, deepest first (after their children are written). */
  dirAttrs: TreeEntry[];
  /** Entries a shared volume cannot hold: devices, fifos, sockets, reserved names. */
  skipped: TreeEntry[];
};

const COPIED = new Set(['file', 'dir', 'symlink']);
/** Names the shared volume's file API reserves (its trash and in-flight writes). */
const RESERVED = ['.sfs-trash-', '.pt-put-'];
const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const depth = (p: string) => p.split('/').length;
const perm = (m: number | undefined) => (m === undefined ? undefined : m & 0o7777);
const ms = (t: number) => Math.floor(Number(t));

/** What can be copied: a file, folder or link with a usable name (ext4's lost+found is the file system's own). */
function copyable(e: TreeEntry): boolean {
  if (!COPIED.has(e.type)) return false;
  if (e.path === 'lost+found') return false;
  return !e.path.split('/').some((n) => RESERVED.some((r) => n.startsWith(r)));
}

/**
 * What to do to `dst` so it holds `src`: a pure function of the two
 * listings. A file differs when its type, size, mtime (ms) or permission bits
 * do, or when its path is in `force` (a commit diff named it: same size and
 * mtime, other bytes). A folder that gains or loses a child has its mtime set
 * again after.
 */
export function planTree(src: TreeEntry[], dst: TreeEntry[], force: ReadonlySet<string> = new Set()): TreePlan {
  const plan: TreePlan = { removes: [], dirs: [], files: [], links: [], dirAttrs: [], skipped: [] };
  const want = new Map<string, TreeEntry>();
  for (const e of src) {
    if (!e.path) continue;
    if (copyable(e)) want.set(e.path, e);
    else if (e.path !== 'lost+found') plan.skipped.push(e);
  }
  // What the target has that no copy names (its lost+found, a fifo) is left alone.
  const have = new Map(dst.filter((e) => e.path && copyable(e)).map((e) => [e.path, e] as const));
  const touched = new Set<string>();
  const removed = new Set<string>();
  for (const [p, d] of [...have].sort(([a], [b]) => a.localeCompare(b))) {
    const s = want.get(p);
    if (s && s.type === d.type) continue;
    if ([...removed].some((r) => p.startsWith(r + '/'))) continue;
    plan.removes.push(p);
    removed.add(p);
    touched.add(parentOf(p));
  }
  const gone = (p: string) => removed.has(p) || [...removed].some((r) => p.startsWith(r + '/'));
  for (const [p, s] of want) {
    const d = gone(p) ? undefined : have.get(p);
    if (s.type === 'dir') {
      if (!d) { plan.dirs.push(s); touched.add(parentOf(p)); }
      if (!d || perm(s.mode) !== undefined && perm(s.mode) !== perm(d.mode) || ms(s.mtime) !== ms(d.mtime)) touched.add(p);
      continue;
    }
    const differs = !d || force.has(p) || (s.type === 'symlink'
      ? s.target !== d.target
      : Number(s.size) !== Number(d.size) || ms(s.mtime) !== ms(d.mtime) || (perm(s.mode) !== undefined && perm(s.mode) !== perm(d.mode)));
    if (!differs) continue;
    (s.type === 'symlink' ? plan.links : plan.files).push(s);
    if (!d) touched.add(parentOf(p));
  }
  plan.removes.sort();
  plan.dirs.sort((a, b) => depth(a.path) - depth(b.path) || a.path.localeCompare(b.path));
  plan.dirAttrs = [...touched].map((p) => want.get(p)).filter((e): e is TreeEntry => !!e && e.type === 'dir')
    .sort((a, b) => depth(b.path) - depth(a.path) || a.path.localeCompare(b.path));
  return plan;
}

const fromVol = (e: VolEntry): TreeEntry => ({ path: e.path, type: e.type, size: Number(e.size), mtime: Number(e.mtime), mode: e.mode, target: e.target });
const fromSfs = (e: SfsEntry): TreeEntry => ({
  path: e.path.replace(/^\/+/, ''), type: e.type, size: Number(e.size), mtime: Number(e.mtime), mode: Number(e.mode),
  ...(e.symlink_target ? { target: e.symlink_target } : {}),
});

async function sharedTree(volumeId: string): Promise<TreeEntry[]> {
  const r = await sfsFiles.list(volumeId, { path: '/', recursive: true, max: MAX_ENTRIES });
  return r.entries.map(fromSfs);
}

/** Root entries per listing page of emptySharedCopy (the file API's default page; a list that is not recursive ignores max). */
let EMPTY_PAGE = 1000;
/** Tests only: a small page, so a test passes a page boundary with a handful of entries. */
export function __setEmptyPageForTests(n: number): void { EMPTY_PAGE = n; }

/** Every root entry of a volume's shared namespace, page by page (each page of the state the first one read). */
async function rootEntries(volumeId: string): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  let at: string | undefined;
  for (;;) {
    const page = await retrying(() => sfsFiles.list(volumeId, { path: '/', limit: EMPTY_PAGE, cursor, at }));
    at ??= page.stamp ?? undefined;
    out.push(...page.entries.map((e) => e.path));
    if (!page.next_cursor || out.length >= MAX_ENTRIES) return out;
    cursor = page.next_cursor;
  }
}

/** What emptySharedCopy did: root entries removed, removes that failed, root entries left after it (null: the last listing failed). */
export type EmptyResult = { removed: number; failed: number; remaining: number | null; error?: string };

/**
 * Remove what a stopped move copied into a volume's shared namespace: every
 * entry of its root (all pages of the listing), with what it holds. A remove
 * that fails does not stop the others; a last listing counts what is left.
 * The namespace stays, empty: a drop would refuse the volume's id for good
 * (hosts/sharedfs/internal/metad/drop.go step 1), and a later move of the
 * volume copies into it again. Only a move that holds the volume's move lease
 * calls it (convertDrive leave); `lost` is that lease's record, checked
 * before each remove and each attempt of it, and `signal` aborts the removes
 * in flight once the loss is recorded: from then on no entry is removed.
 * Throws only when the first listing fails.
 */
export async function emptySharedCopy(volumeId: string, lost: () => string | null = () => null, signal?: AbortSignal): Promise<EmptyResult> {
  const paths = await rootEntries(volumeId);
  const out: EmptyResult = { removed: 0, failed: 0, remaining: null };
  const stopped = (why: string) => { out.error ??= `stopped: this run no longer holds the move lease (${why})`; };
  await pool(paths, 4, async (p) => {
    try {
      await retrying(() => sfsFiles.remove(volumeId, p, true, { signal }), () => { const why = lost(); if (why) throw new LeaseLostError(why); });
      out.removed++;
    } catch (e: any) {
      // A remove that failed once the loss was recorded (aborted in flight
      // or not) ends in retrying's check: stopped, not failed. Whether metad
      // applied it is not known; the last listing counts what is left.
      if (e instanceof LeaseLostError) { stopped(e.why); return; }
      if (notFound(e)) { out.removed++; return; }
      out.failed++;
      out.error ??= `${p}: ${e?.message ?? e}`;
    }
  });
  out.remaining = await rootEntries(volumeId).then((xs) => xs.length, (e: any) => { out.error ??= `last listing: ${e?.message ?? e}`; return null; });
  return out;
}

const rootCount = (n: number) => `${n} root entr${n === 1 ? 'y' : 'ies'}`;
/** The outcome's words for an emptySharedCopy. */
export function emptyDetail(r: EmptyResult): string {
  if (r.failed === 0 && r.remaining === 0) return `own_retention: the shared copy is removed (${rootCount(r.removed)})`;
  return `own_retention: the shared copy is NOT fully removed: ${rootCount(r.removed)} removed, ${r.failed} failed, `
    + `${r.remaining === null ? 'an unknown number' : r.remaining} remain${r.error ? ` (${r.error})` : ''}`;
}

// ── the move lease ─────────────────────────────────────────────────────────

/**
 * One move of a volume at a time, across every control plane: a lease row in
 * leader_lease (scope drive-to-shared:<volume id>), the shape leader.ts and
 * the block sweep use, which a transaction pooler cannot break as it breaks
 * a session advisory lock. A move claims it before its first step and holds
 * it to its outcome; a second move of the volume meanwhile stops at the check
 * (busy). Renewed on a timer, so a control plane that dies mid-move frees the
 * volume one TTL later.
 *
 * A lost lease stays lost. A renew updates only this run's own row while it
 * is still live (holder and expires_at > now()); it never inserts one, so a
 * run whose row lapsed, was taken by another move or was released never
 * holds the volume again. The run records the loss (a renew that found no
 * live row, or no successful renew for a whole TTL by the run's own clock,
 * which ends no later than the row's expires_at) and checks that record
 * before each step that writes: each copy pass and each file of it, the
 * seal, each detach, the final pass, the flip, and the emptying of a stopped
 * move's copy. The flip also checks the row in the database (FOR UPDATE, in
 * the flip's transaction): a row this run still holds there was held without
 * a break since the claim, so no other move ran meanwhile.
 */
const MOVE_LEASE_S = 600;
const MOVE_LEASE_RENEW_MS = 60_000;
/**
 * The run counts its lease lost this long before the row can lapse. Renews
 * run every 60 s, so one missed renew stays harmless (no loss before 480 s
 * without one), and the margin covers a write that was checked just before
 * the limit and is still on its way to metad when the row lapses.
 */
const MOVE_LEASE_MARGIN_S = 120;
const moveScope = (volumeId: string) => `drive-to-shared:${volumeId}`;

export type MoveLease = {
  holder: string;
  /** Extend this run's live row; false (and the loss recorded) when there is none. Throws when the database does not answer. */
  renew(): Promise<boolean>;
  /** Why this run no longer holds the lease, from what it recorded (no database read), or null while it does. */
  lost(): string | null;
  /** Aborted when the loss is recorded: a guarded call in flight stops then. */
  signal: AbortSignal;
  release(): Promise<void>;
};

/** Extend `holder`'s live lease on the volume. Never creates one: true iff the row was this holder's and not expired. */
async function moveLeaseRenew(volumeId: string, holder: string): Promise<boolean> {
  const rows = await db.execute(sql`
    UPDATE leader_lease SET renewed_at = now(), expires_at = now() + ${`${MOVE_LEASE_S} seconds`}::interval
     WHERE scope = ${moveScope(volumeId)} AND holder = ${holder} AND expires_at > now()
    RETURNING holder`) as Array<{ holder: string }>;
  return rows.length > 0;
}

/** Claim the volume for `holder` (free, or expired); true iff it holds it afterwards. */
async function moveLeaseRequest(volumeId: string, holder: string): Promise<boolean> {
  const ttl = `${MOVE_LEASE_S} seconds`;
  const rows = await db.execute(sql`
    INSERT INTO leader_lease (scope, holder, acquired_at, renewed_at, expires_at)
    VALUES (${moveScope(volumeId)}, ${holder}, now(), now(), now() + ${ttl}::interval)
    ON CONFLICT (scope) DO UPDATE
      SET holder = ${holder},
          acquired_at = CASE WHEN leader_lease.holder = ${holder} THEN leader_lease.acquired_at ELSE now() END,
          renewed_at = now(), expires_at = now() + ${ttl}::interval
      WHERE leader_lease.holder = ${holder} OR leader_lease.expires_at < now()
    RETURNING holder`) as Array<{ holder: string }>;
  return rows.length > 0 && rows[0]!.holder === holder;
}

/**
 * The volume's move lease, or null when another move holds it. Throws when
 * the database does not answer. `clock` (ms, monotonic; a test seam) times
 * the lease's validity: a request sent at t gives a row that lives at least
 * until t + TTL. The run counts it lost MOVE_LEASE_MARGIN_S before that.
 *
 * The limit that remains: a guarded call is checked before each attempt and
 * aborted in flight when the loss is recorded, but metad can still apply a
 * request it received in full after another run claimed the volume. An
 * aborted streaming put publishes nothing here: the copy pass declares every
 * file's size, and metad refuses a body that falls short. (A put without a
 * declared size is published with the bytes metad received, possibly none:
 * an empty or truncated file.) The next holder's first pass is a full
 * compare and rewrites what differs. Only a fencing token that metad checks
 * on each write would close this; the file API has none.
 */
export async function claimMoveLease(volumeId: string, opts: { clock?: () => number } = {}): Promise<MoveLease | null> {
  const clock = opts.clock ?? (() => performance.now());
  const holder = `d2s-${hostname()}-${process.pid}-${randomBytes(4).toString('hex')}`;
  const sent = clock();
  if (!(await moveLeaseRequest(volumeId, holder))) return null;
  let validUntil = sent + MOVE_LEASE_S * 1000;
  let why: string | null = null;
  let lastError = '';
  const stop = new AbortController();
  const record = (w: string) => { why ??= w; stop.abort(); };
  const lost = () => {
    if (!why && clock() >= validUntil - MOVE_LEASE_MARGIN_S * 1000) {
      record(`not renewed for ${MOVE_LEASE_S - MOVE_LEASE_MARGIN_S} s, ${MOVE_LEASE_MARGIN_S} s before the row lapses${lastError ? ` (${lastError})` : ''}`);
    }
    return why;
  };
  const renew = async () => {
    if (lost()) return false;
    const at = clock();
    let ok: boolean;
    try {
      ok = await moveLeaseRenew(volumeId, holder);
    } catch (e: any) {
      // A database error is a loss only once it outlasts the TTL (lost()).
      lastError = e?.message ?? String(e);
      throw e;
    }
    if (ok) validUntil = Math.max(validUntil, at + MOVE_LEASE_S * 1000);
    else record('a renew found it expired, released or held by another run');
    return ok;
  };
  const timer = setInterval(() => { void renew().catch(() => false); }, MOVE_LEASE_RENEW_MS);
  timer.unref?.();
  return {
    holder,
    renew,
    lost,
    signal: stop.signal,
    async release() {
      clearInterval(timer);
      // Scoped to holder: a run that lost its lease never deletes its
      // successor's. A renew still in flight lands after this DELETE and
      // updates nothing: a renew never re-creates the row.
      await db.execute(sql`DELETE FROM leader_lease WHERE scope = ${moveScope(volumeId)} AND holder = ${holder}`)
        .catch((e: any) => console.warn(`[drive-to-shared] ${volumeId}: move lease release failed (it expires in ${MOVE_LEASE_S} s): ${e?.message ?? e}`));
    },
  };
}

/**
 * The content of one drive file for the shared volume: the one seam between
 * the tree (planTree, metadata only) and the data.
 *
 * Primary path, once shared volumes are on format 2 (#3685): metadata only.
 * A format 2 drive's file is already pieces in the org store; this returns
 * the file's {size, refs, spans} and the sink calls the file API's adopt
 * instead of a PUT, so no byte is read or written. It waits on a gateway
 * read that maps a file at a commit to its pieces (index extents, image
 * blocks, recipes): neither main nor #3685 has one yet.
 *
 * Fallback, and the only path until then: today a shared volume stores its
 * own 1 MiB chunks (hosts/sharedfs/internal/wire/wire.go ChunkSize), so the
 * content is the file's bytes, read from the drive's commit through its
 * gateway (index extents to blocks) and written by the file API, which
 * chunks them. Only this function and the one put in copyPass change when the
 * ref path lands; the plan, the fence, the flip and the rollback do not.
 */
function driveContent(vol: VolumeRecord, at: CommitRecord, e: TreeEntry): ReadableStream<Uint8Array> {
  // Range by range: one gateway read is bounded in time (files.ts readFile),
  // so a big file streamed in one read would be cut off part way.
  let off = 0;
  let cur: ReadableStreamDefaultReader<any> | null = null;
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      for (;;) {
        if (!cur) {
          if (off >= e.size) { ctl.close(); return; }
          const end = Math.min(e.size, off + READ_RANGE) - 1;
          const res = await readFile(vol, at, e.path, `bytes=${off}-${end}`);
          if (!res.body) throw new Error(`no body for ${e.path}`);
          cur = res.body.getReader() as ReadableStreamDefaultReader<any>;
          off = end + 1;
        }
        const { done, value } = await cur!.read();
        if (done) { cur = null; continue; }
        ctl.enqueue(value);
        return;
      }
    },
    cancel() { void cur?.cancel(); },
  });
}

/** Bytes per gateway read of a file's content. */
const READ_RANGE = 32 * 1024 * 1024;

/** A failure worth another try: the service or the gateway was unreachable or busy. */
const transient = (e: unknown) => (e instanceof VolConflict && (e.status === 503 || e.code === 'unavailable'))
  || (e instanceof GatewayError && e.status >= 500) || (e instanceof TypeError);

/**
 * fn, again after 1, 2 and 4 s when it fails for a transient reason (each try
 * starts over: a file is read again). `check` runs before every attempt, the
 * first and each retry, and once more right after each failure, before the
 * failure is thrown or waited out: a check that throws (a move that lost its
 * lease) ends the call with its own reason, and nothing is sent again.
 */
async function retrying<T>(fn: () => Promise<T>, check: () => void = () => {}): Promise<T> {
  for (let i = 0; ; i++) {
    check();
    try {
      return await fn();
    } catch (e) {
      check();
      if (i >= 3 || !transient(e)) throw e;
      await Bun.sleep(1000 * 2 ** i);
    }
  }
}

/** A guarded write's checks: `check` throws once the run's move lease is lost; `signal` aborts the calls in flight then. */
export type Guard = { check(): void; signal?: AbortSignal };
const NO_GUARD: Guard = { check() {} };

/** One pass: what it wrote, and where its time went (the two listings; the file copies). */
export type PassStats = { files: number; bytes: number; links: number; dirs: number; removed: number; skipped: number; ms: number; listMs: number; filesMs: number };

const notFound = (e: unknown) => e instanceof VolConflict && e.code === 'path_not_found';

export async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  const q = [...items];
  let failed = false;
  // The first failure stops every worker taking another item, and pool
  // returns only once each has finished the one it holds: a failed copy must
  // not keep writing behind its caller (it filled the store's disk).
  const runs = await Promise.allSettled(Array.from({ length: Math.min(n, q.length) }, async () => {
    for (let x = q.shift(); x !== undefined && !failed; x = failed ? undefined : q.shift()) {
      try {
        await fn(x);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  }));
  const bad = runs.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (bad) throw bad.reason;
}

/** Folders of one depth together, shallow first (or deepest first). */
async function byDepth(es: TreeEntry[], n: number, deepFirst: boolean, fn: (e: TreeEntry) => Promise<void>): Promise<void> {
  const levels = new Map<number, TreeEntry[]>();
  for (const e of es) levels.set(depth(e.path), [...(levels.get(depth(e.path)) ?? []), e]);
  const order = [...levels.keys()].sort((a, b) => (deepFirst ? b - a : a - b));
  for (const d of order) await pool(levels.get(d)!, n, fn);
}

/** The most changes a delta pass takes; past it the pass lists both trees instead. */
const MAX_DELTA = 50_000;

/**
 * The plan from the drive's commit diff alone: what changed between `from`
 * (which the shared side already holds: the previous pass copied it and
 * nothing else writes there before the flip) and `at`. A pause costs what
 * changed, not the size of the drive. null when the diff is too big or
 * `from` is gone: the caller lists both trees instead.
 */
async function deltaPlan(vol: VolumeRecord, from: CommitRecord, at: CommitRecord): Promise<TreePlan | null> {
  const src: TreeEntry[] = [];
  const dst: TreeEntry[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await retrying(() => diffCommits(vol, from, at, { path: '', limit: 10_000, cursor }));
    for (const c of page.changes) {
      const rel = (p: string) => p.replace(/^\/+/, '');
      if (c.after) src.push({ path: rel(c.path), type: c.after.type, size: c.after.size, mtime: c.after.mtime, mode: c.after.mode });
      if (c.before) dst.push({ path: rel(c.old_path ?? c.path), type: c.before.type, size: c.before.size, mtime: c.before.mtime, mode: c.before.mode });
    }
    if (src.length + dst.length > MAX_DELTA) return null;
    if (!page.next_cursor) break;
    cursor = page.next_cursor;
  }
  // A diff row carries no link target.
  await pool(src.filter((e) => e.type === 'symlink'), 8, async (e) => { e.target = (await retrying(() => statFile(vol, at, `/${e.path}`))).symlink_target ?? ''; });
  return planTree(src, dst, new Set(src.map((e) => e.path)));
}

/**
 * One pass: make the shared namespace hold the drive's commit `at`. With
 * `from` (the commit the previous pass copied), from the commit diff;
 * without, by listing both trees (a run's first pass, so a rerun resumes
 * whatever an earlier run left). `guard.check` runs before each write and
 * each attempt of it, and throws to stop the pass (a move that lost its
 * lease); `guard.signal` aborts the writes in flight.
 */
export async function copyPass(volumeId: string, drive: VolumeSide, at: string, from: string | null, parallel: number, guard: Guard = NO_GUARD): Promise<PassStats> {
  const { check, signal } = guard;
  const t0 = Date.now();
  const vol = (await loadVol(volumeId))!;
  const commit = await commitById(at);
  if (!commit) throw new Error(`commit ${at} is gone`);
  const prev = from ? await commitById(from) : null;
  const empty: TreePlan = { removes: [], dirs: [], files: [], links: [], dirAttrs: [], skipped: [] };
  // the head did not move since the last pass: nothing to do
  let plan = from === at ? empty : prev ? await deltaPlan(vol, prev, commit) : null;
  if (!plan) {
    const [src, dst] = await Promise.all([retrying(() => drive.list(at, MAX_ENTRIES)), retrying(() => sharedTree(volumeId))]);
    plan = planTree(src.map(fromVol), dst);
  }
  const p = plan;
  const out: PassStats = { files: p.files.length, bytes: 0, links: p.links.length, dirs: p.dirs.length, removed: p.removes.length, skipped: p.skipped.length, ms: 0, listMs: Date.now() - t0, filesMs: 0 };
  await pool(p.removes, parallel, async (x) => { await retrying(() => sfsFiles.remove(volumeId, `/${x}`, true, { signal }), check).catch((e) => { if (!notFound(e)) throw e; }); });
  await byDepth(p.dirs, parallel, false, async (e) => { await retrying(() => sfsFiles.mkdir(volumeId, `/${e.path}`, {}, { signal }), check); });
  const tf = Date.now();
  await pool(p.files, parallel, async (e) => {
    await retrying(() => sfsFiles.put(volumeId, `/${e.path}`, driveContent(vol, commit, e), { mtimeMs: e.mtime, mode: perm(e.mode) || undefined, mkdirs: true, size: e.size, signal }), check);
    out.bytes += e.size;
  });
  out.filesMs = Date.now() - tf;
  await pool(p.links, parallel, async (e) => { await retrying(() => sfsFiles.symlink(volumeId, `/${e.path}`, e.target ?? '', e.mtime, { signal }), check); });
  await byDepth(p.dirAttrs, parallel, true, async (e) => { await retrying(() => sfsFiles.mkdir(volumeId, `/${e.path}`, { mode: perm(e.mode), mtimeMs: e.mtime }, { signal }), check); });
  out.ms = Date.now() - t0;
  return out;
}

// ── the mounts ─────────────────────────────────────────────────────────────

type LiveRow = { id: string; sandbox_id: string; host_id: string | null; mount_path: string; sub_path: string; read_only: boolean; required: boolean | null; state: string; exclusive: boolean; retry_at: Date | null; share_effective: string | null; sandbox_state: string | null; sandbox_host: string | null };

async function liveRows(volumeId: string, ex: any = db): Promise<LiveRow[]> {
  return await ex.execute(sql`
    SELECT m.id, m.sandbox_id, m.host_id, m.mount_path, m.sub_path, m.read_only, m.required, m.state, m.exclusive, m.retry_at, m.share_effective,
           s.state AS sandbox_state, s.host_id AS sandbox_host
      FROM volume_mounts m LEFT JOIN sandboxes s ON s.id = m.sandbox_id
     WHERE m.volume_id = ${volumeId} AND m.unmounted_at IS NULL
     ORDER BY m.id`) as LiveRow[];
}

/** Sandbox states in which a lost mount may still be revived to mounted (a host that stopped answering came back still serving the VM, hostApi.ts hostVolSave). */
const REVIVABLE_SANDBOX_STATES = new Set(['running', 'starting', 'resuming', 'stopping']);
/**
 * A row with no device anywhere: a stopped sandbox's (parked), a held optional
 * one, or one lost under a sandbox that no longer runs (as convert.ts's writer
 * rule: such a row has no writer and is never revived).
 */
export const deviceless = (r: Pick<LiveRow, 'state' | 'retry_at' | 'sandbox_state'>) =>
  r.state === 'parked' || r.state === 'failed' || (r.state === 'pending' && r.retry_at != null)
  || (r.state === 'lost' && !REVIVABLE_SANDBOX_STATES.has(r.sandbox_state ?? ''));
/** A row the fence can take off a running guest. */
const switchable = (r: LiveRow) => r.state === 'mounted' && r.sandbox_state === 'running' && !!r.host_id && r.host_id === r.sandbox_host;

/** Where a detached mount goes back to (the same sandbox, path, sub path and flags). */
type Slot = { sandboxId: string; hostId: string; mountPath: string; subPath: string; readOnly: boolean; required: boolean | null };
const slotOf = (r: LiveRow): Slot => ({ sandboxId: r.sandbox_id, hostId: r.host_id!, mountPath: r.mount_path, subPath: r.sub_path ?? '', readOnly: r.read_only, required: r.required });

async function enqueue(hostId: string, sandboxId: string, op: string, payload: unknown, tx: any): Promise<string> {
  return enqueueHostCommand({ hostId, sandboxId, op, payload } as any, tx);
}

/**
 * Make the directory under a live mount immutable, in the guest: a bind of the
 * parent's file system (no submounts) shows it, and chattr +i seals it. Under
 * the mount nothing sees it; once the mount comes off, creates there fail.
 * The guest agent unseals a share's mount point when the share comes off.
 */
// FS_IOC_GETFLAGS / FS_IOC_SETFLAGS and FS_IMMUTABLE_FL, as the guest agent
// seals a share's mount point; chattr, else python3, else perl (images differ).
const SEAL_PY = 'import fcntl,os,struct,sys\nfd=os.open(sys.argv[1],os.O_RDONLY)\nb=bytearray(8)\nfcntl.ioctl(fd,0x80086601,b)\n'
  + 'v=struct.unpack("<q",b)[0]|0x10\nfcntl.ioctl(fd,0x40086602,struct.pack("<q",v))\nb=bytearray(8)\nfcntl.ioctl(fd,0x80086601,b)\nassert struct.unpack("<q",b)[0]&0x10';
const SEAL_PL = 'use Fcntl; sysopen(my $f,$ARGV[0],O_RDONLY) or die; my $b=pack("q",0); ioctl($f,0x80086601,$b) or die; '
  + 'ioctl($f,0x40086602,pack("q",unpack("q",$b)|0x10)) or die; $b=pack("q",0); ioctl($f,0x80086601,$b) or die; die unless unpack("q",$b)&0x10';
const SEAL_SH = 'set -e; MP="$1"; T=/run/pt-d2s-seal-$$; mkdir -p "$T"; mount --bind "$(dirname "$MP")" "$T"; '
  + 'trap \'umount "$T"; rmdir "$T"\' EXIT; D="$T/$(basename "$MP")"; test -d "$D"; '
  + 'if command -v chattr >/dev/null; then chattr +i "$D"; elif command -v python3 >/dev/null; then python3 -c "$2" "$D"; '
  + 'elif command -v perl >/dev/null; then perl -e "$3" "$D"; else echo "no chattr, python3 or perl" >&2; exit 127; fi';

async function seal(sandboxId: string, mountPath: string): Promise<string | null> {
  try {
    const r = await execInvm(sandboxId, ['sh', '-c', SEAL_SH, 'sh', mountPath, SEAL_PY, SEAL_PL], 15_000);
    return r.ok && Number(r.exit_code ?? 0) === 0 ? null : `seal failed: exit ${r.exit_code ?? '?'} ${(r.stderr ?? r.error ?? '').trim().slice(0, 200)}`;
  } catch (e: any) {
    return `seal failed: ${e?.message ?? e}`;
  }
}

/** Detach one mount from its running guest, with a final commit (or a share, with none). */
async function detach(r: LiveRow): Promise<{ ok: true } | { ok: false; code: string; detail: string }> {
  const share = r.share_effective === 'node';
  const id = await db.transaction(async (tx: any) => {
    const cmd = share
      ? await enqueue(r.host_id!, r.sandbox_id, SHARE_DETACH_OP, { sandboxId: r.sandbox_id, attachmentId: r.id, mountPath: r.mount_path }, tx)
      : await enqueue(r.host_id!, r.sandbox_id, 'volume.unmount', { sandboxId: r.sandbox_id, mountId: r.id, commit: true }, tx);
    const moved = await tx.update(volumeMounts).set({ state: 'unmounting', commandId: cmd, updatedAt: new Date() })
      .where(and(eq(volumeMounts.id, r.id), isNull(volumeMounts.unmountedAt), eq(volumeMounts.state, 'mounted'))).returning({ id: volumeMounts.id });
    if (!moved.length) throw new VolConflict(409, 'mount_state_changed', `mount ${r.id} changed state`);
    return cmd;
  });
  wakeHost(r.host_id!);
  const c = await waitForCommand(id, COMMAND_WAIT_MS);
  if (!c) return { ok: false, code: 'timeout', detail: `detach ${id} still running` };
  if (c.status !== 'done') {
    const holders = (c.result as any)?.holders;
    return { ok: false, code: (c.result as any)?.code ?? 'failed', detail: `${c.errorMessage ?? c.status}${holders ? ` holders=${JSON.stringify(holders).slice(0, 300)}` : ''}` };
  }
  return { ok: true };
}

/** Insert a mount row for `s` and send its attach, in `tx`. Shared: a node share; block: the device at the head. */
async function attachTx(tx: any, vol: VolumeRecord, s: Slot, kind: 'sharedfs' | 'block', prepared?: any): Promise<string | null> {
  const [sbx] = await tx.select({ state: sandboxes.state, hostId: sandboxes.hostId, deletedAt: sandboxes.deletedAt })
    .from(sandboxes).where(eq(sandboxes.id, s.sandboxId)).limit(1).for('update');
  if (!sbx || sbx.deletedAt || sbx.state !== 'running' || sbx.hostId !== s.hostId) return null; // stopped or moved: its next boot mounts the volume
  const base = {
    id: newMountId(), volumeId: vol.id, orgId: vol.orgId, sandboxId: s.sandboxId, hostId: s.hostId, mountPath: s.mountPath,
    subPath: s.subPath, readOnly: s.readOnly, generation: 1, pinnedCommitId: null, state: 'pending',
    ...(s.required === false ? { required: false } : {}),
  };
  if (kind === 'sharedfs') {
    await admitSharedfsWriter(tx, vol.id, s.readOnly);
    const [row] = await tx.insert(volumeMounts).values({ ...base, baseCommitId: null, mountedCommitId: null, ...SHAREDFS_SHARE_COLUMNS }).returning();
    const cmd = await enqueue(s.hostId, s.sandboxId, SHARE_ATTACH_OP, sharedfsAttachPayload(row), tx);
    await tx.update(volumeMounts).set({ commandId: cmd }).where(eq(volumeMounts.id, row.id));
    return cmd;
  }
  // The image it was prepared with is still its version's: a redaction may
  // have scrubbed the head since (mounts.ts mountedImages). This transaction
  // takes no volume row lock of its own (the row's foreign key takes KEY
  // SHARE), so the version is read first.
  await assertMountedImagesCurrent(tx, mountedImages([prepared]));
  const [row] = await tx.insert(volumeMounts).values({ ...base, baseCommitId: prepared.baseCommitId, mountedCommitId: prepared.commit.commitId }).returning() as MountRow[];
  const cmd = await enqueue(s.hostId, s.sandboxId, 'volume.mount', {
    sandboxId: s.sandboxId,
    mount: volMountPayload(row, prepared.commit, await hostVolV(s.hostId, tx), prepared.vol.syncMode, volumeFormat(prepared.vol), undefined, prepared.vol.forkedFromVolumeId != null),
  }, tx);
  await tx.update(volumeMounts).set({ commandId: cmd }).where(eq(volumeMounts.id, row.id));
  return cmd;
}
/** attachTx, for the redaction race test (api/volumes.redact.int.test.ts). */
export const __attachTxForTests = attachTx;

/** Put block mounts back (a fence that could not finish, or a rollback). Best effort, each on its own. */
async function reattachBlock(volumeId: string, slots: Slot[]): Promise<string[]> {
  const failed: string[] = [];
  for (const s of slots) {
    try {
      const [vol] = await db.select().from(volumes).where(eq(volumes.id, volumeId)).limit(1);
      const set = await prepareMountSet(vol!.orgId, [{ mountPath: s.mountPath, volume: volumeId, readOnly: s.readOnly, subdir: s.subPath, ...(s.required === false ? { required: false } : {}) }],
        { subimageWaitMs: 30_000, mayCreateSubdirs: false });
      const p = set.prepared[0];
      if (!p) throw set.held[0]?.cause ?? new Error('not prepared');
      const cmd = await db.transaction((tx: any) => attachTx(tx, vol!, s, 'block', p));
      if (!cmd) continue;
      wakeHost(s.hostId);
      const c = await waitForCommand(cmd, COMMAND_WAIT_MS);
      if (!c || c.status !== 'done') throw new Error(c?.errorMessage ?? 'mount not answered');
    } catch (e: any) {
      failed.push(`${s.sandboxId}:${s.mountPath}: ${e?.message ?? e}`);
    }
  }
  return failed;
}

/** Wait until nothing can still move the drive's head: no merge to land, no commit in flight. */
async function settle(volumeId: string): Promise<boolean> {
  const until = Date.now() + SETTLE_WAIT_MS;
  for (;;) {
    const [f] = await db.execute(sql`SELECT ${factsSql(sql`${volumeId}`)}`) as any[];
    if (Number(f.unmerged) === 0 && Number(f.intents) === 0 && Number(f.ended_unsaved) === 0) return true;
    if (Date.now() > until) return false;
    await Bun.sleep(250);
  }
}

// ── one volume ─────────────────────────────────────────────────────────────

export type D2sOutcome = {
  volumeId: string; orgId?: string;
  /** converted: shared now. already: was shared. blocked: not a candidate (why in detail). busy: a mount could not be fenced now; retried by a later run. failed: left block (or rolled back). */
  result: 'converted' | 'already' | 'blocked' | 'busy' | 'failed' | 'rolled_back';
  step?: string; detail?: string;
  passes?: PassStats[];
  /** Running sandboxes moved live. */
  liveMounts?: number;
  /** From the first detach sent to the last shared attach answered. */
  pauseMs?: number;
  totalMs?: number;
};

/**
 * failAt: a fault point for the e2e (the copy throws after its first pass;
 * every shared attach reads as failed). The rest are test seams, for what
 * another process does meanwhile: beforeFinal runs after the fence and
 * before the final pass; beforeFlip after the final pass and before the
 * flip's transaction; inFlip inside that transaction, after its lease check;
 * afterLeaveRead in a stop, after it read the volume. onLease hands over the
 * run's move lease (its renew is the timer's); clock times that lease.
 */
type Hooks = {
  parallel?: number; log?: (s: string) => void; failAt?: 'copy' | 'attach';
  beforeFinal?: () => Promise<void>; beforeFlip?: () => Promise<void>; inFlip?: () => Promise<void>; afterLeaveRead?: () => Promise<void>;
  onLease?: (lease: MoveLease) => void; clock?: () => number;
};

/** The error a step throws when its run no longer holds the move lease. */
class LeaseLostError extends Error {
  constructor(readonly why: string) { super(`this run no longer holds the move lease (${why})`); }
}
const leaseLost = (why: string) => new LeaseLostError(why);

async function loadVol(volumeId: string): Promise<VolumeRecord | undefined> {
  const [v] = await db.select().from(volumes).where(eq(volumes.id, volumeId)).limit(1);
  return v && !v.deletedAt ? v : undefined;
}

export { GUEST_SHARE_CAP };

/**
 * The sandboxes holding a mount row of the volume (running, stopped, archived)
 * whose template's guest, as last seen, cannot mount a node share. After the
 * flip their next mount of the volume would be a share. A guest without
 * vol_share_mount is moved onto the host's agent first (host-agent
 * vol_share.go), once every host that serves shared volumes does that
 * (fleetMovesAgents) and if its agent takes the move (GUEST_UPGRADE_CAP);
 * else it would refuse the share ('unknown op') where the drive used to
 * mount. Unknown caps count as unable.
 */
async function oldGuests(volumeId: string): Promise<{ moves: boolean; old: string[] }> {
  const moves = await fleetMovesAgents();
  const rows = await db.execute(sql`
    SELECT DISTINCT m.sandbox_id, s.template_id FROM volume_mounts m
      JOIN sandboxes s ON s.id = m.sandbox_id LEFT JOIN templates t ON t.id = s.template_id
     WHERE m.volume_id = ${volumeId} AND m.unmounted_at IS NULL AND s.deleted_at IS NULL
       AND NOT COALESCE(t.guest_caps ? ${GUEST_SHARE_CAP} OR (${moves}::boolean AND t.guest_caps ? ${GUEST_UPGRADE_CAP}), false)
     ORDER BY m.sandbox_id`) as Array<{ sandbox_id: string; template_id: string | null }>;
  return { moves, old: rows.map((r) => `${r.sandbox_id} (template ${r.template_id ?? 'none'})`) };
}

/**
 * Why a volume cannot be moved, or null. own_retention: the volume has its own
 * history retention (volumes.retention, vol/retention.ts). A shared volume's
 * history is kept on the default policy (vol/sharedfsHistory.ts), so a move
 * would drop the setting while every read still answered it.
 */
export function driveBlocker(v: Pick<VolumeRecord, 'syncMode' | 'mountPath' | 'driver' | 'deletedAt' | 'retention'>): string | null {
  if (v.deletedAt) return 'deleted';
  if (v.driver !== 'vold') return 'not_a_vold_volume';
  if (v.mountPath === '/') return 'root_disk';
  if (v.syncMode !== 'drive') return 'not_drive_mode';
  if (v.retention != null) return 'own_retention';
  return null;
}

/**
 * Move one drive to a shared volume. Idempotent; a rerun resumes at the copy
 * (which skips what matches). One move of a volume at a time, across control
 * planes (the move lease): a second one stops at the check, busy.
 */
export async function convertDrive(volumeId: string, hooks: Hooks = {}): Promise<D2sOutcome> {
  const t0 = Date.now();
  const log = hooks.log ?? ((s: string) => console.log(s));
  const claimed = await claimOrBusy(volumeId, hooks, t0, log, '');
  if ('result' in claimed) return claimed;
  try {
    return await convertLeased(volumeId, hooks, claimed.lease, t0, log);
  } finally {
    await claimed.lease.release();
  }
}

/** The volume's move lease, or the outcome when the run cannot have it (busy: another move or rollback holds it). */
async function claimOrBusy(volumeId: string, hooks: Hooks, t0: number, log: (s: string) => void, what: string): Promise<{ lease: MoveLease } | D2sOutcome> {
  let lease: MoveLease | null;
  try {
    lease = await claimMoveLease(volumeId, { clock: hooks.clock });
  } catch (e: any) {
    log(`[drive-to-shared] ${what}${volumeId}: failed at check: the move lease could not be read: ${e?.message ?? e}`);
    return { volumeId, result: 'failed', step: 'check', detail: `the move lease could not be read: ${e?.message ?? e}`, totalMs: Date.now() - t0 };
  }
  if (!lease) {
    log(`[drive-to-shared] ${what}${volumeId}: busy at check: another run is moving it`);
    return { volumeId, result: 'busy', step: 'check', detail: 'another run is moving it', totalMs: Date.now() - t0 };
  }
  hooks.onLease?.(lease);
  return { lease };
}

async function convertLeased(volumeId: string, hooks: Hooks, lease: MoveLease, t0: number, log: (s: string) => void): Promise<D2sOutcome> {
  const parallel = Math.max(1, Math.min(16, hooks.parallel ?? 8));
  const vol = await loadVol(volumeId);
  const out: D2sOutcome = { volumeId, orgId: vol?.orgId, result: 'converted', passes: [] };
  const stop = (result: D2sOutcome['result'], step: string, detail: string) => {
    Object.assign(out, { result, step, detail, totalMs: Date.now() - t0 });
    log(`[drive-to-shared] ${volumeId}: ${result} at ${step}: ${detail}`);
    return out;
  };
  if (!vol) return stop('blocked', 'check', 'no such volume');
  if (vol.fsType === 'sharedfs') return { ...out, result: 'already', totalMs: Date.now() - t0 };
  const why = driveBlocker(vol);
  if (why) return stop('blocked', 'check', why);
  if (!sharedfsFilesConfigured()) return stop('blocked', 'check', 'this control plane has no shared volume file API (PT_SHAREDFS_FILES_URL)');
  if (!(await sharedfsServed(db))) return stop('blocked', 'check', 'no live host serves shared volumes');
  const rows0 = await liveRows(volumeId);
  if (rows0.some((r) => r.exclusive)) return stop('blocked', 'check', 'an exclusive mount holds it');
  const { moves, old } = await oldGuests(volumeId);
  const why0 = moves ? `no ${GUEST_SHARE_CAP} or ${GUEST_UPGRADE_CAP}` : `no ${GUEST_SHARE_CAP}, and a host serving shared volumes is below sharedfsV ${SHAREDFS_V_MOVES_AGENT}`;
  if (old.length) return stop('blocked', 'check', `a sandbox's guest cannot mount a shared volume (${why0}): ${old.slice(0, 5).join(', ')}${old.length > 5 ? ` and ${old.length - 5} more` : ''}`);
  for (const r of rows0.filter(switchable)) {
    const [h] = await db.execute(sql`SELECT metadata FROM hosts WHERE id = ${r.host_id}`) as any[];
    if (hostSharedfsV(h) < 1) return stop('blocked', 'check', `host ${r.host_id} (sandbox ${r.sandbox_id}) does not serve shared volumes`);
  }

  // The volume's org before the first byte, so the copy's chunks land in the
  // org's store (metad orgstore.go), as a new shared volume's do
  // (service.ts createSharedfsVolume); else they go to the base store until
  // the meter names the org after the flip. Never undone: the metadata
  // service writes a volume's org once and keeps it (metad volorg.go), and
  // this is the volume's own org, which a later move names again.
  await (await import('./sharedfsMeter')).registerSharedfsOrg(volumeId, vol.orgId);

  // A stop from here on leaves the volume block and what was copied in its
  // shared namespace, for the next run that moves it: a copy skips what
  // matches. No run moves a volume that has its own retention (driveBlocker
  // own_retention; a PATCH can set one at any moment of the move), so for
  // that volume the copy is removed before the stop, all of it, and only
  // while this run still holds the move lease: no other move of the volume
  // is then past its check, so none can flip onto the emptied namespace.
  // The lease is renewed first and the volume read after it, so the read
  // sees what any move before the renew did (a move that flipped it: not
  // block, nothing removed); each remove checks the lease's record again. A
  // setting given after the stop leaves the copy in place. leave never
  // throws: the outcome (and a "NOT put back" list) is what the run reports.
  const leave = async (result: D2sOutcome['result'], step: string, detail: string) => {
    const held = await lease.renew().catch(() => false);
    let row: any;
    try {
      [row] = await db.execute(sql`SELECT fs_type, retention FROM volumes WHERE id = ${volumeId}`) as any[];
    } catch (e: any) {
      return stop(result, step, `${detail}; retention not checked (${e?.message ?? e})`);
    }
    if (hooks.afterLeaveRead) await hooks.afterLeaveRead();
    if (row?.fs_type !== 'block' || row.retention == null) return stop(result, step, detail);
    const gone = held ? lease.lost() : lease.lost() ?? 'the renew failed';
    if (gone) return stop(result, step, `${detail}; own_retention: the shared copy is NOT removed (this run no longer holds the move lease: ${gone})`);
    const copy = await emptySharedCopy(volumeId, lease.lost, lease.signal).then(emptyDetail, (e: any) => `own_retention: the shared copy is NOT removed (${e?.message ?? e})`);
    return stop(result, step, `${detail}; ${copy}`);
  };
  /** Throws when this run no longer holds the move lease (its record: no database read); its signal aborts the writes in flight. */
  const guard: Guard = { check: () => { const why = lease.lost(); if (why) throw leaseLost(why); }, signal: lease.signal };

  // 1-2: copy and catch up while the sandboxes write.
  const drive = gatewayVolumeSide(volumeId, vol.orgId, AUTHOR);
  const pass = async (at: string, from: string | null) => {
    guard.check();
    const s = await copyPass(volumeId, drive, at, from, parallel, guard);
    out.passes!.push(s);
    log(`[drive-to-shared] ${volumeId}: pass ${out.passes!.length} at ${at}${from ? ` (diff from ${from})` : ''}: ${s.files} files (${s.bytes} B), ${s.links} links, ${s.dirs} dirs, ${s.removed} removed, ${s.skipped} skipped, ${s.ms} ms`);
    if (hooks.failAt === 'copy') throw new Error('forced failure after the first pass (failAt copy)');
    return s;
  };
  let at: string;
  try {
    at = await drive.head();
    let from: string | null = null;
    for (let i = 0; i < MAX_PASSES; i++) {
      const s = await pass(at, from);
      const head = await drive.head();
      if (head === at || (i > 0 && s.files <= SMALL_PASS)) break;
      from = at;
      at = head;
    }
  } catch (e: any) {
    // Nothing flipped: the volume is block as it was (leave).
    return leave('failed', 'copy', e?.message ?? String(e));
  }

  // 3: fence the running writers.
  const rows = await liveRows(volumeId);
  const other = rows.filter((r) => !deviceless(r) && !switchable(r));
  if (other.length) return leave('busy', 'fence', `mounts not settled: ${other.map((r) => `${r.id}=${r.state}`).join(', ')}`);
  const live = rows.filter(switchable);
  const unsealed: string[] = [];
  for (const r of live) {
    const gone = lease.lost();
    if (gone) return leave('failed', 'seal', leaseLost(gone).message);
    const why = await seal(r.sandbox_id, r.mount_path);
    if (why) unsealed.push(`${r.sandbox_id}:${r.mount_path}: ${why}`);
  }
  if (unsealed.length) return leave('busy', 'seal', `not switched live, converts once its sandbox stops: ${unsealed.join('; ')}`);
  const tFence = Date.now();
  const detached: Slot[] = [];
  const refusals: string[] = [];
  let lostAt: string | null = null;
  for (const r of live) {
    lostAt = lease.lost();
    if (lostAt) break;
    const d = await detach(r);
    if (d.ok) detached.push(slotOf(r));
    else refusals.push(`${r.sandbox_id}:${r.mount_path}: ${d.code} ${d.detail}`);
  }
  const putBack = async (result: D2sOutcome['result'], step: string, detail: string) => {
    const failed = await reattachBlock(volumeId, detached);
    return leave(result, step, `${detail}${failed.length ? `; NOT put back: ${failed.join('; ')}` : ''}`);
  };
  if (lostAt) return putBack('failed', 'fence', leaseLost(lostAt).message);
  if (refusals.length) return putBack('busy', 'fence', `a mount could not be detached (it converts once its sandbox stops): ${refusals.join('; ')}`);

  // 4: the final pass, from the head after the final commits, and the shared
  // copy's head stamp once it is written: what the flip checks again.
  let final: string;
  let copied: string | null;
  try {
    if (hooks.beforeFinal) await hooks.beforeFinal();
    if (!(await settle(volumeId))) return putBack('busy', 'settle', 'the final commits did not land in time');
    final = await drive.head();
    await pass(final, at);
    copied = await retrying(() => sfsFiles.head(volumeId));
  } catch (e: any) {
    return putBack('failed', 'final', e?.message ?? String(e));
  }
  if (hooks.beforeFlip) await hooks.beforeFlip();

  // 5: flip, and attach the shared volume where the drive was. The shared
  // copy is still the one the final pass wrote: nothing removed or wrote there
  // since (a stopped move that emptied it, any other writer). Read before the
  // transaction, so no row stays locked across the file API's answer; the
  // flip's lease check below makes that read as good as one inside it: a row
  // this run still holds there was held without a break since the claim
  // (a lost lease stays lost), so no other move or emptying ran between the
  // read and the flip, and no shared mount writes to a volume that is block.
  let attaches: Array<{ cmd: string; slot: Slot }> = [];
  try {
    const gone = lease.lost();
    if (gone) throw leaseLost(gone);
    const head = await retrying(() => sfsFiles.head(volumeId));
    if (head !== copied) {
      // A head stamp is the store's, not this volume's: on a PostgreSQL store every commit to ANY volume takes
      // the next group stamp (metad kv_pgclock.go), so the stamp moves with no write here. Only a change to this
      // copy between the two stamps refuses the flip: its own log says (sharedfsHistory sfsChanges). Release
      // gate 861bcd04b (2026-12-06) refused a live move on a stamp one group later and nothing changed.
      const ch = copied && head ? await retrying(() => sfsChanges(volumeId, copied, head)) : null;
      if (!ch || ch.changed || ch.deleted || ch.truncated) {
        const what = ch ? `: ${ch.changed} changed, ${ch.deleted} deleted${ch.truncated ? ', not all counted' : ''}` : '';
        throw new Error(`the shared copy changed after the final pass (head ${copied ?? 'none'}, now ${head ?? 'none'}${what})`);
      }
    }
    attaches = await db.transaction(async (tx: any) => {
      const [v] = await tx.execute(sql`SELECT fs_type, head_commit_id, deleted_at, retention FROM volumes WHERE id = ${volumeId} FOR UPDATE`) as any[];
      if (!v || v.deleted_at) throw new Error('deleted meanwhile');
      if (v.fs_type !== 'block') throw new Error(`fs_type is ${v.fs_type}`);
      // A PATCH gave it its own retention after the check (driveBlocker own_retention).
      if (v.retention != null) throw new Error('own_retention: the volume was given its own retention meanwhile');
      if (v.head_commit_id !== final) throw new Error('the head moved after the final pass');
      // Still this run's move: held to the commit (FOR UPDATE), so no other
      // move can claim the volume, nor empty its copy, before the flip lands.
      const [l] = await tx.execute(sql`SELECT 1 AS held FROM leader_lease
        WHERE scope = ${moveScope(volumeId)} AND holder = ${lease.holder} AND expires_at > now() FOR UPDATE`) as any[];
      if (!l) throw new Error('this run no longer holds the move lease');
      if (hooks.inFlip) await hooks.inFlip();
      const now = await liveRows(volumeId, tx);
      const held = now.filter((r) => !deviceless(r));
      if (held.length) throw new Error(`a mount came up meanwhile: ${held.map((r) => `${r.id}=${r.state}`).join(', ')}`);
      // A shared volume does not grow on demand: it is made at the org's
      // volMaxGiB (service.ts createSharedfsVolume), and so is a drive that
      // becomes one, never smaller than it was.
      const gib = volLimits(vol.orgId).volMaxGiB;
      await tx.execute(sql`UPDATE volumes SET fs_type = 'sharedfs', size_gb = GREATEST(size_gb, ${gib}),
        max_bytes = GREATEST(COALESCE(max_bytes, size_gb::bigint * ${GIB}), ${gib}::bigint * ${GIB}), updated_at = now() WHERE id = ${volumeId}`);
      await tx.update(volumeMounts).set({ ...SHAREDFS_SHARE_COLUMNS, updatedAt: new Date() })
        .where(and(eq(volumeMounts.volumeId, volumeId), isNull(volumeMounts.unmountedAt)));
      const fresh = (await tx.select().from(volumes).where(eq(volumes.id, volumeId)).limit(1))[0];
      const sent: Array<{ cmd: string; slot: Slot }> = [];
      for (const s of detached) {
        const cmd = await attachTx(tx, fresh, s, 'sharedfs');
        if (cmd) sent.push({ cmd, slot: s });
      }
      return sent;
    });
  } catch (e: any) {
    return putBack('failed', 'flip', e?.message ?? String(e));
  }
  for (const h of new Set(attaches.map((a) => a.slot.hostId))) wakeHost(h);
  const bad: string[] = [];
  await Promise.all(attaches.map(async (a) => {
    const c = await waitForCommand(a.cmd, COMMAND_WAIT_MS);
    if (!c || c.status !== 'done' || hooks.failAt === 'attach') bad.push(`${a.slot.sandboxId}:${a.slot.mountPath}: ${hooks.failAt === 'attach' ? 'forced (failAt attach)' : c?.errorMessage ?? 'not answered'}`);
  }));
  out.liveMounts = attaches.length;
  out.pauseMs = live.length ? Date.now() - tFence : 0;
  if (bad.length) {
    // A sandbox without its drive is worse than a drive not moved: back.
    const rb = await rollbackDrive(volumeId, hooks, lease);
    return stop(rb.result === 'rolled_back' ? 'rolled_back' : 'failed', 'attach', `shared attach failed (${bad.join('; ')}); rollback: ${rb.result}${rb.detail ? ` ${rb.detail}` : ''}`);
  }
  // The first shared version: the drive's head as copied, changing nothing.
  // Later versions count their changes from it (sharedfsCheckpoint.ts), and
  // the history shows when the volume moved. Best effort: a missing one
  // only makes the next version count every file as changed.
  await (await import('./sharedfsHistory')).sfsHistory.snapshot(volumeId, {
    name: `converted-${Date.now()}~c0~d0`, kind: 'auto',
  }).catch((e: any) => log(`[drive-to-shared] ${volumeId}: no first version: ${e?.message ?? e}`));
  out.totalMs = Date.now() - t0;
  log(`[drive-to-shared] ${volumeId}: converted (${out.liveMounts} live mounts, pause ${out.pauseMs} ms, ${out.totalMs} ms)`);
  return out;
}

/**
 * Move a converted volume back to its block drive. Changes made on the
 * shared side since the flip are written to the drive first: files whose
 * mtime is newer than the drive's head commit or that the drive lacks,
 * folders the drive lacks, and paths the shared side removed. Links made on
 * the shared side are not carried (the block file API makes none) and are
 * reported in detail.
 *
 * Under the volume's move lease, as a move: a rollback and a move (or two
 * rollbacks) of one volume never run at once; the second stops at the check
 * (busy). A rollback that a move's failed attach starts runs under that
 * move's lease (`held`).
 */
export async function rollbackDrive(volumeId: string, hooks: Hooks = {}, held?: MoveLease): Promise<D2sOutcome> {
  const t0 = Date.now();
  const log = hooks.log ?? ((s: string) => console.log(s));
  if (held) return rollbackLeased(volumeId, hooks, held, t0, log);
  const claimed = await claimOrBusy(volumeId, hooks, t0, log, 'rollback ');
  if ('result' in claimed) return claimed;
  try {
    return await rollbackLeased(volumeId, hooks, claimed.lease, t0, log);
  } finally {
    await claimed.lease.release();
  }
}

async function rollbackLeased(volumeId: string, hooks: Hooks, lease: MoveLease, t0: number, log: (s: string) => void): Promise<D2sOutcome> {
  const vol = await loadVol(volumeId);
  const out: D2sOutcome = { volumeId, orgId: vol?.orgId, result: 'rolled_back' };
  const stop = (result: D2sOutcome['result'], step: string, detail: string) => {
    Object.assign(out, { result, step, detail, totalMs: Date.now() - t0 });
    log(`[drive-to-shared] rollback ${volumeId}: ${result} at ${step}: ${detail}`);
    return out;
  };
  if (!vol) return stop('blocked', 'check', 'no such volume');
  if (vol.fsType !== 'sharedfs') return { ...out, result: 'already', totalMs: Date.now() - t0 };
  if (!vol.headCommitId) return stop('blocked', 'check', 'not a converted drive (no block head)');
  const head = await commitById(vol.headCommitId);
  if (!head) return stop('blocked', 'check', 'the block head is gone');

  // Fence the shared writers first, so what is written back is final.
  const lostAtFence = lease.lost();
  if (lostAtFence) return stop('failed', 'fence', leaseLost(lostAtFence).message);
  const rows = await liveRows(volumeId);
  const other = rows.filter((r) => !deviceless(r) && !switchable(r));
  if (other.length) return stop('busy', 'fence', `mounts not settled: ${other.map((r) => `${r.id}=${r.state}`).join(', ')}`);
  const tFence = Date.now();
  const detached: Slot[] = [];
  const refusals: string[] = [];
  for (const r of rows.filter(switchable)) {
    const d = await detach(r);
    if (!d.ok) { refusals.push(`${r.sandbox_id}:${r.mount_path}: ${d.code} ${d.detail}`); continue; }
    detached.push(slotOf(r));
    // The guest agent unseals a share's mount point as it comes off: sealed
    // again at once, so the pause until the block mount is back refuses
    // writes (the gap between the two is the one window a rollback has).
    await seal(r.sandbox_id, r.mount_path);
  }
  if (refusals.length) {
    // Put the shared attachments that did come off back on.
    for (const s of detached) {
      const cmd = await db.transaction((tx: any) => attachTx(tx, vol, s, 'sharedfs'));
      if (cmd) { wakeHost(s.hostId); await waitForCommand(cmd, COMMAND_WAIT_MS); }
    }
    return stop('busy', 'fence', refusals.join('; '));
  }

  // Write back what changed on the shared side, and flip back: each only
  // while this run holds the move lease (its record before each write; the
  // row itself, FOR UPDATE, in the flip's transaction).
  const putShared = async () => {
    for (const s of detached) {
      const cmd = await db.transaction((tx: any) => attachTx(tx, vol, s, 'sharedfs'));
      if (cmd) { wakeHost(s.hostId); await waitForCommand(cmd, COMMAND_WAIT_MS); }
    }
  };
  const guard = () => { const why = lease.lost(); if (why) throw leaseLost(why); };
  const sinceMs = new Date(head.createdAt).getTime();
  let links = 0;
  try {
    guard();
    const drive = gatewayVolumeSide(volumeId, vol.orgId, AUTHOR);
    const [blk, shr] = await Promise.all([drive.list(vol.headCommitId, MAX_ENTRIES), sharedTree(volumeId)]);
    const changedOnShared = new Set(shr.filter((e) => e.type === 'file' && e.mtime > sinceMs).map((e) => e.path));
    const plan = planTree(shr, blk.map(fromVol), changedOnShared);
    links = plan.links.length;
    const ops: any[] = [
      ...plan.removes.map((p) => ({ op: 'remove', path: p, recursive: true })),
      ...plan.dirs.map((d) => ({ op: 'mkdirs', path: d.path })),
    ];
    const asBlock = { ...vol, fsType: 'block' } as VolumeRecord;
    guard();
    if (ops.length) await mutateFiles(asBlock, AUTHOR, ops);
    for (const f of plan.files) {
      guard();
      const res = await sfsFiles.read(volumeId, `/${f.path}`);
      await writeFile(asBlock, AUTHOR, f.path, res.body!, { overwrite: true, mode: perm(f.mode) || 0o644, contentLength: f.size });
    }
  } catch (e: any) {
    await putShared();
    return stop('failed', 'write_back', e?.message ?? String(e));
  }

  try {
    guard();
    await db.transaction(async (tx: any) => {
      const [l] = await tx.execute(sql`SELECT 1 AS held FROM leader_lease
        WHERE scope = ${moveScope(volumeId)} AND holder = ${lease.holder} AND expires_at > now() FOR UPDATE`) as any[];
      if (!l) throw new Error('this run no longer holds the move lease');
      await tx.execute(sql`UPDATE volumes SET fs_type = 'block', updated_at = now() WHERE id = ${volumeId} AND fs_type = 'sharedfs'`);
      // A boot turns a node row of a block volume private on its own (mounts.ts); written here too so the rows read right.
      await tx.update(volumeMounts).set({ shareRequested: null, shareEffective: null, replicaId: null, shareFallbackReason: null, updatedAt: new Date() })
        .where(and(eq(volumeMounts.volumeId, volumeId), isNull(volumeMounts.unmountedAt)));
    });
  } catch (e: any) {
    await putShared();
    return stop('failed', 'flip', e?.message ?? String(e));
  }
  const failed = await reattachBlock(volumeId, detached);
  out.liveMounts = detached.length - failed.length;
  out.pauseMs = detached.length ? Date.now() - tFence : 0;
  out.totalMs = Date.now() - t0;
  if (failed.length) return stop('failed', 'reattach', `rolled back, but NOT put back: ${failed.join('; ')}`);
  if (links) out.detail = `${links} link(s) changed on the shared side were not carried back`;
  log(`[drive-to-shared] rollback ${volumeId}: done (${out.liveMounts} live mounts, pause ${out.pauseMs} ms)`);
  return out;
}

// ── batches ────────────────────────────────────────────────────────────────

/** blocked: why a run will not move it (driveBlocker), null when it will try. */
export type D2sCandidate = { id: string; org_id: string; name: string; logical_bytes: number; file_count: number; live: number; blocked: 'own_retention' | null };

/**
 * Block drives of `orgs` (all orgs when empty; listed in that org order),
 * smallest first, or just `only`. For a rollback: the converted ones. A drive
 * with its own retention is never moved (driveBlocker own_retention): a
 * listing by org leaves it out, and one that names it in `only` lists it with
 * blocked 'own_retention', so a dry run says why a run will not move it.
 * `limit` counts only the drives a run will try: a named blocked one is
 * listed besides them and never takes the place of one.
 */
export async function listDriveCandidates(opts: { orgs?: string[]; only?: string[]; limit?: number; rollback?: boolean }): Promise<D2sCandidate[]> {
  const arr = (xs: string[]) => sql`ARRAY[${sql.join(xs.map((x) => sql`${x}`), sql`, `)}]::text[]`;
  const orgs = opts.orgs ?? [];
  // Named (and not a rollback), blocked rows can be listed: the limit is applied below, to the rest.
  const named = !opts.rollback && !!opts.only?.length;
  const rows = await db.execute(sql`
    SELECT v.id, v.org_id, v.name, v.logical_bytes::bigint AS logical_bytes, v.file_count::bigint AS file_count,
           (SELECT count(*)::int FROM volume_mounts m WHERE m.volume_id = v.id AND m.unmounted_at IS NULL AND m.state = 'mounted') AS live,
           CASE WHEN v.retention IS NOT NULL THEN 'own_retention' END AS blocked
      FROM volumes v
     WHERE v.deleted_at IS NULL AND v.driver = 'vold' AND v.sync_mode = 'drive' AND v.mount_path IS DISTINCT FROM '/'
       -- a volume cache entry stays the block volume it was saved as (volcache/service.ts)
       AND v.kind IS DISTINCT FROM 'cache'
       -- a volume with its own retention stays block (driveBlocker own_retention); named, it is listed as blocked
       ${opts.rollback || opts.only?.length ? sql`` : sql`AND v.retention IS NULL`}
       AND v.fs_type = ${opts.rollback ? 'sharedfs' : 'block'}
       ${opts.rollback ? sql`AND v.head_commit_id IS NOT NULL` : sql``}
       ${orgs.length ? sql`AND v.org_id = ANY(${arr(orgs)})` : sql``}
       ${opts.only?.length ? sql`AND v.id = ANY(${arr(opts.only)})` : sql``}
     ORDER BY ${orgs.length ? sql`array_position(${arr(orgs)}, v.org_id),` : sql``} v.logical_bytes, v.id
     ${opts.limit && !named ? sql`LIMIT ${opts.limit}` : sql``}
  `) as D2sCandidate[];
  if (!named || !opts.limit) return rows;
  let tried = 0;
  return rows.filter((r) => r.blocked != null || tried++ < opts.limit!);
}

export type D2sRun = {
  id: string; state: 'running' | 'done' | 'stopped'; startedAt: string; finishedAt?: string;
  total: number; outcomes: D2sOutcome[]; counts: Record<string, number>;
};

const runs = new Map<string, D2sRun & { stop?: boolean }>();
/** Volumes a run of this process is moving now: a second run skips them (the move lease, convertDrive, covers other processes). */
const inFlight = new Set<string>();

/**
 * Start a batch in this process: `parallel` volumes at a time (default 2), each
 * copying with `copyParallel` files in flight. Its state is in memory (GET it by
 * id); a run lost to a restart is simply run again: converted volumes answer
 * 'already' and the rest resume.
 */
export function startDriveBatch(opts: { orgs?: string[]; only?: string[]; max?: number; parallel?: number; copyParallel?: number; rollback?: boolean; failAt?: Hooks['failAt'] }): D2sRun {
  const run: D2sRun & { stop?: boolean } = { id: `d2s_${Date.now().toString(36)}`, state: 'running', startedAt: new Date().toISOString(), total: 0, outcomes: [], counts: {} };
  runs.set(run.id, run);
  while (runs.size > 50) runs.delete(runs.keys().next().value!);
  void (async () => {
    try {
      const todo = await listDriveCandidates({ orgs: opts.orgs, only: opts.only, limit: opts.max, rollback: opts.rollback });
      run.total = todo.length;
      await pool(todo, Math.max(1, Math.min(8, opts.parallel ?? 2)), async (c) => {
        if (run.stop) return;
        const hooks: Hooks = { parallel: opts.copyParallel, failAt: opts.failAt };
        let o: D2sOutcome;
        if (inFlight.has(c.id)) {
          o = { volumeId: c.id, orgId: c.org_id, result: 'busy', step: 'check', detail: 'another run is moving it' };
        } else {
          inFlight.add(c.id);
          try {
            o = opts.rollback ? await rollbackDrive(c.id, hooks) : await convertDrive(c.id, hooks);
          } catch (e: any) {
            o = { volumeId: c.id, orgId: c.org_id, result: 'failed', step: 'unexpected', detail: e?.message ?? String(e) };
          } finally {
            inFlight.delete(c.id);
          }
        }
        run.outcomes.push(o);
        run.counts[o.result] = (run.counts[o.result] ?? 0) + 1;
      });
      run.state = run.stop ? 'stopped' : 'done';
    } catch (e: any) {
      run.state = 'done';
      run.outcomes.push({ volumeId: '*', result: 'failed', step: 'list', detail: e?.message ?? String(e) });
    }
    run.finishedAt = new Date().toISOString();
  })();
  return run;
}

export function driveBatch(id: string): D2sRun | undefined { return runs.get(id); }

/** Stop a run after the volumes in flight (each finishes or puts its mounts back). */
export function stopDriveBatch(id: string): boolean {
  const r = runs.get(id);
  if (!r || r.state !== 'running') return false;
  r.stop = true;
  return true;
}
