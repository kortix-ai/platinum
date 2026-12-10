// Saved browser profiles: a browser's cookies and localStorage under a name,
// which later browsers start from already signed in.
//
// The whole feature is this module and the in-guest script it runs
// (profileGuest.ts). It owns:
//   - the stored format: Playwright's storageState JSON (cookies + origins'
//     localStorage), checked here on every way in, so a file Playwright wrote
//     uploads as is and a download is one Playwright reads;
//   - the seal: the state is a credential (live session cookies get past 2FA),
//     so it is only ever at rest as secrets.ts AES-256-GCM with an AAD naming
//     the org and the profile, and never logged;
//   - capture from a running browser and load into a starting one, both inside
//     the guest against Chromium's own DevTools endpoint;
//   - export: a profile made or marked non-exportable (`exportable: false`, a
//     "sealed profile" to the API) still loads, saves and uploads, but its
//     state never leaves through a download, whoever asks. The mark is one way.
//     A browser that holds a sealed profile's state is marked too (browsers.sealed_at,
//     never cleared): one created from it, given it by load-profile, saved into
//     a sealed profile, or whose profile is sealed later. It saves only into
//     sealed profiles, and its sandbox refuses every route that reads its disk
//     (sealedSandbox.ts), so that state is never copied out and downloaded.
//     Only a browser with restricted CDP takes a sealed profile's state (a
//     full-CDP client reads every cookie): a create from one is restricted, and
//     load-profile and a save into one need a restricted browser the sandbox API
//     never reached (markSealedHolder);
//   - full profiles (`format: "full"`): the whole Chromium user-data-dir instead
//     of a storageState, kept as sealed tar.zst versions in object storage
//     (profileArchive.ts, profileArchiveStore.ts), captured and loaded by
//     stopping Chromium in the guest (profileArchiveGuest.ts). A sealed full
//     profile is never downloaded either;
//   - the holder (`exclusive_browser_id`, profileLease.ts): a browser created
//     with `persist: true` (or `exclusive: true`) holds its profile until it is
//     deleted; a persist one saves into it at every stop (persist.ts runs that
//     save through persistSave here). Another browser's save into a held
//     profile is refused; uploads and rollbacks stay the owner's to make;
//   - load into a running browser (load-profile): its Chromium starts again on
//     the profile's directory (a full profile) or on an empty one the state is
//     then loaded into, so nothing of what it held before is left.
//   - the pinned machine (fingerprint.ts Machine): the first save from a
//     browser records the machine that browser presents (seed and platform), and
//     every browser started from the profile presents it, so a site sees the
//     login come back on the device it was made on whatever
//     browsers.default_platform says later. Sealed or not, the same.
// browsers/service.ts knows only that a create may carry a step to run before
// the browser is handed out (prepare).
//
// Profiles are org-owned and any region's browser may load one, so the table
// is global (db/ownership.ts) and every read and write goes through dbGlobal:
// a region never waits on replication to see a profile saved elsewhere.

import { ulid } from 'ulid';
import { z } from 'zod';
import { and, count, desc, eq, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { isUniqueViolation, pgConstraintName } from '../db/pgErrors';
import { orgScope } from '../api/_helpers';
import { decryptWithAad, encryptWithAad } from '../secrets';
import { browserAccountsEnabled } from '../config';
import { deletePath, execInvm, maxWriteFilePayloadBytes, readFileStream, writeFile } from '../invmAgent';
import type { AuthCtx } from '../auth';
import { browserProfiles, browsers, sealedProfileTombstones } from './schema';
import { type Metadata, metadataView, metadataWhere } from './metadata';
import { CHROME_FULL_VERSION, parseMachine, type Machine } from './fingerprint';
import {
  ArchiveError, ArchiveInspector, PRUNED, PROFILE_CHROMIUM_NEWER, archiveAad, archiveLimits, decryptStream, encryptStream,
  newDataKey, openDataKey, prunePatterns, refuseDowngrade, sealDataKey, type ArchiveFacts, type ArchiveVersion,
} from './profileArchive';
import { archiveObjectKey, profileArchiveStore, type ProfileArchiveStore } from './profileArchiveStore';
import { archiveCaptureCmd, archiveLoadCmd, archiveWipeCmd, releaseHoldCmd } from './profileArchiveGuest';
import { CDP_PROBE_EXEC_SLACK_MS, cdpProbeCmd, cdpProbeOk } from './image';
import { BrowserError, browserMachine, cutSealedFullCdp, getBrowser } from './service';
import { CDP_READY_TIMEOUT_MS, PROFILE_DIR } from './image';
import { SEALED_NEEDS_RESTRICTED, browserSandboxSealed, noteSealedSandbox, sealedNeedsRestrictedMessage } from './sealedSandbox';
import { captureCmd, loadCmd } from './profileGuest';
import { sealedExtensionRefusal } from './extensions';
import { type ProfileUsage, profileUsage } from './usage';
import { PROFILE_IN_USE, checkNotHeld, mayWrite, profileInUse, releaseByOwner } from './profileLease';
import { MAX_PROFILE_ORIGINS } from './profileGuest';
import { BROWSER_UNLOCKED } from './unlocked';
import { UNLOCKED_ENV } from './image';
import { sandboxes } from '../db/schema';

/** Largest state a profile holds, as stored JSON. Under the /v1 JSON cap and the exec output cap. */
export const MAX_PROFILE_STATE_BYTES = 4 * 1024 * 1024;
/** Capture or load of a few hundred origins, one empty page each. */
export const GUEST_STEP_TIMEOUT_MS = 60_000;

type Row = typeof browserProfiles.$inferSelect;

const notFound = () => new BrowserError(404, 'not_found', 'browser profile not found');
const tooLarge = (bytes: number) => new BrowserError(413, 'payload_too_large',
  `the profile state is ${bytes} bytes, over the ${MAX_PROFILE_STATE_BYTES} bytes a profile holds`);
/** The code a non-exportable profile answers a download, or an attempt to make it exportable again, with. */
export const PROFILE_SEALED = 'profile_sealed';
const notExportable = () => new BrowserError(403, PROFILE_SEALED,
  'this profile is sealed (exportable: false): it loads into browsers and takes saves and uploads, but its state is never downloaded');
const sealedForGood = () => new BrowserError(409, PROFILE_SEALED,
  'a sealed profile stays sealed: exportable cannot be set back to true');

// ── format ──────────────────────────────────────────────────────────────────

const Cookie = z.object({
  name: z.string(),
  value: z.string(),
  domain: z.string().min(1),
  path: z.string().min(1).default('/'),
  // Seconds since the epoch; -1 = a session cookie.
  expires: z.number().default(-1),
  httpOnly: z.boolean().default(false),
  secure: z.boolean().default(false),
  sameSite: z.enum(['Strict', 'Lax', 'None']).default('Lax'),
}).refine((c) => c.sameSite !== 'None' || c.secure, { message: 'a SameSite=None cookie must be secure' });

const Origin = z.object({
  origin: z.string().refine((o) => {
    try { const u = new URL(o); return /^https?:$/.test(u.protocol) && u.origin === o; } catch { return false; }
  }, { message: 'must be an http(s) origin such as https://example.com' }),
  localStorage: z.array(z.object({ name: z.string(), value: z.string() })),
});

const StorageState = z.object({
  cookies: z.array(Cookie).default([]),
  origins: z.array(Origin).default([]),
});
export type StorageState = z.infer<typeof StorageState>;

/** The one gate every state passes before it is stored: upload and capture alike. Only cookies
 *  and localStorage, each key named above: nothing else of a browser's profile (its Preferences,
 *  and with them the hosts whose certificate warning someone passed) rides in a saved profile
 *  into a new browser, restricted or not. */
export function normalize(input: unknown): { state: StorageState; json: string } {
  const parsed = StorageState.safeParse(input);
  if (!parsed.success) {
    throw new BrowserError(400, 'bad_request', 'not a storage state: ' + parsed.error.issues.slice(0, 3)
      .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  }
  const state = { ...parsed.data, origins: parsed.data.origins.filter((o) => o.localStorage.length) };
  // A load opens one page per origin inside its step time; a capture never keeps more than this.
  if (state.origins.length > MAX_PROFILE_ORIGINS) {
    throw new BrowserError(400, 'bad_request',
      `the profile state has localStorage for ${state.origins.length} origins, over the ${MAX_PROFILE_ORIGINS} a profile holds`);
  }
  const json = JSON.stringify(state);
  const bytes = Buffer.byteLength(json);
  if (bytes > MAX_PROFILE_STATE_BYTES) throw tooLarge(bytes);
  return { state, json };
}

// ── seal ────────────────────────────────────────────────────────────────────

export const PROFILE_AAD_DOMAIN = 'pt.browser_profile.v1';

/** `uint32be(len) || utf8(field)` per field: the row a ciphertext belongs to. */
function profileAad(orgId: string, profileId: string): Buffer {
  return Buffer.concat([PROFILE_AAD_DOMAIN, 'AES-256-GCM', orgId, profileId].map((s) => {
    const body = Buffer.from(s, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length, 0);
    return Buffer.concat([len, body]);
  }));
}

const openState = (row: Row): string =>
  row.stateEnc ? decryptWithAad(row.stateEnc, profileAad(row.orgId, row.id)) : '{"cookies":[],"origins":[]}';

// ── store ───────────────────────────────────────────────────────────────────

/** The pinned machine as reads show it: its platform only; null until a browser saves into it. */
function machineView(r: Row): { platform: Machine['platform'] } | null {
  const m = parseMachine(r.fingerprint);
  return m ? { platform: m.platform } : null;
}

/** A kept version as reads show it: never its object key or its sealed data key. */
function archiveView(a: ArchiveVersion) {
  return {
    version: a.version, bytes: a.bytes, unpacked_bytes: a.unpacked_bytes, files: a.files,
    chromium_version: a.chromium_version, sha256: a.sha256, source: a.source, browser_id: a.browser_id, saved_at: a.saved_at,
  };
}
const currentArchive = (r: Row): ArchiveVersion | null =>
  r.archiveVersion === null ? null : r.archives.find((a) => a.version === r.archiveVersion) ?? null;

function view(r: Row) {
  const current = currentArchive(r);
  return {
    id: r.id, name: r.name, format: r.format,
    cookie_count: r.cookieCount, origins: r.origins, state_bytes: r.stateBytes,
    archive: current ? archiveView(current) : null,
    exportable: r.exportable, metadata: metadataView(r.metadata), fingerprint: machineView(r),
    // The caller's own id for the profile (createProfile); null when none was given.
    external_id: r.externalId ?? null,
    // The browser holding the profile (a create with persist: true or exclusive: true, profileLease.ts); null when none.
    exclusive_browser_id: r.exclusiveBrowserId ?? null,
    saved_at: r.savedAt?.toISOString() ?? null,
    created_at: r.createdAt.toISOString(), updated_at: r.updatedAt.toISOString(),
  };
}
export type ProfileView = ReturnType<typeof view>;

async function load(auth: AuthCtx, id: string): Promise<Row> {
  const [r] = await dbGlobal.select().from(browserProfiles)
    .where(and(eq(browserProfiles.id, id), orgScope(auth, browserProfiles))).limit(1);
  if (!r) throw notFound();
  return r;
}

/** `writer`: the browser saving (null for an upload). A browser's save goes in only while no other
 *  browser holds the profile (profileLease.ts), checked in the same statement that writes.
 *  `machine`: the saving browser's (a save; none for an upload). It pins the profile only when
 *  nothing pinned it yet, in the same write as the state, so a profile never holds a login
 *  without the machine it came from once a browser has saved into it. */
async function store(row: Row, state: StorageState, json: string, writer: string | null = null, machine: Machine | null = null): Promise<ProfileView> {
  const now = new Date();
  // A storage state goes into a state profile, or a full one that holds nothing yet (it becomes a state profile).
  const [r] = await dbGlobal.update(browserProfiles).set({
    stateEnc: encryptWithAad(json, profileAad(row.orgId, row.id)), format: 'state',
    stateBytes: Buffer.byteLength(json), cookieCount: state.cookies.length,
    origins: state.origins.map((o) => o.origin), savedAt: now, updatedAt: now,
    ...(machine ? { fingerprint: sql`coalesce(${browserProfiles.fingerprint}, ${JSON.stringify(machine)}::jsonb)` } : {}),
  }).where(and(eq(browserProfiles.id, row.id), or(eq(browserProfiles.format, 'state'), isNull(browserProfiles.archiveVersion)),
    writer ? mayWrite(writer) : undefined)).returning();
  if (r) return view(r);
  const [cur] = await dbGlobal.select().from(browserProfiles).where(eq(browserProfiles.id, row.id)).limit(1);
  if (!cur) throw notFound();
  if (writer && cur.exclusiveBrowserId && cur.exclusiveBrowserId !== writer) throw profileInUse(cur.exclusiveBrowserId);
  throw formatMismatch('full');
}

const exists = async (id: string) =>
  (await dbGlobal.select({ id: browserProfiles.id }).from(browserProfiles).where(eq(browserProfiles.id, id)).limit(1)).length > 0;

// ── the lease (profileLease.ts) ─────────────────────────────────────────────

/** The owner takes the profile back (DELETE /v1/browsers/profiles/:id/lease), whoever holds it. */
export async function releaseProfileLease(auth: AuthCtx, id: string): Promise<ProfileView> {
  const row = await load(auth, id);
  const r = await releaseByOwner(row.id);
  if (!r) throw notFound();
  return view(r);
}

// ── the seal, carried by a browser ──────────────────────────────────────────

const sealedBrowser = () => new BrowserError(409, PROFILE_SEALED,
  'this browser holds a sealed profile\'s state (exportable: false): it saves only into sealed profiles, so that state is never downloaded');

/** Whether a browser holds a sealed profile's state: marked, or started from a profile sealed since
 *  (marked then). By id alone (ids are unique): an admin key reaches every org's browsers. */
async function browserSealed(browserId: string): Promise<boolean> {
  const [b] = await db.select({ sealedAt: browsers.sealedAt, sandboxId: browsers.sandboxId }).from(browsers).where(eq(browsers.id, browserId)).limit(1);
  if (!b) return false;
  return !!b.sealedAt || (!!b.sandboxId && await browserSandboxSealed(b.sandboxId));
}

/** A browser that holds a sealed profile's state saves only into a sealed profile. */
async function refuseSealedInto(row: Row, browserId: string): Promise<void> {
  if (row.exportable && await browserSealed(browserId)) throw sealedBrowser();
}

/** The extension rule of a sealed profile, for the ways a browser comes to hold its state after its
 *  create: a browser that carries an extension a sealed profile's create would refuse (extensions.ts
 *  sealedExtensionRefusal) neither loads it, nor saves into it, nor persists into it. One read, and
 *  only for a sealed profile. */
export async function refuseUnsafeExtensions(row: Row, browserId: string): Promise<void> {
  if (row.exportable) return;
  const [b] = await db.select({ extensions: browsers.extensions }).from(browsers)
    .where(and(eq(browsers.id, browserId), eq(browsers.orgId, row.orgId))).limit(1);
  const why = await sealedExtensionRefusal(row.orgId, b?.extensions);
  if (why) throw new BrowserError(409, 'extension_not_allowed', why);
}

/**
 * Mark a browser as holding a sealed profile's state, for good: before anything of the profile reaches it
 * (load-profile), or anything of it reaches the profile (a save into a sealed profile). Only a browser that
 * can be vouched for is marked, and so takes part:
 *   - its CDP is restricted (sealedSandbox.ts SEALED_NEEDS_RESTRICTED): a full-CDP client reads every cookie;
 *   - the sandbox API never reached its guest (sandbox_touched_at, sealedSandbox.ts): a process, a snapshot
 *     or an exposure made before the mark would outlive it, and read the profile through Chromium, or hold
 *     a copy of what was saved. Only a browser created since touches are recorded (pristine_at) can be
 *     vouched for.
 * One statement, against the gate's own (which touches only an unsealed browser), so a touch and this mark
 * never both win. A browser marked at its create from a sealed profile meets both by construction.
 */
async function markSealedHolder(browserId: string, how: 'load' | 'save'): Promise<void> {
  const rows = await db.update(browsers).set({ sealedAt: sql`COALESCE(${browsers.sealedAt}, now())` })
    .where(and(eq(browsers.id, browserId), eq(browsers.cdpAccess, 'restricted'), isNotNull(browsers.pristineAt), isNull(browsers.sandboxTouchedAt)))
    .returning({ sandboxId: browsers.sandboxId });
  if (!rows.length) {
    const [b] = await db.select({ cdpAccess: browsers.cdpAccess, pristineAt: browsers.pristineAt }).from(browsers).where(eq(browsers.id, browserId)).limit(1);
    if (b && b.cdpAccess !== 'restricted') throw new BrowserError(409, SEALED_NEEDS_RESTRICTED, sealedNeedsRestrictedMessage(how));
    const rule = how === 'load' ? 'a sealed profile loads only into a browser the sandbox API never reached'
      : 'only a browser the sandbox API never reached saves into a sealed profile';
    throw new BrowserError(409, PROFILE_SEALED, b && !b.pristineAt
      ? `this browser predates the check that ${rule}, so it cannot be vouched for: create a new browser for sealed profiles`
      : 'this browser\'s sandbox was used through the sandbox API (exec, files, a terminal, a snapshot, an exposure), and what that left could read the profile: '
        + `${rule}. ${how === 'load' ? 'Create a browser from it instead' : 'Create a browser from the profile (or with cdp_access "restricted") and save that one'}`);
  }
  for (const r of rows) noteSealedSandbox(r.sandboxId);
}

/** Mark this region's live browsers started from a profile that was just sealed. One with full CDP
 *  keeps it (fixed at create), so every URL minted for it is cut off now (service.ts cutSealedFullCdp). */
async function markBrowsersOf(row: Row): Promise<void> {
  const rows = await db.execute(sql`
    UPDATE browsers b SET sealed_at = now() FROM sandboxes s
     WHERE s.id = b.sandbox_id AND b.org_id = ${row.orgId} AND b.sealed_at IS NULL AND b.deleted_at IS NULL
       AND (b.profile_id = ${row.id} OR s.metadata ->> 'browser_profile_id' = ${row.id})
    RETURNING b.sandbox_id, b.cdp_access`) as unknown as { sandbox_id: string | null; cdp_access: string | null }[];
  for (const r of rows) noteSealedSandbox(r.sandbox_id);
  for (const r of rows) if (r.cdp_access !== 'restricted') await cutSealedFullCdp(row.orgId, r.sandbox_id);
}

/** The code a call answers that needs the other kind of profile (format state or full). */
export const PROFILE_FORMAT_MISMATCH = 'profile_format_mismatch';
const formatMismatch = (has: 'state' | 'full') => new BrowserError(409, PROFILE_FORMAT_MISMATCH, has === 'full'
  ? 'this is a full profile (format: full): save it with save-profile format full, and upload or download it as an archive (/archive)'
  : 'this profile holds a storage state (format: state): create a profile with format full to keep the whole browser profile');
/** Nothing saved or uploaded yet: either format may still go in. */
const isEmpty = (r: Row) => r.stateEnc === null && r.archiveVersion === null;

export type ProfileCreate = { name?: string; format?: 'state' | 'full'; exportable?: boolean; metadata?: Metadata; external_id?: string };

/** The unique index a create or an update with a taken external_id trips (the hand migration
 *  apps/api/migrations/2026-12-05-browser-profiles-accounts.sql). */
export const EXTERNAL_ID_INDEX = 'browser_profiles_org_external_uniq';

/** The org's profile with this external_id, or null. One read of the unique index. */
async function byExternalId(orgId: string, externalId: string): Promise<Row | null> {
  const [r] = await dbGlobal.select().from(browserProfiles)
    .where(and(eq(browserProfiles.orgId, orgId), eq(browserProfiles.externalId, externalId))).limit(1);
  return r ?? null;
}

/**
 * A new profile. With an `external_id` (the caller's own id for it: its account id) the create is
 * idempotent on it: when the org already has a profile with that id, that profile is answered as
 * it is (`created: false`) and nothing in the body is applied, and two such creates at once
 * converge on one row (its unique index). `name` defaults to the external_id.
 */
export async function createProfile(auth: AuthCtx, input: ProfileCreate): Promise<ProfileView & { created?: boolean }> {
  const xid = input.external_id;
  if (xid) {
    const found = await byExternalId(auth.orgId, xid);
    if (found) return { ...view(found), created: false };
  }
  const name = input.name ?? xid!;
  try {
    const [r] = await dbGlobal.insert(browserProfiles).values({
      id: `bpf_${ulid()}`, orgId: auth.orgId, name, createdBy: auth.userId ?? null, format: input.format ?? 'state',
      exportable: input.exportable ?? true, metadata: input.metadata ?? null, externalId: xid ?? null,
    }).returning();
    return xid ? { ...view(r), created: true } : view(r);
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    // The other create of the same external_id won the race: answer its profile.
    if (xid && pgConstraintName(e) === EXTERNAL_ID_INDEX) {
      const found = await byExternalId(auth.orgId, xid);
      if (found) return { ...view(found), created: false };
    }
    // With the browserAccounts grant the refusal names the profile that holds the name, so a create
    // retried after a lost answer finds its profile without a list scan.
    const [held] = browserAccountsEnabled(auth.orgId, auth.role === 'admin')
      ? await dbGlobal.select({ id: browserProfiles.id }).from(browserProfiles)
        .where(and(eq(browserProfiles.orgId, auth.orgId), eq(browserProfiles.name, name))).limit(1)
      : [];
    throw new BrowserError(409, 'name_taken', `a browser profile named "${name}" already exists`, undefined, held ? { profile_id: held.id } : undefined);
  }
}

/** One page, newest first. `match`: only profiles whose metadata has every pair (metadata.ts);
 *  `externalId`: only the profile with that external_id. */
export async function listProfiles(auth: AuthCtx, limit: number, offset: number, match: Metadata = {}, externalId?: string) {
  const where = and(orgScope(auth, browserProfiles), metadataWhere(browserProfiles.metadata, match),
    externalId !== undefined ? eq(browserProfiles.externalId, externalId) : undefined);
  const [rows, [{ n }]] = await Promise.all([
    dbGlobal.select().from(browserProfiles).where(where)
      .orderBy(desc(browserProfiles.createdAt), desc(browserProfiles.id)).limit(limit).offset(offset),
    dbGlobal.select({ n: count() }).from(browserProfiles).where(where),
  ]);
  return { rows: rows.map(view), total: Number(n), has_more: offset + rows.length < Number(n) };
}

export async function getProfile(auth: AuthCtx, id: string): Promise<ProfileView> {
  return view(await load(auth, id));
}

/** The profile's network use across this region's browsers started from it (browsers/usage.ts profileUsage). */
export async function getProfileUsage(auth: AuthCtx, id: string): Promise<{ profile_id: string } & ProfileUsage> {
  const row = await load(auth, id);
  return { profile_id: row.id, ...(await profileUsage(row.orgId, row.id, row.createdAt)) };
}

/**
 * Seal a profile (`exportable: false`) or replace its metadata. Sealing is one
 * way: `exportable: true` on a sealed profile is refused, and the column's
 * trigger refuses it for any other writer too. Only `false` is ever written, so
 * a seal racing this update can never be undone by it.
 */
export async function updateProfile(auth: AuthCtx, id: string, patch: { exportable?: boolean; metadata?: Metadata; external_id?: string | null }): Promise<ProfileView> {
  const row = await load(auth, id);
  if (patch.exportable === true && !row.exportable) throw sealedForGood();
  const set: Partial<Row> = { updatedAt: new Date() };
  if (patch.exportable === false) set.exportable = false;
  if (patch.metadata !== undefined) set.metadata = patch.metadata;
  if (patch.external_id !== undefined) set.externalId = patch.external_id;
  let r: Row | undefined;
  try {
    [r] = await dbGlobal.update(browserProfiles).set(set).where(eq(browserProfiles.id, row.id)).returning();
  } catch (e) {
    if (!patch.external_id || !isUniqueViolation(e) || pgConstraintName(e) !== EXTERNAL_ID_INDEX) throw e;
    const held = await byExternalId(auth.orgId, patch.external_id);
    throw new BrowserError(409, 'external_id_taken', `another browser profile has external_id "${patch.external_id}"`,
      undefined, held ? { profile_id: held.id } : undefined);
  }
  // Deleted between the read and the write.
  if (!r) throw notFound();
  // Sealed: this region's live browsers started from it hold its state, and are marked now. Another
  // region's are marked when their sandbox or a save next asks (sealedSandbox.ts browserSandboxSealed).
  if (patch.exportable === false && row.exportable) await markBrowsersOf(row);
  return view(r);
}

/** Gone for good: the encrypted state with it, and every archive version's object and sealed key.
 *  Browsers started from it keep what they loaded. A non-exportable profile is deleted the same
 *  way: its owner may always drop it, but not its seal: a sealed profile leaves its id in
 *  sealed_profile_tombstones, in the delete's own transaction, so a browser started from it before
 *  its seal reached that browser's row (another region's, marked only when asked:
 *  sealedSandbox.ts browserSandboxSealed) is still known to hold sealed state. The seal is the
 *  row's as the delete removed it, so a seal racing the delete is never lost. */
export async function deleteProfile(auth: AuthCtx, id: string): Promise<{ id: string; deleted: true }> {
  const r = await load(auth, id);
  // The objects first; the row's sealed data keys go with the row, so an object a failed delete
  // leaves behind can no longer be opened by anyone.
  for (const a of r.archives) await eraseObject(a);
  await dbGlobal.transaction(async (tx) => {
    const [gone] = await tx.delete(browserProfiles).where(eq(browserProfiles.id, r.id)).returning({ exportable: browserProfiles.exportable });
    if (gone && !gone.exportable) await tx.insert(sealedProfileTombstones).values({ profileId: r.id, orgId: r.orgId }).onConflictDoNothing();
  });
  return { id: r.id, deleted: true };
}

export async function putProfileState(auth: AuthCtx, id: string, body: unknown): Promise<ProfileView> {
  const row = await load(auth, id);
  if (row.format === 'full' && !isEmpty(row)) throw formatMismatch('full');
  const { state, json } = normalize(body);
  return store(row, state, json);
}

/** The stored state, as Playwright's storageState JSON text. A non-exportable profile is
 *  refused before its state is decrypted, for every caller: an admin key included. */
export async function getProfileState(auth: AuthCtx, id: string): Promise<{ name: string; json: string }> {
  const row = await load(auth, id);
  if (!row.exportable) throw notExportable();
  if (row.format === 'full') throw formatMismatch('full');
  return { name: row.name, json: openState(row) };
}

// ── the guest steps ─────────────────────────────────────────────────────────

/** The script's one-line answer, or why there is none. Never carries the output itself into an error. */
function guestAnswer(r: { ok?: boolean; exit_code?: number; stdout?: string; error?: string }): { ok: boolean; error?: string; [k: string]: unknown } {
  const line = (r.stdout ?? '').trim().split('\n').pop() ?? '';
  try {
    const a = JSON.parse(line);
    if (a && typeof a === 'object' && typeof a.ok === 'boolean') return a;
  } catch { /* not the script's answer */ }
  return { ok: false, error: r.error ? `the browser could not run the step (${r.error})` : `the step exited ${r.exit_code ?? 'without a status'}` };
}

// ── guarded save ────────────────────────────────────────────────────────────

/** The code a guarded save answers when the browser's cookie jar does not meet its guard. */
export const PROFILE_SAVE_REFUSED = 'profile_save_refused';

/**
 * What a save must find in the browser's cookie jar before it may replace the profile, so a
 * browser that was signed out (or never signed in) cannot overwrite a good profile.
 *   require_origins: each origin needs at least `min_cookies` (default 1) cookies the browser
 *     would send to it.
 *   min_cookies alone: the whole jar needs at least that many cookies.
 */
export type SaveGuard = { require_origins?: string[]; min_cookies?: number };

/** A refused guarded save: the profile was not written. `missing` names each origin short of the
 *  guard (empty when the guard was min_cookies over the whole jar), never a cookie's name or value. */
export class ProfileSaveRefused extends BrowserError {
  constructor(message: string, public missing: string[], public cookieCount: number) { super(409, PROFILE_SAVE_REFUSED, message); }
}

const hostOf = (origin: string) => new URL(origin).hostname.toLowerCase().replace(/\.+$/, '');

/** A cookie the browser would send to this origin, by the cookie rules that do not depend on the
 *  request: its domain (host-only, or the domain and its subdomains), Secure only over https, not
 *  expired. Its path is not asked: a cookie of /app is still the origin's. */
export function cookieFor(c: StorageState['cookies'][number], origin: string, nowS = Date.now() / 1000): boolean {
  if (c.expires !== -1 && c.expires > 0 && c.expires <= nowS) return false;
  const u = new URL(origin);
  if (c.secure && u.protocol !== 'https:') return false;
  const host = hostOf(origin);
  const domain = c.domain.toLowerCase().replace(/\.+$/, '');
  if (!domain.startsWith('.')) return host === domain;
  const bare = domain.slice(1);
  return host === bare || host.endsWith(domain);
}

/** Whether the state meets the guard, and the origins of the guard it falls short of. An empty
 *  guard always passes. */
export function checkSaveGuard(state: StorageState, guard: SaveGuard, nowS = Date.now() / 1000): { ok: boolean; missing: string[] } {
  const min = guard.min_cookies ?? 1;
  const origins = guard.require_origins ?? [];
  if (!origins.length) return { ok: guard.min_cookies === undefined || state.cookies.length >= min, missing: [] };
  const missing = origins.filter((o) => state.cookies.filter((c) => cookieFor(c, o, nowS)).length < min);
  return { ok: !missing.length, missing };
}

function refuseSave(state: StorageState, guard: SaveGuard, missing: string[]): ProfileSaveRefused {
  const min = guard.min_cookies ?? 1;
  const what = missing.length
    ? `holds ${min === 1 ? 'no cookie' : `fewer than ${min} cookies`} for ${missing.join(', ')} (require_origins${guard.min_cookies !== undefined ? ', min_cookies' : ''})`
    : `holds ${state.cookies.length} cookies, fewer than min_cookies ${min}`;
  return new ProfileSaveRefused(`save refused: the browser's cookie jar ${what}, so the profile was left as it was. `
    + 'Sign in again in this browser, then save.', missing, state.cookies.length);
}

export type SaveOptions = SaveGuard & {
  /** 'state' (cookies and localStorage) or 'full' (the whole profile directory); the profile's own when left out. */
  format?: 'state' | 'full';
  /** Full only: keep the Cache API storage of service workers, dropped by default. */
  serviceWorkerCache?: boolean;
};

/** Capture the running browser into the profile: its cookies and localStorage, or (format full)
 *  its whole profile directory, which restarts its Chromium. Either way the profile is pinned to
 *  the browser's machine if nothing pinned it yet (store, ingest). A profile another browser holds the
 *  holds (profileLease.ts) is refused before the browser is touched. */
export async function saveProfile(auth: AuthCtx, browserId: string, profileId: string, opts: SaveOptions = {}): Promise<ProfileView & { chromium_restarted?: boolean }> {
  const row = await load(auth, profileId);
  await refuseSealedInto(row, browserId);
  await refuseUnsafeExtensions(row, browserId);
  if (row.exclusiveBrowserId && row.exclusiveBrowserId !== browserId) throw profileInUse(row.exclusiveBrowserId);
  if ((opts.format ?? row.format) === 'full') {
    if (opts.require_origins || opts.min_cookies !== undefined) {
      throw new BrowserError(400, 'bad_request', 'require_origins and min_cookies guard a state save: a full profile is the whole directory, not a cookie jar');
    }
    return saveFullProfile(auth, row, browserId, opts);
  }
  if (row.format === 'full' && !isEmpty(row)) throw formatMismatch('full');
  const [b, machine] = await Promise.all([getBrowser(auth, browserId), browserMachine(auth, browserId)]);
  if (b.status !== 'running' || !b.sandbox_id) {
    throw new BrowserError(409, 'browser_not_running', `browser is ${b.status}; a profile is saved from a running browser`);
  }
  const guard: SaveGuard = { ...(opts.require_origins ? { require_origins: opts.require_origins } : {}), ...(opts.min_cookies !== undefined ? { min_cookies: opts.min_cookies } : {}) };
  return captureState(row, b.id, b.sandbox_id, machine, guard);
}

/** The running browser's cookies and localStorage into a state profile (or an empty full one),
 *  only if they meet `guard` (a guarded save-profile; a persist save has none). */
async function captureState(row: Row, browserId: string, sid: string, machine: Machine | null, guard: SaveGuard = {}): Promise<ProfileView> {
  // Into a sealed profile: the browser holds that profile's state from now on (refused for a browser
  // that cannot hold it, before anything is read).
  if (!row.exportable) await markSealedHolder(browserId, 'save');
  let answer: ReturnType<typeof guestAnswer>;
  try {
    answer = guestAnswer(await execInvm(sid, captureCmd(PROFILE_DIR), GUEST_STEP_TIMEOUT_MS));
  } catch (e) {
    // An unreachable guest or a reply over the RPC frame cap: the profile is left as it was.
    answer = { ok: false, error: (e as Error).message };
  }
  if (!answer.ok) throw new BrowserError(500, 'browser_profile_save_failed', `the browser's state could not be read: ${answer.error}`);
  const { state, json } = normalize(answer.state);
  const verdict = checkSaveGuard(state, guard);
  if (!verdict.ok) throw refuseSave(state, guard, verdict.missing);
  // Asked again: a sealed profile may have reached the browser while it was being read.
  await refuseSealedInto(row, browserId);
  return store(row, state, json, browserId, machine);
}

/**
 * The save a persist browser makes before it stops (persist.ts): into its own profile, in the
 * profile's format, only while it holds the profile (profileLease.ts). A full save copies the
 * directory and does not wait for Chromium to come back (the browser is stopping); it waits for an
 * archive slot until `deadline` instead of being refused. Throws the BrowserError save-profile would.
 */
export async function persistSave(orgId: string, profileId: string, browserId: string, sid: string, deadline: number): Promise<ProfileView> {
  const [row] = await dbGlobal.select().from(browserProfiles)
    .where(and(eq(browserProfiles.id, profileId), eq(browserProfiles.orgId, orgId))).limit(1);
  if (!row) throw notFound();
  if (row.exclusiveBrowserId !== browserId) {
    throw row.exclusiveBrowserId ? profileInUse(row.exclusiveBrowserId)
      : new BrowserError(409, PROFILE_IN_USE, 'this browser no longer holds the profile');
  }
  await refuseSealedInto(row, browserId);
  await refuseUnsafeExtensions(row, browserId);
  // The machine the browser presents, for the profile to pin if nothing pinned it yet.
  const [bm] = await db.select({ fingerprint: browsers.fingerprint }).from(browsers)
    .where(and(eq(browsers.id, browserId), eq(browsers.orgId, orgId))).limit(1);
  const machine = parseMachine(bm?.fingerprint);
  if (row.format !== 'full') return captureState(row, browserId, sid, machine);
  storeFor();
  return withArchiveSlot(orgId, () => captureInto(row, browserId, sid, { savedBy: null, stopping: true }, machine), deadline);
}

/**
 * For a create with a profile: checks the profile now (404 before any sandbox
 * exists) and returns, from that one read, the machine the profile is pinned
 * to (null while none is), whether it is sealed (the browser is marked: it saves
 * only into sealed profiles) and the step that loads it into the new browser. A
 * state profile's step is `early`: its script waits for Chromium in the guest,
 * so it may start before Chromium answers. A profile with nothing saved yet has
 * no step.
 */
export async function profileLoader(auth: AuthCtx, profileId: string): Promise<{ pin: Machine | null; sealed: boolean; holder: string | null; prepare?: ProfileStep }> {
  const row = await load(auth, profileId);
  // A sealed profile's browser is marked (service.ts createBrowser): it saves only into sealed profiles.
  const pin = parseMachine(row.fingerprint);
  const sealed = !row.exportable;
  // The browser holding the profile (profileLease.ts), from this same read: a create that does not
  // take it checks it without another statement.
  const holder = row.exclusiveBrowserId ?? null;
  if (row.format === 'full') return { pin, sealed, holder, prepare: fullLoader(row) };
  if (!row.stateEnc) return { pin, sealed, holder };
  const json = openState(row);
  const step = (sandboxId: string, opts: { chromiumUp?: boolean } = {}) => loadState(sandboxId, json, opts);
  return { pin, sealed, holder, prepare: Object.assign(step, { early: true as const }) };
}

/** A storage state into the browser's Chromium, as a create loads it (into a fresh profile).
 *  `chromiumUp`: Chromium already answers, so the script waits for nothing; otherwise (a create's
 *  early step) it waits for Chromium itself, as long as a create waits for it, then loads. */
async function loadState(sandboxId: string, json: string, opts: { chromiumUp?: boolean } = {}): Promise<void> {
  // The guest exec takes argv only, so the state goes in as a file the
  // script reads and deletes first; deleted here too if the script never ran.
  const path = `/tmp/pt-profile-${ulid()}.json`;
  let answer: ReturnType<typeof guestAnswer>;
  let exitCode: number | undefined;
  try {
    await writeFile(sandboxId, path, Buffer.from(json), 0o600, 30_000);
    const waitMs = opts.chromiumUp ? 0 : CDP_READY_TIMEOUT_MS;
    const r = await execInvm(sandboxId, loadCmd(path, waitMs), waitMs + GUEST_STEP_TIMEOUT_MS);
    exitCode = r?.exit_code;
    answer = guestAnswer(r);
  } catch (e) {
    answer = { ok: false, error: (e as Error).message };
  }
  if (!answer.ok) {
    await deletePath(sandboxId, path).catch(() => {});
    // Chromium never answered: the browser failed to start, not the profile to load.
    if (exitCode === 3) throw new BrowserError(500, 'browser_init_failed', `browser failed to start: ${answer.error}`);
    throw new BrowserError(500, 'browser_profile_load_failed', `the profile could not be loaded into the browser: ${answer.error}`);
  }
}

/** The code load-profile answers when a persist browser is asked to load a profile other than its own. */
export const PERSIST_PROFILE_MISMATCH = 'persist_profile_mismatch';

/**
 * Load a profile into a running browser, the mirror of saveProfile, as a replace: Chromium starts
 * again on the profile's own directory (a full profile, through the create's load) or on an empty
 * one that the state is then loaded into, as a create loads it (a state, or nothing saved). Every
 * tab, cookie, store, cache and service worker it held before is gone, and CDP connections drop
 * (`chromium_restarted: true`). Clearing a running Chromium in place is not a replace: an open tab
 * writes its cookies and storage straight back, and stores a capture never finds (IndexedDB, Cache
 * Storage) stay. The browser keeps its fingerprint and exit. A sealed profile marks the browser
 * (it saves only into sealed profiles from then on). A persist browser loads only its own profile,
 * and keeps writing to it; a profile another live browser holds is refused (409 profile_in_use). A browser that
 * started unlocked (unlocked.ts, browsers.unlocked_at) loads none (409 browser_unlocked): its Chromium runs with site
 * isolation off, and a full profile's load restarts it under the same env, so it would stay off. Nor does one whose
 * sandbox env names UNLOCKED_ENV without that mark (PATCH /v1/sandboxes/:id/env, then a cold boot): the guest's list
 * step reads only the env, so the refusal follows what the guest reads, not only what the create decided.
 */
export async function loadProfile(auth: AuthCtx, browserId: string, profileId: string): Promise<ProfileView & { chromium_restarted: boolean }> {
  const row = await load(auth, profileId);
  const b = await getBrowser(auth, browserId);
  const [u] = await db.select({ unlockedAt: browsers.unlockedAt, envUnlocked: sql<string | null>`${sandboxes.envVars} ->> ${UNLOCKED_ENV}` })
    .from(browsers).leftJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId)).where(eq(browsers.id, b.id)).limit(1);
  if (u?.unlockedAt || u?.envUnlocked === '1') {
    throw new BrowserError(409, BROWSER_UNLOCKED, 'this browser started unlocked (its org\'s browserUnlocked grant: site isolation off), '
      + 'and a profile never loads into one: create a browser from the profile instead (profile_id), which starts locked');
  }
  if (b.persist && b.profile_id !== row.id) {
    throw new BrowserError(409, PERSIST_PROFILE_MISMATCH, `this browser persists into profile ${b.profile_id} (persist: true); it loads only that profile`);
  }
  if (b.status !== 'running' || !b.sandbox_id) {
    throw new BrowserError(409, 'browser_not_running', `browser is ${b.status}; a profile is loaded into a running browser`);
  }
  // A profile another live browser holds runs in that browser only (profileLease.ts).
  if (row.exclusiveBrowserId !== b.id) await checkNotHeld(row.id, row.exclusiveBrowserId);
  // Checked (a newer Chromium, no storage) before the browser is marked or touched.
  const full = row.format === 'full' ? fullLoader(row) : undefined;
  await refuseUnsafeExtensions(row, b.id);
  // Marked before anything of the profile reaches the browser, and kept if the load then fails.
  if (!row.exportable) await markSealedHolder(b.id, 'load');
  if (full) await full(b.sandbox_id);
  else {
    await wipe(b.sandbox_id);
    if (row.stateEnc) await loadState(b.sandbox_id, openState(row), { chromiumUp: true });
  }
  return { ...view(row), chromium_restarted: true };
}

/** Chromium started again on an empty profile directory, and answering (profileArchiveGuest.ts archive-wipe). */
async function wipe(sandboxId: string): Promise<void> {
  let answer: ReturnType<typeof guestAnswer>;
  try {
    answer = guestAnswer(await execInvm(sandboxId, archiveWipeCmd({ dir: PROFILE_DIR, user: BROWSER_USER, stage: STAGE_DIR }), GUEST_STEP_TIMEOUT_MS));
  } catch (e) {
    answer = { ok: false, error: (e as Error).message };
  }
  if (!answer.ok) throw new BrowserError(500, 'browser_profile_load_failed', `the browser's profile could not be emptied: ${answer.error}`);
  if (!(await chromiumBack(sandboxId))) throw new BrowserError(500, 'browser_profile_load_failed', 'Chromium did not answer again on its empty profile');
}

// ── full profiles: the whole profile directory ──────────────────────────────

/** The browser user and Chromium's own DevTools port in the guest (image.ts AS_BROWSER, CHROMIUM_CDP_PORT). */
const BROWSER_USER = 'kernel';
const CHROMIUM_DEVTOOLS_PORT = 9222;
/** Root's, on the root disk: where an archive waits between the guest and the control plane. */
const STAGE_DIR = '/var/lib/pt-profile-stage';
/** Close, tar and compress a profile of up to the size limit; and unpack one. */
export const CAPTURE_TIMEOUT_MS = 120_000;
const LOAD_TIMEOUT_MS = 120_000;
/** How long Chromium has to answer again after a capture or a load restarted it. */
const CHROMIUM_BACK_MS = 60_000;
/**
 * The whole full-profile load of a create, end to end: staging the archive in the guest, unpacking
 * and swapping it, and Chromium answering again (PT_BROWSER_PROFILE_LOAD_BUDGET_MS, default 180 s).
 * Each step gets what is left, and a load that runs out fails the create with
 * browser_profile_load_failed rather than run on. It keeps a create with a full profile well
 * inside the create's own deadline (#3925 CREATE_DEADLINE_MS, 10 min), next to the other steps
 * (about 6 min at most without a profile load).
 */
const fullLoadBudgetMs = () => {
  const n = Number(process.env.PT_BROWSER_PROFILE_LOAD_BUDGET_MS);
  return Number.isSafeInteger(n) && n > 0 ? n : 180_000;
};
/** What staging leaves for the unpack and the restart, and what the unpack leaves for the restart. */
const AFTER_STAGING_MS = 45_000;
const AFTER_UNPACK_MS = 15_000;
/** A guest file is read in windows of this size (a single read returns at most 256 MiB). */
const READ_WINDOW_BYTES = 64 * 1024 * 1024;
/** The archive goes into the guest in parts this size, under the host proxy's per-write cap. */
const partBytes = () => Math.max(1024 * 1024, Math.min(8 * 1024 * 1024, maxWriteFilePayloadBytes()));

export const PROFILE_STORAGE_UNAVAILABLE = 'profile_storage_unavailable';
const storageUnavailable = () => new BrowserError(503, PROFILE_STORAGE_UNAVAILABLE,
  'full profiles need object storage, which this installation cannot reach right now; storage-state profiles still work');
const asBrowserError = (e: unknown) => (e instanceof ArchiveError ? new BrowserError(e.status, e.code, e.message) : e);

function storeFor(a?: ArchiveVersion): ProfileArchiveStore {
  const s = profileArchiveStore(a?.bucket);
  if (!s) throw storageUnavailable();
  return s;
}

/** Best effort: an object left behind is unreadable once its row's sealed key is gone. */
async function eraseObject(a: ArchiveVersion): Promise<void> {
  const s = profileArchiveStore(a.bucket);
  if (!s) { console.warn(`[browsers] profile archive ${a.bucket}/${a.key}: no credentials for that bucket here; its key is erased, the object stays`); return; }
  await s.delete(a.key).catch((e) => console.warn(`[browsers] profile archive ${a.bucket}/${a.key}: delete failed (${(e as Error).message}); its key is erased`));
}

/** The next version number, which no other save of this profile is given. Refuses a state
 *  profile that holds a state; an empty one becomes full when the version is recorded. */
async function nextVersion(row: Row): Promise<number> {
  const [r] = await dbGlobal.update(browserProfiles)
    .set({ archiveSeq: sql`${browserProfiles.archiveSeq} + 1` })
    .where(and(eq(browserProfiles.id, row.id),
      or(eq(browserProfiles.format, 'full'), and(isNull(browserProfiles.stateEnc), isNull(browserProfiles.archiveVersion)))))
    .returning({ seq: browserProfiles.archiveSeq });
  if (r) return r.seq;
  throw (await exists(row.id)) ? formatMismatch('state') : notFound();
}

/**
 * Streams a tar.zst through the checks (profileArchive.ts ArchiveInspector) and the seal into a
 * new object, then records it as the profile's current version and keeps the newest
 * `versionsKept` (the current one always). Nothing unchecked is ever recorded: a refused archive's
 * object is deleted, and the row only ever names an object whose every byte passed. Two saves at
 * once each get their own version; the one that finishes last is current (last write wins, the
 * other stays a version to roll back to).
 */
/** Archive uploads and full saves one org may run at once on this control plane
 *  (PT_BROWSER_PROFILE_ARCHIVE_CONCURRENCY, default 2): each holds a decompressor and an upload
 *  open while its bytes stream, so an org cannot pile them up on a shared control plane. */
const archiveConcurrency = () => {
  const n = Number(process.env.PT_BROWSER_PROFILE_ARCHIVE_CONCURRENCY);
  return Number.isSafeInteger(n) && n > 0 ? n : 2;
};
const archiveSlots = new Map<string, number>();
export const PROFILE_ARCHIVE_BUSY = 'profile_archive_busy';
/** `waitUntil`: wait for a slot until then (a save on a browser's stop path) instead of refusing at once. */
async function withArchiveSlot<T>(orgId: string, fn: () => Promise<T>, waitUntil = 0): Promise<T> {
  const max = archiveConcurrency();
  while ((archiveSlots.get(orgId) ?? 0) >= max && Date.now() < waitUntil) await Bun.sleep(250);
  const held = archiveSlots.get(orgId) ?? 0;
  if (held >= max) {
    throw new BrowserError(429, PROFILE_ARCHIVE_BUSY,
      `this organization already has ${held} full-profile archive transfers running (at most ${max} at once); retry when one ends`, 5);
  }
  archiveSlots.set(orgId, held + 1);
  try { return await fn(); }
  finally {
    const left = (archiveSlots.get(orgId) ?? 1) - 1;
    if (left > 0) archiveSlots.set(orgId, left); else archiveSlots.delete(orgId);
  }
}

/** The bytes stopped coming (an upload cut off or over the request cap, a guest read that failed): not the archive's fault. */
export class ArchiveSourceError extends Error {
  override name = 'ArchiveSourceError';
  constructor(readonly reason: unknown) { super((reason as Error)?.message ?? String(reason)); }
}

/** `how.machine`: the capturing browser's (a save; none for an upload). It pins the profile only
 *  when nothing pinned it yet, in the same write as the version, as store does for a state. */
async function ingest(row: Row, source: ReadableStream<Uint8Array>, how: { source: 'capture' | 'upload'; browserId: string | null; savedBy: string | null; machine?: Machine | null }): Promise<Row> {
  const store = storeFor();
  const limits = archiveLimits();
  const version = await nextVersion(row);
  const aad = archiveAad(row.orgId, row.id, version);
  const key = store.keyFor(archiveObjectKey(row.orgId, row.id, version));
  const dataKey = newDataKey();
  const inspector = new ArchiveInspector(limits);
  const reader = source.getReader();
  let facts: ArchiveFacts | null = null;
  let refused: unknown = null;
  const checked = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      try {
        let next: { value?: Uint8Array; done: boolean };
        try { next = await reader.read(); } catch (e) { throw new ArchiveSourceError(e); }
        const { value, done } = next;
        if (done || !value) { facts = await inspector.end(); ctl.close(); return; }
        await inspector.write(value);
        ctl.enqueue(value);
      } catch (e) {
        refused = e;
        inspector.abort();
        reader.cancel(e).catch(() => {});
        ctl.error(e);
      }
    },
    cancel(reason) { inspector.abort(); reader.cancel(reason).catch(() => {}); },
  });
  try {
    await store.put(key, checked.pipeThrough(encryptStream(dataKey, aad)));
  } catch (e) {
    await store.delete(key).catch(() => {});
    throw asBrowserError(refused ?? e);
  }
  const f = facts as ArchiveFacts | null;
  if (!f) { await store.delete(key).catch(() => {}); throw asBrowserError(refused ?? new Error('the archive did not end')); }

  const entry: ArchiveVersion = {
    version, bucket: store.bucket, key, ...sealDataKey(dataKey, aad),
    bytes: f.archiveBytes, unpacked_bytes: f.unpackedBytes, files: f.files, chromium_version: f.chromiumVersion, sha256: f.sha256,
    source: how.source, browser_id: how.browserId, saved_at: new Date().toISOString(), saved_by: how.savedBy,
  };
  const committed = await dbGlobal.transaction(async (tx) => {
    const [cur] = await tx.select().from(browserProfiles).where(eq(browserProfiles.id, row.id)).for('update');
    if (!cur) return null;
    // A storage state went in while this archive streamed: the profile is a state profile now.
    if (cur.format !== 'full' && !isEmpty(cur)) return 'mismatch' as const;
    // A browser's capture goes in only while no other browser holds the profile.
    if (how.browserId && cur.exclusiveBrowserId && cur.exclusiveBrowserId !== how.browserId) return { inUse: cur.exclusiveBrowserId as string };
    const all = [...cur.archives.filter((a) => a.version !== version), entry].sort((a, b) => a.version - b.version);
    const keep = new Set([...all.slice(-limits.versionsKept).map((a) => a.version), version]);
    const now = new Date();
    const [r] = await tx.update(browserProfiles).set({
      archives: all.filter((a) => keep.has(a.version)), archiveVersion: version, format: 'full', savedAt: now, updatedAt: now,
      ...(how.machine ? { fingerprint: sql`coalesce(${browserProfiles.fingerprint}, ${JSON.stringify(how.machine)}::jsonb)` } : {}),
    }).where(eq(browserProfiles.id, row.id)).returning();
    return { row: r, dropped: all.filter((a) => !keep.has(a.version)) };
  });
  // Deleted, given a storage state, or taken by another browser while it was being saved: nothing names the new object.
  if (!committed || committed === 'mismatch' || 'inUse' in committed) {
    await store.delete(key).catch(() => {});
    throw !committed ? notFound() : committed === 'mismatch' ? formatMismatch('state') : profileInUse((committed as { inUse: string }).inUse);
  }
  for (const a of committed.dropped) await eraseObject(a);
  return committed.row;
}

/** A guest file as one stream, read in windows (one read returns at most 256 MiB). */
function guestFile(sandboxId: string, path: string, size: number): ReadableStream<Uint8Array> {
  let offset = 0;
  let body: { read(): Promise<{ value?: Uint8Array; done: boolean }>; cancel(reason?: unknown): Promise<void> } | null = null;
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      for (;;) {
        if (!body) {
          if (offset >= size) { ctl.close(); return; }
          const length = Math.min(READ_WINDOW_BYTES, size - offset);
          const r = await readFileStream(sandboxId, path, 60_000, undefined, size > READ_WINDOW_BYTES ? { offset, length } : undefined);
          if (r.returned !== length) throw new Error(`the guest returned ${r.returned} bytes of ${length}`);
          body = r.body.getReader();
          offset += length;
        }
        const { value, done } = await body.read();
        if (done || !value) { body = null; continue; }
        ctl.enqueue(value);
        return;
      }
    },
    cancel(reason) { body?.cancel(reason).catch(() => {}); },
  });
}

/** Chromium answers through the CDP proxy again (after a capture or a load restarted it). */
async function chromiumBack(sandboxId: string, ms = CHROMIUM_BACK_MS): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const waitS = Math.max(1, Math.min(15, Math.ceil((end - Date.now()) / 1000)));
    try { if (cdpProbeOk(await execInvm(sandboxId, cdpProbeCmd(waitS), waitS * 1000 + CDP_PROBE_EXEC_SLACK_MS))) return true; }
    catch { await Bun.sleep(250); }
  }
  return false;
}

/**
 * Save a running browser's whole profile directory as a new version. Chromium is closed
 * gracefully so its stores are flushed and consistent, copied, and started again: open tabs close
 * and CDP connections drop, which the answer says (`chromium_restarted`).
 */
async function saveFullProfile(auth: AuthCtx, row: Row, browserId: string, opts: SaveOptions): Promise<ProfileView & { chromium_restarted: boolean }> {
  if (row.format === 'state' && !isEmpty(row)) throw formatMismatch('state');
  storeFor();
  const [b, machine] = await Promise.all([getBrowser(auth, browserId), browserMachine(auth, browserId)]);
  if (b.status !== 'running' || !b.sandbox_id) {
    throw new BrowserError(409, 'browser_not_running', `browser is ${b.status}; a profile is saved from a running browser`);
  }
  // The slot is taken before Chromium is stopped: a refused save never restarts it.
  return withArchiveSlot(row.orgId, () => captureInto(row, b.id, b.sandbox_id!, { ...opts, savedBy: auth.userId ?? null }, machine));
}

/** `stopping`: the browser stops right after (persist.ts), so Chromium is let go but not waited for. */
async function captureInto(row: Row, browserId: string, sid: string, opts: SaveOptions & { savedBy: string | null; stopping?: boolean }, machine: Machine | null): Promise<ProfileView & { chromium_restarted: boolean }> {
  // Into a sealed profile: the browser holds that profile's state from now on (refused for a browser
  // that cannot hold it, before Chromium is stopped).
  if (!row.exportable) await markSealedHolder(browserId, 'save');
  const limits = archiveLimits();
  const out = `${STAGE_DIR}/save-${ulid()}.tar.zst`;
  let answer: ReturnType<typeof guestAnswer>;
  let reached = true;
  try {
    answer = guestAnswer(await execInvm(sid, archiveCaptureCmd({
      dir: PROFILE_DIR, out, port: CHROMIUM_DEVTOOLS_PORT, user: BROWSER_USER, exclude: prunePatterns(!!opts.serviceWorkerCache),
      maxBytes: limits.maxArchiveBytes, maxUnpacked: limits.maxUnpackedBytes,
    }), CAPTURE_TIMEOUT_MS));
  } catch (e) {
    answer = { ok: false, error: (e as Error).message };
    reached = false;
  }
  // No answer (the exec timed out, the guest connection was lost): the capture may still hold
  // Chromium stopped. End it and continue the supervisor now rather than when the guest's
  // watchdog fires, then wait for Chromium as after any capture.
  if (!reached) {
    await execInvm(sid, releaseHoldCmd(`${STAGE_DIR}/hold`), 30_000).catch(() => {});
    reached = true;
  }
  try {
    if (!answer.ok) {
      if (answer.code === 'payload_too_large') throw new BrowserError(413, 'payload_too_large', String(answer.error));
      throw new BrowserError(500, 'browser_profile_save_failed', `the browser's profile could not be copied: ${answer.error}`);
    }
    const size = Number(answer.bytes);
    if (!Number.isSafeInteger(size) || size <= 0) throw new BrowserError(500, 'browser_profile_save_failed', 'the browser did not say how large its profile archive is');
    // Asked again: a sealed profile may have reached the browser while it was being copied.
    await refuseSealedInto(row, browserId);
    let saved: Row;
    try { saved = await ingest(row, guestFile(sid, out, size), { source: 'capture', browserId, savedBy: opts.savedBy, machine }); }
    catch (e) {
      if (e instanceof BrowserError) throw e;
      throw new BrowserError(500, 'browser_profile_save_failed', `the browser's profile could not be stored: ${(e as Error).message}`);
    }
    return { ...view(saved), chromium_restarted: true };
  } finally {
    await deletePath(sid, out).catch(() => {});
    // The copy restarted Chromium: hand the browser back answering, as a create does.
    if (reached && !opts.stopping) await chromiumBack(sid);
  }
}

/** A full-profile load that ran out of its budget (fullLoadBudgetMs). */
class LoadBudgetSpent extends Error {}

/** Puts the decrypted archive into the guest as parts under `stage`; returns how many. Each part
 *  must start while `end` still leaves AFTER_STAGING_MS (a share of the budget) for what follows. */
async function stageArchive(sandboxId: string, stage: string, plain: ReadableStream<Uint8Array>, end: number, total: number): Promise<number> {
  const max = partBytes();
  const reserve = Math.min(AFTER_STAGING_MS, fullLoadBudgetMs() / 4);
  let n = 0;
  let sent = 0;
  let held: Uint8Array[] = [];
  let len = 0;
  const flush = async (upTo: number) => {
    const left = end - Date.now() - reserve;
    if (left <= 0) {
      throw new LoadBudgetSpent(`staging it in the browser did not finish within the ${Math.round(fullLoadBudgetMs() / 1000)} s a full-profile load may take `
        + `(${(sent / 1048576).toFixed(1)} of ${(total / 1048576).toFixed(1)} MiB staged)`);
    }
    const all = Buffer.concat(held, len);
    await writeFile(sandboxId, `${stage}/part-${String(n++).padStart(5, '0')}`, all.subarray(0, upTo), 0o600, Math.min(60_000, left));
    sent += upTo;
    held = upTo < len ? [all.subarray(upTo)] : [];
    len -= upTo;
  };
  for await (const chunk of plain as unknown as AsyncIterable<Uint8Array>) {
    held.push(chunk);
    len += chunk.byteLength;
    while (len >= max) await flush(max);
  }
  if (len || n === 0) await flush(len);
  return n;
}

/**
 * For a create with a full profile: the current version's checks now (404 and 409 before any
 * sandbox exists: a profile a newer Chromium wrote never loads into this one), and the step that
 * loads it once Chromium answers. The archive is decrypted on the way into the guest, unpacked
 * as the browser user beside the profile directory, and swapped in while Chromium is stopped.
 * Not `early` (ProfileStep): it stops and restarts Chromium, so a create runs it once Chromium answers.
 */
function fullLoader(row: Row): ProfileStep | undefined {
  const current = currentArchive(row);
  if (!current) return undefined;
  const store = storeFor(current);
  try { refuseDowngrade(current.chromium_version, CHROME_FULL_VERSION); } catch (e) { throw asBrowserError(e); }
  const aad = archiveAad(row.orgId, row.id, current.version);
  const dataKey = openDataKey(current.dek, aad);
  return async (sandboxId) => {
    const stage = `${STAGE_DIR}/load-${ulid()}`;
    // One budget for the whole load (fullLoadBudgetMs): every step gets what is left of it.
    const end = Date.now() + fullLoadBudgetMs();
    const left = () => end - Date.now();
    let answer: ReturnType<typeof guestAnswer>;
    try {
      const made = await execInvm(sandboxId, ['mkdir', '-p', '-m', '700', stage], Math.min(30_000, left()));
      if ((made?.exit_code ?? 1) !== 0) throw new Error('the staging directory could not be made');
      const parts = await stageArchive(sandboxId, stage, (await store.get(current.key)).pipeThrough(decryptStream(dataKey, aad)), end, current.bytes);
      const unpackMs = Math.min(LOAD_TIMEOUT_MS, left() - Math.min(AFTER_UNPACK_MS, fullLoadBudgetMs() / 8));
      if (unpackMs <= 0) throw new LoadBudgetSpent(`it was staged, but the ${Math.round(fullLoadBudgetMs() / 1000)} s a full-profile load may take left no time to unpack it`);
      answer = guestAnswer(await execInvm(sandboxId, archiveLoadCmd({
        dir: PROFILE_DIR, stage, parts, user: BROWSER_USER, exclude: [...PRUNED], version: current.chromium_version,
        maxEntries: archiveLimits().maxEntries,
      }), unpackMs));
    } catch (e) {
      answer = { ok: false, error: (e as Error).message };
    }
    if (!answer.ok) {
      await deletePath(sandboxId, stage, true).catch(() => {});
      if (answer.code === PROFILE_CHROMIUM_NEWER) throw new BrowserError(409, PROFILE_CHROMIUM_NEWER, String(answer.error));
      throw new BrowserError(500, 'browser_profile_load_failed', `the profile could not be loaded into the browser: ${answer.error}`);
    }
    if (!(await chromiumBack(sandboxId, Math.max(5_000, Math.min(CHROMIUM_BACK_MS, left()))))) {
      throw new BrowserError(500, 'browser_profile_load_failed', 'Chromium did not answer again after the profile was loaded');
    }
  };
}

/** Replace a full profile with an uploaded tar.zst of a Chromium user-data-dir (checked whole first). */
export async function putProfileArchive(auth: AuthCtx, id: string, body: ReadableStream<Uint8Array>): Promise<ProfileView> {
  const row = await load(auth, id);
  if (row.format === 'state' && !isEmpty(row)) throw formatMismatch('state');
  return view(await withArchiveSlot(row.orgId, () => ingest(row, body, { source: 'upload', browserId: null, savedBy: auth.userId ?? null })));
}

/** The current version's tar.zst, decrypted as it streams. A sealed profile is refused before
 *  its key is opened or its object read, for every caller: an admin key included. */
export async function getProfileArchive(auth: AuthCtx, id: string): Promise<{ name: string; archive: ReturnType<typeof archiveView>; stream: ReadableStream<Uint8Array> }> {
  const row = await load(auth, id);
  if (!row.exportable) throw notExportable();
  if (row.format !== 'full') throw formatMismatch('state');
  const current = currentArchive(row);
  if (!current) throw new BrowserError(404, 'not_found', 'this profile has no archive yet: save a browser into it or upload one');
  const store = storeFor(current);
  const aad = archiveAad(row.orgId, row.id, current.version);
  const dataKey = openDataKey(current.dek, aad);
  return { name: row.name, archive: archiveView(current), stream: (await store.get(current.key)).pipeThrough(decryptStream(dataKey, aad)) };
}

/** The versions a full profile keeps, newest first, and which one loads. */
export async function listProfileVersions(auth: AuthCtx, id: string) {
  const row = await load(auth, id);
  return {
    id: row.id, format: row.format, current: row.archiveVersion,
    versions: [...row.archives].sort((a, b) => b.version - a.version).map(archiveView),
  };
}

/** Make a kept version the one browsers load. A later save becomes current again. */
export async function rollbackProfile(auth: AuthCtx, id: string, version: number): Promise<ProfileView> {
  const row = await load(auth, id);
  const r = await dbGlobal.transaction(async (tx) => {
    const [cur] = await tx.select().from(browserProfiles).where(eq(browserProfiles.id, row.id)).for('update');
    if (!cur) throw notFound();
    if (!cur.archives.some((a) => a.version === version)) {
      const kept = cur.archives.map((a) => a.version).sort((a, b) => a - b);
      throw new BrowserError(404, 'not_found', kept.length
        ? `version ${version} is not kept; this profile keeps ${kept.join(', ')}`
        : 'this profile has no archive versions');
    }
    const [u] = await tx.update(browserProfiles).set({ archiveVersion: version, updatedAt: new Date() })
      .where(eq(browserProfiles.id, row.id)).returning();
    return u;
  });
  return view(r);
}
/** A create's profile step (service.ts CreateInput.prepare). `early`: it may start before Chromium
 *  answers (its guest script waits for Chromium), so a restored create runs it at once. */
export type ProfileStep = ((sandboxId: string, opts?: { chromiumUp?: boolean }) => Promise<void>) & { early?: boolean };
