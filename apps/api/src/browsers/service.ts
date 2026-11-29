// Platinum Browsers: a browser is one sandbox running headless Chromium, plus a row naming it.
//
// Every sandbox operation goes through the real /v1/sandboxes route in-process
// (internalRequest), so quota, credits, metering, audit, pause and delete are
// the sandbox layer's, unchanged. This module only adds what a browser needs on
// top: the template pin, waiting until Chromium's CDP endpoint answers, the
// CDP URL, and a status read off the sandbox's state.

import { Hono } from 'hono';
import { ulid } from 'ulid';
import { and, count, desc, eq, inArray, isNull, like, or, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes, templates } from '../db/schema';
import { browsers } from './schema';
import { internalRequest, type ServiceMetadata } from '../compat/core/dispatch';
import { mintExposedPortUrl } from '../api/sandboxes';
import { orgScope } from '../api/_helpers';
import { execInvm } from '../invmAgent';
import { scopeAllows } from '../scopes';
import { publicRegionForDatacenter } from '../regions';
import { getAdminOrgId, type AuthCtx } from '../auth';
import {
  BROWSER_TEMPLATE, BROWSER_TEMPLATE_BUILD, BROWSER_TEMPLATE_PREFIXES, BROWSER_PORT, BROWSER_SANDBOX, envFor,
  cdpProbeCmd, cdpProbeOk, oneCdpProbe, CDP_PROBE_WAIT_MS, CDP_PROBE_EXEC_SLACK_MS, CDP_PROBE_INTERVAL_MS,
  CDP_READY_TIMEOUT_MS, SANDBOX_RUNNING_TIMEOUT_MS, SANDBOX_RUNNING_POLL_MS,
} from './image';

type BrowserStatus = 'starting' | 'running' | 'unresponsive' | 'pausing' | 'paused' | 'resuming' | 'failed' | 'deleted';
type Row = typeof browsers.$inferSelect;
type Sbx = { state: string; deletedAt: Date | null; region: string | null } | null;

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
    id: b.id, name: b.name, status, sandbox_id: b.sandboxId,
    region: publicRegionForDatacenter(sbx?.region) ?? b.region, idle_timeout_minutes: b.idleTimeoutMinutes,
    last_error: lastError, created_at: b.createdAt.toISOString(), updated_at: b.updatedAt.toISOString(),
  };
}
type BrowserView = ReturnType<typeof view>;

const SBX_COLS = { state: sandboxes.state, deletedAt: sandboxes.deletedAt, region: sandboxes.region };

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
    .leftJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId))
    .where(and(eq(browsers.id, id), orgScope(auth, browsers))).limit(1);
  if (!r) throw notFound();
  return { row: r.row, sbx: r.sbx?.state ? r.sbx : null };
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

async function currentTemplate() {
  const [t] = await db.select({ id: templates.id, state: templates.state }).from(templates)
    .where(and(isNull(templates.orgId), eq(templates.name, BROWSER_TEMPLATE), inArray(templates.state, ['ready', 'building'])))
    .orderBy(sql`CASE ${templates.state} WHEN 'ready' THEN 0 ELSE 1 END`, desc(templates.createdAt)).limit(1);
  return t ?? null;
}

// The newest ready template of an earlier recipe (the name carries the recipe,
// image.ts), the image before this one included. The current one is not ready
// when this is asked, so any ready browser template is an older one.
async function previousTemplate(): Promise<{ id: string; name: string } | null> {
  const [t] = await db.select({ id: templates.id, name: templates.name }).from(templates)
    .where(and(isNull(templates.orgId), eq(templates.state, 'ready'), or(...BROWSER_TEMPLATE_PREFIXES.map((p) => like(templates.name, `${p}%`)))))
    .orderBy(desc(templates.createdAt)).limit(1);
  return t ?? null;
}

/** Between automatic retries of a failed build of the current template. */
const FAILED_BUILD_RETRY_MS = 10 * 60_000;

// An upgrade that changed the recipe: a create served by the previous template
// starts the build of the current one, as the operator. Never two at once (the
// building row stops a second), and a failed build is retried by the next create
// once FAILED_BUILD_RETRY_MS has passed since it was made, each failure logged,
// so a build that failed once does not leave creates on the previous image for good.
let upgrading: Promise<void> | null = null;
function startUpgradeBuild(): void {
  upgrading ??= (async () => {
    const [last] = await db.select({ state: templates.state, createdAt: templates.createdAt }).from(templates)
      .where(and(isNull(templates.orgId), eq(templates.name, BROWSER_TEMPLATE))).orderBy(desc(templates.createdAt)).limit(1);
    if (last && (last.state !== 'failed' || Date.now() - last.createdAt.getTime() < FAILED_BUILD_RETRY_MS)) return;
    if (last) console.warn(`[browsers] template ${BROWSER_TEMPLATE}: the last build failed; building it again`);
    const r = await buildTemplate({ orgId: await getAdminOrgId(), apiKeyId: null, role: 'admin' });
    if (r.status >= 400) console.warn(`[browsers] template ${BROWSER_TEMPLATE} build -> ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
  })().catch((e) => console.warn(`[browsers] template ${BROWSER_TEMPLATE} build: ${(e as Error).message}`))
    .finally(() => { upgrading = null; });
}

// A building template is the normal first minutes after browsers are switched
// on: the caller only waits. After an upgrade the previous recipe's template
// serves creates until the current one is ready; browsers made from it keep
// running on it. A missing one needs an operator, so only an admin reads the
// template and the route that builds it.
async function readyTemplate(auth: AuthCtx): Promise<{ id: string; name: string }> {
  const t = await currentTemplate();
  if (t?.state === 'ready') return { id: t.id, name: BROWSER_TEMPLATE };
  const previous = await previousTemplate();
  if (previous) {
    if (!t) startUpgradeBuild();
    return previous;
  }
  if (t) throw new BrowserError(503, 'browser_template_unavailable', 'Browsers are being set up. Try again in a minute.', 60);
  throw new BrowserError(503, 'browser_template_unavailable', auth.role === 'admin'
    ? `the browser template ${BROWSER_TEMPLATE} is not built; build it with POST /v1/browsers/template`
    : 'Browsers are not available yet. Ask your administrator to finish setting them up.');
}

/** The operator path: build the pinned global template through the real templates route (admin only, checked there too). */
export async function buildTemplate(auth: AuthCtx): Promise<{ status: number; body: any }> {
  const t = await currentTemplate();
  if (t) return { status: 200, body: { id: t.id, name: BROWSER_TEMPLATE, state: t.state } };
  const { templatesRoute } = await import('../api/templates');
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
  app.route('/', templatesRoute);
  const res = await app.request('/from-image', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(BROWSER_TEMPLATE_BUILD),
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

type CreateInput = {
  name?: string; idle_timeout_minutes?: number; region?: string;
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

  const template = await readyTemplate(auth);
  const id = `brw_${ulid()}`;
  const inserted = await db.insert(browsers).values({
    id, orgId: auth.orgId, name: input.name ?? null, region: input.region ?? null,
    idleTimeoutMinutes: input.idle_timeout_minutes ?? 0,
    idempotencyKey: idemKey, actorKey: idemKey ? actorKey : null, createdBy: auth.userId ?? null,
  }).onConflictDoNothing().returning({ id: browsers.id });
  if (!inserted.length) {
    // A concurrent create with the same key won the insert.
    const winner = await prior();
    if (winner) return { status: 200, body: await replay(auth, winner) };
    throw new BrowserError(409, 'in_progress', 'a create with this Idempotency-Key is in progress');
  }
  return { status: 201, body: await initialize(auth, id, template, input) };
}

async function initialize(auth: AuthCtx, id: string, template: { id: string; name: string }, input: CreateInput) {
  let sandboxId: string | null = null;
  const t0 = Date.now();
  try {
    // The tag rides on the service channel: a caller's browser_id is stripped by the create.
    const res = await sbxCall(auth, 'POST', '/', {
      template: template.id,
      envVars: envFor(template.name),
      expose: [{ port: BROWSER_PORT, public: false }],
      auto_stop_minutes: input.idle_timeout_minutes ?? 0,
      auto_resume: true,
      wait: true,
      ...BROWSER_SANDBOX,
      ...(input.region ? { region: input.region } : {}),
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
    // A browser restored from the template's image is up once its sandbox runs: its CDP proxy
    // was already listening at capture, its Chromium starts as the restore ends, and the proxy
    // holds a client's upgrade until Chromium answers (image.ts CDP_PROXY_JS). So the create
    // hands it out without an in-guest probe; the probe still runs, unawaited, which also
    // releases a guest whose host did not write the create's env (image.ts CAPTURE_HOLD).
    // A cold boot, or a create that loads a profile into Chromium, waits for Chromium as before.
    const restored = res.status === 201 && res.body?.via === 'restore' && res.body?.state === 'running' && exposed && !input.prepare;
    if (restored) {
      void execInvm(sandboxId, cdpProbeCmd(CDP_PROBE_WAIT_MS / 1000), CDP_PROBE_WAIT_MS + CDP_PROBE_EXEC_SLACK_MS).catch(() => {});
    } else {
      await waitReady(sandboxId, res.status === 201 ? res.body?.state : undefined, t0 + SANDBOX_RUNNING_TIMEOUT_MS, exposed ? undefined : async () => {
        const ex = await sbxCall(auth, 'POST', `/${sandboxId}/expose`, { port: BROWSER_PORT, public: false });
        if (ex.status >= 400) throw new Error(`exposing port ${BROWSER_PORT} answered ${ex.status}: ${ex.body?.error ?? ''}`);
      });
    }
    if (input.prepare) {
      try { await input.prepare(sandboxId); }
      catch (e) { await failAndClean(auth, id, (e as Error).message); throw e instanceof BrowserError ? e : initFailed((e as Error).message); }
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

export async function listBrowsers(auth: AuthCtx, limit: number, offset: number) {
  const where = and(orgScope(auth, browsers), isNull(browsers.deletedAt));
  const [rows, [{ n }]] = await Promise.all([
    db.select({ row: browsers, sbx: SBX_COLS }).from(browsers)
      .leftJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId))
      .where(where).orderBy(desc(browsers.createdAt), desc(browsers.id)).limit(limit).offset(offset),
    db.select({ n: count() }).from(browsers).where(where),
  ]);
  return {
    rows: rows.map((r) => view(r.row, r.sbx?.state ? r.sbx : null)),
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
