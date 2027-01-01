// /v1/apps/log-targets: the places an organization wants the log lines of its apps sent. What is sent, and how, is
// telemetry/logExport.ts; what is kept of a target is apps/logTargets.ts.
//
// Whoever sets one decides where everything its apps print goes, so it is for owners and admins, as webhooks are.
// The address and the headers can hold a token: no answer, log or audit entry has more of them than the host and the
// names of the headers.
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import { z } from 'zod';
import { appsDomain } from '../appDomain';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { PreviewRefused } from '../apps/deploys';
import { ownDomains } from '../apps/domains';
import { type Standing, type TargetRow, logTargetsOn, nextRev, openTo, ourAddresses, sealTo, standing, standings, tryTarget } from '../apps/logTargets';
import { appLogTargets, apps } from '../apps/schema';
import { dbGlobal } from '../db/global';
import { EgressRefused, canonicalIp, resolvePublic } from '../net/publicEgress';
import { rateCheck } from '../rateLimit';
import type { LogFormat } from '../telemetry/exportFormats';
import { RESERVED_HEADER, type To } from '../telemetry/logExport';
import { orgScope, refuseOAuth, refuseScopedKey } from './_helpers';
import { gate, refusals } from './apps';

/** As many as the table has places for (its slot check). */
export const MAX_LOG_TARGETS = 3;
const MAX_HEADERS = 5, MAX_CHARS = 2048;
/** Test lines: each is a request to an address that anybody may own. */
const TEST_PACE = { target: { perS: 1 / 10, burst: 5 }, org: { perS: 1 / 3, burst: 20 } };

const Headers_ = z.record(z.string(), z.string().max(MAX_CHARS)).superRefine((headers, ctx) => {
  const no = (message: string) => ctx.addIssue({ code: 'custom', message });
  const names = Object.keys(headers);
  if (names.length > MAX_HEADERS) no(`at most ${MAX_HEADERS} headers`);
  if (new Set(names.map((n) => n.toLowerCase())).size < names.length) no('a header is there twice');
  for (const name of names) {
    // Not the value: it is a secret, and this is shown.
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]{1,64}$/i.test(name)) no('the name of a header is not valid');
    else if (RESERVED_HEADER.test(name)) no(`the header ${name} is set by us and cannot be changed`);
    else if (!/^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/.test(headers[name]!)) no(`the value of the header ${name} must be plain text without spaces around it`);
  }
});
const Url = z.string().min(1).max(MAX_CHARS);
const Create = z.strictObject({ format: z.enum(['otlp', 'jsonl']), url: Url, headers: Headers_.default({}), app_id: z.string().max(64).nullable().default(null) });
const Change = z.strictObject({ url: Url.optional(), headers: Headers_.optional(), resume: z.literal(true).optional() });

class No extends Error { constructor(readonly status: 400 | 404 | 409 | 429 | 503, readonly code: string, message: string, readonly retryAfterS?: number) { super(message); } }
const badUrl = (message: string) => new No(400, 'bad_url', message);

/**
 * The address as it is kept. Throws if nothing could be sent there: the sender refuses the same, and its owner is to hear
 * of it now and not from a target that fails.
 *
 * One answer for a name that is not there, one that leads to a private address, and one of ours: told apart, they would
 * say what names there are inside.
 */
export async function takeUrl(raw: string, format: LogFormat): Promise<URL> {
  let u: URL;
  try { u = new URL(raw); } catch { throw badUrl('`url` is not a URL'); }
  if (u.protocol !== 'https:') throw badUrl('`url` must begin with https://');
  if (u.port) throw badUrl('`url` must be on port 443');
  if (u.username || u.password) throw badUrl('`url` must not have a user name or password in it: send a header');
  u.hash = '';
  // Where OTLP over HTTP has its logs, for whoever gives the address of the collector alone.
  if (format === 'otlp' && u.pathname === '/') u.pathname = '/v1/logs';
  const host = u.hostname.replace(/\.$/, '');
  if ([...ownDomains(), appsDomain()].some((d) => d && (host === d || host.endsWith(`.${d}`)))) {
    throw badUrl(`\`url\` is an address of this platform. Logs can only be sent to a service outside it: a collector that runs as an app or a sandbox here cannot receive them yet`);
  }
  const ours = new Set((await ourAddresses().catch(() => { throw new No(503, 'try_again', 'the address could not be checked just now', 5); })).map((ip) => canonicalIp(ip) ?? ip));
  let addresses: string[];
  try { addresses = await Promise.race([resolvePublic(u.hostname), Bun.sleep(5_000).then(() => { throw new EgressRefused('unresolvable', 'no answer'); })]); }
  catch (e) { if (!(e instanceof EgressRefused)) throw e; addresses = []; }
  if (!addresses.length || addresses.some((ip) => ours.has(canonicalIp(ip) ?? ip))) {
    throw badUrl('`url` must lead to a service on the public internet, outside this platform. Its name was not found, or it leads to a private address, or to an app or a sandbox that runs here: a collector there cannot receive logs yet');
  }
  return u;
}

const view = (t: TargetRow, s: Standing) => ({
  id: t.id, format: t.format, host: t.host, header_names: t.headerNames, app_id: t.appId, ...s, created_at: t.createdAt, updated_at: t.updatedAt,
});
const seen = async (t: TargetRow) => view(t, (await standings([t])).get(t.id)!);

/** Runs `work` for whoever may, and answers what it threw. `change`: only owners and admins. */
async function answer(c: any, change: string | null, work: (auth: AuthCtx) => Promise<Response>): Promise<Response> {
  const g = gate(c); if (g) return g;
  const auth = c.get('auth') as AuthCtx;
  if (change) {
    const no = refuseOAuth(c, change) ?? refuseScopedKey(c, change); if (no) return no;
    if (auth.orgRole === 'member') return c.json({ error: 'owner/admin only', code: 'forbidden' }, 403);
  }
  if (!logTargetsOn()) return c.json({ error: 'this installation does not read the logs of apps, so there is nothing to send', code: 'telemetry_off' }, 404);
  return refusals(c, async () => {
    try { return await work(auth); }
    catch (e) {
      if (!(e instanceof No)) throw e;
      if (e.retryAfterS) c.header('retry-after', String(e.retryAfterS));
      return c.json({ error: e.message, code: e.code }, e.status);
    }
  });
}
const theirs = (auth: AuthCtx, id: string) => and(eq(appLogTargets.id, id), orgScope(auth, appLogTargets));
const notFound = () => new No(404, 'not_found', 'there is no such log target');
async function load(auth: AuthCtx, id: string): Promise<TargetRow> {
  const [t] = id.includes('\0') ? [] : await dbGlobal.select().from(appLogTargets).where(theirs(auth, id));
  if (!t) throw notFound();
  return t;
}
const note = (c: any, what: 'create' | 'update' | 'delete' | 'test', t: TargetRow, more: object = {}) =>
  audit(c, `app.log_target.${what}`, { resourceType: 'app_log_target', resourceId: t.id, metadata: { host: t.host, app_id: t.appId, ...more }, sync: true });
const body = async (c: any) => c.req.json().catch(() => null);

export const appLogTargetsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .get('/', (c) => answer(c, null, async (auth) => {
    const [unknown] = Object.keys(c.req.query());
    if (unknown !== undefined) throw new No(400, 'bad_request', `unknown parameter ${unknown}`);
    const rows = await dbGlobal.select().from(appLogTargets).where(orgScope(auth, appLogTargets)).orderBy(asc(appLogTargets.createdAt), asc(appLogTargets.id)).limit(500);
    const how = await standings(rows);
    return c.json({ log_targets: rows.map((t) => view(t, how.get(t.id)!)), limit: MAX_LOG_TARGETS });
  }))

  .post('/', (c) => answer(c, 'sending logs to another place', async (auth) => {
    const { format, url, headers, app_id: appId } = Create.parse(await body(c));
    const u = await takeUrl(url, format), id = `alt_${ulid()}`;
    const made = await dbGlobal.transaction(async (tx) => {
      if (appId !== null) {
        // Held against a delete of the app, which takes its targets with it.
        const [app] = appId.includes('\0') ? [] : await tx.select({ previewOf: apps.previewOf }).from(apps).where(and(eq(apps.id, appId), eq(apps.orgId, auth.orgId), isNull(apps.deletedAt))).for('share');
        if (!app) throw new No(404, 'not_found', 'app not found');
        if (app.previewOf) throw new PreviewRefused();
      }
      const taken = (await tx.select({ slot: appLogTargets.slot }).from(appLogTargets).where(eq(appLogTargets.orgId, auth.orgId))).map((t) => t.slot);
      const free = Array.from({ length: MAX_LOG_TARGETS }, (_, i) => i + 1).filter((slot) => !taken.includes(slot));
      // Another create can take the same place at this moment: then this one looks for the next.
      for (const slot of free) {
        const [row] = await tx.insert(appLogTargets).values({
          id, orgId: auth.orgId, slot, appId, format, host: u.host, headerNames: Object.keys(headers), secretEnc: sealTo({ url: u.href, headers }, { id, orgId: auth.orgId }), createdBy: auth.userId ?? null,
        }).onConflictDoNothing({ target: [appLogTargets.orgId, appLogTargets.slot] }).returning();
        if (row) return row;
      }
      throw new No(409, 'log_target_limit', `an organization can have ${MAX_LOG_TARGETS} log targets; delete one first`);
    });
    await note(c, 'create', made, { format, header_names: made.headerNames });
    return c.json(view(made, standing(made, [])), 201);
  }))

  // What kind of target it is and which app it is of stay: what waits for it was written for that.
  .patch('/:id', (c) => answer(c, 'changing where logs are sent', async (auth) => {
    const { url, headers, resume } = Change.parse(await body(c));
    if (url === undefined && headers === undefined && !resume) throw new No(400, 'bad_request', 'say what to change: `url`, `headers`, or `resume: true`');
    const was = await load(auth, c.req.param('id')), u = url === undefined ? null : await takeUrl(url, was.format);
    const now = await dbGlobal.transaction(async (tx) => {
      const [t] = await tx.select().from(appLogTargets).where(theirs(auth, was.id)).for('update');
      if (!t) throw notFound();
      // Without this, whoever may change the address could have a token they never saw sent to a place of their own.
      if (u && !headers && t.headerNames.length) throw new No(400, 'headers_required', `send the headers again with a new \`url\` (${t.headerNames.join(', ')}), or \`headers: {}\` for none`);
      let to: To | null = null;
      if (u) to = { url: u.href, headers: headers ?? {} };
      else if (headers) {
        const old = openTo(t);
        if (!old) throw new No(409, 'url_required', 'the stored address cannot be read any more: send `url` too');
        to = { url: old.url, headers };
      }
      const [row] = await tx.update(appLogTargets).set({
        ...(u ? { host: u.host } : {}), ...(to ? { headerNames: Object.keys(to.headers), secretEnc: sealTo(to, t) } : {}), rev: nextRev, updatedAt: sql`now()`,
      }).where(eq(appLogTargets.id, t.id)).returning();
      return row!;
    });
    await note(c, 'update', now, { fields: [u && 'url', headers && 'headers', resume && 'resume'].filter(Boolean), header_names: now.headerNames });
    return c.json(await seen(now));
  }))

  .delete('/:id', (c) => answer(c, 'deleting a log target', async (auth) => {
    const id = c.req.param('id'), [gone] = id.includes('\0') ? [] : await dbGlobal.delete(appLogTargets).where(theirs(auth, id)).returning();
    if (!gone) throw notFound();
    await note(c, 'delete', gone);
    return c.json({ ok: true });
  }))

  .post('/:id/test', (c) => answer(c, 'sending a test line', async (auth) => {
    const t = await load(auth, c.req.param('id'));
    for (const [key, { perS, burst }] of [[`target:${t.id}`, TEST_PACE.target], [`org:${t.orgId}`, TEST_PACE.org]] as const) {
      const r = rateCheck(`logtargettest:${key}`, perS, burst);
      if (!r.ok) throw new No(429, 'rate_limited', 'too many test lines, try again shortly', r.retryAfterS);
    }
    const said = await tryTarget(t).catch(() => { throw new No(503, 'telemetry_unavailable', 'the test line could not be sent just now, try again', 5); });
    await note(c, 'test', t, said);
    return c.json(said);
  }));
