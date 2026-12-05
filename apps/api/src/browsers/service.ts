// Platinum Browsers: a browser is one sandbox running Chromium (headless, or headful on a virtual
// display when asked), plus a row naming it.
//
// Every sandbox operation goes through the real /v1/sandboxes route in-process
// (internalRequest), so quota, credits, metering, audit, pause and delete are
// the sandbox layer's, unchanged. This module only adds what a browser needs on
// top: the template pin, waiting until Chromium's CDP endpoint answers, the
// CDP URL, and a status read off the sandbox's state.

import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import { and, count, desc, eq, inArray, isNull, like, or, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes, templates } from '../db/schema';
import { browsers } from './schema';
import { internalRequest, type ServiceMetadata } from '../compat/core/dispatch';
import { mintExposedPortUrl } from '../api/sandboxes';
import { orgScope } from '../api/_helpers';
import { execInvm, writeFile } from '../invmAgent';
import { publicApiUrl } from '../publicUrl';
import { mintToken, SIGN_PATH, webBotAuthConfigured } from './webBotAuth';
import { scopeAllows } from '../scopes';
import { LIFETIME_COLS, idleTimeoutFor, lifetimeCreateBody, lifetimeInputError, lifetimeView, restartClock, type OnExpire } from './limits';
import { browserUsage, usageWanted } from './usage';
import { publicRegionForDatacenter } from '../regions';
import { getAdminOrgId, type AuthCtx } from '../auth';
import { cfgBool, K } from '../config';
import { PT_HOME_REGION, isHomeRegion } from '../cpRegion';
import {
  BROWSER_KINDS, BROWSER_PORT, HEADFUL_SCREEN, HEADFUL_WORK_AREA, LAUNCH_FLAGS_ENV, envFor, kindOfTemplate, type BrowserKind,
  cdpProbeCmd, cdpProbeOk, oneCdpProbe, proxyListeningCmd, CDP_PROBE_WAIT_MS, CDP_PROBE_EXEC_SLACK_MS, CDP_PROBE_INTERVAL_MS,
  CDP_READY_TIMEOUT_MS, SANDBOX_RUNNING_TIMEOUT_MS, SANDBOX_RUNNING_POLL_MS, WBA_CONFIG, wbaReadyCmd,
  CDP_ACCESS_ENV, CONSOLE_EVENTS_ENV, consoleEventsMarkCmd, CDP_FILTER_FILE, CDP_FILTER_JS, LAUNCH_DIR, restrictedCdpProbeCmd, writeRestrictedPolicyCmd, RESTART_CHROMIUM_CMD,
  SUM_ENV,
} from './image';
import { checkFingerprintInput, fingerprintEnv, fingerprintFor, FingerprintInputError, SUPPORTED_COUNTRIES, type Fingerprint, type FingerprintInput } from './fingerprint';
import type { Geo } from './geo';
import { applyProxy, launchFlags, proxyView, resolveProxy, sandboxNetwork, sealUpstream, type ProxyRequest, type ResolvedProxy } from './proxy';
import { type Metadata, metadataView, metadataWhere } from './metadata';

type BrowserStatus = 'starting' | 'running' | 'unresponsive' | 'pausing' | 'paused' | 'resuming' | 'failed' | 'deleted';
type Row = typeof browsers.$inferSelect;
type Sbx = { state: string; deletedAt: Date | null; region: string | null; template: string | null;
  cpu?: number | null; sandboxCreatedAt?: Date | null; lifetime?: unknown } | null;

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

function view(b: Row, sbx: Sbx, cdpAnswers = true) {
  const { status, lastError } = deriveStatus(b, sbx, Date.now(), cdpAnswers);
  return {
    id: b.id, name: b.name, status, sandbox_id: b.sandboxId, headful: kindOfTemplate(sbx?.template) === 'headful',
    region: publicRegionForDatacenter(sbx?.region) ?? b.region, idle_timeout_minutes: b.idleTimeoutMinutes,
    // Its maximum run time (limits.ts): when a running browser is paused, or deleted, by it.
    ...lifetimeView(sbx, status),
    // The proxy as reads show it: never its credentials (proxy.ts proxyView).
    proxy: b.proxy ?? null,
    // The org's own key it signs with; null = the platform's key (or not signing).
    web_bot_auth_key_id: b.webBotAuthKeyId ?? null,
    web_bot_auth: b.webBotAuthTokenHash !== null,
    metadata: metadataView(b.metadata),
    last_error: lastError, created_at: b.createdAt.toISOString(), updated_at: b.updatedAt.toISOString(),
    // How long its create took: from the request (the row is made first) to taking CDP connections.
    started_in_ms: b.readyAt ? Math.max(0, b.readyAt.getTime() - b.createdAt.getTime()) : null,
  };
}
type BrowserView = ReturnType<typeof view>;

const SBX_COLS = { state: sandboxes.state, deletedAt: sandboxes.deletedAt, region: sandboxes.region, template: templates.name, cpu: sandboxes.cpu, ...LIFETIME_COLS };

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

// Who builds a browser template: the home region only. The template catalogue is global
// (db/ownership.ts), and a build stamps its host's region on the global row (templates.ts), which
// every create that names no region then inherits (sandboxes.ts effectiveRegion). Built from
// another region, every such create would land there, and an org without that region's grant
// would get 403 region_not_enabled. Other regions read the replicated row and only wait.

/** The wait after the first failed build of a kind's current template; each further failure in a
 *  row doubles it, up to FAILED_BUILD_MAX_RETRY_MS. Every attempt pulls a 2-3 GB image. */
export const FAILED_BUILD_RETRY_MS = 10 * 60_000;
export const FAILED_BUILD_MAX_RETRY_MS = 6 * 60 * 60_000;
/** The wait before the next attempt after `failures` failed attempts in a row. */
export function buildRetryMs(failures: number): number {
  return Math.min(FAILED_BUILD_RETRY_MS * 2 ** Math.max(0, failures - 1), FAILED_BUILD_MAX_RETRY_MS);
}
/** Rows read for the failures in a row: past the count that reaches the cap. */
const FAILED_ROWS_READ = 8;
const minutes = (ms: number) => `${Math.round(ms / 60_000)} min`;
/** The last line of a build log: what the build said when it stopped. */
const lastLogLine = (log: string | null) => (log ?? '').trim().split('\n').pop()?.trim().slice(0, 300) || 'no build log';

// An attempt the templates route refused (no healthy build host, for one) leaves no row, so the
// rows cannot count it: this process does, per kind, until a build is accepted or the template
// is ready or building. A failed build leaves a failed row, which every control plane can count.
type Refusals = { count: number; at: number; reason: string };
const refusals = new Map<BrowserKind, Refusals>();

// The one way a template gets built without an operator asking: the current template of a kind,
// on the home region, when it is missing (never built, or a recipe this deploy changed), or when
// the attempts before failed and buildRetryMs of them has passed since the last. A no-op while it
// is ready or building. Never two at once per kind in this process (the map), nor across control
// planes (the templates route admits one build per global name). Exactly one log line per attempt,
// none for a check that waits. The home region leader's keeper calls it at boot and every
// TEMPLATE_CHECK_MS, switching Browsers on calls it (as the admin who did), and so does a create
// that finds the current template missing. Resolves once the templates route answered.
const upgrading = new Map<BrowserKind, Promise<void>>();
function startUpgradeBuild(kind: BrowserKind, as?: AuthCtx): Promise<void> {
  if (!isHomeRegion()) return Promise.resolve();
  const running = upgrading.get(kind);
  if (running) return running;
  const name = BROWSER_KINDS[kind].template;
  const build = (async () => {
    const rows = await db.select({ id: templates.id, state: templates.state, createdAt: templates.createdAt, buildLogs: templates.buildLogs })
      .from(templates).where(and(isNull(templates.orgId), eq(templates.name, name))).orderBy(desc(templates.createdAt)).limit(FAILED_ROWS_READ);
    if (rows[0] && rows[0].state !== 'failed') { refusals.delete(kind); return; }
    const failedRows = rows.findIndex((r) => r.state !== 'failed');
    const refused = refusals.get(kind);
    const failures = (failedRows === -1 ? rows.length : failedRows) + (refused?.count ?? 0);
    const lastAt = Math.max(rows[0]?.createdAt.getTime() ?? 0, refused?.at ?? 0);
    if (failures > 0 && Date.now() - lastAt < buildRetryMs(failures)) return;
    const last = refused && refused.at >= (rows[0]?.createdAt.getTime() ?? 0) ? refused.reason
      : rows[0] ? `${rows[0].id}: ${lastLogLine(rows[0].buildLogs)}` : '';
    let reason: string | null = null;
    try {
      const auth: AuthCtx = { ...(as ?? { apiKeyId: null }), orgId: as?.orgId || await getAdminOrgId(), role: 'admin' };
      const r = await buildTemplate(auth, kind);
      if (r.status >= 400) reason = `the templates route refused it (${r.status}: ${String(r.body?.error ?? JSON.stringify(r.body)).slice(0, 200)})`;
    } catch (e) { reason = `the build request failed (${(e as Error).message})`; }
    if (reason) {
      refusals.set(kind, { count: (refused?.count ?? 0) + 1, at: Date.now(), reason });
      console.warn(`[browsers] template ${name}: build attempt ${failures + 1} failed: ${reason}; next attempt in ${minutes(buildRetryMs(failures + 1))}`);
      return;
    }
    refusals.delete(kind);
    if (failures) console.warn(`[browsers] template ${name}: building it again, attempt ${failures + 1} after ${failures} failed in a row (last: ${last}); if it fails, the next waits ${minutes(buildRetryMs(failures + 1))}`);
    else console.log(`[browsers] template ${name} is not built; building it`);
  })().catch((e) => console.warn(`[browsers] template ${name}: could not read its builds: ${(e as Error).message}`))
    .finally(() => { upgrading.delete(kind); });
  upgrading.set(kind, build);
  return build;
}

/** Start the build of every kind's current template that needs one (startUpgradeBuild), as `as`
 *  when given: switching Browsers on passes its admin, so the build's audit row names them. */
export async function buildBrowserTemplates(as?: AuthCtx): Promise<void> {
  await Promise.all((Object.keys(BROWSER_KINDS) as BrowserKind[]).map((kind) => startUpgradeBuild(kind, as)));
}

/** One pass of the keeper: every kind's current template is built before any create asks for it.
 *  The home region's leader only (see above): nothing elsewhere, on a follower, or while Browsers
 *  are off. Whether it ran. */
export async function ensureBrowserTemplates(isLeader: () => boolean): Promise<boolean> {
  if (!isHomeRegion() || !isLeader() || !cfgBool(K.BROWSERS_ENABLED)) return false;
  await buildBrowserTemplates();
  return true;
}

/** How often the keeper checks every kind's current template. */
export const TEMPLATE_CHECK_MS = 10 * 60_000;
/** How soon a pass follows boot, a won election, or Browsers switched on. A tick that is not due costs nothing. */
const TEMPLATE_TICK_MS = 15_000;

let templateKeeperStarted = false;
/** The home region's leader only. A deploy that changed a recipe has both kinds' templates building
 *  within seconds of that leader coming up, so no create is the one that waits for a build. */
export function startBrowserTemplateKeeper(isLeader: () => boolean): void {
  if (templateKeeperStarted) return;
  templateKeeperStarted = true;
  let nextAt = 0;
  const tick = () => {
    if (Date.now() < nextAt) return;
    ensureBrowserTemplates(isLeader)
      .then((ran) => { if (ran) nextAt = Date.now() + TEMPLATE_CHECK_MS; })
      .catch((e: any) => console.warn(`[browsers] template keeper failed: ${e?.message ?? e}`));
  };
  tick();
  setInterval(tick, TEMPLATE_TICK_MS).unref?.();
}

/** Why the current template of a kind is not there when its build failed: the newest row of its
 *  name is a failed one, or (this process's own) the templates route refused the last attempt. */
async function lastFailure(kind: BrowserKind): Promise<{ id: string | null; reason: string } | null> {
  const [last] = await db.select({ id: templates.id, state: templates.state, createdAt: templates.createdAt, buildLogs: templates.buildLogs })
    .from(templates).where(and(isNull(templates.orgId), eq(templates.name, BROWSER_KINDS[kind].template)))
    .orderBy(desc(templates.createdAt)).limit(1);
  const refused = refusals.get(kind);
  if (refused && refused.at >= (last?.createdAt.getTime() ?? 0)) return { id: null, reason: refused.reason };
  return last?.state === 'failed' ? { id: last.id, reason: lastLogLine(last.buildLogs) } : null;
}

/** What a create reads while its kind's current template is not ready and nothing older serves
 *  it. Nobody is told to build anything: it builds itself (startUpgradeBuild). After a failed
 *  build, everyone reads that it failed and is retried; an admin also reads why. */
function templateUnavailable(auth: AuthCtx, kind: BrowserKind, failure: { id: string | null; reason: string } | null, needsCurrent: boolean) {
  const what = needsCurrent ? 'Browsers with a proxy, request signing or restricted CDP' : kind === 'headful' ? 'Headful browsers' : 'Browsers';
  if (!failure) {
    return new BrowserError(503, 'browser_template_unavailable', needsCurrent
      ? `${what} are being set up. Try again in a minute.`
      : `${what} are being set up for this release (a few minutes). Try again in a minute.`, 60);
  }
  const why = auth.role !== 'admin' ? ''
    : ` Last failure: ${failure.reason}${failure.id ? ` (template ${failure.id}; its build log: GET /v1/templates/${failure.id})` : ''}.`;
  return new BrowserError(503, 'browser_template_unavailable', `${what} are temporarily unavailable: the image build failed; retrying automatically.${why}`, 60);
}

// A ready current template is the whole hot path: one read, nothing started, nothing waited for.
// A building one is the first minutes after a deploy that changed the recipe, or after Browsers
// were switched on: the caller only waits. Meanwhile the previous recipe's template serves
// creates; browsers made from it keep running on it. A missing one starts its build here too, on
// the home region (its leader normally started it at boot), and a create nothing serves waits.
// A proxy needs the current recipe (its supervisor runs the forwarder): while an upgrade
// builds it, a create with a proxy waits rather than start on the previous image.
async function readyTemplate(auth: AuthCtx, kind: BrowserKind, needsCurrent = false): Promise<{ id: string; name: string }> {
  const name = BROWSER_KINDS[kind].template;
  const t = await currentTemplate(kind);
  if (t?.state === 'ready') return { id: t.id, name };
  if (!t) void startUpgradeBuild(kind);
  const previous = await previousTemplate(kind);
  if (previous && !needsCurrent) return previous;
  throw templateUnavailable(auth, kind, t ? null : await lastFailure(kind), !!previous);
}

/** The operator path: build the pinned global template of a kind through the real templates route
 *  (admin only, checked there too). Optional: the home region builds it by itself. Elsewhere it
 *  only reads it: a build there would pin every create that names no region to that region. */
export async function buildTemplate(auth: AuthCtx, kind: BrowserKind = 'headless'): Promise<{ status: number; body: any }> {
  const { template: name, build, route } = BROWSER_KINDS[kind];
  const t = await currentTemplate(kind);
  if (t) return { status: 200, body: { id: t.id, name, state: t.state } };
  if (!isHomeRegion()) {
    return { status: 409, body: { error: `browser templates are built by the home region (${PT_HOME_REGION}), which builds this one by itself`, code: 'not_home_region' } };
  }
  const { templatesRoute } = await import('../api/templates');
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
  app.route('/', templatesRoute);
  const res = await app.request(route, {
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
  await db.update(browsers).set({ failedAt: now, lastError: why, updatedAt: now })
    .where(and(eq(browsers.id, id), isNull(browsers.deletedAt), isNull(browsers.failedAt)));
  const [row] = await db.select().from(browsers).where(eq(browsers.id, id)).limit(1);
  if (row) await deleteSandboxes(auth, row).catch((e) => console.warn('[browsers] cleanup', id, (e as Error).message));
}

// ── operations ──────────────────────────────────────────────────────────────

export type CdpAccess = 'full' | 'restricted';

type CreateInput = {
  name?: string; idle_timeout_minutes?: number; region?: string;
  /** Omitted: the default fingerprint (fingerprint.ts); false: none. */
  fingerprint?: FingerprintInput | false;
  /** The saved profile the browser starts from: its fingerprint's seed. */
  profileId?: string;
  /** Paused (or deleted) once it has run this long in one go (limits.ts). */
  max_duration_minutes?: number; on_expire?: OnExpire;
  /** Checked by the route (proxy.ts checkProxy); resolved here once the browser has its id. */
  proxy?: ProxyRequest;
  /** "restricted": every CDP client goes through the guest's filter (guest/cdp-filter.cjs). */
  cdp_access?: CdpAccess;
  /** CDP clients' Runtime domain reaches Chromium: they get the page's console calls and uncaught
   *  errors, and pages can tell a client is attached (guest/cdp-proxy.cjs part 4). Off by default. */
  console_events?: boolean;
  /** A real Chromium window on a virtual display instead of headless Chromium (image.ts). */
  headful?: boolean;
  /** With web_bot_auth: sign under this org key (signingKeys.ts keyForCreate) instead of the platform's. */
  web_bot_auth_key?: { kid: string; lineage: string };
  /** Sign every request the browser sends (browsers/webBotAuth.ts). */
  web_bot_auth?: boolean;
  /** The caller's owner tags (metadata.ts), checked by the route. */
  metadata?: Metadata;
  /** Runs once Chromium answers, before the browser is handed out (a saved profile's load).
   *  Its BrowserError fails the create with that code; the browser is cleaned up either way. */
  prepare?: (sandboxId: string) => Promise<void>;
};

export async function createBrowser(auth: AuthCtx, input: CreateInput, idemKey: string | null): Promise<{ status: 200 | 201; body: any }> {
  // Cost guardrails (limits.ts): a policy needs its duration, and a create that names no idle
  // timeout gets the org's default.
  const lifetimeError = lifetimeInputError(input);
  if (lifetimeError) throw new BrowserError(400, 'bad_request', lifetimeError);
  input = { ...input, idle_timeout_minutes: idleTimeoutFor(auth, input.idle_timeout_minutes) };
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
  if (input.web_bot_auth && !input.web_bot_auth_key && !webBotAuthConfigured()) {
    throw new BrowserError(400, 'web_bot_auth_unavailable', 'Web Bot Auth is not set up on this installation');
  }
  const kind: BrowserKind = input.headful ? 'headful' : 'headless';
  // A proxy, request signing and restricted CDP all need the current recipe's guest.
  const template = await readyTemplate(auth, kind, !!input.proxy || !!input.web_bot_auth || input.cdp_access === 'restricted');
  const id = `brw_${ulid()}`;
  const proxy = input.proxy ? resolveProxy(input.proxy) : null;
  const wba = input.web_bot_auth ? mintToken(id) : null;
  const inserted = await db.insert(browsers).values({
    ...(wba && input.web_bot_auth_key ? { webBotAuthKeyId: input.web_bot_auth_key.kid, webBotAuthKeyLineage: input.web_bot_auth_key.lineage } : {}),
    id, orgId: auth.orgId, name: input.name ?? null, region: input.region ?? null,
    idleTimeoutMinutes: input.idle_timeout_minutes ?? 0, webBotAuthTokenHash: wba?.hash ?? null,
    metadata: input.metadata ?? null,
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
// of Chromium on it (none for a quick managed proxy whose switches came with the env). Its refusal (a bad password, an unreachable proxy) fails the create
// with its own code; the browser is cleaned up either way.
// With a fingerprint the timezone and languages are the fingerprint's (every layer of it agrees),
// so the proxy step leaves them alone; without one they follow the exit (geo.ts). A fingerprint
// that named no place, on a proxy whose country was not known before the check, is drawn again
// for the exit's country and timezone (`follow`), so the whole identity says where the exit is.
async function setUpProxy(
  auth: AuthCtx, id: string, sandboxId: string, proxy: ResolvedProxy, fingerprinted: boolean,
  follow?: (geo: Geo) => Fingerprint | null, launch = true,
): Promise<void> {
  let applied: Awaited<ReturnType<typeof applyProxy>>;
  try { applied = await applyProxy(sandboxId, proxy, { geo: !fingerprinted, follow, launch }); }
  catch (e) { await failAndClean(auth, id, (e as Error).message); throw e instanceof BrowserError ? e : initFailed((e as Error).message); }
  await db.update(browsers).set({ proxy: proxyView(proxy, applied), updatedAt: new Date() }).where(eq(browsers.id, id));
}

/**
 * START=2 and SUM for an env that releases a restored guest (it carries PT_BROWSER_START): the
 * guest exports it only once the file it reads holds exactly these lines (image.ts
 * ENV_COMPLETE_WAIT). SUM is the sha256 of the PT_BROWSER_ lines but SUM, as KEY=VALUE, sorted
 * bytewise, each ending in a newline: what `grep | LC_ALL=C sort | sha256sum` computes there.
 */
export function withEnvSum(env: Record<string, string>): Record<string, string> {
  if (!(START_ENV_KEY in env)) return env;
  const out: Record<string, string> = { ...env, [START_ENV_KEY]: '2' };
  delete out[SUM_ENV];
  const lines = Object.entries(out).filter(([k]) => k.startsWith('PT_BROWSER_')).map(([k, v]) => `${k}=${v}`)
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  out[SUM_ENV] = createHash('sha256').update(lines.map((l) => l + '\n').join('')).digest('hex');
  return out;
}
const START_ENV_KEY = 'PT_BROWSER_START';

async function initialize(
  auth: AuthCtx, id: string, template: { id: string; name: string }, kind: BrowserKind, input: CreateInput,
  proxy: ResolvedProxy | null = null, wbaToken: string | null = null,
) {
  let sandboxId: string | null = null;
  const t0 = Date.now();
  try {
    // The tag rides on the service channel: a caller's browser_id is stripped by the create.
    // So does the profile's, which keys a managed proxy's exit (residentialGrants.ts).
    // The seed is the profile, so every browser started from it is the same machine; a browser
    // without one is its own. Only the current recipe's guest reads the fingerprint's env.
    // A proxy's country is the fingerprint's when the fingerprint names no place of its own.
    const fpIn: FingerprintInput = { ...(input.fingerprint || {}) };
    const proxyCountry = proxy?.country?.toUpperCase();
    if (proxyCountry && SUPPORTED_COUNTRIES.includes(proxyCountry) && !fpIn.country && !fpIn.timezone && !fpIn.locale) fpIn.country = proxyCountry;
    // Headful: the screen is the virtual display's and the window is maximized in its work area,
    // so the fingerprint says what the page will read (image.ts HEADFUL_SCREEN, HEADFUL_WORK_AREA)
    // rather than a drawn size.
    const draw = (fin: FingerprintInput): Fingerprint => {
      const drawn = fingerprintFor(input.profileId ?? id, fin);
      return kind === 'headful' ? {
        ...drawn,
        screen: { width: HEADFUL_SCREEN.width, height: HEADFUL_SCREEN.height },
        workArea: { ...HEADFUL_WORK_AREA },
        window: { width: HEADFUL_SCREEN.width, height: HEADFUL_SCREEN.height - HEADFUL_WORK_AREA.top - HEADFUL_WORK_AREA.bottom },
      } : drawn;
    };
    const fp = input.fingerprint === false || template.name !== BROWSER_KINDS[kind].template ? null : draw(fpIn);
    // No place named by the caller or known from the proxy: the exit's, once the check finds it.
    const follow = fp && !fpIn.country && !fpIn.timezone && !fpIn.locale
      ? (geo: Geo) => geo.country && SUPPORTED_COUNTRIES.includes(geo.country)
        ? draw({ ...fpIn, country: geo.country, ...(geo.timezone ? { timezone: geo.timezone } : {}) })
        : null
      : undefined;
    const restricted = input.cdp_access === 'restricted';
    // A managed proxy with the fingerprint on and the place known (no follow): the identity is
    // settled before the browser starts, and all a proxy changes for Chromium is two constant
    // switches (proxy.ts launchFlags). They ride on the create's env (image.ts LAUNCH_FLAGS_ENV),
    // so Chromium starts with them: no launch file, no restart (1 s of the supervisor's loop plus a
    // Chromium start), and the browser takes the restored path. The exit is still checked before
    // the create answers. Measured on Dev 2026-12-03: 4.6-6.0 s per managed create against 1.2 s.
    const quickProxy = proxy?.type === 'managed' && fp !== null && !follow;
    // The mode in the env too: the guest's CDP proxy refuses every client until the filter is in.
    // console_events in the env as well, so every start and resume of the box keeps it.
    const envVars = withEnvSum({
      ...envFor(template.name), ...(fp ? fingerprintEnv(fp) : {}), ...(restricted ? { [CDP_ACCESS_ENV]: 'restricted' } : {}),
      ...(input.console_events ? { [CONSOLE_EVENTS_ENV]: '1' } : {}),
      ...(quickProxy ? { [LAUNCH_FLAGS_ENV]: launchFlags(null, 'managed').join(' ') } : {}),
    });
    const res = await sbxCall(auth, 'POST', '/', {
      template: template.id,
      envVars: Object.keys(envVars).length ? envVars : undefined,
      // A restricted browser's CDP port is exposed only once its filter is in and proven (the
      // mint at the end exposes it): a guest restored without the create's env serves full CDP
      // until the filter is written, and no URL can reach it before then.
      expose: restricted ? undefined : [{ port: BROWSER_PORT, public: false }],
      auto_stop_minutes: input.idle_timeout_minutes ?? 0,
      auto_resume: true,
      // The maximum run time rides on the sandbox (limits.ts LIFETIME_KEY).
      ...lifetimeCreateBody(input),
      wait: true,
      ...BROWSER_KINDS[kind].sandbox,
      ...(input.region ? { region: input.region } : {}),
      // A managed proxy is the sandbox's residential proxy: its refusal (no provider,
      // not paid for) comes back before any sandbox exists.
      ...sandboxNetwork(proxy),
    }, undefined, { browser_id: id, ...(input.profileId ? { browser_profile_id: input.profileId } : {}) });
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
    // guest whose host did not write the create's env (image.ts captureHold). The CDP probe still
    // runs, unawaited. Anything else, or a restored guest whose proxy does not listen in time,
    // waits for Chromium as before. A restricted browser waits too: its filter goes in first.
    const sid = sandboxId;
    const restored = res.status === 201 && res.body?.via === 'restore' && res.body?.state === 'running' && exposed
      && !input.prepare && (!proxy || quickProxy) && !restricted && await proxyListening(sid);
    if (restored) {
      void execInvm(sid, cdpProbeCmd(CDP_PROBE_WAIT_MS / 1000), CDP_PROBE_WAIT_MS + CDP_PROBE_EXEC_SLACK_MS).catch(() => {});
      // The exit check runs while Chromium starts; a dead exit still fails the create.
      if (proxy) await setUpProxy(auth, id, sid, proxy, fp !== null, follow, false);
    } else {
      await waitReady(sid, res.status === 201 ? res.body?.state : undefined, t0 + SANDBOX_RUNNING_TIMEOUT_MS, async () => {
        if (!exposed && !restricted) {
          const ex = await sbxCall(auth, 'POST', `/${sid}/expose`, { port: BROWSER_PORT, public: false });
          if (ex.status >= 400) throw new Error(`exposing port ${BROWSER_PORT} answered ${ex.status}: ${ex.body?.error ?? ''}`);
        }
        if (restricted) await restrictCdp(auth, id, sid, 'write');
        if (proxy) await setUpProxy(auth, id, sid, proxy, fp !== null, follow, !quickProxy);
      });
    }
    // Proven before a profile's cookies go in: a client of the proxy cannot read them.
    if (restricted) await restrictCdp(auth, id, sid, 'prove');
    if (input.console_events) await markConsoleEvents(auth, id, sid);
    if (input.prepare) {
      try { await input.prepare(sandboxId); }
      catch (e) { await failAndClean(auth, id, (e as Error).message); throw e instanceof BrowserError ? e : initFailed((e as Error).message); }
    }
    if (wbaToken) {
      try { await startSigner(sandboxId, wbaToken); }
      catch (e) { await failAndClean(auth, id, (e as Error).message); throw e; }
    }
    // A maximum run time counts from here, not from the create call (limits.ts CLOCK).
    if (input.max_duration_minutes !== undefined) await restartClock(sandboxId);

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
  return { ...withCdp(v, await mintCdp(auth, sandboxId!, DEFAULT_CDP_TTL_S)), cdp_access: input.cdp_access ?? 'full', console_events: !!input.console_events };
}

// console_events in the guest as a file too (image.ts CONSOLE_EVENTS_FILE), written before the
// create answers, so the CDP proxy sees it at the first client even on a guest restored from the
// template's image that started before the host wrote the create's env (image.ts CAPTURE_HOLD). A
// create that asked for it fails rather than hand out a browser whose clients get no console events.
async function markConsoleEvents(auth: AuthCtx, id: string, sandboxId: string): Promise<void> {
  let ok = false;
  try { ok = ((await execInvm(sandboxId, consoleEventsMarkCmd(), 15_000))?.exit_code ?? 1) === 0; } catch { /* reported below */ }
  if (ok) return;
  const why = 'console events could not be turned on in the browser';
  await failAndClean(auth, id, why);
  throw new BrowserError(500, 'browser_console_events_failed', why);
}

/** How long the proof waits for a client to get through the filter (Chromium may be starting). */
const RESTRICT_PROVE_WAIT_S = 20;
/** The proof's exit when Chromium does not enforce the managed policy (image.ts restrictedCdpProbeCmd). */
const RESTRICT_POLICY_NOT_IN_FORCE = 4;

// Restricted CDP (guest/cdp-filter.cjs, and the managed policy that is its enforcing layer).
// `write`: the filter goes into the guest as a temporary file moved into place, so the proxy never
// loads half of one (the launch directory is the supervisor's, made at boot); then the policy
// (image.ts writeRestrictedPolicyCmd), which the supervisor also writes when the create's env
// reaches it, and a guest restored from the template's image may not have had that. `prove`: from
// inside the guest, Chromium must block its DevTools port and file:// by policy, and a client of
// the proxy must be refused the cookies. Chromium reads the policy only when it starts, so a proof
// that finds it not in force restarts Chromium once and asks again. A create that asked for it
// fails rather than hand out a browser whose CDP is not restricted.
async function restrictCdp(auth: AuthCtx, id: string, sandboxId: string, step: 'write' | 'prove'): Promise<void> {
  let ok = false;
  try {
    if (step === 'write') {
      const tmp = `${CDP_FILTER_FILE}.new`;
      const r0 = await execInvm(sandboxId, ['sh', '-c', `i=0; until [ -d ${LAUNCH_DIR} ]; do i=$((i+1)); [ $i -gt 100 ] && exit 3; sleep 0.1; done`], 15_000);
      if ((r0?.exit_code ?? 1) !== 0) throw new Error('no launch directory');
      await writeFile(sandboxId, tmp, Buffer.from(CDP_FILTER_JS), 0o644, 15_000);
      const r = await execInvm(sandboxId, ['sh', '-c', `chown root:root ${tmp} && chmod 644 ${tmp} && mv -f ${tmp} ${CDP_FILTER_FILE}`], 15_000);
      if ((r?.exit_code ?? 1) !== 0) throw new Error('the filter was not moved into place');
      const p = await execInvm(sandboxId, writeRestrictedPolicyCmd(), 15_000);
      ok = (p?.exit_code ?? 1) === 0;
    } else {
      const prove = () => execInvm(sandboxId, restrictedCdpProbeCmd(RESTRICT_PROVE_WAIT_S), RESTRICT_PROVE_WAIT_S * 1000 + CDP_PROBE_EXEC_SLACK_MS);
      let r = await prove();
      if ((r?.exit_code ?? 1) === RESTRICT_POLICY_NOT_IN_FORCE) {
        await execInvm(sandboxId, RESTART_CHROMIUM_CMD, 15_000);
        r = await prove();
      }
      ok = (r?.exit_code ?? 1) === 0;
    }
  } catch { /* reported below */ }
  if (ok) return;
  const why = step === 'write' ? 'the restricted CDP filter could not be written into the browser'
    : 'the browser\'s CDP could not be proven restricted';
  await failAndClean(auth, id, why);
  throw new BrowserError(502, 'browser_cdp_restrict_failed', why);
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

export async function getBrowser(auth: AuthCtx, id: string): Promise<BrowserView & { usage: Awaited<ReturnType<typeof browserUsage>> | null }> {
  const { row, sbx } = await load(auth, id);
  // Usage (usage.ts) is two indexed reads, run while the guest is asked whether Chromium answers.
  // A failed read is `usage: null`, never a failed get; a request another region forwards (its
  // ownership probe or a forwarded call, usage.ts withoutUsage) skips it.
  const usage = usageWanted() ? browserUsage(row, sbx?.cpu ?? null).catch(() => null) : Promise.resolve(null);
  const [v, u] = await Promise.all([checkedView(row, sbx), usage]);
  return { ...v, usage: u };
}

/** The view right after an operation that already knows where Chromium stands. */
async function loadView(auth: AuthCtx, id: string): Promise<BrowserView> {
  const { row, sbx } = await load(auth, id);
  return view(row, sbx);
}

// Newest first by the created_at reads show (milliseconds), then id: the key GET /v1/browsers
// merges several regions' pages on (regionFanout.ts mergeRows). Postgres keeps microseconds, and
// ordering by them would disagree with the merge for two browsers in one millisecond, so a page
// boundary between them would list one twice and drop the other. No index serves the expression,
// so Postgres sorts the org's live browsers (top-N) instead of reading browsers_org_created_idx in
// order; the count beside it reads all of them anyway. Once created_at is stored in milliseconds
// (#3928), the expression changes nothing and the plain column order is the same order.
const LIST_ORDER = [desc(sql`date_trunc('milliseconds', ${browsers.createdAt})`), desc(browsers.id)] as const;

/** One page of this region's browsers, newest first. `match`: only browsers whose metadata
 *  has every pair (metadata.ts). */
export async function listBrowsers(auth: AuthCtx, limit: number, offset: number, match: Metadata = {}) {
  const where = and(orgScope(auth, browsers), isNull(browsers.deletedAt), metadataWhere(browsers.metadata, match));
  const [rows, [{ n }]] = await Promise.all([
    db.select({ row: browsers, sbx: SBX_COLS }).from(browsers)
      .leftJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId)).leftJoin(templates, eq(templates.id, sandboxes.templateId))
      .where(where).orderBy(...LIST_ORDER).limit(limit).offset(offset),
    db.select({ n: count() }).from(browsers).where(where),
  ]);
  return {
    rows: rows.map((r) => view(r.row, r.sbx?.state ? (r.sbx as NonNullable<Sbx>) : null)),
    total: Number(n), has_more: offset + rows.length < Number(n),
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
    await db.update(browsers).set({ deletedAt: now, updatedAt: now }).where(and(eq(browsers.id, id), isNull(browsers.deletedAt)));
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
 * stayed in every list and in `total` for good. This marks those rows deleted, on
 * proof only: the sandbox row exists and says it is deleted, for longer than
 * ORPHAN_GRACE_MS. A missing sandbox row is never proof (production never removes one),
 * and a browser that never became ready, or failed, is left as it is. The row stays
 * readable by id with its reason; only lists stop showing it. Regional, like the table.
 */
export async function reapOrphanedBrowsers(now = new Date()): Promise<string[]> {
  const cutoff = new Date(now.getTime() - ORPHAN_GRACE_MS);
  // DESTROY(browser-orphan-row-deleted): a browsers row only; the sandbox state is read as proof.
  const rows = await db.execute(sql`
    UPDATE browsers SET deleted_at = ${now.toISOString()}::timestamptz, updated_at = ${now.toISOString()}::timestamptz,
                        last_error = COALESCE(browsers.last_error, ${ORPHAN_REASON})
     WHERE browsers.id IN (
       SELECT b.id FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
        WHERE b.deleted_at IS NULL AND b.failed_at IS NULL AND b.ready_at IS NOT NULL
          AND (s.deleted_at IS NOT NULL OR s.state = 'deleted')
          AND COALESCE(s.deleted_at, b.updated_at) < ${cutoff.toISOString()}::timestamptz
        LIMIT ${ORPHAN_BATCH})
       AND browsers.deleted_at IS NULL
    RETURNING browsers.id`) as unknown as { id: string }[];
  const ids = Array.from(rows, (r) => r.id);
  if (ids.length) console.log(`[browsers] marked ${ids.length} browser(s) deleted whose sandbox was deleted`);
  return ids;
}

let orphanReaperStarted = false;
/** Region leader only: browsers is regional. Every 5 minutes. */
export function startBrowserOrphanReaper(isLeader: () => boolean): void {
  if (orphanReaperStarted) return;
  orphanReaperStarted = true;
  setInterval(() => {
    if (!isLeader()) return;
    reapOrphanedBrowsers().catch((e: any) => console.warn(`[browsers] orphan reaper failed: ${e?.message ?? e}`));
  }, 5 * 60_000).unref?.();
}
