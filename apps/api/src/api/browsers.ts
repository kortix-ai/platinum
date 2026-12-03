// /v1/browsers: Platinum Browsers. Thin handlers: validate, call
// browsers/service.ts, audit. Mounted behind the flags.browsers_enabled gate
// (server.ts), so with the flag off nothing here runs.

import { Hono } from 'hono';
import { z } from 'zod';
import { browserProfilesRoute } from './browserProfiles';
import { profileLoader } from '../browsers/profiles';
import { ProxyInput, checkProxy } from '../browsers/proxy';
import { audit } from '../audit';
import { browsersEnabled } from '../config';
import { regionalCreate } from '../regionalCreate';
import type { AuthCtx } from '../auth';
import { idemKeyInvalid, IDEM_KEY_MIN, IDEM_KEY_MAX } from '../idempotency';
import { suspendServerIdleTimeout } from '../responseStream';
import { spreadRetryAfterSeconds } from '../sheddingBrake';
import { PLATFORMS, SUPPORTED_COUNTRIES, type Platform } from '../browsers/fingerprint';
import { MetadataBody } from '../browsers/metadata';
import { mergePages, parseListQuery, type PageRow } from '../browsers/list';
import {
  BrowserError, DEFAULT_CDP_TTL_S, buildTemplate, cdpUrl, createBrowser, cursorAfter, deleteBrowser,
  getBrowser, listBrowsers, pauseBrowser, resumeBrowser,
} from '../browsers/service';

// The browser's fingerprint (browsers/fingerprint.ts): who the browser says it is, drawn from
// the saved profile (or the browser) so a profile always comes back as the same machine. The
// country picks the languages and the timezone (give the proxy's exit country); timezone and
// locale override it. `false`: Chromium as it is, for a client that brings its own.
const FingerprintBody = z.union([z.literal(false), z.object({
  country: z.string().length(2).refine((c) => SUPPORTED_COUNTRIES.includes(c.toUpperCase()), { message: `one of ${SUPPORTED_COUNTRIES.join(', ')}` }).optional(),
  timezone: z.string().min(1).max(64).optional(),
  locale: z.string().min(2).max(35).optional(),
  platform: z.enum(PLATFORMS as unknown as [Platform, ...Platform[]]).optional(),
}).strict()]);

const CreateBody = z.object({
  name: z.string().min(1).max(64).optional(),
  idle_timeout_minutes: z.number().int().min(0).max(43200).optional(),
  region: z.string().min(1).max(64).optional(),
  profile_id: z.string().min(1).max(64).optional(),
  fingerprint: FingerprintBody.optional(),
  // Its credentials are never echoed: not in a read, a log, an audit row or an error.
  proxy: ProxyInput.optional(),
  // A real Chromium window on a virtual display (browsers/image.ts); headless when left out.
  headful: z.boolean().optional(),
  // Sign every request the browser sends (browsers/webBotAuth.ts).
  web_bot_auth: z.boolean().optional(),
  // Owner tags (browsers/metadata.ts): returned on reads, and what GET /?metadata[k]=v matches.
  metadata: MetadataBody.optional(),
}).strict();

const TemplateBody = z.object({ headful: z.boolean().default(false) }).strict();

const CdpBody = z.object({
  ttl_seconds: z.number().int().min(60).max(86400).default(DEFAULT_CDP_TTL_S),
  rotate: z.boolean().default(false),
}).strict();

const bad = (c: any, e: z.ZodError) =>
  c.json({ error: e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), code: 'bad_request' }, 400);

// BrowserError is the module's answer; anything else is a real fault for apiOnError.
function refusal(c: any, e: BrowserError) {
  if (e.retryAfterS) c.header('Retry-After', String(spreadRetryAfterSeconds(e.retryAfterS)));
  return c.json({ error: e.message, code: e.code }, e.status as any);
}
async function answer(c: any, fn: () => Promise<unknown>, okStatus = 200) {
  try { return c.json(await fn(), okStatus); }
  catch (e) {
    if (e instanceof BrowserError) return refusal(c, e);
    throw e;
  }
}

const on = (id: string | null, ok: boolean) =>
  ({ resourceType: 'browser', resourceId: id, status: ok ? 'ok' as const : 'error' as const });

// Create and resume wait for Chromium (up to ~3.5 min), longer than the
// server's idle timeout would hold a silent connection.
async function held<T>(c: any, fn: () => Promise<T>): Promise<T> {
  const restore = suspendServerIdleTimeout(c.env, c.req.raw);
  try { return await fn(); } finally { restore(false); }
}

/** Mounted in front of the namespace (server.ts): off for the caller means the
 *  feature is invisible, a 404 before any handler or query runs. */
export const browsersGate = (c: any, next: () => Promise<void>) => {
  const auth = c.get('auth') as AuthCtx;
  return browsersEnabled(auth.orgId, auth.role === 'admin') ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404);
};

export const browsersRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  // First, so /profiles is never read as a browser id.
  .route('/', browserProfilesRoute)

  .post('/', async (c) => {
    const auth = c.get('auth');
    const idemKey = c.req.header('idempotency-key')?.trim() || null;
    if (idemKey && idemKeyInvalid(idemKey)) {
      return c.json({ error: `Idempotency-Key must be ${IDEM_KEY_MIN}-${IDEM_KEY_MAX} characters`, code: 'idempotency_key_invalid' }, 400);
    }
    const parsed = CreateBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return bad(c, parsed.error);
    // A browser's row lives in its sandbox's region (db/ownership.ts), so a create that names a
    // region this control plane does not serve goes there whole, with the caller's own
    // credential, before anything is made here. The in-process sandbox create cannot forward it:
    // its request carries no Authorization and a dispatcher-local URL, so the hop reached the
    // other region as an unauthenticated POST / and every such create failed.
    if (parsed.data.region) {
      const regional = await regionalCreate(c, parsed.data.region);
      if (regional) return regional;
    }
    try {
      // A profile is checked before any sandbox exists; its state loads once Chromium answers.
      const { profile_id, ...input } = parsed.data;
      // A proxy this installation cannot serve is refused before anything is made.
      if (input.proxy) checkProxy(input.proxy);
      const prepare = profile_id ? await profileLoader(auth, profile_id) : undefined;
      const out = await held(c, () => createBrowser(auth, { ...input, profileId: profile_id, prepare }, idemKey));
      await audit(c, 'browser.create', on(out.body.id, true));
      return c.json(out.body, out.status);
    } catch (e) {
      await audit(c, 'browser.create', on(null, false));
      if (e instanceof BrowserError) return refusal(c, e);
      throw e;
    }
  })

  .get('/', async (c) => {
    // browsers/list.ts: limit, cursor (or the legacy offset), status, profile_id, created_after,
    // created_before, metadata[key]=value, include=total. Malformed is a 400, never ignored.
    const auth = c.get('auth');
    const q = parseListQuery(c.req.queries(), auth.orgId);
    if ('error' in q) return c.json({ error: q.error, code: q.code }, 400);
    // A browser's row lives in its sandbox's region (db/ownership.ts), so this region's table is
    // only part of the list. The peers are GET /v1/sandboxes's (regionFanout.ts): multi-region
    // orgs, or ?regions=all; a region that did not answer is named, never passed off as an empty
    // one. Loaded here, not at the top: regionFanout pulls in regions and config, and importing
    // this route must keep needing only browsersEnabled from ../config (route tests mock it that
    // narrowly).
    const { fanOut, mergeRows, regionalSandboxPages, sandboxListPeers } = await import('../regionFanout');
    const peers = sandboxListPeers(c);
    if (!peers.length) return c.json(await listBrowsers(auth, q));
    const regionsBody = (replies: { region: string }[], unavailable: { region: string; error: string }[]) => {
      if (unavailable.length) c.header('x-pt-unavailable-regions', unavailable.map((r) => r.region).join(','));
      return { asked: replies.map((r) => r.region), unavailable };
    };

    if (q.offset !== null) {
      // Legacy offset paging, merged as before: every region's prefix from its start, one global
      // offset applied after the merge.
      const prefix = q.offset + q.limit;
      if (prefix > 10_000) return c.json({ error: 'regional listing offset exceeds 10000 rows', code: 'pagination_limit' }, 400);
      const [local, replies] = await Promise.all([listBrowsers(auth, { ...q, limit: prefix, offset: 0 }), regionalSandboxPages(c, peers, prefix)]);
      const merged = mergeRows(local.rows, replies, { sortKey: 'created_at' });
      const rows = merged.rows.slice(q.offset, q.offset + q.limit);
      const total = (local.total ?? 0) + replies.reduce((n, r) => n + (r.ok ? r.total ?? 0 : 0), 0);
      const hasMore = q.offset + rows.length < total;
      return c.json({
        rows, total, has_more: hasMore, next_cursor: hasMore && rows.length ? cursorAfter(rows[rows.length - 1], q.hash) : null,
        regions: regionsBody(replies, merged.unavailable),
      });
    }

    // Keyset: every region answers the same request (the cursor, the filters, the limit) for its
    // own rows, and the pages merge by the key they were cut on (list.ts mergePages). The cursor
    // carries one position, valid in every region: they all order by (created_at, id).
    const pick = (body: any): unknown[] => {
      if (!body || !Array.isArray(body.rows) || body.rows.length > q.limit || typeof body.has_more !== 'boolean'
          || !body.rows.every((r: any) => r && typeof r.id === 'string' && typeof r.created_at === 'string')
          || (q.total && !Number.isSafeInteger(body.total))) {
        throw new Error('invalid regional browser page');
      }
      return [body];
    };
    const [local, replies] = await Promise.all([listBrowsers(auth, q), fanOut(c, pick, peers, { query: { limit: String(q.limit) } })]);
    const answered = replies.filter((r) => r.ok).map((r) => r.rows[0] as { rows: PageRow[]; has_more: boolean; total?: number });
    const merged = mergePages([local as { rows: PageRow[]; has_more: boolean }, ...answered], q.limit);
    const unavailable = replies.filter((r) => !r.ok).map((r) => ({ region: r.region, error: r.error ?? 'unknown' }));
    return c.json({
      rows: merged.rows, has_more: merged.has_more,
      next_cursor: merged.has_more && merged.rows.length ? cursorAfter(merged.rows[merged.rows.length - 1], q.hash) : null,
      ...(q.total ? { total: (local.total ?? 0) + answered.reduce((n, p) => n + (p.total ?? 0), 0) } : {}),
      regions: regionsBody(replies, unavailable),
    });
  })

  // Operator path for the pinned global template (the headful one with
  // {"headful": true}): admins only, and the templates route it drives refuses
  // a global build to anyone else as well.
  .post('/template', async (c) => {
    const auth = c.get('auth');
    if (auth.role !== 'admin') {
      await audit(c, 'browser.template_build', on(null, false));
      return c.json({ error: 'admin only', code: 'forbidden' }, 403);
    }
    const parsed = TemplateBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return bad(c, parsed.error);
    const out = await buildTemplate(auth, parsed.data.headful ? 'headful' : 'headless');
    await audit(c, 'browser.template_build', on(out.body?.id ?? null, out.status < 400));
    return c.json(out.body, out.status as any);
  })

  .get('/:id', (c) => answer(c, () => getBrowser(c.get('auth'), c.req.param('id'))))

  .post('/:id/pause', async (c) => {
    const id = c.req.param('id');
    const res = await answer(c, () => pauseBrowser(c.get('auth'), id));
    await audit(c, 'browser.pause', on(id, res.status < 400));
    return res;
  })

  .post('/:id/resume', async (c) => {
    const id = c.req.param('id');
    const res = await held(c, () => answer(c, () => resumeBrowser(c.get('auth'), id)));
    await audit(c, 'browser.resume', on(id, res.status < 400));
    return res;
  })

  .post('/:id/cdp-url', async (c) => {
    const id = c.req.param('id');
    const parsed = CdpBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return bad(c, parsed.error);
    const res = await answer(c, () => cdpUrl(c.get('auth'), id, parsed.data.ttl_seconds, parsed.data.rotate));
    // A URL is a credential: every mint is recorded, a rotation by name.
    await audit(c, parsed.data.rotate ? 'browser.cdp_url_rotate' : 'browser.cdp_url', on(id, res.status < 400));
    return res;
  })

  .delete('/:id', async (c) => {
    const id = c.req.param('id');
    const res = await answer(c, () => deleteBrowser(c.get('auth'), id));
    await audit(c, 'browser.delete', on(id, res.status < 400));
    return res;
  });
