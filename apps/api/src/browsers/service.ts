// Platinum Browsers: a browser is one sandbox running Chromium (headless, or headful on a virtual
// display when asked), plus a row naming it.
//
// Every sandbox operation goes through the real /v1/sandboxes route in-process
// (internalRequest), so quota, credits, metering, audit, pause and delete are
// the sandbox layer's, unchanged. This module only adds what a browser needs on
// top: the template pin, waiting until Chromium's CDP endpoint answers, the
// CDP URL, a status read off the sandbox's state, and the record of how the
// browser ended (ended_at, end_reason) for as long as it is kept.

import { Hono } from 'hono';
import { ulid } from 'ulid';
import { and, count, desc, eq, gte, inArray, isNull, like, lt, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes, templates } from '../db/schema';
import { browsers, type EndReason } from './schema';
import { internalRequest, type ServiceMetadata } from '../compat/core/dispatch';
import { mintExposedPortUrl } from '../api/sandboxes';
import { orgScope } from '../api/_helpers';
import { execInvm, writeFile } from '../invmAgent';
import { publicApiUrl } from '../publicUrl';
import { mintToken, SIGN_PATH, webBotAuthConfigured } from './webBotAuth';
import { scopeAllows } from '../scopes';
import { publicRegionForDatacenter } from '../regions';
import { getAdminOrgId, type AuthCtx } from '../auth';
import {
  BROWSER_KINDS, BROWSER_PORT, HEADFUL_SCREEN, envFor, kindOfTemplate, type BrowserKind,
  cdpProbeCmd, cdpProbeOk, oneCdpProbe, proxyListeningCmd, CDP_PROBE_WAIT_MS, CDP_PROBE_EXEC_SLACK_MS, CDP_PROBE_INTERVAL_MS,
  CDP_READY_TIMEOUT_MS, SANDBOX_RUNNING_TIMEOUT_MS, SANDBOX_RUNNING_POLL_MS, WBA_CONFIG, wbaReadyCmd,
} from './image';
import { checkFingerprintInput, fingerprintEnv, fingerprintFor, FingerprintInputError, SUPPORTED_COUNTRIES, type Fingerprint, type FingerprintInput } from './fingerprint';
import type { Geo } from './geo';
import { applyProxy, proxyView, resolveProxy, sandboxNetwork, sealUpstream, type ProxyRequest, type ResolvedProxy } from './proxy';
import { metadataView, metadataWhere, type Metadata } from './metadata';
import { mintCursor, type Position } from './cursor';
import { everyStatus, liveOnly, type ListQuery } from './list';

type BrowserStatus = 'starting' | 'running' | 'unresponsive' | 'pausing' | 'paused' | 'resuming' | 'failed' | 'deleted';
type Row = typeof browsers.$inferSelect;
type Sbx = { state: string; deletedAt: Date | null; region: string | null; template: string | null } | null;

/** Longer than any create can take, so a row still unready after it was left by a crashed create. */
const STARTING_STALE_MS = 5 * 60_000;
const INTERRUPTED = 'browser creation was interrupted before Chromium was ready';
export const DEFAULT_CDP_TTL_S = 3600;

export class BrowserError extends Error {
  constructor(public status: number, public code: string, message: string, public retryAfterS?: number) { super(message); }
}
const notFound = () => new BrowserError(404, 'not_found', 'browser not found');
const initFailed = (why: string) => new BrowserError(502, 'browser_init_failed', `browser failed to start: ${why}`);
// A sandbox-layer refusal (quota, credits, limits) reaches the caller with its own status and code.
const passthrough = (res: { status: number; body: any }) =>
  new BrowserError(res.status, String(res.body?.code ?? 'sandbox_error'), String(res.body?.error ?? `sandbox request failed (${res.status})`));

/** Why a browser is `unresponsive`: its sandbox runs, Chromium does not answer. */
const NOT_ANSWERING = 'Chromium is not answering on its CDP endpoint. The browser restarts by itself '
  + 'within a minute, without the tabs that were open; retry shortly.';
/** How long a caller waits before asking again after NOT_ANSWERING. */
const NOT_ANSWERING_RETRY_S = 5;

/** The one place status is decided: the browser's own markers first, then its sandbox's
 *  state, then (when the caller asked the guest) whether Chromium answers. */
function deriveStatus(b: Row, sbx: Sbx, now = Date.now(), cdpAnswers = true): { status: BrowserStatus; lastError: string | null } {
  if (b.deletedAt) return { status: 'deleted', lastError: b.lastError };
  if (b.failedAt) return { status: 'failed', lastError: b.lastError };
  if (!b.readyAt) {
    return now - b.createdAt.getTime() > STARTING_STALE_MS
      ? { status: 'failed', lastError: b.lastError ?? INTERRUPTED }
      : { status: 'starting', lastError: null };
  }
  // The sandbox deleted behind the browser's back takes the profile with it.
  if (!sbx || sbx.deletedAt || sbx.state === 'deleted') return { status: 'deleted', lastError: b.lastError };
  switch (sbx.state) {
    case 'running': return cdpAnswers ? { status: 'running', lastError: null } : { status: 'unresponsive', lastError: NOT_ANSWERING };
    case 'stopping': case 'archiving': return { status: 'pausing', lastError: null };
    case 'stopped': case 'archived': return { status: 'paused', lastError: null };
    case 'failed-start': return { status: 'failed', lastError: b.lastError ?? 'the browser sandbox failed to start' };
    default: return { status: 'resuming', lastError: null };
  }
}

/**
 * deriveStatus as SQL, over the same browsers row and its LEFT JOINed sandbox, so a list filters
 * on the status its rows will show and a page holds `limit` matching rows, not fewer. The two are
 * kept in step by browsers/list.int.test.ts, which compares them on every branch. A list
 * never probes Chromium, so `unresponsive` has no twin here (deriveStatus with cdpAnswers=true).
 */
export const statusSql: SQL<string> = sql<string>`CASE
  WHEN ${browsers.deletedAt} IS NOT NULL THEN 'deleted'
  WHEN ${browsers.failedAt} IS NOT NULL THEN 'failed'
  WHEN ${browsers.readyAt} IS NULL THEN
    CASE WHEN ${browsers.createdAt} < now() - make_interval(secs => ${sql.raw(String(STARTING_STALE_MS / 1000))}) THEN 'failed' ELSE 'starting' END
  WHEN ${sandboxes.state} IS NULL OR ${sandboxes.deletedAt} IS NOT NULL OR ${sandboxes.state} = 'deleted' THEN 'deleted'
  WHEN ${sandboxes.state} = 'running' THEN 'running'
  WHEN ${sandboxes.state} IN ('stopping', 'archiving') THEN 'pausing'
  WHEN ${sandboxes.state} IN ('stopped', 'archived') THEN 'paused'
  WHEN ${sandboxes.state} = 'failed-start' THEN 'failed'
  ELSE 'resuming' END`;

/**
 * How a browser ended, as reads show it. The stored end, written by the path that ended it,
 * wins. A browser that reads as ended before any path recorded it (its sandbox deleted behind
 * its back, inside the sweep's grace window; a create interrupted by a restart; a sandbox that
 * failed to start) still names its reason, so a terminal status always carries one; its
 * `ended_at` is what is known so far, null when nothing is.
 */
function endOf(b: Row, sbx: Sbx, status: BrowserStatus): { ended_at: string | null; end_reason: EndReason | null } {
  if (b.endedAt && b.endReason) return { ended_at: b.endedAt.toISOString(), end_reason: b.endReason };
  if (status === 'deleted') {
    if (b.deletedAt) return { ended_at: b.deletedAt.toISOString(), end_reason: 'deleted' };
    return { ended_at: sbx?.deletedAt?.toISOString() ?? null, end_reason: 'orphaned' };
  }
  if (status === 'failed') return { ended_at: b.failedAt?.toISOString() ?? null, end_reason: 'failed' };
  return { ended_at: null, end_reason: null };
}

function view(b: Row, sbx: Sbx, cdpAnswers = true) {
  const { status, lastError } = deriveStatus(b, sbx, Date.now(), cdpAnswers);
  return {
    id: b.id, name: b.name, status, sandbox_id: b.sandboxId, headful: kindOfTemplate(sbx?.template) === 'headful',
    region: publicRegionForDatacenter(sbx?.region) ?? b.region, idle_timeout_minutes: b.idleTimeoutMinutes,
    // The proxy as reads show it: never its credentials (proxy.ts proxyView).
    proxy: b.proxy ?? null,
    web_bot_auth: b.webBotAuthTokenHash !== null,
    metadata: metadataView(b.metadata),
    profile_id: b.profileId ?? null,
    last_error: lastError, created_at: b.createdAt.toISOString(), updated_at: b.updatedAt.toISOString(),
    ...endOf(b, sbx, status),
  };
}
type BrowserView = ReturnType<typeof view>;

const SBX_COLS = { state: sandboxes.state, deletedAt: sandboxes.deletedAt, region: sandboxes.region, template: templates.name };

/** One ask: does Chromium answer inside the guest? A guest that does not answer the exec counts as no. */
async function cdpAnswering(sandboxId: string): Promise<boolean> {
  const { cmd, timeoutMs } = oneCdpProbe();
  try { return cdpProbeOk(await execInvm(sandboxId, cmd, timeoutMs)); }
  catch { return false; }
}

/** The view a single read returns: a browser whose sandbox runs is asked whether Chromium
 *  answers (one exec into the guest), so a dead server shows as `unresponsive`, not `running`.
 *  A list never asks: one exec per row would make it slow. */
async function checkedView(b: Row, sbx: Sbx) {
  const v = view(b, sbx);
  if (v.status !== 'running' || !b.sandboxId) return v;
  return await cdpAnswering(b.sandboxId) ? v : view(b, sbx, false);
}

async function load(auth: AuthCtx, id: string): Promise<{ row: Row; sbx: Sbx }> {
  const [r] = await db.select({ row: browsers, sbx: SBX_COLS }).from(browsers)
    .leftJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId)).leftJoin(templates, eq(templates.id, sandboxes.templateId))
    .where(and(eq(browsers.id, id), orgScope(auth, browsers))).limit(1);
  if (!r) throw notFound();
  return { row: r.row, sbx: r.sbx?.state ? (r.sbx as NonNullable<Sbx>) : null };
}

// The route already checked browsers:<action>. The in-process sandbox call acts
// only on this browser's own sandbox, so the key's browsers grant is carried as
// the matching sandboxes grant, never wider.
function sandboxCaller(auth: AuthCtx): AuthCtx {
  if (!Array.isArray(auth.scopes) || auth.scopes.includes('*')) return auth;
  return { ...auth, scopes: [scopeAllows(auth.scopes, 'browsers', 'write') ? 'sandboxes:write' : 'sandboxes:read'] };
}
const sbxCall = (auth: AuthCtx, method: string, path: string, body?: unknown, query?: Record<string, string | number>, service?: ServiceMetadata) =>
  internalRequest<any>(sandboxCaller(auth), method, path, body, query, service);

// ── template ────────────────────────────────────────────────────────────────

// Each kind (image.ts BROWSER_KINDS) has its own template and its own earlier recipes; the
// prefixes do not overlap, so one kind's template never serves the other's create.
async function currentTemplate(kind: BrowserKind) {
  const [t] = await db.select({ id: templates.id, state: templates.state }).from(templates)
    .where(and(isNull(templates.orgId), eq(templates.name, BROWSER_KINDS[kind].template), inArray(templates.state, ['ready', 'building'])))
    .orderBy(sql`CASE ${templates.state} WHEN 'ready' THEN 0 ELSE 1 END`, desc(templates.createdAt)).limit(1);
  return t ?? null;
}

// The newest ready template of an earlier recipe of this kind (the name carries the recipe,
// image.ts), the image before this one included. The current one is not ready
// when this is asked, so any ready browser template of the kind is an older one.
async function previousTemplate(kind: BrowserKind): Promise<{ id: string; name: string } | null> {
  const [t] = await db.select({ id: templates.id, name: templates.name }).from(templates)
    .where(and(isNull(templates.orgId), eq(templates.state, 'ready'), or(...BROWSER_KINDS[kind].prefixes.map((p) => like(templates.name, `${p}%`)))))
    .orderBy(desc(templates.createdAt)).limit(1);
  return t ?? null;
}

/** Between automatic retries of a failed build of the current template. */
const FAILED_BUILD_RETRY_MS = 10 * 60_000;

// An upgrade that changed the recipe: a create served by the previous template
// starts the build of the current one, as the operator. Never two at once per kind
// (the building row stops a second), and a failed build is retried by the next create
// once FAILED_BUILD_RETRY_MS has passed since it was made, each failure logged,
// so a build that failed once does not leave creates on the previous image for good.
const upgrading = new Map<BrowserKind, Promise<void>>();
function startUpgradeBuild(kind: BrowserKind): void {
  if (upgrading.has(kind)) return;
  const name = BROWSER_KINDS[kind].template;
  upgrading.set(kind, (async () => {
    const [last] = await db.select({ state: templates.state, createdAt: templates.createdAt }).from(templates)
      .where(and(isNull(templates.orgId), eq(templates.name, name))).orderBy(desc(templates.createdAt)).limit(1);
    if (last && (last.state !== 'failed' || Date.now() - last.createdAt.getTime() < FAILED_BUILD_RETRY_MS)) return;
    if (last) console.warn(`[browsers] template ${name}: the last build failed; building it again`);
    const r = await buildTemplate({ orgId: await getAdminOrgId(), apiKeyId: null, role: 'admin' }, kind);
    if (r.status >= 400) console.warn(`[browsers] template ${name} build -> ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
  })().catch((e) => console.warn(`[browsers] template ${name} build: ${(e as Error).message}`))
    .finally(() => { upgrading.delete(kind); }));
}

// A building template is the normal first minutes after browsers are switched
// on: the caller only waits. After an upgrade the previous recipe's template
// serves creates until the current one is ready; browsers made from it keep
// running on it. A missing one needs an operator, so only an admin reads the
// template and the route that builds it.
// A proxy needs the current recipe (its supervisor runs the forwarder): while an upgrade
// builds it, a create with a proxy waits rather than start on the previous image.
async function readyTemplate(auth: AuthCtx, kind: BrowserKind, needsCurrent = false): Promise<{ id: string; name: string }> {
  const name = BROWSER_KINDS[kind].template;
  const t = await currentTemplate(kind);
  if (t?.state === 'ready') return { id: t.id, name };
  const previous = await previousTemplate(kind);
  if (previous) {
    if (!t) startUpgradeBuild(kind);
    if (needsCurrent) throw new BrowserError(503, 'browser_template_unavailable', 'Browsers with a proxy or request signing are being set up. Try again in a minute.', 60);
    return previous;
  }
  if (t) throw new BrowserError(503, 'browser_template_unavailable', 'Browsers are being set up. Try again in a minute.', 60);
  const route = kind === 'headful' ? 'POST /v1/browsers/template with {"headful":true}' : 'POST /v1/browsers/template';
  throw new BrowserError(503, 'browser_template_unavailable', auth.role === 'admin'
    ? `the browser template ${name} is not built; build it with ${route}`
    : `${kind === 'headful' ? 'Headful browsers' : 'Browsers'} are not available yet. Ask your administrator to finish setting them up.`);
}

/** The operator path: build the pinned global template of a kind through the real templates route (admin only, checked there too). */
export async function buildTemplate(auth: AuthCtx, kind: BrowserKind = 'headless'): Promise<{ status: number; body: any }> {
  const { template: name, build } = BROWSER_KINDS[kind];
  const t = await currentTemplate(kind);
  if (t) return { status: 200, body: { id: t.id, name, state: t.state } };
  const { templatesRoute } = await import('../api/templates');
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
  app.route('/', templatesRoute);
  const res = await app.request('/from-image', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(build),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

// ── readiness ───────────────────────────────────────────────────────────────

// The create and resume calls already hold until the box is running (up to 60 s).
// Only a box their hold did not see get there is read again here.
async function waitRunning(sandboxId: string, deadline: number): Promise<void> {
  for (;;) {
    const [s] = await db.select({ state: sandboxes.state, deletedAt: sandboxes.deletedAt }).from(sandboxes)
      .where(eq(sandboxes.id, sandboxId)).limit(1);
    if (!s || s.deletedAt || s.state === 'deleted') throw new Error('the browser sandbox was deleted');
    if (s.state === 'running') return;
    if (s.state === 'failed-start') throw new Error('the browser sandbox failed to start');
    if (Date.now() > deadline) throw new Error(`the browser sandbox did not reach running (state ${s.state})`);
    await Bun.sleep(SANDBOX_RUNNING_POLL_MS);
  }
}

/** How long a restored create waits for its CDP proxy to listen before it waits for Chromium instead. */
const PROXY_LISTEN_WAIT_S = 5;

/** A restored guest's CDP proxy listens (image.ts proxyListeningCmd); no on any failure. */
async function proxyListening(sandboxId: string): Promise<boolean> {
  try {
    const r = await execInvm(sandboxId, proxyListeningCmd(PROXY_LISTEN_WAIT_S), PROXY_LISTEN_WAIT_S * 1000 + CDP_PROBE_EXEC_SLACK_MS);
    return (r?.exit_code ?? 1) === 0;
  } catch { return false; }
}

// Each probe waits inside the guest (cdpProbeCmd), never past the deadline, so
// readiness is seen within one in-guest poll and the request stays inside its
// budget. Only an exec that failed outright is retried after a pause.
async function waitCdp(sandboxId: string, deadline: number): Promise<void> {
  for (;;) {
    const waitMs = Math.min(CDP_PROBE_WAIT_MS, Math.max(1000, deadline - Date.now()));
    try { if (cdpProbeOk(await execInvm(sandboxId, cdpProbeCmd(waitMs / 1000), waitMs + CDP_PROBE_EXEC_SLACK_MS))) return; }
    catch { /* guest not answering yet */ }
    if (Date.now() >= deadline) throw new Error('Chromium did not answer on its CDP endpoint in time');
    await Bun.sleep(CDP_PROBE_INTERVAL_MS);
  }
}

/** Ready to hand out: the sandbox is running and Chromium answers. `answered` is the
 *  state the create/resume call returned; `onRunning` runs once the box is running. */
async function waitReady(sandboxId: string, answered: unknown, runningDeadline: number, onRunning?: () => Promise<void>): Promise<void> {
  if (answered !== 'running') await waitRunning(sandboxId, runningDeadline);
  await onRunning?.();
  await waitCdp(sandboxId, Date.now() + CDP_READY_TIMEOUT_MS);
}

// ── CDP URL ─────────────────────────────────────────────────────────────────

const wsScheme = (url: string) => url.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');

async function mintCdp(auth: AuthCtx, sandboxId: string, ttlS: number): Promise<{ cdp_url: string; expires_at: string }> {
  let minted = await mintExposedPortUrl(sandboxId, BROWSER_PORT, ttlS);
  if (!minted) {
    // The exposure was revoked through the sandbox API: put it back (needs running).
    const ex = await sbxCall(auth, 'POST', `/${sandboxId}/expose`, { port: BROWSER_PORT, public: false });
    if (ex.status === 409) throw new BrowserError(409, 'browser_not_running', 'the CDP port is not exposed; resume the browser first');
    if (ex.status >= 400) throw passthrough(ex);
    minted = await mintExposedPortUrl(sandboxId, BROWSER_PORT, ttlS);
    if (!minted) throw new BrowserError(500, 'internal_error', 'the CDP port could not be exposed');
  }
  return { cdp_url: wsScheme(minted.url), expires_at: minted.expiresAt.toISOString() };
}

const withCdp = (v: BrowserView, cdp: { cdp_url: string; expires_at: string }) =>
  ({ ...v, cdp_url: cdp.cdp_url, cdp_url_expires_at: cdp.expires_at });

// ── cleanup ─────────────────────────────────────────────────────────────────

// The recorded sandbox; while none is recorded, the one a create made before it
// could record it (it carries metadata.browser_id, which only this service sets:
// sandboxes.ts serviceMetadataOf). A browser has one sandbox, so once it is
// recorded the tag is never consulted: a sandbox tagged any other way (a row
// from before the tag was reserved) is not this browser's to delete. Deleted
// only through the sandbox route; one already gone is fine.
async function deleteSandboxes(auth: AuthCtx, b: Row): Promise<void> {
  // Only sandboxes still alive: a repeated DELETE must not re-delete one that is gone.
  const live = await db.select({ id: sandboxes.id }).from(sandboxes)
    .where(and(eq(sandboxes.orgId, b.orgId), isNull(sandboxes.deletedAt),
      b.sandboxId ? eq(sandboxes.id, b.sandboxId) : sql`${sandboxes.metadata} ->> 'browser_id' = ${b.id}`));
  for (const { id: sid } of live) {
    const res = await sbxCall(auth, 'DELETE', `/${sid}`);
    if (res.status >= 400 && res.status !== 404) throw passthrough(res);
  }
}

// A DELETE can land while a create is still making the sandbox: it finds no
// sandbox to remove, marks the browser deleted and returns. The create then
// owns the cleanup. True when the browser was deleted, after removing every
// sandbox made for it (the recorded one and any tagged with its id).
const deletedWhileStarting = () => new BrowserError(404, 'not_found', 'the browser was deleted while it was starting');
async function cleanIfDeleted(auth: AuthCtx, id: string): Promise<boolean> {
  const [row] = await db.select().from(browsers).where(eq(browsers.id, id)).limit(1);
  if (row && !row.deletedAt) return false;
  if (row) await deleteSandboxes(auth, row);
  return true;
}

// Failed first, then cleaned: if the cleanup is refused the row still says
// failed, and DELETE /v1/browsers/:id retries it.
async function failAndClean(auth: AuthCtx, id: string, why: string): Promise<void> {
  const now = new Date();
  await db.update(browsers).set({ failedAt: now, lastError: why, updatedAt: now, endedAt: now, endReason: 'failed' })
    .where(and(eq(browsers.id, id), isNull(browsers.deletedAt), isNull(browsers.failedAt)));
  const [row] = await db.select().from(browsers).where(eq(browsers.id, id)).limit(1);
  if (row) await deleteSandboxes(auth, row).catch((e) => console.warn('[browsers] cleanup', id, (e as Error).message));
}

// ── operations ──────────────────────────────────────────────────────────────

type CreateInput = {
  name?: string; idle_timeout_minutes?: number; region?: string;
  /** Omitted: the default fingerprint (fingerprint.ts); false: none. */
  fingerprint?: FingerprintInput | false;
  /** The saved profile the browser starts from: its fingerprint's seed. */
  profileId?: string;
  /** Checked by the route (proxy.ts checkProxy); resolved here once the browser has its id. */
  proxy?: ProxyRequest;
  /** A real Chromium window on a virtual display instead of headless Chromium (image.ts). */
  headful?: boolean;
  /** Sign every request the browser sends (browsers/webBotAuth.ts). */
  web_bot_auth?: boolean;
  /** The caller's owner tags (metadata.ts), checked by the route. */
  metadata?: Metadata;
  /** Runs once Chromium answers, before the browser is handed out (a saved profile's load).
   *  Its BrowserError fails the create with that code; the browser is cleaned up either way. */
  prepare?: (sandboxId: string) => Promise<void>;
};

export async function createBrowser(auth: AuthCtx, input: CreateInput, idemKey: string | null): Promise<{ status: 200 | 201; body: any }> {
  const actorKey = auth.apiKeyId ?? auth.userId ?? 'org';
  const prior = async () => idemKey
    ? (await db.select().from(browsers).where(and(eq(browsers.orgId, auth.orgId), eq(browsers.actorKey, actorKey), eq(browsers.idempotencyKey, idemKey))).limit(1))[0]
    : undefined;
  const replayed = await prior();
  if (replayed) return { status: 200, body: await replay(auth, replayed) };

  // Checked before anything exists, so a bad zone or locale is a 400, not a failed browser.
  if (input.fingerprint) {
    try { checkFingerprintInput(input.fingerprint); }
    catch (e) { if (e instanceof FingerprintInputError) throw new BrowserError(400, 'bad_request', e.message); throw e; }
  }
  if (input.web_bot_auth && !webBotAuthConfigured()) {
    throw new BrowserError(400, 'web_bot_auth_unavailable', 'Web Bot Auth is not set up on this installation');
  }
  const kind: BrowserKind = input.headful ? 'headful' : 'headless';
  // A proxy and request signing both need the current recipe's supervisor.
  const template = await readyTemplate(auth, kind, !!input.proxy || !!input.web_bot_auth);
  const id = `brw_${ulid()}`;
  const proxy = input.proxy ? resolveProxy(input.proxy) : null;
  const wba = input.web_bot_auth ? mintToken(id) : null;
  const inserted = await db.insert(browsers).values({
    id, orgId: auth.orgId, name: input.name ?? null, region: input.region ?? null,
    idleTimeoutMinutes: input.idle_timeout_minutes ?? 0, webBotAuthTokenHash: wba?.hash ?? null,
    metadata: input.metadata ?? null, profileId: input.profileId ?? null,
    // Milliseconds, as the column's default truncates (schema.ts): the list's cursor compares it.
    createdAt: new Date(),
    ...(proxy ? { proxy: proxyView(proxy) } : {}),
    ...(proxy?.type === 'custom' ? { proxyEnc: sealUpstream(proxy.upstream, auth.orgId, id) } : {}),
    idempotencyKey: idemKey, actorKey: idemKey ? actorKey : null, createdBy: auth.userId ?? null,
  }).onConflictDoNothing().returning({ id: browsers.id });
  if (!inserted.length) {
    // A concurrent create with the same key won the insert.
    const winner = await prior();
    if (winner) return { status: 200, body: await replay(auth, winner) };
    throw new BrowserError(409, 'in_progress', 'a create with this Idempotency-Key is in progress');
  }
  return { status: 201, body: await initialize(auth, id, template, kind, input, proxy, wba?.token ?? null) };
}

// The proxy goes in before Chromium is first asked: the check through it, then a restart
// of Chromium on it. Its refusal (a bad password, an unreachable proxy) fails the create
// with its own code; the browser is cleaned up either way.
// With a fingerprint the timezone and languages are the fingerprint's (every layer of it agrees),
// so the proxy step leaves them alone; without one they follow the exit (geo.ts). A fingerprint
// that named no place, on a proxy whose country was not known before the check, is drawn again
// for the exit's country and timezone (`follow`), so the whole identity says where the exit is.
async function setUpProxy(
  auth: AuthCtx, id: string, sandboxId: string, proxy: ResolvedProxy, fingerprinted: boolean,
  follow?: (geo: Geo) => Fingerprint | null,
): Promise<void> {
  let applied: Awaited<ReturnType<typeof applyProxy>>;
  try { applied = await applyProxy(sandboxId, proxy, { geo: !fingerprinted, follow }); }
  catch (e) { await failAndClean(auth, id, (e as Error).message); throw e instanceof BrowserError ? e : initFailed((e as Error).message); }
  await db.update(browsers).set({ proxy: proxyView(proxy, applied), updatedAt: new Date() }).where(eq(browsers.id, id));
}

async function initialize(
  auth: AuthCtx, id: string, template: { id: string; name: string }, kind: BrowserKind, input: CreateInput,
  proxy: ResolvedProxy | null = null, wbaToken: string | null = null,
) {
  let sandboxId: string | null = null;
  const t0 = Date.now();
  try {
    // The tag rides on the service channel: a caller's browser_id is stripped by the create.
    // The seed is the profile, so every browser started from it is the same machine; a browser
    // without one is its own. Only the current recipe's guest reads the fingerprint's env.
    // A proxy's country is the fingerprint's when the fingerprint names no place of its own.
    const fpIn: FingerprintInput = { ...(input.fingerprint || {}) };
    const proxyCountry = proxy?.country?.toUpperCase();
    if (proxyCountry && SUPPORTED_COUNTRIES.includes(proxyCountry) && !fpIn.country && !fpIn.timezone && !fpIn.locale) fpIn.country = proxyCountry;
    // Headful: the screen is the virtual display's and the window is maximized on it, so the
    // fingerprint says what the page will read (image.ts HEADFUL_SCREEN) rather than a drawn size.
    const draw = (fin: FingerprintInput): Fingerprint => {
      const drawn = fingerprintFor(input.profileId ?? id, fin);
      return kind === 'headful' ? {
        ...drawn,
        screen: { width: HEADFUL_SCREEN.width, height: HEADFUL_SCREEN.height },
        workArea: { top: 0, bottom: 0 },
        window: { width: HEADFUL_SCREEN.width, height: HEADFUL_SCREEN.height },
      } : drawn;
    };
    const fp = input.fingerprint === false || template.name !== BROWSER_KINDS[kind].template ? null : draw(fpIn);
    // No place named by the caller or known from the proxy: the exit's, once the check finds it.
    const follow = fp && !fpIn.country && !fpIn.timezone && !fpIn.locale
      ? (geo: Geo) => geo.country && SUPPORTED_COUNTRIES.includes(geo.country)
        ? draw({ ...fpIn, country: geo.country, ...(geo.timezone ? { timezone: geo.timezone } : {}) })
        : null
      : undefined;
    const envVars = { ...envFor(template.name), ...(fp ? fingerprintEnv(fp) : {}) };
    const res = await sbxCall(auth, 'POST', '/', {
      template: template.id,
      envVars: Object.keys(envVars).length ? envVars : undefined,
      expose: [{ port: BROWSER_PORT, public: false }],
      auto_stop_minutes: input.idle_timeout_minutes ?? 0,
      auto_resume: true,
      wait: true,
      ...BROWSER_KINDS[kind].sandbox,
      ...(input.region ? { region: input.region } : {}),
      // A managed proxy is the sandbox's residential proxy: its refusal (no provider,
      // not paid for) comes back before any sandbox exists.
      ...sandboxNetwork(proxy),
    }, undefined, { browser_id: id });
    sandboxId = res.body?.id ?? res.body?.sandbox_id ?? null;
    if (res.status >= 400 && !sandboxId) {
      // Refused before any sandbox existed: nothing to clean, and a retry with
      // the same key should try again rather than replay the refusal.
      await db.delete(browsers).where(eq(browsers.id, id));
      throw passthrough(res);
    }
    if (sandboxId) {
      const kept = await db.update(browsers).set({ sandboxId, updatedAt: new Date() })
        .where(and(eq(browsers.id, id), isNull(browsers.deletedAt))).returning({ id: browsers.id });
      if (!kept.length && await cleanIfDeleted(auth, id)) throw deletedWhileStarting();
    }
    if (res.status >= 400 || !sandboxId) throw new Error(`sandbox create answered ${res.status}: ${res.body?.error ?? 'no sandbox id'}`);
    // Create exposes the port itself when its 60 s hold saw the box running, and
    // says so in `exposed`. Only a create whose hold ran out needs the call here.
    const exposed = res.status === 201 && Array.isArray(res.body?.exposed)
      && res.body.exposed.some((x: any) => x?.port === BROWSER_PORT);
    // A browser restored from the template's image (headless, no proxy to set up, no profile to
    // load) is handed out once its sandbox runs and its CDP proxy listens: its Chromium starts as
    // the restore ends, and the proxy holds a client's upgrade until Chromium answers and the
    // fingerprint's session is on it (guest/cdp-proxy.cjs). The listening check also releases a
    // guest whose host did not write the create's env (image.ts CAPTURE_HOLD). The CDP probe still
    // runs, unawaited. Anything else, or a restored guest whose proxy does not listen in time,
    // waits for Chromium as before.
    const sid = sandboxId;
    const restored = res.status === 201 && res.body?.via === 'restore' && res.body?.state === 'running' && exposed
      && !input.prepare && !proxy && await proxyListening(sid);
    if (restored) {
      void execInvm(sid, cdpProbeCmd(CDP_PROBE_WAIT_MS / 1000), CDP_PROBE_WAIT_MS + CDP_PROBE_EXEC_SLACK_MS).catch(() => {});
    } else {
      await waitReady(sid, res.status === 201 ? res.body?.state : undefined, t0 + SANDBOX_RUNNING_TIMEOUT_MS, async () => {
        if (!exposed) {
          const ex = await sbxCall(auth, 'POST', `/${sid}/expose`, { port: BROWSER_PORT, public: false });
          if (ex.status >= 400) throw new Error(`exposing port ${BROWSER_PORT} answered ${ex.status}: ${ex.body?.error ?? ''}`);
        }
        if (proxy) await setUpProxy(auth, id, sid, proxy, fp !== null, follow);
      });
    }
    if (input.prepare) {
      try { await input.prepare(sandboxId); }
      catch (e) { await failAndClean(auth, id, (e as Error).message); throw e instanceof BrowserError ? e : initFailed((e as Error).message); }
    }
    if (wbaToken) {
      try { await startSigner(sandboxId, wbaToken); }
      catch (e) { await failAndClean(auth, id, (e as Error).message); throw e; }
    }
    const now = new Date();
    await db.update(browsers).set({ readyAt: now, updatedAt: now })
      .where(and(eq(browsers.id, id), isNull(browsers.deletedAt), isNull(browsers.failedAt)));
  } catch (e) {
    if (e instanceof BrowserError) throw e;
    if (await cleanIfDeleted(auth, id)) throw deletedWhileStarting();
    const why = (e as Error).message;
    await failAndClean(auth, id, why);
    throw initFailed(why);
  }
  if (await cleanIfDeleted(auth, id)) throw deletedWhileStarting();
  const { row, sbx } = await load(auth, id);
  const v = view(row, sbx);
  if (v.status !== 'running') throw initFailed(v.last_error ?? `browser is ${v.status}`);
  return withCdp(v, await mintCdp(auth, sandboxId!, DEFAULT_CDP_TTL_S));
}

/** Wait for the in-guest signer to intercept before Chromium's first request. */
const WBA_READY_WAIT_S = 15;

// The token reaches the guest only as a root-owned 0600 file (an exec's argv is
// readable by every guest user); the supervisor's signer loop picks it up. A
// create that asked for signed requests fails rather than hand out a browser
// that sends them unsigned.
async function startSigner(sandboxId: string, token: string): Promise<void> {
  const config = JSON.stringify({ endpoint: `${publicApiUrl().replace(/\/+$/, '')}${SIGN_PATH}`, token });
  let ok = false;
  try {
    await writeFile(sandboxId, WBA_CONFIG, Buffer.from(config), 0o600, 30_000);
    const r = await execInvm(sandboxId, wbaReadyCmd(WBA_READY_WAIT_S), WBA_READY_WAIT_S * 1000 + CDP_PROBE_EXEC_SLACK_MS);
    ok = (r?.exit_code ?? 1) === 0;
  } catch { /* reported below */ }
  if (!ok) throw new BrowserError(502, 'browser_web_bot_auth_failed', 'request signing could not be started in the browser');
}

// Same key again: the same browser with a fresh URL, the same failure, or
// "still running". A row a crashed create left behind is cleaned up here.
async function replay(auth: AuthCtx, b: Row) {
  const { row, sbx } = await load(auth, b.id);
  const v = await checkedView(row, sbx);
  if (v.status === 'starting') throw new BrowserError(409, 'in_progress', 'a create with this Idempotency-Key is still running; retry shortly');
  if (!row.readyAt && v.status === 'failed') {
    await failAndClean(auth, row.id, v.last_error ?? INTERRUPTED);
    throw initFailed(v.last_error ?? INTERRUPTED);
  }
  if (v.status === 'deleted' || v.status === 'failed' || v.status === 'unresponsive' || !row.sandboxId) return v;
  return withCdp(v, await mintCdp(auth, row.sandboxId, DEFAULT_CDP_TTL_S));
}

export async function getBrowser(auth: AuthCtx, id: string): Promise<BrowserView> {
  const { row, sbx } = await load(auth, id);
  return checkedView(row, sbx);
}

/** The view right after an operation that already knows where Chromium stands. */
async function loadView(auth: AuthCtx, id: string): Promise<BrowserView> {
  const { row, sbx } = await load(auth, id);
  return view(row, sbx);
}

/** What one region's page is asked: list.ts parseListQuery's answer, `limit` and `offset` free
 *  to differ (a merge asks a region for more than one page's worth). */
export type ListOptions = Pick<ListQuery, 'limit' | 'offset' | 'after' | 'filter' | 'total' | 'hash'>;

/** The cursor of the page after `row`. */
export const cursorAfter = (row: { created_at: string; id: string }, hash: string): string =>
  mintCursor({ t: row.created_at, i: row.id } satisfies Position, hash);

/**
 * One page of this region's browsers, newest first: (created_at DESC, id DESC) after the cursor's
 * position, or `offset` rows in for a legacy caller. Every filter is a condition of the query
 * (list.ts), the status one through statusSql, so the page holds `limit` matching rows when that
 * many exist. One row more than the page is read to know whether another follows; `total` is
 * counted only when the query asks for it (list.ts says when that is).
 */
export async function listBrowsers(auth: AuthCtx, q: ListOptions) {
  const { filter } = q;
  const where = and(
    orgScope(auth, browsers),
    // Implied by any live status (browsers_end_ck), and what lets the default list read the
    // partial index of live rows.
    liveOnly(filter.statuses) ? isNull(browsers.endedAt) : undefined,
    everyStatus(filter.statuses) ? undefined : sql`${statusSql} IN (${sql.join(filter.statuses.map((s) => sql`${s}`), sql`, `)})`,
    filter.profileId ? eq(browsers.profileId, filter.profileId) : undefined,
    filter.createdAfter ? gte(browsers.createdAt, new Date(filter.createdAfter)) : undefined,
    filter.createdBefore ? lt(browsers.createdAt, new Date(filter.createdBefore)) : undefined,
    metadataWhere(browsers.metadata, filter.metadata),
  );
  const page = and(where, q.after ? sql`(${browsers.createdAt}, ${browsers.id}) < (${q.after.t}::timestamptz, ${q.after.i})` : undefined);
  const [found, counted] = await Promise.all([
    db.select({ row: browsers, sbx: SBX_COLS }).from(browsers)
      .leftJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId)).leftJoin(templates, eq(templates.id, sandboxes.templateId))
      .where(page).orderBy(desc(browsers.createdAt), desc(browsers.id)).limit(q.limit + 1).offset(q.offset ?? 0),
    q.total
      ? db.select({ n: count() }).from(browsers).leftJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId)).where(where)
      : Promise.resolve(null),
  ]);
  const rows = found.slice(0, q.limit).map((r) => view(r.row, r.sbx?.state ? (r.sbx as NonNullable<Sbx>) : null));
  const hasMore = found.length > q.limit;
  return {
    rows,
    has_more: hasMore,
    next_cursor: hasMore && rows.length ? cursorAfter(rows[rows.length - 1], q.hash) : null,
    ...(counted ? { total: Number(counted[0].n) } : {}),
  };
}

const touch = (id: string) => db.update(browsers).set({ updatedAt: new Date() }).where(eq(browsers.id, id));

export async function pauseBrowser(auth: AuthCtx, id: string): Promise<BrowserView> {
  const { row, sbx } = await load(auth, id);
  if (deriveStatus(row, sbx).status !== 'running') throw new BrowserError(409, 'browser_not_running', 'browser is not running');
  const res = await sbxCall(auth, 'POST', `/${row.sandboxId}/pause`, {}, { wait_for_state: 'stopped', wait_timeout_ms: 60_000 });
  if (res.status === 409 && res.body?.code === 'sandbox_not_running') throw new BrowserError(409, 'browser_not_running', 'browser is not running');
  if (res.status >= 400) throw passthrough(res);
  await touch(id);
  return loadView(auth, id);
}

export async function resumeBrowser(auth: AuthCtx, id: string) {
  const { row, sbx } = await load(auth, id);
  if (deriveStatus(row, sbx).status !== 'paused') throw new BrowserError(409, 'browser_not_paused', 'browser is not paused');
  const sid = row.sandboxId!;
  const t0 = Date.now();
  const res = await sbxCall(auth, 'POST', `/${sid}/resume`, {}, { wait_for_state: 'running', wait_timeout_ms: 60_000 });
  if (res.status === 409 && res.body?.code === 'sandbox_not_paused') throw new BrowserError(409, 'browser_not_paused', 'browser is not paused');
  if (res.status >= 400) throw passthrough(res);
  await touch(id);
  // A resumed box is not ready until Chromium answers again. It is left
  // running on a timeout: the profile is the customer's, never ours to drop.
  try {
    await waitReady(sid, res.status === 200 ? res.body?.state : undefined, t0 + SANDBOX_RUNNING_TIMEOUT_MS);
  } catch (e) {
    throw new BrowserError(504, 'browser_not_ready', `browser resumed but is not ready: ${(e as Error).message}`);
  }
  return withCdp(await loadView(auth, id), await mintCdp(auth, sid, DEFAULT_CDP_TTL_S));
}

export async function cdpUrl(auth: AuthCtx, id: string, ttlS: number, rotate: boolean) {
  const { row, sbx } = await load(auth, id);
  const sid = row.sandboxId!;
  if (rotate) {
    // Cutting off earlier URLs never waits on Chromium: the guest is not asked.
    if (deriveStatus(row, sbx).status !== 'running') throw new BrowserError(409, 'browser_not_running', 'rotating the CDP URL needs a running browser');
    // Unexpose bumps the port's generation, which kills every earlier token.
    const del = await sbxCall(auth, 'DELETE', `/${sid}/expose/${BROWSER_PORT}`);
    if (del.status >= 400 && del.status !== 404) throw passthrough(del);
    return mintCdp(auth, sid, ttlS);
  }
  const { status, last_error } = await checkedView(row, sbx);
  if (status === 'unresponsive') throw new BrowserError(503, 'browser_not_ready', last_error!, NOT_ANSWERING_RETRY_S);
  if (!['running', 'paused', 'pausing', 'resuming'].includes(status)) {
    throw new BrowserError(409, 'browser_not_running', `browser is ${status}`);
  }
  return mintCdp(auth, sid, ttlS);
}

export async function deleteBrowser(auth: AuthCtx, id: string): Promise<{ id: string; status: 'deleted' }> {
  const [row] = await db.select().from(browsers).where(and(eq(browsers.id, id), orgScope(auth, browsers))).limit(1);
  if (!row) throw notFound();
  // Always sweep the sandboxes, even for a browser already marked deleted: a
  // repeated DELETE is how a leftover sandbox gets removed.
  await deleteSandboxes(auth, row);
  if (!row.deletedAt) {
    const now = new Date();
    // A browser that had already failed keeps that end: it ended when it failed.
    await db.update(browsers).set({
      deletedAt: now, updatedAt: now,
      endedAt: sql`COALESCE(${browsers.endedAt}, ${now.toISOString()}::timestamptz)`,
      endReason: sql`COALESCE(${browsers.endReason}, 'deleted')`,
    }).where(and(eq(browsers.id, id), isNull(browsers.deletedAt)));
  }
  return { id, status: 'deleted' };
}

// ── orphans ─────────────────────────────────────────────────────────────────

/** How long a browser keeps its row after its sandbox was deleted, before the sweep marks it. */
export const ORPHAN_GRACE_MS = 5 * 60_000;
/** Rows marked per pass; the next pass takes the rest. */
const ORPHAN_BATCH = 1000;
export const ORPHAN_REASON = 'the browser sandbox was deleted outside the browsers API';

/**
 * A browser whose sandbox was deleted behind its back (through the sandbox API, an
 * org's cleanup, a reaper) reads as `deleted` (deriveStatus) but kept its row, so it
 * stayed in every list and in `total` for good. This marks those rows deleted, ended
 * `orphaned` when the sandbox was, on proof only: the sandbox row exists and says it is
 * deleted, for longer than ORPHAN_GRACE_MS. A missing sandbox row is never proof (production
 * never removes one), and a browser that never became ready, or failed, is left as it is. The
 * row stays readable by id with its reason; only lists of live browsers stop showing it.
 * Regional, like the table.
 */
export async function reapOrphanedBrowsers(now = new Date()): Promise<string[]> {
  const cutoff = new Date(now.getTime() - ORPHAN_GRACE_MS);
  // DESTROY(browser-orphan-row-deleted): a browsers row only; the sandbox state is read as proof.
  const rows = await db.execute(sql`
    UPDATE browsers SET deleted_at = ${now.toISOString()}::timestamptz, updated_at = ${now.toISOString()}::timestamptz,
                        ended_at = COALESCE(o.sandbox_deleted_at, ${now.toISOString()}::timestamptz), end_reason = 'orphaned',
                        last_error = COALESCE(browsers.last_error, ${ORPHAN_REASON})
      FROM (
       SELECT b.id, s.deleted_at AS sandbox_deleted_at FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
        WHERE b.deleted_at IS NULL AND b.failed_at IS NULL AND b.ready_at IS NOT NULL
          AND (s.deleted_at IS NOT NULL OR s.state = 'deleted')
          AND COALESCE(s.deleted_at, b.updated_at) < ${cutoff.toISOString()}::timestamptz
        LIMIT ${ORPHAN_BATCH}) o
     WHERE browsers.id = o.id AND browsers.deleted_at IS NULL
    RETURNING browsers.id`) as unknown as { id: string }[];
  const ids = Array.from(rows, (r) => r.id);
  if (ids.length) console.log(`[browsers] marked ${ids.length} browser(s) deleted whose sandbox was deleted`);
  return ids;
}

/**
 * Ends no path recorded. A create a restart interrupted (no ready_at, no failure, older than
 * STARTING_STALE_MS) reads as failed but nothing marked it, and a failed or deleted row written
 * by a build from before the end was stored has no end_reason. Each is marked as it reads: the
 * interrupted create failed (with INTERRUPTED), the others with the end their marker says.
 *
 * An interrupted create is marked only when no live sandbox is left for it: neither a recorded
 * sandbox still alive nor one tagged with its id (the create may have made one before recording
 * it). One that has a sandbox keeps reading failed, in lists of ended browsers, until its owner's
 * DELETE removes the sandbox: this sweep removes no sandbox.
 */
export async function recordUnrecordedEnds(now = new Date()): Promise<{ interrupted: string[]; recorded: string[] }> {
  const at = now.toISOString();
  const stale = new Date(now.getTime() - STARTING_STALE_MS).toISOString();
  const interrupted = await db.execute(sql`
    UPDATE browsers SET failed_at = ${at}::timestamptz, updated_at = ${at}::timestamptz, ended_at = ${at}::timestamptz,
                        end_reason = 'failed', last_error = COALESCE(browsers.last_error, ${INTERRUPTED})
     WHERE browsers.id IN (
       SELECT b.id FROM browsers b
        WHERE b.ready_at IS NULL AND b.failed_at IS NULL AND b.deleted_at IS NULL AND b.ended_at IS NULL
          AND b.created_at < ${stale}::timestamptz
          AND NOT EXISTS (
            SELECT 1 FROM sandboxes s
             WHERE s.org_id = b.org_id AND s.deleted_at IS NULL AND s.state <> 'deleted'
               AND (s.id = b.sandbox_id OR (b.sandbox_id IS NULL AND s.metadata ->> 'browser_id' = b.id)))
        LIMIT ${ORPHAN_BATCH})
       AND browsers.failed_at IS NULL AND browsers.ready_at IS NULL
    RETURNING browsers.id`) as unknown as { id: string }[];
  const recorded = await db.execute(sql`
    UPDATE browsers SET ended_at = COALESCE(browsers.failed_at, browsers.deleted_at),
                        end_reason = CASE WHEN browsers.failed_at IS NOT NULL THEN 'failed'
                                          WHEN browsers.last_error = ${ORPHAN_REASON} THEN 'orphaned' ELSE 'deleted' END
     WHERE browsers.id IN (
       SELECT b.id FROM browsers b
        WHERE b.ended_at IS NULL AND (b.failed_at IS NOT NULL OR b.deleted_at IS NOT NULL)
        LIMIT ${ORPHAN_BATCH})
       AND browsers.ended_at IS NULL
    RETURNING browsers.id`) as unknown as { id: string }[];
  const out = { interrupted: Array.from(interrupted, (r) => r.id), recorded: Array.from(recorded, (r) => r.id) };
  if (out.interrupted.length) console.log(`[browsers] marked ${out.interrupted.length} interrupted create(s) failed`);
  if (out.recorded.length) console.log(`[browsers] recorded the end of ${out.recorded.length} browser(s) marked without one`);
  return out;
}

let orphanReaperStarted = false;
/** Region leader only: browsers is regional. Every 5 minutes. */
export function startBrowserOrphanReaper(isLeader: () => boolean): void {
  if (orphanReaperStarted) return;
  orphanReaperStarted = true;
  setInterval(() => {
    if (!isLeader()) return;
    reapOrphanedBrowsers()
      .then(() => recordUnrecordedEnds())
      .catch((e: any) => console.warn(`[browsers] orphan reaper failed: ${e?.message ?? e}`));
  }, 5 * 60_000).unref?.();
}

// ── retention ───────────────────────────────────────────────────────────────

/** How long an ended browser stays readable (get, and lists of ended browsers) before it is purged. */
export const ENDED_RETENTION_MS = 30 * 86_400_000;
/** Rows purged per batch, and batches per pass; the next pass takes the rest. */
const PURGE_BATCH = 1000;
const PURGE_BATCHES = 10;

/**
 * Removes the rows of browsers that ended more than ENDED_RETENTION_MS ago. After it a get is
 * 404 and no list shows the browser. A row goes only once nothing outlives it: its sandbox row
 * says it is deleted, or it never recorded one and no live sandbox carries its id. A row whose
 * sandbox is still alive (a failed create whose cleanup was refused) stays, so DELETE
 * /v1/browsers/:id can still remove that sandbox. A missing sandbox row is not proof either
 * (production never removes one). Regional, like the table.
 */
export async function purgeEndedBrowsers(now = new Date()): Promise<string[]> {
  const cutoff = new Date(now.getTime() - ENDED_RETENTION_MS).toISOString();
  const ids: string[] = [];
  for (let i = 0; i < PURGE_BATCHES; i++) {
    // DESTROY(browser-ended-row-purged): the browsers row of an ended browser; the sandbox state is read as proof.
    const rows = await db.execute(sql`
      DELETE FROM browsers WHERE browsers.id IN (
        SELECT b.id FROM browsers b LEFT JOIN sandboxes s ON s.id = b.sandbox_id
         WHERE b.ended_at IS NOT NULL AND b.ended_at < ${cutoff}::timestamptz
           AND ((b.sandbox_id IS NOT NULL AND (s.deleted_at IS NOT NULL OR s.state = 'deleted'))
             OR (b.sandbox_id IS NULL AND NOT EXISTS (
                   SELECT 1 FROM sandboxes t
                    WHERE t.org_id = b.org_id AND t.deleted_at IS NULL AND t.metadata ->> 'browser_id' = b.id)))
         LIMIT ${PURGE_BATCH})
      RETURNING browsers.id`) as unknown as { id: string }[];
    for (const r of rows) ids.push(r.id);
    if (rows.length < PURGE_BATCH) break;
  }
  if (ids.length) console.log(`[browsers] purged ${ids.length} browser(s) ended more than ${ENDED_RETENTION_MS / 86_400_000} days ago`);
  return ids;
}

let retentionPurgeStarted = false;
/** Region leader only: browsers is regional. Every hour. */
export function startBrowserRetentionPurge(isLeader: () => boolean): void {
  if (retentionPurgeStarted) return;
  retentionPurgeStarted = true;
  setInterval(() => {
    if (!isLeader()) return;
    purgeEndedBrowsers().catch((e: any) => console.warn(`[browsers] retention purge failed: ${e?.message ?? e}`));
  }, 60 * 60_000).unref?.();
}
