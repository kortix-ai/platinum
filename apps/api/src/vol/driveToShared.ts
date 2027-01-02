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
//             and idempotent. Re-establish the content baseline on every retry.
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
// Back to block (rollbackDrive): the same steps the other way, for a volume
// converted from block and for one created shared (which gets a new block
// history first): copy passes of the shared tree onto the block head while
// the shared writers write, the fence, a final pass, and the flip, after
// which the detached sandboxes get their block mount back at the head. See
// rollbackDrive for what a block volume cannot carry. A converted drive's
// block history is never rewritten: head_commit_id keeps naming the drive's last commit through
// the whole shared life and its commits stay retained, readable and
// restorable (vol/sharedfsHistory.ts, one timeline with the shared commits);
// the block sweep stops billing the volume (it bills fs_type 'block' only)
// while the shared meter starts (it meters fs_type 'sharedfs').

import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { and, eq, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { volLimits } from '../config';
import { sandboxes, volumeMounts, volumes } from '../db/schema';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { wakeHost } from '../commandWake';
import { waitForCommand } from '../api/_helpers';
import type { SandboxState } from '../sandboxState';
import { execInvm } from '../invmAgent';
import { commitById, VolConflict, type CommitRecord, type VolumeRecord } from './commits';
import { factsSql } from './convertSyncMode';
import { diffCommits, filePieces, mutateFiles, readFile, statFile, type MutateOp } from './files';
import { classFor } from './grow';
import { GatewayError } from './gateway';
import { hostVolV } from './fastack';
import { assertMountedImagesCurrent, heldRowValues, holdFor, mountedImages, prepareMountSet, volMountPayload, type MountRow, type MountSpec } from './mounts';
import { emitMountState } from './optionalMounts';
import { newMountId } from './paths';
import { assertAttachBeside } from './rootVolume';
import { volumeFormat, type Author } from './service';
import { admitSharedfsWriter, fleetMovesAgents, GUEST_SHARE_CAP, GUEST_UPGRADE_CAP, hostSharedfsV, SHAREDFS_V_MOVES_AGENT, sharedfsAttachPayload, sharedfsServed, SHAREDFS_SHARE_COLUMNS, SHARE_ATTACH_OP, SHARE_DETACH_OP } from './sharedfs';
import { sfsConversionFence, call as callSharedFiles, sfsAdopt, sfsFiles, sfsMeter, sharedfsFilesConfigured, type SfsEntry, type SfsFiles } from './sharedfsFiles';
import { sfsChanges } from './sharedfsHistory';
import { gatewayVolumeSide, type VolEntry, type VolumeSide, type WriteItem } from './source/volumeSide';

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
      ? s.target !== d.target || ms(s.mtime) !== ms(d.mtime)
      : Number(s.size) !== Number(d.size) || ms(s.mtime) !== ms(d.mtime) || (perm(s.mode) !== undefined && perm(s.mode) !== perm(d.mode)));
    if (!differs) continue;
    (s.type === 'symlink' ? plan.links : plan.files).push(s);
    touched.add(parentOf(p));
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

// A shared namespace cannot reproduce a block inode with multiple names.
// Older hosts omit the link count (and omit mode 000); require an upgraded
// listing rather than guessing one link and 0644.
function requireBlockMetadata(e: { type: string; nlink?: number; mode?: number }, path: string) {
  if (e.mode === undefined || (e.type !== 'dir' && !e.nlink)) throw new Error(`cannot verify link count and mode for ${path}; upgrade the volume gateway`);
  if (e.type !== 'dir' && e.nlink! > 1) throw new Error(`cannot convert hard-linked path ${path}`);
}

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
 * The content of one drive file for the shared volume, as bytes: the
 * fallback of the two content paths (adoptFile is the primary one), read
 * from the drive's commit through its gateway (index extents to blocks) and
 * written by the file API, which chunks them and stores their pieces.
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

/** One pass: what it wrote, and where its time went (the two listings; the file copies). adopted: files of `files` named by their pieces, no byte copied. */
export type PassStats = { files: number; bytes: number; adopted: number; links: number; dirs: number; removed: number; skipped: number; ms: number; listMs: number; filesMs: number };

/**
 * A pass's state of the pieces path: on until it fails ADOPT_FAILURES_OFF
 * times (a file API without adopt, a metad without the org store), or at
 * once when the gateway has no pieces read (an older host): every file after
 * copies its bytes.
 */
type AdoptState = { on: boolean; failures: number };
const ADOPT_FAILURES_OFF = 3;
/** A gateway refusal about this one file (stored whole, too many pieces, an ext4 refusal, gone): its bytes are copied, the path stays on. */
const filePiecesRefusal = (e: unknown) => e instanceof GatewayError && e.status >= 400 && e.status < 500 && e.code !== 'not_found' && e.code !== 'forbidden';

/**
 * The primary content path: a file of a format 2 drive is already pieces in
 * the org's store, which is also the shared volume's store
 * (hosts/sharedfs/internal/metad orgstore.go). The gateway maps the file at
 * the commit to its pieces (volgw pieces.go: index extents, image blocks,
 * their recipes) and the file API's adopt names them for the shared file:
 * no piece is stored again, and a full 1 MiB chunk that is exactly an image
 * block (a file the gateway wrote, or ext4 placed on the 1 MiB grid) is
 * named by that block without being read (metad adopt.go). Every other chunk
 * is assembled once in metad to learn its name (sha256 of its bytes): read
 * from the store, never written. false: copy the file's bytes instead
 * (driveContent).
 */
async function adoptFile(volumeId: string, vol: VolumeRecord, at: CommitRecord, e: TreeEntry, st: AdoptState, guard: Guard): Promise<boolean> {
  if (!st.on || e.size === 0) return false;
  const fail = (why: string, off = false) => {
    st.failures++;
    if (st.on && (off || st.failures >= ADOPT_FAILURES_OFF)) {
      st.on = false;
      console.warn(`[drive-to-shared] ${volumeId}: copying file bytes from here on, not adopting pieces: ${why}`);
    }
    return false;
  };
  guard.check();
  let pieces;
  try {
    pieces = await filePieces(vol, at, e.path);
  } catch (err: any) {
    if (filePiecesRefusal(err)) return false;
    return fail(`pieces of /${e.path}: ${err?.message ?? err}`, err instanceof GatewayError && err.code === 'not_found');
  }
  if (pieces?.size !== e.size) return fail(`pieces of /${e.path} name ${pieces?.size} bytes, the listing ${e.size}`);
  guard.check();
  try {
    const adopted = await sfsAdopt(volumeId, `/${e.path}`, pieces, { org: vol.orgId, mtimeMs: e.mtime, mode: perm(e.mode), mkdirs: true, signal: guard.signal });
    if (perm(e.mode) === 0 && perm(adopted.entry.mode) !== 0) throw new Error('shared volume cannot preserve mode 000');
    return true;
  } catch (err: any) {
    guard.check();
    if (guard.signal?.aborted) throw err;
    return fail(`adopt of /${e.path}: ${err?.message ?? err}`);
  }
}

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
    const page = await retrying(() => diffCommits(vol, from, at, { path: '', limit: 10_000, cursor, conversion: true }));
    if (!page.conversion) return null; // Old gateways omit directory-only timestamp changes.
    for (const c of page.changes) {
      const rel = (p: string) => p.replace(/^\/+/, '');
      if (c.after) requireBlockMetadata(c.after, c.path);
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
    // No proven common ancestor (including on restart or diff overflow).
    // A restored mtime and an equal size cannot prove equal content.
    for (const e of src) requireBlockMetadata(e, e.path);
    plan = planTree(src.map(fromVol), dst, new Set(src.filter((e) => e.type === 'file').map((e) => e.path)));
  }
  const p = plan;
  if (p.skipped.length) throw new Error(`cannot convert unsupported entry ${p.skipped[0]!.path}`);
  const out: PassStats = { files: p.files.length, bytes: 0, adopted: 0, links: p.links.length, dirs: p.dirs.length, removed: p.removes.length, skipped: p.skipped.length, ms: 0, listMs: Date.now() - t0, filesMs: 0 };
  // Pieces only from a format 2 drive; a format 1 one stores its blocks whole.
  const adopt: AdoptState = { on: volumeFormat(vol) >= 2, failures: 0 };
  await pool(p.removes, parallel, async (x) => { await retrying(() => sfsFiles.remove(volumeId, `/${x}`, true, { signal }), check).catch((e) => { if (!notFound(e)) throw e; }); });
  await byDepth(p.dirs, parallel, false, async (e) => { await retrying(() => sfsFiles.mkdir(volumeId, `/${e.path}`, {}, { signal }), check); });
  const tf = Date.now();
  await pool(p.files, parallel, async (e) => {
    if (await adoptFile(volumeId, vol, commit, e, adopt, guard)) {
      out.adopted++;
      out.bytes += e.size;
      return;
    }
    const written = await retrying(() => sfsFiles.put(volumeId, `/${e.path}`, driveContent(vol, commit, e), { mtimeMs: e.mtime, mode: perm(e.mode), mkdirs: true, size: e.size, signal }), check);
    if (perm(e.mode) === 0 && perm(written.entry.mode) !== 0) throw new Error(`cannot preserve mode 000 for ${e.path}`);
    out.bytes += e.size;
  });
  out.filesMs = Date.now() - tf;
  await pool(p.links, parallel, async (e) => { await retrying(() => sfsFiles.symlink(volumeId, `/${e.path}`, e.target ?? '', e.mtime, { signal }), check); });
  await byDepth(p.dirAttrs, parallel, true, async (e) => {
    const { entry } = await retrying(() => sfsFiles.mkdir(volumeId, `/${e.path}`, { mode: perm(e.mode), mtimeMs: e.mtime }, { signal }), check);
    if (perm(e.mode) === 0 && perm(entry.mode) !== 0) throw new Error(`cannot preserve mode 000 for ${e.path}`);
  });
  out.ms = Date.now() - t0;
  return out;
}

// ── the mounts ─────────────────────────────────────────────────────────────

type LiveRow = { id: string; pinned_commit_id: string | null; sandbox_id: string; host_id: string | null; mount_path: string; sub_path: string; read_only: boolean; required: boolean | null; state: string; exclusive: boolean; needs_shared: boolean; retry_at: Date | null; share_effective: string | null; sandbox_state: string | null; sandbox_host: string | null };

async function liveRows(volumeId: string, ex: any = db): Promise<LiveRow[]> {
  return await ex.execute(sql`
    SELECT m.id, m.pinned_commit_id, m.sandbox_id, m.host_id, m.mount_path, m.sub_path, m.read_only, m.required, m.state, m.exclusive, m.needs_shared, m.retry_at, m.share_effective,
           s.state AS sandbox_state, s.host_id AS sandbox_host
      FROM volume_mounts m LEFT JOIN sandboxes s ON s.id = m.sandbox_id
     WHERE m.volume_id = ${volumeId} AND m.unmounted_at IS NULL
     ORDER BY m.id`) as LiveRow[];
}

/**
 * Taken before the volume's row by a transaction that changes its type: the
 * sandboxes with a mount of the volume, and those it puts one back in
 * (`slots`), by id. Whatever brings a VM up writes the sandbox's state first
 * and reads the mounts after: before this lock, and the state says so
 * (deviceless), or once the new type is written. An attach holds the sandbox
 * when it asks for the volume (its mount row's foreign key): with the volume
 * taken first here, each waited for the other until the database ended one.
 */
async function lockItsSandboxes(tx: any, volumeId: string, slots: Slot[] = []): Promise<Set<string>> {
  const rows = await tx.execute(sql`SELECT id FROM sandboxes WHERE id IN (
      SELECT sandbox_id FROM volume_mounts WHERE volume_id = ${volumeId} AND unmounted_at IS NULL
      UNION SELECT s->>'sandboxId' FROM jsonb_array_elements(${JSON.stringify(slots)}::jsonb) s)
    ORDER BY id FOR UPDATE`) as Array<{ id: string }>;
  return new Set(rows.map((r) => r.id));
}

// A parked sandbox still owns its root or pinned version on the next boot.
// Neither can be reconstructed as a regular mount of the current head.
function incompatibleSlot(rows: LiveRow[]): DriveCheck | null {
  if (rows.some(r => r.mount_path === '/')) return { code: 'root_disk', detail: 'mounted as a root disk' };
  if (rows.some(r => r.pinned_commit_id != null)) return { code: 'pinned_mount', detail: 'detach mounts pinned to a version first' };
  if (rows.some(r => r.exclusive)) return { code: 'exclusive_mount', detail: 'an exclusive mount holds it' };
  if (rows.some(r => r.needs_shared)) return { code: 'shared_only_mount', detail: 'an app mounts it read/write, which needs a shared volume' };
  return null;
}

/** Sandbox states in which a lost mount may still be revived to mounted (a host that stopped answering came back still serving the VM, hostApi.ts hostVolSave). */
const REVIVABLE_SANDBOX_STATES = new Set(['running', 'starting', 'resuming', 'stopping']);
/** Sandbox states a boot writes before it reads the mounts: it may have read them already. */
const BOOTING_SANDBOX_STATES = new Set<string>(['provisioning', 'starting', 'unarchiving', 'restoring', 'resuming'] satisfies SandboxState[]);
/**
 * A row with no device anywhere, and none on its way: a held optional one, a
 * stopped sandbox's (parked), or one lost under a sandbox that no longer runs
 * (as convert.ts's writer rule: such a row has no writer and is never revived).
 * A sandbox that is coming up may have been given the mount already. A share
 * parked under a running one is in its guest, and its host has yet to report
 * it (a report that is lost never comes), if the row names that host: the
 * start that hands it over sees to that, and one that leaves it out names none
 * (mounts.ts volMountsForCommand).
 */
export const deviceless = (r: Pick<LiveRow, 'state' | 'retry_at' | 'share_effective' | 'host_id' | 'sandbox_state' | 'sandbox_host'>): boolean => {
  const sandbox = r.sandbox_state ?? '';
  const held = r.retry_at != null;
  const booting = BOOTING_SANDBOX_STATES.has(sandbox);
  const inGuest = sandbox === 'running' && r.share_effective === 'node' && r.host_id === r.sandbox_host;
  switch (r.state) {
    case 'pending': return held;
    case 'parked': return held || !(booting || inGuest);
    case 'failed': return held || !booting;
    case 'lost': return !booting && !REVIVABLE_SANDBOX_STATES.has(sandbox);
    default: return false;
  }
};
/** The mounts that keep a volume's type as it is, as the refusal names them. */
const named = (rows: LiveRow[]) => rows.map((r) => `${r.id}=${r.state} (sandbox ${r.sandbox_state ?? 'gone'})`).join(', ');
/** In the transaction that changes the type, with the volume's row held: no mount has a device, and none can get one before the commit. */
async function assertDeviceless(tx: any, volumeId: string, locked: Set<string>): Promise<void> {
  const rows = await liveRows(volumeId, tx);
  const conflict = incompatibleSlot(rows);
  if (conflict) throw new Error(conflict.detail);
  // One made after lockItsSandboxes looked: nothing keeps its sandbox from starting now.
  const up = rows.filter((r) => !deviceless(r) || (r.sandbox_state !== null && !locked.has(r.sandbox_id)));
  if (up.length) throw new Error(`a mount came up meanwhile: ${named(up)}`);
}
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

// Keep the interrupted move recoverable even if no API run exists (admin batches).
// Journal each slot atomically with the detach command. A rollback nested inside a
// forward conversion can encounter the same slot again.
async function journalMove(tx: any, volumeId: string, lease: MoveLease, slot?: Slot) {
  const [held] = await tx.execute(sql`SELECT 1 FROM leader_lease WHERE scope = ${moveScope(volumeId)}
    AND holder = ${lease.holder} AND expires_at > now() FOR UPDATE`);
  if (!held) throw new Error('lost move lease before fence');
  await tx.execute(sql`INSERT INTO volume_move_recovery AS r (volume_id, slots, frozen)
    VALUES (${volumeId}, ${JSON.stringify(slot ? [slot] : [])}::jsonb, ${!slot})
    ON CONFLICT (volume_id) DO UPDATE SET slots = r.slots || EXCLUDED.slots, frozen = r.frozen OR EXCLUDED.frozen`);
}

/** One place in the journal: `slots @> placeOf(…)` when the mount there is on it. */
const placeOf = (s: { sandboxId: string; mountPath: string }) => JSON.stringify([{ sandboxId: s.sandboxId, mountPath: s.mountPath }]);

/** Whether a move has the mount `mount` (its id or its path, as in a URL) of this sandbox on its journal: off for now, or back already. */
export async function inMove(sandboxId: string, mount: string): Promise<boolean> {
  const rows = await db.execute(sql`SELECT 1 FROM volume_move_recovery WHERE slots @> jsonb_build_array(jsonb_build_object('sandboxId', ${sandboxId}::text,
    'mountPath', COALESCE((SELECT mount_path FROM volume_mounts WHERE id = ${mount} AND sandbox_id = ${sandboxId}), ${mount}::text)))`);
  return rows.length > 0;
}

/** The paths at which moves have mounts of this sandbox on their journals, off for now or back already: a statement for the caller's transaction. */
export const pathsInMove = (sandboxId: string) =>
  sql`SELECT s->>'mountPath' AS path FROM volume_move_recovery, jsonb_array_elements(slots) s WHERE s->>'sandboxId' = ${sandboxId}`;

/** Its owner detaches a mount that is back, or mounts another over one that waits, in the transaction that does it: no later pass of the move puts it back again. */
export async function leaveMove(tx: any, m: { volumeId: string; sandboxId: string; mountPath: string }) {
  await tx.execute(sql`UPDATE volume_move_recovery SET slots = (SELECT COALESCE(jsonb_agg(s), '[]'::jsonb) FROM jsonb_array_elements(slots) s
      WHERE NOT jsonb_build_array(s) @> ${placeOf(m)}::jsonb)
    WHERE volume_id = ${m.volumeId} AND slots @> ${placeOf(m)}::jsonb`);
}

// The committed type decides which side to put back, even if the flip's reply
// never arrived. An outstanding host command owns its path until it settles.
async function reconcileMove(volumeId: string, lease: MoveLease) {
  const [row] = await db.execute(sql`SELECT slots, frozen FROM volume_move_recovery WHERE volume_id = ${volumeId}`) as Array<{slots: Slot[]; frozen: boolean}>;
  if (!row) return;
  if (!await lease.renew()) throw new Error('lost move lease before recovery');
  const vol = await loadVol(volumeId);
  if (vol && row.frozen && vol.fsType === 'sharedfs') {
    await sfsConversionFence(volumeId, false, () => lease.renew());
  }
  const failures: string[] = [];
  if (vol) for (const s of row.slots) {
    try {
      if (lease.lost()) throw new Error('lost move lease');
      const [sb] = await db.select({ state: sandboxes.state, hostId: sandboxes.hostId, deletedAt: sandboxes.deletedAt })
        .from(sandboxes).where(eq(sandboxes.id, s.sandboxId)).limit(1);
      if (!sb || sb.deletedAt || sb.state === 'deleted') continue;
      if (sb.hostId) s.hostId = sb.hostId;
      const live = (await liveRows(volumeId)).find(r => r.sandbox_id === s.sandboxId && r.mount_path === s.mountPath);
      if (live) {
        if (live.state === 'parked' && PARKED_STATES.has(sb.state)) continue;
        // It waits for the volume (holdSlot): the retry loop attaches it, and a detach of it meanwhile stands.
        if (live.retry_at != null) continue;
        if (live.state !== 'mounted' || live.host_id !== s.hostId || (live.share_effective === 'node') !== (vol.fsType === 'sharedfs')) {
          throw new Error(`mount ${live.id} is ${live.state}, waiting for host reconciliation`);
        }
        continue;
      }
      if (vol.fsType === 'sharedfs') {
        const cmd = await db.transaction((tx: any) => attachTx(tx, vol, s, 'sharedfs', undefined, lease));
        if (!cmd) continue;
        wakeHost(s.hostId);
        const c = await waitForCommand(cmd, COMMAND_WAIT_MS);
        if (c?.status !== 'done') throw new Error(c?.errorMessage ?? 'mount not answered');
      } else {
        failures.push(...(await reattachBlock(volumeId, [s], lease)).failed);
      }
    } catch (e: any) {
      failures.push(`${s.sandboxId}:${s.mountPath}: ${e.message}`);
    }
  }
  if (failures.length) throw new Error(failures.join('; '));
  const deleted = await db.execute(sql`DELETE FROM volume_move_recovery WHERE volume_id = ${volumeId}
    AND EXISTS (SELECT 1 FROM leader_lease WHERE scope = ${moveScope(volumeId)} AND holder = ${lease.holder}
      AND expires_at > now() FOR UPDATE) RETURNING volume_id`) as unknown[];
  if (!deleted.length) throw new Error('lost move lease finishing recovery');
}

export async function recoverVolumeMoves() {
  const rows = await db.execute(sql`SELECT r.volume_id FROM volume_move_recovery r
    WHERE NOT EXISTS (SELECT 1 FROM leader_lease l WHERE l.scope = 'drive-to-shared:' || r.volume_id AND l.expires_at > now())
    ORDER BY r.started_at LIMIT 16`) as Array<{volume_id: string}>;
  await pool(rows, 4, async ({ volume_id }) => {
    const lease = await claimMoveLease(volume_id);
    if (!lease) return;
    try { await reconcileMove(volume_id, lease); }
    catch (e: any) {
      console.warn(`[volume-move] recovery pending for ${volume_id}: ${e.message}`);
      await db.execute(sql`UPDATE volume_move_recovery SET started_at = now() WHERE volume_id = ${volume_id}`);
    } finally { await lease.release(); }
  });
}

async function withRecovery(volumeId: string, lease: MoveLease, run: () => Promise<D2sOutcome>): Promise<D2sOutcome> {
  try {
    await reconcileMove(volumeId, lease);
    let outcome: D2sOutcome | undefined;
    try { outcome = await run(); }
    finally {
      try { await reconcileMove(volumeId, lease); }
      catch (e: any) {
        // A failed move and a pending recovery are both actionable. Keep
        // the original failing step, and never report success until reconciled.
        if (outcome?.result !== 'failed') throw e;
        outcome.detail = [outcome.detail, `recovery pending: ${e.message}`].filter(Boolean).join('; ');
      }
    }
    return outcome;
  } catch (e: any) {
    return { volumeId, result: 'failed', step: 'recovery', detail: e.message };
  } finally { await lease.release(); }
}

/** Detach one mount from its running guest, with a final commit (or a share, with none). */
async function detach(r: LiveRow, volumeId: string, lease: MoveLease): Promise<{ ok: true } | { ok: false; code: string; detail: string }> {
  const share = r.share_effective === 'node';
  const id = await db.transaction(async (tx: any) => {
    await journalMove(tx, volumeId, lease, slotOf(r));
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

const PARKED_STATES = new Set(['stopped', 'paused', 'archived', 'failed-start']);

/** The sandbox of `s` under its row lock, while this run holds the move: null when it is gone, or its owner detached the mount; thrown when it is between states or on another host. */
async function lockSlot(tx: any, volumeId: string, s: Slot, lease?: MoveLease): Promise<{ parked: boolean; hostId: string | null } | null> {
  if (lease) {
    const [held] = await tx.execute(sql`SELECT 1 FROM leader_lease WHERE scope = ${moveScope(volumeId)}
      AND holder = ${lease.holder} AND expires_at > now() FOR UPDATE`);
    if (!held) throw new Error('lost move lease before attach');
  }
  const [sbx] = await tx.select({ state: sandboxes.state, hostId: sandboxes.hostId, deletedAt: sandboxes.deletedAt })
    .from(sandboxes).where(eq(sandboxes.id, s.sandboxId)).limit(1).for('update');
  if (!sbx || sbx.deletedAt || sbx.state === 'deleted') return null;
  // Asked again here: this pass read the journal before it waited for others.
  const [journal] = await tx.execute(sql`SELECT slots @> ${placeOf(s)}::jsonb AS wanted FROM volume_move_recovery WHERE volume_id = ${volumeId}`);
  if (journal && !journal.wanted) return null;
  const parked = PARKED_STATES.has(sbx.state);
  if (!parked && (sbx.state !== 'running' || sbx.hostId !== s.hostId)) throw new Error('sandbox moved or changed state during reattach');
  return { parked, hostId: sbx.hostId };
}

/** Insert a mount row for `s` and send its attach, in `tx`. Shared: a node share; block: the device at the head. */
async function attachTx(tx: any, vol: VolumeRecord, s: Slot, kind: 'sharedfs' | 'block', prepared?: any, lease?: MoveLease): Promise<string | null> {
  const sbx = await lockSlot(tx, vol.id, s, lease);
  if (!sbx) return null;
  // The volume had no mount since the detach: another sandbox may have taken
  // it for itself, before the prepare or after it. Asked under the lock such a
  // create takes, for a stopped sandbox's row too: its next start opens it.
  if (kind === 'block') await assertAttachBeside(tx, vol);
  const base = {
    id: newMountId(), volumeId: vol.id, orgId: vol.orgId, sandboxId: s.sandboxId, hostId: s.hostId, mountPath: s.mountPath,
    subPath: s.subPath, readOnly: s.readOnly, generation: 1, pinnedCommitId: null, state: 'pending',
    ...(s.required === false ? { required: false } : {}),
  };
  // Detach ended the old row. Boot only considers unended mounts, so a
  // sandbox that stopped in the gap still needs a replacement under its lock.
  if (sbx.parked) {
    await tx.insert(volumeMounts).values({ ...base, state: 'parked', hostId: sbx.hostId,
      ...(kind === 'sharedfs' ? SHAREDFS_SHARE_COLUMNS : { baseCommitId: vol.headCommitId, mountedCommitId: vol.headCommitId }) });
    return null;
  }
  if (kind === 'sharedfs') {
    await admitSharedfsWriter(tx, vol.id, s.readOnly);
    const [row] = await tx.insert(volumeMounts).values({ ...base, baseCommitId: null, mountedCommitId: null, ...SHAREDFS_SHARE_COLUMNS }).returning();
    const cmd = await enqueue(s.hostId, s.sandboxId, SHARE_ATTACH_OP, sharedfsAttachPayload(row), tx);
    await tx.update(volumeMounts).set({ commandId: cmd }).where(eq(volumeMounts.id, row.id));
    return cmd;
  }
  // The image it was prepared with is still its version's: a redaction may
  // have scrubbed the head since (mounts.ts mountedImages). Behind the one
  // volume row lock this transaction can take (assertAttachBeside's ownership
  // release), as a redaction takes them.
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

/** Refusals of a mount because another sandbox has the volume to itself (rootVolume.ts assertAttachBeside, mounts.ts assertMountableBeside). */
const ONE_WRITER = new Set(['volume_in_use', 'root_volume_in_use']);

/**
 * A mount that cannot go back because another sandbox has the volume to
 * itself: put in its sandbox's list as one that waits, with the refusal as its
 * reason (optionalMounts.ts). It has no device; the retry loop attaches it once
 * the volume is free and the sandbox runs. False when the sandbox is gone.
 */
async function holdSlot(vol: VolumeRecord, s: Slot, spec: MountSpec, refusal: VolConflict, lease: MoveLease): Promise<boolean> {
  const held = heldRowValues(await holdFor(vol.orgId, spec, refusal, false), s.sandboxId, vol.orgId, s.hostId);
  const waits = await db.transaction(async (tx: any) => {
    const sbx = await lockSlot(tx, vol.id, s, lease);
    if (sbx) await tx.insert(volumeMounts).values({ ...held, hostId: sbx.hostId, ...(sbx.parked ? { state: 'parked' } : {}) });
    return !!sbx;
  });
  if (waits) emitMountState(vol.orgId, s.sandboxId, held.id);
  return waits;
}

/**
 * Put block mounts back (a fence that could not finish, or a rollback). Best
 * effort, each on its own. `failed`: not back, and only the journal knows
 * them; `waiting`: in their sandbox's list, waiting for the volume (holdSlot).
 */
async function reattachBlock(volumeId: string, slots: Slot[], lease: MoveLease): Promise<{ failed: string[]; waiting: string[] }> {
  const failed: string[] = [];
  const waiting: string[] = [];
  for (const s of slots) {
    const spec: MountSpec = { mountPath: s.mountPath, volume: volumeId, readOnly: s.readOnly, subdir: s.subPath, ...(s.required === false ? { required: false } : {}) };
    let vol: VolumeRecord | undefined;
    try {
      [vol] = await db.select().from(volumes).where(eq(volumes.id, volumeId)).limit(1);
      const set = await prepareMountSet(vol!.orgId, [spec], { subimageWaitMs: 30_000, mayCreateSubdirs: false });
      const p = set.prepared[0];
      if (!p) throw set.held[0]?.cause ?? new Error('not prepared');
      const cmd = await db.transaction((tx: any) => attachTx(tx, vol!, s, 'block', p, lease));
      if (!cmd) continue;
      wakeHost(s.hostId);
      const c = await waitForCommand(cmd, COMMAND_WAIT_MS);
      if (!c || c.status !== 'done') throw new Error(c?.errorMessage ?? 'mount not answered');
    } catch (e: any) {
      const why = `${s.sandboxId}:${s.mountPath}: ${e?.message ?? e}`;
      const waits = !!vol && e instanceof VolConflict && ONE_WRITER.has(e.code) && await holdSlot(vol, s, spec, e, lease)
        .catch((h: any) => { console.warn(`[drive-to-shared] ${volumeId}: ${why}; not held: ${h?.message ?? h}`); return false; });
      if (waits) waiting.push(`${why}; it waits for the volume`);
      else failed.push(why);
    }
  }
  return { failed, waiting };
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

/** Why a move of this block volume would stop at its check: `code` names the rule, `detail` says it. */
export type DriveCheck = { code: string; detail: string };

/**
 * The move's check, before any write: the volume (driveBlocker), shared
 * volumes served here, and its live mounts (no exclusive mount, every guest
 * can mount a share, every running mount's host serves shared volumes).
 * null: a move of it goes on to the copy. A dry run asks it too
 * (api/volumes.ts POST /:v/convert), so it answers what a run would.
 */
export async function driveCheck(vol: VolumeRecord): Promise<DriveCheck | null> {
  const why = driveBlocker(vol);
  if (why) return { code: why, detail: why };
  if (!sharedfsFilesConfigured()) return { code: 'sharedfs_unavailable', detail: 'this control plane has no Drive file API (PT_SHAREDFS_FILES_URL)' };
  if (!(await sharedfsServed(db))) return { code: 'sharedfs_unavailable', detail: 'no live host serves Drives' };
  const rows0 = await liveRows(vol.id);
  const incompatible = incompatibleSlot(rows0);
  if (incompatible) return incompatible;
  const { moves, old } = await oldGuests(vol.id);
  const why0 = moves ? `no ${GUEST_SHARE_CAP} or ${GUEST_UPGRADE_CAP}` : `no ${GUEST_SHARE_CAP}, and a host serving shared volumes is below sharedfsV ${SHAREDFS_V_MOVES_AGENT}`;
  if (old.length) return { code: 'guest_cannot_share', detail: `a sandbox's guest cannot mount a Drive (${why0}): ${old.slice(0, 5).join(', ')}${old.length > 5 ? ` and ${old.length - 5} more` : ''}` };
  for (const r of rows0.filter(switchable)) {
    const [h] = await db.execute(sql`SELECT metadata FROM hosts WHERE id = ${r.host_id}`) as any[];
    if (hostSharedfsV(h) < 1) return { code: 'host_cannot_share', detail: `host ${r.host_id} (sandbox ${r.sandbox_id}) does not serve Drives` };
  }
  return null;
}

/**
 * The move back's check, before any write (rollbackDrive): a volume that
 * has a block history (a converted drive: the head a shared life keeps
 * naming) still has its head, this control plane reads shared volumes, and
 * the shared side fits a block volume of the org (too_large; a metadata
 * service that does not answer leaves that to the run). A volume created
 * shared has no block history yet: the run makes one. null: a move back
 * goes on. A dry run asks it too (api/volumes.ts POST /:v/convert {"to": "block"}).
 */
export async function rollbackCheck(vol: VolumeRecord): Promise<DriveCheck | null> {
  if (vol.deletedAt) return { code: 'deleted', detail: 'deleted' };
  if (vol.driver !== 'vold') return { code: 'not_a_vold_volume', detail: 'not_a_vold_volume' };
  if (vol.mountPath === '/') return { code: 'root_disk', detail: 'root_disk' };
  if (vol.headCommitId && !(await commitById(vol.headCommitId))) return { code: 'block_head_gone', detail: 'the block head is gone' };
  if (!sharedfsFilesConfigured()) return { code: 'sharedfs_unavailable', detail: 'this control plane has no Drive file API (PT_SHAREDFS_FILES_URL)' };
  const incompatible = incompatibleSlot(await liveRows(vol.id));
  if (incompatible) return incompatible;
  const size = await blockClass(vol).catch(() => null);
  if (size && 'tooLarge' in size) return { code: 'too_large', detail: size.tooLarge };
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
  return withRecovery(volumeId, claimed.lease, () => convertLeased(volumeId, hooks, claimed.lease, t0, log));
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
  const blocked = await driveCheck(vol);
  if (blocked) return stop('blocked', 'check', blocked.detail);

  // The volume's org before the first byte, so the copy's chunks land in the
  // org's store (metad orgstore.go), as a new shared volume's do
  // (service.ts createSharedfsVolume); else they go to the base store until
  // the meter names the org after the flip. Never undone: the metadata
  // service writes a volume's org once and keeps it (metad volorg.go), and
  // this is the volume's own org, which a later move names again.
  await (await import('./sharedfsMeter')).registerSharedfsOrg(volumeId, vol.orgId);

  // A stop from here on leaves the volume block and what was copied in its
  // shared namespace, for the next run that moves it. No run moves a volume that has its own retention (driveBlocker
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
    await sfsConversionFence(volumeId, false, () => lease.renew());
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
  const incompatible = incompatibleSlot(rows);
  if (incompatible) return leave('blocked', 'fence', incompatible.detail);
  const other = rows.filter((r) => !deviceless(r) && !switchable(r));
  if (other.length) return leave('busy', 'fence', `mounts not settled: ${named(other)}`);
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
    const d = await detach(r, volumeId, lease);
    if (d.ok) detached.push(slotOf(r));
    else refusals.push(`${r.sandbox_id}:${r.mount_path}: ${d.code} ${d.detail}`);
  }
  const putBack = async (result: D2sOutcome['result'], step: string, detail: string) => {
    const { failed, waiting } = await reattachBlock(volumeId, detached, lease);
    const away = [...failed, ...waiting];
    return leave(result, step, `${detail}${away.length ? `; NOT put back: ${away.join('; ')}` : ''}`);
  };
  if (lostAt) return putBack('failed', 'fence', leaseLost(lostAt).message);
  if (refusals.length) return putBack('busy', 'fence', `a mount could not be detached (it converts once its sandbox stops): ${refusals.join('; ')}`);

  // 4: the final pass, from the head after the final commits, and the shared
  // copy's head stamp once it is written: what the flip checks again.
  let final: string;
  let copied: string | null;
  try {
    // Serialize with submitCommit before draining. Otherwise an API write
    // can enqueue a side commit after settle without changing the head.
    // Recovery removes the fence even if this worker dies before the flip.
    await db.transaction(async (tx: any) => {
      await tx.execute(sql`SELECT id FROM volumes WHERE id = ${volumeId} FOR NO KEY UPDATE`);
      await journalMove(tx, volumeId, lease);
    });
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
      const locked = await lockItsSandboxes(tx, volumeId, detached);
      const [v] = await tx.execute(sql`SELECT fs_type, sync_mode, head_commit_id, deleted_at, retention FROM volumes WHERE id = ${volumeId} FOR UPDATE`) as any[];
      if (!v || v.deleted_at) throw new Error('deleted meanwhile');
      if (v.fs_type !== 'block') throw new Error(`fs_type is ${v.fs_type}`);
      if (v.sync_mode !== 'drive') throw new Error('not_drive_mode: sync mode changed during conversion');
      // A PATCH gave it its own retention after the check (driveBlocker own_retention).
      if (v.retention != null) throw new Error('own_retention: the volume was given its own retention meanwhile');
      if (v.head_commit_id !== final) throw new Error('the head moved after the final pass');
      // Still this run's move: held to the commit (FOR UPDATE), so no other
      // move can claim the volume, nor empty its copy, before the flip lands.
      const [l] = await tx.execute(sql`SELECT 1 AS held FROM leader_lease
        WHERE scope = ${moveScope(volumeId)} AND holder = ${lease.holder} AND expires_at > now() FOR UPDATE`) as any[];
      if (!l) throw new Error('this run no longer holds the move lease');
      if (hooks.inFlip) await hooks.inFlip();
      await assertDeviceless(tx, volumeId, locked);
      // A shared volume does not grow on demand: it is made at the org's
      // volMaxGiB (service.ts createSharedfsVolume), and so is a drive that
      // becomes one, never smaller than it was.
      const gib = volLimits(vol.orgId).volMaxGiB;
      await tx.execute(sql`UPDATE volumes SET fs_type = 'sharedfs', size_gb = GREATEST(size_gb, ${gib}),
        max_bytes = GREATEST(COALESCE(max_bytes, size_gb::bigint * ${GIB}), ${gib}::bigint * ${GIB}), updated_at = now() WHERE id = ${volumeId}`);
      // Parked under a running sandbox: a disk its start had no room for, so no host has the share it becomes (deviceless).
      const noRoom = sql`${volumeMounts.state} = 'parked' AND EXISTS (SELECT 1 FROM sandboxes s WHERE s.id = ${volumeMounts.sandboxId} AND s.state = 'running')`;
      await tx.update(volumeMounts).set({ ...SHAREDFS_SHARE_COLUMNS, hostId: sql`CASE WHEN ${noRoom} THEN NULL ELSE ${volumeMounts.hostId} END`, updatedAt: new Date() })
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

// ── to block ───────────────────────────────────────────────────────────────

/** One block write (one upload commit) holds at most this many files, */
const BLOCK_BATCH_FILES = 500;
/** and at most this many 1 MiB blocks (a bigger file goes alone). */
const BLOCK_BATCH_BLOCKS = 4096;
/** Bytes of a batch held in memory between hashing and the upload; a file past HOLD_FILE is read again by range instead. */
const HOLD_BATCH = 64 * 1024 * 1024;
const HOLD_FILE = 8 * 1024 * 1024;
const MIB = 1024 * 1024;

/** The two sides a pass to block reads and writes; the engine passes the real ones, a test its fakes. */
export type BlockSides = {
  files: Pick<SfsFiles, 'list' | 'read'>;
  manifest?(vol: string, path: string, at: string, signal?: AbortSignal): Promise<{
    entry: SfsEntry; block_size?: number; blocks?: string[];
  }>;
  block: Pick<VolumeSide, 'list' | 'write'>;
  /** Removes and folders, as one commit on the block side; answers the new head. */
  mutate(ops: MutateOp[]): Promise<string>;
};

/** What a pass to block wrote, what the block volume could not take, and where both sides stand after it. */
export type BlockPassStats = PassStats & {
  /** The block head after the pass. */
  head: string;
  /** Each shared file's fingerprint as the pass read it: the next pass rewrites what changed since. */
  fps: Map<string, string>;
};

const sha256 = (b: Uint8Array) => new Bun.CryptoHasher('sha256').update(b).digest('hex');

async function sfsBytes(files: BlockSides['files'], volumeId: string, path: string, at: string | undefined, off: number, len: number): Promise<Uint8Array> {
  const res = await files.read(volumeId, `/${path}`, { at, off, len });
  const b = new Uint8Array(await res.arrayBuffer());
  if (b.byteLength !== len) throw new Error(`${path}: read ${b.byteLength} of ${len} bytes at ${off}`);
  return b;
}

/**
 * One file as a block write: its 1 MiB block hashes from one streamed read
 * at the pass's stamp, and its blocks (held when small, else read again by
 * range at the same stamp and checked against the hash).
 */
async function blockItem(files: BlockSides['files'], volumeId: string, at: string | undefined, e: TreeEntry, hold: { left: number }, signal?: AbortSignal): Promise<WriteItem> {
  const keep = e.size <= HOLD_FILE && hold.left >= e.size;
  if (keep) hold.left -= e.size;
  const blocks: string[] = [];
  const held: Uint8Array[] = [];
  let cur = new Uint8Array(Math.min(MIB, Math.max(1, e.size)));
  let fill = 0;
  let total = 0;
  const finish = () => {
    const b = cur.subarray(0, fill);
    blocks.push(sha256(b));
    if (keep) held.push(b);
    cur = new Uint8Array(MIB);
    fill = 0;
  };
  if (e.size > 0) {
    const res = await files.read(volumeId, `/${e.path}`, { at });
    const reader = res.body!.getReader();
    try {
      for (;;) {
        if (signal?.aborted) throw new Error('aborted');
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > e.size) throw new Error(`${e.path}: longer than its listed ${e.size} bytes`);
        let o = 0;
        while (o < value.byteLength) {
          const n = Math.min(MIB - fill, value.byteLength - o);
          cur.set(value.subarray(o, o + n), fill);
          fill += n; o += n;
          if (fill === MIB) finish();
        }
      }
    } finally {
      reader.releaseLock();
    }
    if (total !== e.size) throw new Error(`${e.path}: read ${total} of its listed ${e.size} bytes`);
    if (fill > 0) finish();
  }
  return {
    path: e.path, size: e.size, mtime: e.mtime, mode: perm(e.mode) ?? 0o644, blocks,
    block: async (k) => {
      if (keep) return held[k]!;
      const off = k * MIB;
      const b = await sfsBytes(files, volumeId, e.path, at, off, Math.min(MIB, e.size - off));
      if (sha256(b) !== blocks[k]) throw new Error(`${e.path}: block ${k} changed between two reads at one stamp`);
      return b;
    },
  };
}

// Stored SharedFS chunks and upload blocks use raw SHA-256. Missing
// chunks still go through the checked range reader. A short chunk in an
// extended file is implicitly zero-padded by SharedFS, so its stored hash
// can differ from the upload hash. Fall back before committing that plan.
class PaddedChunk extends Error {}
const ZERO_BLOCK = sha256(new Uint8Array(MIB));

async function byName(sides: BlockSides, id: string, at: string | undefined, e: TreeEntry, fp: string | undefined, signal?: AbortSignal): Promise<WriteItem | null> {
  if (!sides.manifest || !at || !fp || e.size <= HOLD_FILE || e.size > 128 * 1024 * MIB) return null;
  const m = await sides.manifest(id, `/${e.path}`, at, signal);
  // Older servers answer an ordinary stat.
  if (!m.blocks || m.block_size !== MIB || m.blocks.length !== Math.ceil(e.size / MIB)) return null;
  if (m.entry.fp !== fp || Number(m.entry.size) !== e.size) throw new Error(`${e.path}: changed at a pinned stamp`);
  const blocks = m.blocks.map((sha, k) => {
    if (sha === '') {
      const len = Math.min(MIB, e.size - k * MIB);
      return len === MIB ? ZERO_BLOCK : sha256(new Uint8Array(len));
    }
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error(`${e.path}: invalid chunk digest`);
    return sha;
  });
  return {
    path: e.path, size: e.size, mtime: e.mtime, mode: perm(e.mode) ?? 0o644, blocks,
    async block(k) {
      const off = k * MIB;
      const b = await sfsBytes(sides.files, id, e.path, at, off, Math.min(MIB, e.size - off));
      if (sha256(b) !== blocks[k]) throw new PaddedChunk();
      return b;
    },
  };
}

/** Files in write batches, in path order. */
function blockBatches(files: TreeEntry[]): TreeEntry[][] {
  const out: TreeEntry[][] = [];
  let cur: TreeEntry[] = [];
  let blocks = 0;
  for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    const n = Math.ceil(f.size / MIB);
    if (cur.length && (cur.length >= BLOCK_BATCH_FILES || blocks + n > BLOCK_BATCH_BLOCKS)) { out.push(cur); cur = []; blocks = 0; }
    cur.push(f);
    blocks += n;
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * One pass to block: make the block side's head hold the shared volume as
 * of stamp `at` (undefined: now). Both trees are listed and compared
 * (planTree); a file is also rewritten when `force` names it (a later pass:
 * its fingerprint changed since the previous pass read it). Removes and new
 * folders go in one commit, files in upload commits of up to
 * BLOCK_BATCH_FILES, each with its mtime and permission bits. Restore
 * links and directories after children; refuse unsupportable entries
 * before mutating the destination. `guard.check` runs
 * before each write.
 */
export async function blockPass(volumeId: string, sides: BlockSides, head: string, at: string | undefined,
  force: ((path: string, fp: string) => boolean) | null, parallel: number, guard: Guard = NO_GUARD, frozen = false): Promise<BlockPassStats> {
  const t0 = Date.now();
  const [shr, blk] = await Promise.all([
    // During catch-up .pt-put-* can be a genuine upload in progress. Only
    // the fenced listing must prove there are no filtered upload names.
    retrying(() => sides.files.list(volumeId, { path: '/', at, recursive: true, conversion: frozen, max: MAX_ENTRIES })),
    retrying(() => sides.block.list(head, MAX_ENTRIES)),
  ]);
  const fps = new Map<string, string>();
  const forced = new Set<string>();
  const inodes = new Set<string>();
  for (const e of shr.entries) {
    if (e.type !== 'dir') {
      // The decimal ino in fp is exact even for 64-bit values above 2^53.
      const ino = e.fp?.match(/^(\d+)\./)?.[1] ?? String(e.ino);
      if (inodes.has(ino)) throw new Error(`cannot convert hard-linked path ${e.path}`);
      inodes.add(ino);
    }
    if (e.path === '/lost+found' || (e.mode & 0o6000)) throw new Error(`cannot preserve path or set-id bits for ${e.path}`);
    if (e.type !== 'file') continue;
    const p = fromSfs(e).path;
    fps.set(p, e.fp);
    // Only a completed pass in this run proves a fingerprint matches the
    // destination. Never infer this from times on a retained block head.
    if (!force || !e.fp || force(p, e.fp)) forced.add(p);
  }
  const plan = planTree(shr.entries.map(fromSfs), blk.map(fromVol), forced);
  if (plan.skipped.length) throw new Error(`cannot convert unsupported entry ${plan.skipped[0]!.path}`);
  for (const l of plan.links) if (!l.target) throw new Error(`missing symlink target for ${l.path}`);
  const out: BlockPassStats = {
    files: plan.files.length, bytes: 0, adopted: 0, links: plan.links.length, dirs: plan.dirs.length, removed: plan.removes.length, skipped: plan.skipped.length,
    ms: 0, listMs: Date.now() - t0, filesMs: 0, head, fps,
  };
  const ops: MutateOp[] = [
    ...plan.removes.map((p): MutateOp => ({ op: 'remove', path: p, recursive: true })),
    ...plan.dirs.map((d): MutateOp => ({ op: 'mkdirs', path: d.path })),
  ];
  const apply = async (ops: MutateOp[]) => {
    for (let i = 0; i < ops.length; i += 1000) {
      guard.check();
      out.head = await retrying(() => sides.mutate(ops.slice(i, i + 1000)), guard.check);
    }
  };
  await apply(ops);
  const tf = Date.now();
  for (const batch of blockBatches(plan.files)) {
    guard.check();
    const hold = { left: HOLD_BATCH };
    const items: WriteItem[] = new Array(batch.length);
    const stamp = at ?? shr.stamp ?? undefined;
    const named = new Set<number>();
    const fetched = new Set<number>();
    const stream = (e: TreeEntry) => retrying(() => blockItem(sides.files, volumeId, stamp, e, hold, guard.signal), guard.check);
    await pool(batch.map((e, i) => [e, i] as const), parallel, async ([e, i]) => {
      const item = await retrying(() => byName(sides, volumeId, stamp, e, fps.get(e.path), guard.signal), guard.check);
      if (item) {
        named.add(i);
        items[i] = { ...item, block: (k) => { fetched.add(i); return item.block!(k); } };
      } else items[i] = await stream(e);
    });
    guard.check();
    let committing = false;
    const write = () => sides.block.write(out.head, items, async () => { committing = true; });
    const done = await write().catch(async (err) => {
      if (committing || !named.size || !(err instanceof PaddedChunk || (err instanceof GatewayError && err.status === 400))) throw err;
      guard.check();
      await pool([...named], parallel, async (i) => { items[i] = await stream(batch[i]!); });
      named.clear();
      guard.check();
      return write();
    });
    for (const i of named) if (!fetched.has(i)) out.adopted++;
    if (done === 'head_moved') throw new Error('the block head moved under the pass: something else wrote the block side');
    out.head = done.commitId;
    out.bytes += batch.reduce((a, e) => a + e.size, 0);
  }
  // Upload and symlink creation touch their parents. Restore directories
  // deepest-first only after all children are in place. An older gateway
  // must reject the new operation rather than silently default mode 000.
  await apply([
    ...plan.links.map((e): MutateOp => ({ op: 'restore_symlink', path: e.path, target: e.target!, mtime: e.mtime })),
    ...plan.files.filter((e) => perm(e.mode) === 0).map((e): MutateOp => ({ op: 'restore_attrs', path: e.path, mode: 0, mtime: e.mtime })),
    ...plan.dirAttrs.map((e): MutateOp => ({ op: 'restore_attrs', path: e.path, mode: perm(e.mode)!, mtime: e.mtime })),
  ]);
  out.filesMs = Date.now() - tf;
  out.ms = Date.now() - t0;
  return out;
}

/** The pass's sides for a volume: its shared namespace through the file API, its block history through the gateway. */
function blockSides(vol: VolumeRecord): BlockSides {
  const asBlock = { ...vol, fsType: 'block' } as VolumeRecord;
  return {
    files: sfsFiles,
    async manifest(id, path, at, signal) {
      const response = await callSharedFiles('GET', id, 'stat', { path, at, blocks: true }, { signal });
      return response.json() as ReturnType<NonNullable<BlockSides['manifest']>>;
    },
    block: gatewayVolumeSide(vol.id, vol.orgId, AUTHOR),
    async mutate(ops) {
      await mutateFiles(asBlock, AUTHOR, ops);
      const v = await loadVol(vol.id);
      if (!v?.headCommitId) throw new Error('the block head is gone');
      return v.headCommitId;
    },
  };
}

/**
 * The block size class the shared volume's content needs (vol/grow.ts
 * classFor), from what the metadata service counts: null with why when it
 * does not fit the org's largest block volume.
 */
async function blockClass(vol: VolumeRecord): Promise<{ gib: number; bytes: number; files: number } | { tooLarge: string }> {
  const m = await sfsMeter(vol.id, 10_000);
  const { volNewGiB, volMaxGiB } = volLimits(vol.orgId);
  const gib = classFor(Number(m.bytes), Number(m.files), volNewGiB, volMaxGiB);
  if (gib === null) return { tooLarge: `it holds ${m.bytes} bytes in ${m.files} entries, more than a ${volMaxGiB} GiB Disk of this organization takes` };
  return { gib, bytes: Number(m.bytes), files: Number(m.files) };
}

/**
 * Move a shared volume to block, in place: the same row, id, name and mount
 * paths. Its block history is the one it had before it became shared (a
 * converted drive: head_commit_id kept naming it), or, for a volume created
 * shared, a new one that starts empty (service.ts addBlockHead).
 *
 *   1. size   the shared side's bytes and files pick the block size class
 *             (grow.ts classFor); a volume past the org's largest block
 *             volume stops here (too_large). The image is made (a new
 *             history) or grown to that class before the first byte.
 *   2. copy   passes of the shared tree onto the block head (blockPass)
 *             while every sandbox keeps writing to the shared volume, until
 *             a pass is small. A pass is a reconcile of two listings, so a
 *             rerun resumes. On a converted drive the first pass also
 *             rewrites the shared files newer than its block head.
 *   3. fence  the running sandboxes' shared attachments come off, each
 *             mount point sealed at once (the guest agent unseals a share's
 *             mount point as it goes). A busy mount refuses: the ones that
 *             came off are put back and the volume stays shared.
 *   4. final  the last pass, from the shared head after the fence, forcing
 *             what changed since the previous pass read it.
 *   5. flip   the shared copy is still what the final pass read (no write
 *             through the file API, the S3 API or a mount outside a sandbox
 *             landed since), then one transaction: the move lease still
 *             held, the block head still the final pass's, fs_type 'block',
 *             size_gb and max_bytes the head image's size, the mount rows
 *             private again; then each detached sandbox gets its block mount
 *             back at the same path.
 *
 * Restore symlinks and directory permissions and timestamps after uploads.
 * Refuse hard-linked entries instead of flattening them. The file API does
 * not carry ownership or extended attributes.
 *
 * Under the volume's move lease, as a move: a move back and a move (or two
 * moves back) of one volume never run at once; the second stops at the
 * check (busy). A move back that a move's failed attach starts runs under
 * that move's lease (`held`).
 */
export async function rollbackDrive(volumeId: string, hooks: Hooks = {}, held?: MoveLease): Promise<D2sOutcome> {
  const t0 = Date.now();
  const log = hooks.log ?? ((s: string) => console.log(s));
  if (held) return rollbackLeased(volumeId, hooks, held, t0, log);
  const claimed = await claimOrBusy(volumeId, hooks, t0, log, 'rollback ');
  if ('result' in claimed) return claimed;
  return withRecovery(volumeId, claimed.lease, () => rollbackLeased(volumeId, hooks, claimed.lease, t0, log));
}

async function rollbackLeased(volumeId: string, hooks: Hooks, lease: MoveLease, t0: number, log: (s: string) => void): Promise<D2sOutcome> {
  const parallel = Math.max(1, Math.min(16, hooks.parallel ?? 8));
  let vol = await loadVol(volumeId);
  const out: D2sOutcome = { volumeId, orgId: vol?.orgId, result: 'rolled_back', passes: [] };
  const stop = (result: D2sOutcome['result'], step: string, detail: string) => {
    Object.assign(out, { result, step, detail, totalMs: Date.now() - t0 });
    log(`[drive-to-shared] rollback ${volumeId}: ${result} at ${step}: ${detail}`);
    return out;
  };
  if (!vol) return stop('blocked', 'check', 'no such volume');
  if (vol.fsType !== 'sharedfs') return { ...out, result: 'already', totalMs: Date.now() - t0 };
  const blocked = await rollbackCheck(vol);
  if (blocked) return stop('blocked', 'check', blocked.detail);
  const guard: Guard = { check: () => { const why = lease.lost(); if (why) throw leaseLost(why); }, signal: lease.signal };

  // 1: the block side's size, and its history.
  const born = !vol.headCommitId;
  try {
    const source = vol;
    const want = await retrying(() => blockClass(source));
    if ('tooLarge' in want) return stop('blocked', 'check', `too_large: ${want.tooLarge}`);
    guard.check();
    if (born) {
      vol = await (await import('./service')).addBlockHead(vol, want.gib, AUTHOR);
    } else {
      const head = await commitById(vol.headCommitId!);
      if (head && Number(head.sizeBytes) < want.gib * GIB) {
        await (await import('./service')).growHeadTo({ ...vol, fsType: 'block' } as VolumeRecord, want.gib * GIB);
        vol = (await loadVol(volumeId)) ?? vol;
      }
    }
  } catch (e: any) {
    return stop('failed', 'size', e?.message ?? String(e));
  }
  const sides = blockSides(vol);
  let fps: Map<string, string> | null = null;
  let headNow = vol.headCommitId!;
  const pass = async (at: string | undefined, frozen = false) => {
    guard.check();
    const prev = fps;
    const force = prev ? (p: string, fp: string) => prev.get(p) !== fp : null;
    const s = await blockPass(volumeId, sides, headNow, at, force, parallel, guard, frozen);
    // The counters only: an outcome is kept (admin batches), a pass's per-file maps are not.
    const { fps: _f, head: _h, ...counts } = s;
    out.passes!.push(counts);
    fps = s.fps;
    headNow = s.head;
    log(`[drive-to-shared] rollback ${volumeId}: pass ${out.passes!.length} at ${at ?? 'now'}: ${s.files} files (${s.bytes} B), ${s.dirs} dirs, ${s.removed} removed, ${s.links} links, ${s.ms} ms`);
    return s;
  };
  try {
    // 2: copy and catch up while the shared writers write.
    for (let i = 0; i < MAX_PASSES; i++) {
      const at = (await retrying(() => sfsFiles.head(volumeId))) ?? undefined;
      const s = await pass(at);
      if (i > 0 && s.files <= SMALL_PASS) break;
      if (i === 0 && s.files === 0 && s.removed === 0 && s.dirs === 0) break;
    }
  } catch (e: any) {
    // Nothing flipped: the volume is shared as it was; what was written stays on the block side for the next run.
    return stop('failed', 'copy', e?.message ?? String(e));
  }

  // 3: fence the shared writers.
  const lostAtFence = lease.lost();
  if (lostAtFence) return stop('failed', 'fence', leaseLost(lostAtFence).message);
  const rows = await liveRows(volumeId);
  const incompatible = incompatibleSlot(rows);
  if (incompatible) return stop('blocked', 'fence', incompatible.detail);
  const other = rows.filter((r) => !deviceless(r) && !switchable(r));
  if (other.length) return stop('busy', 'fence', `mounts not settled: ${named(other)}`);
  const tFence = Date.now();
  const detached: Slot[] = [];
  const refusals: string[] = [];
  for (const r of rows.filter(switchable)) {
    const d = await detach(r, volumeId, lease);
    if (!d.ok) { refusals.push(`${r.sandbox_id}:${r.mount_path}: ${d.code} ${d.detail}`); continue; }
    detached.push(slotOf(r));
    // The guest agent unseals a share's mount point as it comes off: sealed
    // again at once, so the pause until the block mount is back refuses
    // writes (the gap between the two is the one window a move back has).
    const why = await seal(r.sandbox_id, r.mount_path);
    if (why) refusals.push(`${r.sandbox_id}:${r.mount_path}: ${why}`);
  }
  if (refusals.length) {
    return stop('busy', 'fence', `a mount could not be detached (it converts once its sandbox stops): ${refusals.join('; ')}`);
  }

  // 4: the final pass, from the shared head after the fence.
  let finalAt: string | null;
  try {
    await db.transaction((tx: any) => journalMove(tx, volumeId, lease));
    await sfsConversionFence(volumeId, true, () => lease.renew());
    finalAt = await retrying(() => sfsFiles.head(volumeId));
    await pass(finalAt ?? undefined, true);
  } catch (e: any) {
    return stop('failed', 'final', e?.message ?? String(e));
  }

  // 5: flip. The shared copy is still what the final pass read: a write
  // through the file API, the S3 API or a mount outside a sandbox since
  // then would be lost by the flip, so it refuses it (as convertDrive's
  // check of its copy; a head stamp moves with any volume's commit on a
  // PostgreSQL store, so the volume's own log decides).
  try {
    guard.check();
    const now = await retrying(() => sfsFiles.head(volumeId));
    if (now !== finalAt) {
      const ch = finalAt && now ? await retrying(() => sfsChanges(volumeId, finalAt!, now)) : null;
      if (!ch || ch.changed || ch.deleted || ch.truncated) {
        const what = ch ? `: ${ch.changed} changed, ${ch.deleted} deleted${ch.truncated ? ', not all counted' : ''}` : '';
        throw new Error(`the shared volume changed after the final pass (head ${finalAt ?? 'none'}, now ${now ?? 'none'}${what})`);
      }
    }
    if (hooks.beforeFlip) await hooks.beforeFlip();
    await db.transaction(async (tx: any) => {
      const [l] = await tx.execute(sql`SELECT 1 AS held FROM leader_lease
        WHERE scope = ${moveScope(volumeId)} AND holder = ${lease.holder} AND expires_at > now() FOR UPDATE`) as any[];
      if (!l) throw new Error('this run no longer holds the move lease');
      const locked = await lockItsSandboxes(tx, volumeId);
      const [v] = await tx.execute(sql`SELECT fs_type, head_commit_id, deleted_at FROM volumes WHERE id = ${volumeId} FOR UPDATE`) as any[];
      if (!v || v.deleted_at) throw new Error('deleted meanwhile');
      if (v.fs_type !== 'sharedfs') throw new Error(`fs_type is ${v.fs_type}`);
      if (v.head_commit_id !== headNow) throw new Error('the block head moved after the final pass');
      if (hooks.inFlip) await hooks.inFlip();
      await assertDeviceless(tx, volumeId, locked);
      // A block volume's size is its head image's (createVolume, growHead).
      await tx.execute(sql`UPDATE volumes SET fs_type = 'block', sync_mode = 'drive',
        size_gb = CEIL(c.size_bytes::numeric / ${GIB})::int, max_bytes = c.size_bytes, updated_at = now()
        FROM volume_commits c WHERE volumes.id = ${volumeId} AND c.id = ${headNow}`);
      // A boot turns a node row of a block volume private on its own (mounts.ts); written here too so the rows read right.
      await tx.update(volumeMounts).set({ shareRequested: null, shareEffective: null, replicaId: null, shareFallbackReason: null, updatedAt: new Date() })
        .where(and(eq(volumeMounts.volumeId, volumeId), isNull(volumeMounts.unmountedAt)));
      // A one-writer mount that ended before the volume was shared may still have a save on a lost host. Anybody may have
      // had the volume since, and no mount need say so (a share names no version): its own row does, for good (commits.ts keptLateSave).
      await tx.update(volumeMounts).set({ shareEffective: 'node', updatedAt: new Date() })
        .where(and(eq(volumeMounts.volumeId, volumeId), isNotNull(volumeMounts.unmountedAt), or(eq(volumeMounts.mountPath, '/'), eq(volumeMounts.exclusive, true))));
    });
  } catch (e: any) {
    return stop('failed', 'flip', e?.message ?? String(e));
  }
  const { failed, waiting } = await reattachBlock(volumeId, detached, lease);
  const away = [...failed, ...waiting];
  out.liveMounts = detached.length - away.length;
  out.pauseMs = detached.length ? Date.now() - tFence : 0;
  out.totalMs = Date.now() - t0;
  if (away.length) return stop('failed', 'reattach', `moved back to block, but NOT put back: ${away.join('; ')}`);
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
