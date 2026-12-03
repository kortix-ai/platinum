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
// browsers/service.ts knows only that a create may carry a step to run before
// the browser is handed out (prepare).
//
// Profiles are org-owned and any region's browser may load one, so the table
// is global (db/ownership.ts) and every read and write goes through dbGlobal:
// a region never waits on replication to see a profile saved elsewhere.

import { ulid } from 'ulid';
import { z } from 'zod';
import { and, count, desc, eq } from 'drizzle-orm';
import { dbGlobal } from '../db/global';
import { isUniqueViolation } from '../db/pgErrors';
import { orgScope } from '../api/_helpers';
import { decryptWithAad, encryptWithAad } from '../secrets';
import { deletePath, execInvm, writeFile } from '../invmAgent';
import type { AuthCtx } from '../auth';
import { browserProfiles } from './schema';
import { type Metadata, metadataView, metadataWhere } from './metadata';
import { BrowserError, getBrowser } from './service';
import { PROFILE_DIR } from './image';
import { captureCmd, loadCmd } from './profileGuest';

/** Largest state a profile holds, as stored JSON. Under the /v1 JSON cap and the exec output cap. */
export const MAX_PROFILE_STATE_BYTES = 4 * 1024 * 1024;
/** Capture or load of a few hundred origins, one empty page each. */
const GUEST_STEP_TIMEOUT_MS = 60_000;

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

/** The one gate every state passes before it is stored: upload and capture alike. */
function normalize(input: unknown): { state: StorageState; json: string } {
  const parsed = StorageState.safeParse(input);
  if (!parsed.success) {
    throw new BrowserError(400, 'bad_request', 'not a storage state: ' + parsed.error.issues.slice(0, 3)
      .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  }
  const state = { ...parsed.data, origins: parsed.data.origins.filter((o) => o.localStorage.length) };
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

function view(r: Row) {
  return {
    id: r.id, name: r.name,
    cookie_count: r.cookieCount, origins: r.origins, state_bytes: r.stateBytes,
    exportable: r.exportable, metadata: metadataView(r.metadata),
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

async function store(row: Row, state: StorageState, json: string): Promise<ProfileView> {
  const now = new Date();
  const [r] = await dbGlobal.update(browserProfiles).set({
    stateEnc: encryptWithAad(json, profileAad(row.orgId, row.id)),
    stateBytes: Buffer.byteLength(json), cookieCount: state.cookies.length,
    origins: state.origins.map((o) => o.origin), savedAt: now, updatedAt: now,
  }).where(eq(browserProfiles.id, row.id)).returning();
  // Deleted between the read and the write.
  if (!r) throw notFound();
  return view(r);
}

export type ProfileCreate = { name: string; exportable?: boolean; metadata?: Metadata };

export async function createProfile(auth: AuthCtx, input: ProfileCreate): Promise<ProfileView> {
  const { name } = input;
  try {
    const [r] = await dbGlobal.insert(browserProfiles).values({
      id: `bpf_${ulid()}`, orgId: auth.orgId, name, createdBy: auth.userId ?? null,
      exportable: input.exportable ?? true, metadata: input.metadata ?? null,
    }).returning();
    return view(r);
  } catch (e) {
    if (isUniqueViolation(e)) throw new BrowserError(409, 'name_taken', `a browser profile named "${name}" already exists`);
    throw e;
  }
}

/** One page, newest first. `match`: only profiles whose metadata has every pair (metadata.ts). */
export async function listProfiles(auth: AuthCtx, limit: number, offset: number, match: Metadata = {}) {
  const where = and(orgScope(auth, browserProfiles), metadataWhere(browserProfiles.metadata, match));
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

/**
 * Seal a profile (`exportable: false`) or replace its metadata. Sealing is one
 * way: `exportable: true` on a sealed profile is refused, and the column's
 * trigger refuses it for any other writer too. Only `false` is ever written, so
 * a seal racing this update can never be undone by it.
 */
export async function updateProfile(auth: AuthCtx, id: string, patch: { exportable?: boolean; metadata?: Metadata }): Promise<ProfileView> {
  const row = await load(auth, id);
  if (patch.exportable === true && !row.exportable) throw sealedForGood();
  const set: Partial<Row> = { updatedAt: new Date() };
  if (patch.exportable === false) set.exportable = false;
  if (patch.metadata !== undefined) set.metadata = patch.metadata;
  const [r] = await dbGlobal.update(browserProfiles).set(set).where(eq(browserProfiles.id, row.id)).returning();
  // Deleted between the read and the write.
  if (!r) throw notFound();
  return view(r);
}

/** Gone for good: the encrypted state with it. Browsers started from it keep what they loaded.
 *  A non-exportable profile is deleted the same way: its owner may always drop it. */
export async function deleteProfile(auth: AuthCtx, id: string): Promise<{ id: string; deleted: true }> {
  const r = await load(auth, id);
  await dbGlobal.delete(browserProfiles).where(eq(browserProfiles.id, r.id));
  return { id: r.id, deleted: true };
}

export async function putProfileState(auth: AuthCtx, id: string, body: unknown): Promise<ProfileView> {
  const row = await load(auth, id);
  const { state, json } = normalize(body);
  return store(row, state, json);
}

/** The stored state, as Playwright's storageState JSON text. A non-exportable profile is
 *  refused before its state is decrypted, for every caller: an admin key included. */
export async function getProfileState(auth: AuthCtx, id: string): Promise<{ name: string; json: string }> {
  const row = await load(auth, id);
  if (!row.exportable) throw notExportable();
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

/** Capture the running browser's cookies and localStorage into the profile. */
export async function saveProfile(auth: AuthCtx, browserId: string, profileId: string): Promise<ProfileView> {
  const row = await load(auth, profileId);
  const b = await getBrowser(auth, browserId);
  if (b.status !== 'running' || !b.sandbox_id) {
    throw new BrowserError(409, 'browser_not_running', `browser is ${b.status}; a profile is saved from a running browser`);
  }
  let answer: ReturnType<typeof guestAnswer>;
  try {
    answer = guestAnswer(await execInvm(b.sandbox_id, captureCmd(PROFILE_DIR), GUEST_STEP_TIMEOUT_MS));
  } catch (e) {
    // An unreachable guest or a reply over the RPC frame cap: the profile is left as it was.
    answer = { ok: false, error: (e as Error).message };
  }
  if (!answer.ok) throw new BrowserError(502, 'browser_profile_save_failed', `the browser's state could not be read: ${answer.error}`);
  const { state, json } = normalize(answer.state);
  return store(row, state, json);
}

/**
 * For a create with a profile: checks the profile now (404 before any sandbox
 * exists) and returns the step that loads it into the new browser once
 * Chromium answers. A profile with nothing saved yet has no step.
 */
export async function profileLoader(auth: AuthCtx, profileId: string): Promise<((sandboxId: string) => Promise<void>) | undefined> {
  const row = await load(auth, profileId);
  if (!row.stateEnc) return undefined;
  const json = openState(row);
  return async (sandboxId) => {
    // The guest exec takes argv only, so the state goes in as a file the
    // script reads and deletes first; deleted here too if the script never ran.
    const path = `/tmp/pt-profile-${ulid()}.json`;
    let answer: ReturnType<typeof guestAnswer>;
    try {
      await writeFile(sandboxId, path, Buffer.from(json), 0o600, 30_000);
      answer = guestAnswer(await execInvm(sandboxId, loadCmd(path), GUEST_STEP_TIMEOUT_MS));
    } catch (e) {
      answer = { ok: false, error: (e as Error).message };
    }
    if (!answer.ok) {
      await deletePath(sandboxId, path).catch(() => {});
      throw new BrowserError(502, 'browser_profile_load_failed', `the profile could not be loaded into the browser: ${answer.error}`);
    }
  };
}
