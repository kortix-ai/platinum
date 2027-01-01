// Live links and the handoff: a browser's screen, shared with someone who must not hold its CDP URL.
//
// A live link is a CDP WebSocket URL on the browser's own preview host whose token is not a
// preview token. The control plane, which already relays every preview WebSocket message by
// message (sandboxProxy.ts), takes the link's connection itself (liveRelay.ts): it checks the
// token, opens the browser's CDP port with a preview token of its own that never leaves the
// process, and filters every command to the link's scope (liveScope.ts). Whoever holds a link
// holds no credential for the CDP port, so the scope cannot be dropped by connecting another way.
//
// The token: `lv1.<payload>.<signature>`, payload {s: sandbox, b: browser, o: org, m: mode,
// k: link id, g: the CDP port's generation, x: expiry, h?: handoff, a?: origin rules (a link
// limited to origins: liveOrigins.ts)}, signed with a key derived
// from the preview secret for this use only. The edge's verifier wants two parts, so a live
// token never opens the port as a preview token, on any process of any version. Changing the
// mode (or any claim) breaks the signature. A link dies at its expiry (for new connections,
// as a CDP URL does), on rotate (POST /cdp-url {rotate}: the generation moves), when revoked
// (token_revocations, by link), and, for a handoff's link, when the handoff ends.
//
// A headful browser's link also opens its display stream (rfbScope.ts): the same token on the same
// host, path SCREEN_PATH (`screen_url`). The relay takes it as it takes the CDP link, and filters
// RFB to the link's mode instead of CDP. A browser's CDP URL never opens it through a control plane.
//
// The handoff: a person takes the browser for a while. POST /handoff mints a control (or drive) link bound
// to it, and until it ends (complete, or its timeout) the connections made with the browser's CDP
// URL (the agent's) lose what would race the person (liveScope.ts handoffRefuses). Its state is
// one region_state row per browser sandbox, `browser.handoff.<sandbox id>`, which every
// control-plane process reads (liveRelay.ts polls it each second while it holds a CDP connection
// to some browser, and acks each read in `browser.live.ack.<host>.<pid>.<boot>`). Only the
// process that starts a handoff knows of it at once, so the person's input waits for the others:
// a control link's input goes on once every other process's ack shows a read sent after the row
// was written (`written_at`, the database's clock), and at the latest at `input_at`
// (HANDOFF_SETTLE_MS after `written_at`), by when a process that has not read it holds every agent
// connection it has (liveRelay.ts, where the invariant is written out).

import { createHmac, timingSafeEqual } from 'node:crypto';
import { ulid } from 'ulid';
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { sandboxes, templates, tokenRevocations } from '../db/schema';
import { browsers } from './schema';
import { orgScope } from '../api/_helpers';
import { previewTokenSecret } from '../hmac';
import { publicAppOrigin } from '../publicUrl';
import { auditRaw } from '../audit';
import { browserDisplayStreamEnabled } from '../config';
import type { AuthCtx } from '../auth';
import { BrowserError, cdpUrl, resumeBrowser } from './service';
import { execInvm } from '../invmAgent';
import { captchaHoldClearCmd, captchaHoldCmd, kindOfTemplate, SCREEN_PATH } from './image';
import { holdRecorder, releaseRecorder } from './recordingCollect';
import { restoreFittedWindows } from './fitWindow';
import { HANDOFF_HOLD_MARGIN_MS } from './recordingGuest';
import { LIVE_MODES, type HandoffBlock, type LiveMode } from './liveScope';
import { originGuard, type OriginLimit } from './liveOrigins';
import { LIVE_TOKEN_PREFIX } from '../../../edge/src/directRouting';
import { closeDirectForHandoff } from '../directClose';

export const LIVE_TTL_DEFAULT_S = 3600;
export const LIVE_TTL_MIN_S = 60;
export const LIVE_TTL_MAX_S = 86400;
export const HANDOFF_TIMEOUT_DEFAULT_S = 600;
export const HANDOFF_TIMEOUT_MIN_S = 30;
export const HANDOFF_TIMEOUT_MAX_S = 3600;
export const HANDOFF_INSTRUCTIONS_MAX = 2000;
export const HANDOFF_NOTE_MAX = 500;
/** How often a control-plane process reads the active handoffs while it holds a CDP connection
 *  (liveRelay.ts). */
export const HANDOFF_POLL_MS = 1000;
/** A control-plane process whose last landed read of the handoffs was sent this long ago holds
 *  every agent connection it has (liveRelay.ts fenced): an outage, not a hiccup. */
export const HANDOFF_FENCE_AFTER_MS = 8000;
/** What a process's clock and the database's may disagree by (input_at is the database's time, a
 *  process compares it with its own), and rounding: added to every bound taken across clocks. */
export const HANDOFF_CLOCK_MARGIN_MS = 500;
/** From a handoff's write to when its control links take input at the latest (input_at): by then
 *  every process has read it or is fenced. Usually much sooner: once every other process has
 *  acked a read sent after the write (liveRelay.ts). */
export const HANDOFF_SETTLE_MS = HANDOFF_FENCE_AFTER_MS + HANDOFF_CLOCK_MARGIN_MS;

// ── the token ───────────────────────────────────────────────────────────────

export type LiveClaims = { s: string; b: string; o: string; m: LiveMode; k: string; g: number; x: number; h?: string; a?: string[] };
/** A token past this is refused (and never minted: a link's origin rules ride in it). */
export const LIVE_TOKEN_MAX = 4096;
// The host edge's direct listener refuses this shape outright (apps/edge/src/directRouting.ts).
const PREFIX = LIVE_TOKEN_PREFIX;

const b64u = (b: Buffer) => b.toString('base64url');
function key(): Buffer | null {
  const root = previewTokenSecret();
  return root ? createHmac('sha256', root).update('pt-live-link/v1').digest() : null;
}
const sign = (k: Buffer, payload: string) => b64u(createHmac('sha256', k).update(payload).digest());

export const isLiveToken = (t: string | null | undefined): t is string => typeof t === 'string' && t.startsWith(`${PREFIX}.`);

export function mintLiveToken(c: LiveClaims): string {
  const k = key();
  if (!k) throw new BrowserError(503, 'live_links_unavailable', 'live links need the preview secret, which this installation has not set');
  const payload = b64u(Buffer.from(JSON.stringify(c)));
  return `${PREFIX}.${payload}.${sign(k, payload)}`;
}

/** The claims of a token this control plane signed and that has not expired; null otherwise. */
export function readLiveToken(token: string, nowSec = Math.floor(Date.now() / 1000)): LiveClaims | null {
  const k = key();
  if (!k || token.length > LIVE_TOKEN_MAX) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX || !/^[A-Za-z0-9_-]+$/.test(parts[1]!) || !/^[A-Za-z0-9_-]+$/.test(parts[2]!)) return null;
  const want = Buffer.from(sign(k, parts[1]!)), got = Buffer.from(parts[2]!);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  let c: any;
  try { c = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')); } catch { return null; }
  const str = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length < 128;
  if (!c || !str(c.s) || !str(c.b) || !str(c.o) || !str(c.k) || !(LIVE_MODES as readonly unknown[]).includes(c.m)) return null;
  if (!Number.isInteger(c.g) || !Number.isInteger(c.x) || c.x < nowSec) return null;
  if (c.h !== undefined && !str(c.h)) return null;
  // A limited link's rules: every one a rule the guest enforces, or the token is not one.
  if (c.a !== undefined && !originGuard.parseRules(c.a)) return null;
  return c as LiveClaims;
}

/** The revocation catalogue's key for one link: a browser's link, so only its owner can name it. */
export const revocationKey = (browserId: string, linkId: string) => `live:${browserId}:${linkId}`;

// ── links ───────────────────────────────────────────────────────────────────

/** `screen_url`: a headful browser's display stream for the same link (rfbScope.ts); null for a
 *  headless browser, whose view is the CDP screencast, for a drive link or a link limited to
 *  origins (screenFor), and while flags.browser_display_stream is off for the org. */
export type LiveUrl = { id: string; mode: LiveMode; url: string; cdp_url: string; screen_url: string | null; expires_at: string };

/** The page that shows a link (apps/web app/live): the CDP URL rides in the fragment, which no
 *  server sees, so the token is never in an access log or a Referer. */
export const livePageUrl = (cdp: string) => `${publicAppOrigin().replace(/\/+$/, '')}/live#${cdp}`;

type BrowserRow = typeof browsers.$inferSelect;
/** The caller's browser row, not deleted and with its sandbox; 404 otherwise. */
export async function getBrowserRow(auth: AuthCtx, id: string): Promise<BrowserRow> {
  const [row] = await db.select().from(browsers).where(and(eq(browsers.id, id), orgScope(auth, browsers), isNull(browsers.deletedAt), isNull(browsers.poolKey))).limit(1);
  if (!row || !row.sandboxId) throw new BrowserError(404, 'not_found', 'browser not found');
  return row;
}

/**
 * Whether a link gets the display stream. A drive link does not: it can send a tab to a
 * private address (a public page redirects there), and its CDP view then shows that tab nothing
 * (liveScope.ts driveTarget); the display shows whatever tab is in front, so it would show it. A view
 * or control link cannot move a tab, and its CDP view shows any page (liveTarget), as the display does.
 * The dashboard pairs a view link with its drive link for the screen. Decided 2026-12-05 (#4018).
 * A link limited to origins (`limited`) does not either, for the same reason: its CDP view shows a tab
 * off its origins nothing (liveScope.ts policyFor), and the display would show that tab and the address
 * bar. Its view is the per-tab screencast.
 */
export const screenFor = (mode: LiveMode, limited = false) => mode !== 'drive' && !limited;

/** Whether a browser's sandbox runs a headful template, whose display a live link can stream. */
export async function isHeadful(sandboxId: string): Promise<boolean> {
  const [r] = await db.select({ name: templates.name }).from(sandboxes)
    .leftJoin(templates, eq(templates.id, sandboxes.templateId)).where(eq(sandboxes.id, sandboxId)).limit(1);
  return kindOfTemplate(r?.name) === 'headful';
}

/** The display stream's URL for a link's CDP URL: the same host and token, SCREEN_PATH. */
export function screenUrlOf(cdp: string): string {
  const u = new URL(cdp);
  u.pathname = SCREEN_PATH;
  return u.toString();
}

/** The generation a preview token was minted at (its payload's `g`): this control plane minted it. */
function generationOf(previewUrl: string): { host: URL; g: number } {
  const u = new URL(previewUrl);
  const t = u.searchParams.get('t') ?? '';
  const g = JSON.parse(Buffer.from(t.split('.')[0] ?? '', 'base64url').toString('utf8')).g ?? 0;
  return { host: u, g: Number(g) };
}

/**
 * A live link for a browser this caller owns. Asks for a CDP URL first, as a client would, which
 * checks the browser's state and puts the CDP port back if it was unexposed; the link takes that
 * URL's host and generation, never its token.
 */
export async function createLiveUrl(
  auth: AuthCtx, id: string, mode: LiveMode, ttlS: number, handoff?: { id: string; expiresAt: number }, limit?: OriginLimit,
): Promise<LiveUrl> {
  const row = await getBrowserRow(auth, id);
  const minted = await cdpUrl(auth, id, LIVE_TTL_MIN_S, false);
  const { host, g } = generationOf(minted.cdp_url);
  const linkId = `lvl_${ulid()}`;
  const x = handoff ? handoff.expiresAt : Math.floor(Date.now() / 1000) + ttlS;
  const token = mintLiveToken({ s: row.sandboxId!, b: row.id, o: row.orgId, m: mode, k: linkId, g, x, ...(handoff ? { h: handoff.id } : {}), ...(limit ? { a: limit.origin_rules } : {}) });
  if (token.length > LIVE_TOKEN_MAX) throw new BrowserError(400, 'bad_request', 'allowed_origins: too long for one link; name fewer or shorter origins');
  host.searchParams.set('t', token);
  const cdp = host.toString();
  // Behind flags.browser_display_stream (per org: browserDisplayStream). A drive or limited link has none: its scope
  // hides some tabs (liveScope.ts driveTarget, policyFor), and the display would show them (screenFor).
  const screen = screenFor(mode, !!limit) && browserDisplayStreamEnabled(row.orgId) && await isHeadful(row.sandboxId!) ? screenUrlOf(cdp) : null;
  return { id: linkId, mode, url: livePageUrl(cdp), cdp_url: cdp, screen_url: screen, expires_at: new Date(x * 1000).toISOString() };
}

/**
 * Cuts off one link: new connections are refused, and open ones close (liveRelay.ts): on this
 * process at once, on the others at their next poll. token_revocations is a GLOBAL table
 * (db/ownership.ts), read-only on a regional control plane, so the row is written through
 * dbGlobal and read back from `db`, the region's replicated copy (within replication lag).
 */
export async function revokeLiveUrl(auth: AuthCtx, id: string, linkId: string): Promise<{ id: string; revoked: true }> {
  if (!/^lvl_[0-9A-HJKMNP-TV-Z]{26}$/.test(linkId)) throw new BrowserError(400, 'bad_request', 'not a live link id (lvl_…)');
  const row = await getBrowserRow(auth, id);
  await dbGlobal.insert(tokenRevocations).values({ token: revocationKey(row.id, linkId), reason: 'live link revoked' }).onConflictDoNothing();
  onRevoked?.(row.sandboxId!, linkId);
  return { id: linkId, revoked: true };
}

// ── the handoff ─────────────────────────────────────────────────────────────

export type HandoffStatus = 'active' | 'done' | 'failed' | 'timeout';
export type HandoffRecord = {
  id: string; browser_id: string; org_id: string; sandbox_id: string; status: HandoffStatus; block: HandoffBlock;
  instructions: string | null; link_id: string; started_at: string; expires_at: string; ended_at: string | null; note: string | null;
  /** The browser has solve_captchas, or the CAPTCHA agent's click rung: its clicks are held for the handoff (captchaHold). */
  captcha_hold?: boolean;
  /** When control links take input at the latest: HANDOFF_SETTLE_MS after written_at. Until
   *  openHandoffInput sets it, the handoff's expiry: input waits. */
  input_at?: string;
  /** The database's clock (now(), to the microsecond) in the first statement sent after the row
   *  committed (openHandoffInput): a read whose transaction started at or after it sees the row. */
  written_at?: string;
  /** The handoff this one took the row from, as it ended (insertHandoff): a process that never read
   *  that end tells its pages from here (liveRelay.ts started). */
  previous?: { id: string; status: HandoffStatus; note: string | null; ended_at: string | null };
  /** A person's window was fitted in this handoff (liveRelay.ts Platinum.fitWindow, markHandoffFitted):
   *  whichever process ends it puts the window back first (endHandoff). */
  fitted?: boolean;
};
/** What a read shows: no link id, no org. */
export type HandoffView = Omit<HandoffRecord, 'browser_id' | 'org_id' | 'sandbox_id' | 'link_id' | 'captcha_hold' | 'fitted'>;
export const handoffView = (r: HandoffRecord): HandoffView => ({
  id: r.id, status: r.status, block: r.block, instructions: r.instructions,
  started_at: r.started_at, expires_at: r.expires_at, ended_at: r.ended_at, note: r.note,
  input_at: new Date(handoffInputAt(r)).toISOString(),
});

import { handoffKey, HANDOFF_KEY_PREFIX } from './handoffKey';
export { handoffKey, HANDOFF_KEY_PREFIX };

/** When a handoff's control links take input (epoch ms): its input_at, or, for a record written
 *  before there was one, HANDOFF_SETTLE_MS after its start. */
export function handoffInputAt(r: HandoffRecord): number {
  const at = Date.parse(r.input_at ?? '');
  return Number.isFinite(at) ? at : Date.parse(r.started_at) + HANDOFF_SETTLE_MS;
}

/** Told of every handoff start and end, and every revoke, this process makes (liveRelay.ts). */
let onStarted: ((r: HandoffRecord) => void) | undefined;
let onEnded: ((r: HandoffRecord) => void) | undefined;
let onRevoked: ((sandboxId: string, linkId: string) => void) | undefined;
export function onHandoffChange(h: { started: typeof onStarted; ended: typeof onEnded; revoked: typeof onRevoked }) {
  onStarted = h.started; onEnded = h.ended; onRevoked = h.revoked;
}

/**
 * A solve_captchas browser's solver, and the CAPTCHA agent's click rung (captcha.click), slide rung
 * (captcha.slide) and platform rung (captcha.platform_auto), make no try
 * while a person has the browser: its guest gets the handoff's end and id in image.ts
 * CAPTCHA_HOLD_FILE at the start (`untilMs`), and loses the file at
 * the end (`untilMs` null) if it still names that handoff, so a late clear of an earlier one leaves
 * a newer hold. Whether the guest did it: a start that cannot hold the solver fails (startHandoff).
 * Past the handoff's end the file holds nothing, so a timeout needs no write.
 */
async function captchaHold(sandboxId: string, handoffId: string, untilMs: number | null): Promise<boolean> {
  const what = untilMs === null ? 'cleared' : 'written';
  try {
    const r = await execInvm(sandboxId, untilMs === null ? captchaHoldClearCmd(handoffId) : captchaHoldCmd(untilMs, handoffId), 10_000);
    if ((r?.exit_code ?? 1) === 0) return true;
    console.warn(`[browsers] ${sandboxId}: the CAPTCHA solver's hold was not ${what} (exit ${r?.exit_code ?? 'none'})`);
  } catch (e) {
    console.warn(`[browsers] ${sandboxId}: the CAPTCHA solver's hold was not ${what}: ${(e as Error).message}`);
  }
  return false;
}

export const rowsOf = (r: unknown) => (Array.isArray(r) ? r : ((r as { rows?: unknown[] })?.rows ?? [])) as any[];
export const asRecord = (v: unknown): HandoffRecord | null => {
  const o = typeof v === 'string' ? JSON.parse(v) : v;
  return o && typeof o === 'object' && typeof (o as HandoffRecord).id === 'string' ? (o as HandoffRecord) : null;
};

/** After a handoff ends: a block "all" hold on a recorded browser's recorder is released (best
 *  effort; the hold runs out at the handoff's timeout by itself). */
async function releaseRecording(r: HandoffRecord): Promise<void> {
  if (r.block !== 'all') return;
  const [b] = await db.select({ record: browsers.record }).from(browsers).where(eq(browsers.id, r.browser_id)).limit(1);
  if (b?.record) await releaseRecorder(r.sandbox_id, r.id);
}

/** Keys as one parameter (a JSON array), however many: one statement for any number of handoffs. */
export const keysIn = (keys: string[]) => sql`(SELECT jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb))`;

/** Active handoffs past their timeout end as `timeout`, in one statement; one process wins each
 *  update and records it. The ones this call ended. */
export async function expireHandoffs(sandboxIds: string[], client: { execute(q: SQL): Promise<unknown> } = db): Promise<HandoffRecord[]> {
  if (!sandboxIds.length) return [];
  const now = new Date().toISOString();
  // A person's window fitted in a handoff past its end goes back before the UPDATE below lets the agent act, as
  // endHandoff does (the guest has put it back by itself already, FIT_EARLY_MS before; this is the second word).
  const fitted = rowsOf(await client.execute(sql`/* live.expire-fitted */
    SELECT value->>'sandbox_id' AS sandbox_id, value->>'id' AS id FROM region_state
    WHERE key IN ${keysIn(sandboxIds.map(handoffKey))} AND value->>'status' = 'active' AND (value->>'expires_at') < ${now}
      AND value->>'fitted' = 'true'`));
  if (fitted.length) await Promise.all(fitted.map((x) => restoreFittedWindows(String(x.sandbox_id), String(x.id))));
  const r = rowsOf(await client.execute(sql`/* live.expire */
    UPDATE region_state SET value = value || jsonb_build_object('status', 'timeout', 'ended_at', value->>'expires_at'),
                            updated_at = now(), updated_by = 'browsers'
    WHERE key IN ${keysIn(sandboxIds.map(handoffKey))} AND value->>'status' = 'active' AND (value->>'expires_at') < ${now}
    RETURNING value`));
  const ended = r.map((x) => asRecord(x.value)).filter((x): x is HandoffRecord => !!x);
  for (const e of ended) {
    await auditRaw({
      orgId: e.org_id, action: 'browser.handoff_complete', resourceType: 'browser', resourceId: e.browser_id,
      actorType: 'system', status: 'ok', metadata: { handoff_id: e.id, status: 'timeout' },
    });
    onEnded?.(e);
    if (e.captcha_hold) void captchaHold(e.sandbox_id, e.id, null);
    void releaseRecording(e).catch(() => {});
  }
  return ended;
}

/** An active handoff past its timeout ends as `timeout`; one process wins the update and records it. */
export async function expireHandoff(sandboxId: string): Promise<HandoffRecord | null> {
  return (await expireHandoffs([sandboxId]))[0] ?? null;
}

/** The browser's handoff as it stands: the active one, or the last one to end. Null when none. */
export async function readHandoff(sandboxId: string, browserId: string): Promise<HandoffRecord | null> {
  const r = rowsOf(await db.execute(sql`SELECT value FROM region_state WHERE key = ${handoffKey(sandboxId)}`));
  let rec = r[0] ? asRecord(r[0].value) : null;
  if (rec?.status === 'active' && rec.expires_at < new Date().toISOString()) rec = (await expireHandoff(sandboxId)) ?? rec;
  return rec && rec.browser_id === browserId ? rec : null;
}

/** The database's clock as text, to the microsecond (a JS Date keeps milliseconds). */
export const DB_TIME = (expr: string) => sql.raw(`to_char((${expr}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);

/**
 * What one poll reads (liveRelay.ts): every active handoff of this region; read_at, the start of the
 * reading transaction on the database's clock (now(), taken before the statement's snapshot); and
 * whether it began within `gapMs` of `after` (the poll's last ack write, the same clock), which is
 * when the read counts. `standby` is true unless the database says, strictly, that it is the
 * primary. Few rows: one per browser at most.
 */
export async function pollHandoffs(client: { execute(q: SQL): Promise<unknown> } = db, opts: { after?: string | null; gapMs?: number } = {}): Promise<{
  readAt: string; standby: boolean; counts: boolean; records: HandoffRecord[];
}> {
  const gap = Math.max(0, Math.floor(opts.gapMs ?? 0));
  const [r] = rowsOf(await client.execute(sql`/* live.poll */
    SELECT COALESCE(now() - ${opts.after ?? null}::timestamptz < ${sql.raw(`interval '${gap} milliseconds'`)}, false) AS counts,
           ${DB_TIME('now()')} AS read_at, pg_is_in_recovery() AS standby,
           COALESCE((SELECT jsonb_agg(value) FROM region_state
                      WHERE key LIKE ${`${HANDOFF_KEY_PREFIX}%`} AND value->>'status' = 'active'), '[]'::jsonb) AS active`));
  const active = typeof r?.active === 'string' ? JSON.parse(r.active) : r?.active;
  if (typeof r?.read_at !== 'string' || !Array.isArray(active)) throw new Error('the handoff poll returned no read time');
  return {
    readAt: r.read_at, standby: r.standby !== false, counts: r.counts === true,
    records: active.map(asRecord).filter((x): x is HandoffRecord => !!x),
  };
}

/** A new handoff's row, its input held for the whole handoff (input_at = its expiry) until
 *  openHandoffInput sets when. It keeps how the one before it ended (previous). False when another
 *  handoff is active on the browser. */
export async function insertHandoff(rec: HandoffRecord): Promise<boolean> {
  const won = rowsOf(await db.execute(sql`
    INSERT INTO region_state (key, value, updated_by, updated_at)
    VALUES (${handoffKey(rec.sandbox_id)}, ${JSON.stringify({ ...rec, input_at: rec.expires_at })}::jsonb, 'browsers', now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value || jsonb_build_object('previous', jsonb_build_object(
          'id', region_state.value->>'id', 'status', region_state.value->>'status',
          'note', region_state.value->'note', 'ended_at', region_state.value->>'ended_at')),
        updated_by = EXCLUDED.updated_by, updated_at = now()
      WHERE region_state.value->>'status' IS DISTINCT FROM 'active'
    RETURNING key`));
  return won.length > 0;
}

/**
 * The first statement after insertHandoff's row committed: written_at, the start of its transaction
 * on the database's clock, and input_at, HANDOFF_SETTLE_MS later. Neither the insert's round trip
 * nor a node's clock can move them: every read whose transaction starts at or after written_at sees
 * the handoff (liveRelay.ts acks), and a process that has not read it by input_at has had no read
 * land for HANDOFF_FENCE_AFTER_MS and holds every agent it has (liveRelay.ts fenced). Null when the
 * handoff is no longer active.
 */
export async function openHandoffInput(sandboxId: string, handoffId: string): Promise<{ input_at: string; written_at: string } | null> {
  const set = rowsOf(await db.execute(sql`
    UPDATE region_state
       SET value = value || jsonb_build_object('written_at', ${DB_TIME('now()')}::text,
             'input_at', to_char((now() + ${sql.raw(`interval '${HANDOFF_SETTLE_MS} milliseconds'`)}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
           updated_at = now()
     WHERE key = ${handoffKey(sandboxId)} AND value->>'id' = ${handoffId} AND value->>'status' = 'active'
    RETURNING value->>'input_at' AS input_at, value->>'written_at' AS written_at`));
  const r = set[0];
  return typeof r?.input_at === 'string' && typeof r.written_at === 'string' ? { input_at: r.input_at, written_at: r.written_at } : null;
}

/**
 * A person's window is about to be fitted in this handoff (liveRelay.ts Platinum.fitWindow): written on its
 * row before the window first moves, so whichever process ends the handoff knows to put it back first
 * (endHandoff). False when the handoff is no longer active: no fit then.
 */
export async function markHandoffFitted(sandboxId: string, handoffId: string): Promise<boolean> {
  const r = rowsOf(await db.execute(sql`
    UPDATE region_state SET value = value || '{"fitted": true}'::jsonb, updated_at = now(), updated_by = 'browsers'
     WHERE key = ${handoffKey(sandboxId)} AND value->>'id' = ${handoffId} AND value->>'status' = 'active'
       AND (value->>'expires_at') > ${new Date().toISOString()}
    RETURNING value->>'id' AS id`));
  return r.length > 0;
}

/** The active handoff (or only `handoffId`) when a person's window was fitted in it; null otherwise. */
async function fittedHandoff(sandboxId: string, handoffId: string | null): Promise<string | null> {
  const r = rowsOf(await db.execute(sql`
    SELECT value->>'id' AS id FROM region_state
     WHERE key = ${handoffKey(sandboxId)} AND value->>'status' = 'active' AND value->>'fitted' = 'true'
       AND (${handoffId}::text IS NULL OR value->>'id' = ${handoffId})`));
  return typeof r[0]?.id === 'string' ? r[0].id : null;
}

export type HandoffInput = { instructions?: string; timeout_seconds: number; block: HandoffBlock; mode?: 'control' | 'drive' };

/** A person takes the browser: one active handoff per browser, 409 handoff_active otherwise. */
export async function startHandoff(auth: AuthCtx, id: string, input: HandoffInput): Promise<{ handoff: HandoffView } & LiveUrl> {
  const row = await getBrowserRow(auth, id);
  const sid = row.sandboxId!;
  await expireHandoff(sid);
  // A paused browser's guest cannot take the solver's hold, and the person's connection would wake it
  // with none: it is resumed first (waits until Chromium answers). Any other state is left as it is.
  const holds = row.solveCaptchas || !!row.captcha?.click || !!row.captcha?.slide || !!row.captcha?.platform_auto;
  if (holds) {
    try { await resumeBrowser(auth, id); } catch (e) { if (!(e instanceof BrowserError && e.code === 'browser_not_paused')) throw e; }
  }
  const hid = `hnd_${ulid()}`;
  const started = new Date();
  const expiresAt = Math.floor(started.getTime() / 1000) + input.timeout_seconds;
  // The link first: a create that fails leaves no handoff without a way in.
  const link = await createLiveUrl(auth, id, input.mode ?? 'control', input.timeout_seconds, { id: hid, expiresAt });
  const rec: HandoffRecord = {
    id: hid, browser_id: row.id, org_id: row.orgId, sandbox_id: sid, status: 'active', block: input.block,
    instructions: input.instructions?.trim() || null, link_id: link.id,
    started_at: started.toISOString(), expires_at: new Date(expiresAt * 1000).toISOString(), ended_at: null, note: null,
    // Not yet: until the row says when (openHandoffInput), its control links' input waits for the whole handoff.
    input_at: new Date(expiresAt * 1000).toISOString(),
    ...(holds ? { captcha_hold: true } : {}),
  };
  if (!(await insertHandoff(rec))) {
    const cur = await readHandoff(sid, row.id);
    throw new BrowserError(409, 'handoff_active', `a handoff is already active on this browser${cur ? ` (${cur.id}, until ${cur.expires_at})` : ''}; complete it first`);
  }
  // An agent's direct socket (directRouting.ts) is relayed by the host edge, which cannot hold its
  // commands as a control plane does: it is closed before anything else, and so before the
  // person's input can open (directClose.ts). From the row above on, no new one is admitted.
  // A close the edge does not confirm fails the start: never a handoff over an open direct socket.
  try { await closeDirectForHandoff(sid); }
  catch (e) {
    console.warn('[browsers] handoff: direct sockets not closed:', (e as Error).message);
    await endHandoff(sid, hid, 'failed', 'the browser\'s direct connections could not be closed', { auth, via: 'api' }).catch(() => null);
    throw new BrowserError(503, 'handoff_unavailable', 'the handoff could not start: the browser\'s direct connections could not be closed; try again', 5);
  }
  // Before the person's input opens (openHandoffInput, below): the solver holds off from here. A guest
  // that cannot take the hold fails the start (the handoff ends as failed, so its link opens nothing)
  // rather than give the person a browser whose solver may click under their hands.
  if (rec.captcha_hold && !(await captchaHold(sid, hid, expiresAt * 1000))) {
    await endHandoff(sid, hid, 'failed', 'the browser\'s CAPTCHA solver could not be held for the handoff', { auth, via: 'api' });
    throw new BrowserError(503, 'browser_not_ready', 'the browser could not hold its CAPTCHA solver for the handoff; retry shortly', 5);
  }
  // block "all" is for what the agent must not see, so a recording must not see it either: the
  // recorder ends its recording and records nothing until the handoff ends (recordings.ts). The
  // link is answered only once it has acknowledged, so nothing the person does is recorded. A
  // recorder that does not acknowledge fails the handoff rather than record it.
  if (input.block === 'all' && row.record) {
    // Its own file, naming no boot: it holds across a pause or a restart of the recorder, until the
    // handoff's end and a margin (recordingGuest.ts HANDOFF_HOLD_MARGIN_MS).
    try { await holdRecorder(sid, { until: expiresAt * 1000 + HANDOFF_HOLD_MARGIN_MS, reason: 'handoff', nonce: hid }); }
    catch (e) {
      await endHandoff(sid, hid, 'failed', 'the session recording could not be paused', { auth, via: 'api' }).catch(() => null);
      throw new BrowserError(502, 'browser_recording_hold_failed', `the handoff was not started: the browser's session recording could not be paused (${(e as Error).message})`);
    }
  }
  // If input_at cannot be written the handoff ends: until it is, its input waits for good.
  let opened: { input_at: string; written_at: string } | null = null;
  try { opened = await openHandoffInput(sid, hid); } catch (e) { console.warn('[browsers] handoff: input_at not written:', (e as Error).message); }
  if (!opened) {
    await endHandoff(sid, hid, 'failed', 'the handoff could not start', { auth, via: 'api' }).catch(() => null);
    throw new BrowserError(503, 'handoff_unavailable', 'the handoff could not start; try again');
  }
  rec.input_at = opened.input_at;
  rec.written_at = opened.written_at;
  onStarted?.(rec);
  return { handoff: handoffView(rec), ...link };
}

export type HandoffResult = 'done' | 'failed';

/**
 * Ends the active handoff (by the API, or the person's Done on the link's page). `handoffId`
 * pins which one: a page left open from an earlier handoff cannot end a later one.
 */
export async function endHandoff(
  sandboxId: string, handoffId: string | null, result: HandoffResult, note: string | undefined,
  actor: { orgId?: string; auth?: AuthCtx; via: 'api' | 'live_link' },
): Promise<HandoffRecord | null> {
  // A person's window fitted in this handoff goes back to its own size before the end below lets the agent
  // act (at most RESTORE_WAIT_MS; one that does not answer is logged, and the guest puts it back by itself
  // before the handoff's own end). From here on the guest refuses this handoff's fits.
  const fitted = await fittedHandoff(sandboxId, handoffId);
  if (fitted) await restoreFittedWindows(sandboxId, fitted);
  const patch = { status: result, ended_at: new Date().toISOString(), note: note?.trim().slice(0, HANDOFF_NOTE_MAX) || null };
  const r = rowsOf(await db.execute(sql`
    UPDATE region_state SET value = value || ${JSON.stringify(patch)}::jsonb, updated_at = now(), updated_by = 'browsers'
    WHERE key = ${handoffKey(sandboxId)} AND value->>'status' = 'active'
      AND (${handoffId}::text IS NULL OR value->>'id' = ${handoffId})
    RETURNING value`));
  const ended = r[0] ? asRecord(r[0].value) : null;
  if (!ended) return null;
  // Fitted after the read above (a fit and the end at once): back as soon as it can be.
  if (ended.fitted && ended.id !== fitted) await restoreFittedWindows(sandboxId, ended.id);
  await auditRaw({
    orgId: ended.org_id, action: 'browser.handoff_complete', resourceType: 'browser', resourceId: ended.browser_id,
    apiKeyId: actor.auth?.apiKeyId ?? null, actorUserId: actor.auth?.userId ?? null,
    actorType: actor.auth ? (actor.auth.apiKeyId ? 'api_key' : 'user') : 'system', status: 'ok',
    metadata: { handoff_id: ended.id, status: result, via: actor.via },
  });
  onEnded?.(ended);
  if (ended.captcha_hold) void captchaHold(ended.sandbox_id, ended.id, null);
  void releaseRecording(ended).catch(() => {});
  return ended;
}

/** Ends the browser's active handoff, or only `handoffId` when given: a caller that took one (the
 *  dashboard) never ends the next person's after it missed the end of its own. */
export async function completeHandoff(auth: AuthCtx, id: string, result: HandoffResult, note?: string, handoffId?: string): Promise<{ handoff: HandoffView }> {
  const row = await getBrowserRow(auth, id);
  await expireHandoff(row.sandboxId!);
  const ended = await endHandoff(row.sandboxId!, handoffId ?? null, result, note, { auth, via: 'api' });
  if (!ended && handoffId) throw new BrowserError(409, 'no_active_handoff', `handoff ${handoffId} is not this browser's active handoff`);
  if (!ended) throw new BrowserError(409, 'no_active_handoff', 'this browser has no active handoff');
  return { handoff: handoffView(ended) };
}

/** GET /v1/browsers/:id's `handoff` field. */
export async function handoffField(view: { id: string; sandbox_id: string | null }): Promise<HandoffView | null> {
  if (!view.sandbox_id) return null;
  try {
    const rec = await readHandoff(view.sandbox_id, view.id);
    return rec ? handoffView(rec) : null;
  } catch (e) {
    // A read must not fail because this row could not be read.
    console.warn('[browsers] handoff read failed:', (e as Error).message);
    return null;
  }
}
