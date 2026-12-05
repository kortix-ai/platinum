// /v1/browsers: Platinum Browsers. Thin handlers: validate, call
// browsers/service.ts, audit. Mounted behind the flags.browsers_enabled gate
// (server.ts), so with the flag off nothing here runs.

import { Hono } from 'hono';
import { z } from 'zod';
import { browserProfilesRoute } from './browserProfiles';
import { WebBotAuthBody, browserSigningKeysRoute, signingKeyForCreate } from './browserSigningKeys';
import { profileLoader } from '../browsers/profiles';
import { ProxyInput, checkProxy } from '../browsers/proxy';
import { audit } from '../audit';
import { browsersEnabled } from '../config';
import { regionalCreate } from '../regionalCreate';
import type { AuthCtx } from '../auth';
import { handoffField } from '../browsers/live';
import { idemKeyInvalid, IDEM_KEY_MIN, IDEM_KEY_MAX } from '../idempotency';
import { suspendServerIdleTimeout } from '../responseStream';
import { spreadRetryAfterSeconds } from '../sheddingBrake';
import { PLATFORMS, SUPPORTED_COUNTRIES, type Platform } from '../browsers/fingerprint';
import { MetadataBody, metadataFilter } from '../browsers/metadata';
import {
  BrowserError, DEFAULT_CDP_TTL_S, buildTemplate, cdpUrl, createBrowser, deleteBrowser,
  getBrowser, listBrowsers as listBrowsersMatching, pauseBrowser, resumeBrowser,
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

const CreateFields = z.object({
  name: z.string().min(1).max(64).optional(),
  idle_timeout_minutes: z.number().int().min(0).max(43200).optional(),
  region: z.string().min(1).max(64).optional(),
  profile_id: z.string().min(1).max(64).optional(),
  // "restricted": CDP clients can drive pages but not read cookies (browsers/guest/cdp-filter.cjs).
  cdp_access: z.enum(['full', 'restricted']).optional(),
  // true: CDP clients get the page's console calls and uncaught errors, and pages can tell a
  // client is attached (browsers/guest/cdp-proxy.cjs part 4). Off by default.
  console_events: z.boolean().optional(),
  fingerprint: FingerprintBody.optional(),
  // Cost guardrail (browsers/limits.ts): paused, or deleted, once it has run this long in one go.
  max_duration_minutes: z.number().int().min(1).max(10080).optional(),
  on_expire: z.enum(['pause', 'delete']).optional(),
  // Its credentials are never echoed: not in a read, a log, an audit row or an error.
  proxy: ProxyInput.optional(),
  // A real Chromium window on a virtual display (browsers/image.ts); headless when left out.
  headful: z.boolean().optional(),
  // Sign every request the browser sends (browsers/webBotAuth.ts); widened below to take an org key.
  web_bot_auth: z.boolean().optional(),
  // Owner tags (browsers/metadata.ts): returned on reads, and what GET /?metadata[k]=v matches.
  metadata: MetadataBody.optional(),
}).strict();

// web_bot_auth: true signs under the platform's key, { key_id } under one of the org's own
// (browsers/signingKeys.ts). Still strict: extend keeps the object's unknown-key refusal.
const CreateBody = CreateFields.extend({ web_bot_auth: WebBotAuthBody.optional() });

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
  .route('/signing-keys', browserSigningKeysRoute)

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
      const { profile_id, web_bot_auth, ...input } = parsed.data;
      // An org key is checked before anything is made: another org's or a retired one is refused here.
      const wbaKey = typeof web_bot_auth === 'object' ? await signingKeyForCreate(auth, web_bot_auth.key_id) : undefined;
      // A proxy this installation cannot serve is refused before anything is made.
      if (input.proxy) checkProxy(input.proxy);
      const prepare = profile_id ? await profileLoader(auth, profile_id) : undefined;
      const out = await held(c, () => createBrowser(auth, { ...input, web_bot_auth: !!web_bot_auth, web_bot_auth_key: wbaKey, profileId: profile_id, prepare }, idemKey));
      await audit(c, 'browser.create', on(out.body.id, true));
      return c.json(out.body, out.status);
    } catch (e) {
      await audit(c, 'browser.create', on(null, false));
      if (e instanceof BrowserError) return refusal(c, e);
      throw e;
    }
  })

  // X-Total-Running on the list: the org's browsers running here (browsers/limits.ts), one COUNT
  // beside the list's own read. A middleware, so the list handler is left as it is.
  .use('/', async (c, next) => {
    if (c.req.method !== 'GET') return next();
    const running = import('../browsers/limits')
      .then(({ runningBrowsers }) => runningBrowsers(c.get('auth').orgId)).catch(() => null);
    await next();
    const n = await running;
    if (c.res.status === 200 && n !== null) c.header('X-Total-Running', String(n));
  })

  .get('/', async (c) => {
    // metadata[key]=value (browsers/metadata.ts): exact, every pair. Each listBrowsers below runs
    // with it, and a region asked for its share of the list is sent the same query string.
    const filter = metadataFilter(c.req.queries());
    if ('error' in filter) return c.json({ error: filter.error, code: 'bad_request' }, 400);
    const listBrowsers = (auth: AuthCtx, limit: number, offset: number) => listBrowsersMatching(auth, limit, offset, filter.match);
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '50') || 50, 1), 200);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0') || 0, 0);
    // A browser's row lives in its sandbox's region (db/ownership.ts), so this
    // region's table is only part of the list. Merged exactly as GET
    // /v1/sandboxes merges (regionFanout.ts): the same peers (multi-region orgs,
    // or ?regions=all), one global offset applied after the merge, and a region
    // that did not answer named, never passed off as an empty one. Loaded here,
    // not at the top: regionFanout pulls in regions and config, and importing
    // this route must keep needing only browsersEnabled from ../config (route
    // tests mock it that narrowly).
    const { mergeRows, regionalSandboxPages, sandboxListPeers } = await import('../regionFanout');
    const peers = sandboxListPeers(c);
    if (!peers.length) return c.json(await listBrowsers(c.get('auth'), limit, offset));
    const prefix = offset + limit;
    if (prefix > 10_000) return c.json({ error: 'regional listing offset exceeds 10000 rows', code: 'pagination_limit' }, 400);
    const [local, replies] = await Promise.all([listBrowsers(c.get('auth'), prefix, 0), regionalSandboxPages(c, peers, prefix)]);
    const merged = mergeRows(local.rows, replies, { sortKey: 'created_at' });
    const rows = merged.rows.slice(offset, offset + limit);
    const total = local.total + replies.reduce((n, r) => n + (r.ok ? r.total ?? 0 : 0), 0);
    if (merged.unavailable.length) c.header('x-pt-unavailable-regions', merged.unavailable.map((r) => r.region).join(','));
    return c.json({
      rows, total, has_more: offset + rows.length < total,
      regions: { asked: replies.map((r) => r.region), unavailable: merged.unavailable },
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
  // The org's running browsers against how many its pool fits (browsers/limits.ts). Loaded on
  // use: importing this route must keep needing only browsersEnabled from ../config.
  .get('/limits', async (c) => {
    const { browserLimits } = await import('../browsers/limits');
    return c.json(await browserLimits(c.get('auth')));
  })
  // A request another region forwarded (x-pt-proxied, crossRegionProxy.ts PROXY_HEADER) reads no usage.
  .use('/:id', async (c, next) => {
    if (c.req.header('x-pt-proxied') !== '1') return next();
    const { withoutUsage } = await import('../browsers/usage');
    return withoutUsage(next);
  })

  // With the browser's handoff (browsers/live.ts): the active one, or the last to end.
  .get('/:id', (c) => answer(c, async () => {
    const v = await getBrowser(c.get('auth'), c.req.param('id'));
    return { ...v, handoff: await handoffField(v) };
  }))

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
