// /v1/browsers: Platinum Browsers. Thin handlers: validate, call
// browsers/service.ts, audit. Mounted behind the flags.browsers_enabled gate
// (server.ts), so with the flag off nothing here runs.

import { Hono } from 'hono';
import { z } from 'zod';
import { accountsOff, accountsOn, browserProfilesRoute } from './browserProfiles';
import { checkNotHeld } from '../browsers/profileLease';
import { browserFilesRoute } from './browserFiles';
import { WebBotAuthBody, browserSigningKeysRoute, signingKeyForCreate } from './browserSigningKeys';
import { browserExtensionsRoute } from './browserExtensions';
import { EXTENSIONS_PER_BROWSER, extensionsForCreate } from '../browsers/extensions';
import { CredentialRefs, NOT_ENABLED, browserCredentialUseRoute, browserCredentialsRoute, credentialsOn } from './browserCredentials';
import { credentialIdsFor } from '../browsers/credentials';
import { getProfile, profileLoader } from '../browsers/profiles';
import { SEALED_NEEDS_RESTRICTED, sealedNeedsRestrictedMessage } from '../browsers/sealedSandbox';
import { ProxyInput, checkProxy } from '../browsers/proxy';
import { audit } from '../audit';
import { browserEventsRoute } from './browserEvents';
import { browserRegionFor, browsersEnabled, orgMayUseRegion } from '../config';
import { regionalCreate } from '../regionalCreate';
import { trackCreateCommit } from '../createCommit';
import type { AuthCtx } from '../auth';
import { handoffField } from '../browsers/live';
import { idemKeyInvalid, IDEM_KEY_MIN, IDEM_KEY_MAX } from '../idempotency';
import { suspendServerIdleTimeout } from '../responseStream';
import { spreadRetryAfterSeconds } from '../sheddingBrake';
import { PLATFORMS, SUPPORTED_COUNTRIES, type Platform } from '../browsers/fingerprint';
import { MetadataBody, metadataFilter, reservedMetadataKeys, reservedMetadataRefusal } from '../browsers/metadata';
import { START_URL_MAX_LENGTH } from '../browsers/startUrl';
import { deleteRecording, getRecording, listRecordings } from '../browsers/recordings';
import { internalAuth } from '../internalRequest';
import { CaptchaBody, ManualSolveBody, captchaSettingsFrom } from '../browsers/captchaBody';
import {
  BrowserError, DEFAULT_CDP_TTL_S, buildTemplate, cdpUrl, createBrowser, deleteBrowser,
  getBrowser, listBrowsers as listBrowsersMatching, pauseBrowser, resumeBrowser,
} from '../browsers/service';
import { upstreamRetryHint } from '../browsers/upstream';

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
  // Save into profile_id at every stop the API makes, holding the profile until it is deleted
  // (browsers/persist.ts, browsers/profileLease.ts).
  persist: z.boolean().optional(),
  // true (with profile_id): this browser holds the profile until it is deleted, and every other
  // create from it is refused (browsers/profileLease.ts). Behind the org's browserAccounts grant.
  exclusive: z.boolean().optional(),
  // "restricted": CDP clients can drive pages but not read cookies (browsers/guest/cdp-filter.cjs).
  cdp_access: z.enum(['full', 'restricted']).optional(),
  // true: CDP clients get the page's console calls and uncaught errors, and pages can tell a
  // client is attached (browsers/guest/cdp-proxy.cjs part 4). Off by default.
  console_events: z.boolean().optional(),
  // true: the browser never requests the built-in ad, ad-measurement and analytics-beacon hosts
  // (browsers/adHosts.ts), on any egress: they fail in the guest (browsers/service.ts writeAdHosts).
  // Off by default: a page can tell, as it can for a person's ad blocker.
  block_ads: z.boolean().optional(),
  fingerprint: FingerprintBody.optional(),
  // Cost guardrail (browsers/limits.ts): paused, or deleted, once it has run this long in one go.
  max_duration_minutes: z.number().int().min(1).max(10080).optional(),
  on_expire: z.enum(['pause', 'delete']).optional(),
  // Its credentials are never echoed: not in a read, a log, an audit row or an error.
  proxy: ProxyInput.optional(),
  // A real Chromium window on a virtual display (browsers/image.ts); headless when left out.
  headful: z.boolean().optional(),
  // The start tab opens it before the create answers (browsers/startUrl.ts): http(s), at most
  // START_URL_MAX_LENGTH characters; with restricted CDP, the public web only (checked in createBrowser).
  start_url: z.string().min(1).max(START_URL_MAX_LENGTH).refine((u) => /^https?:\/\//i.test(u), { message: 'must be an http or https URL' }).optional(),
  // Sign every request the browser sends (browsers/webBotAuth.ts); widened below to take an org key.
  web_bot_auth: z.boolean().optional(),
  // The browser clicks Cloudflare Turnstile and challenge checkboxes itself (browsers/guest/captcha-solver.cjs).
  solve_captchas: z.boolean().optional(),
  // Owner tags (browsers/metadata.ts): returned on reads, and what GET /?metadata[k]=v matches.
  metadata: MetadataBody.optional(),
  // CAPTCHA solving (browsers/captcha.ts): "auto" (the browser solves what it meets), "manual"
  // (POST /:id/captcha/solve), "off". Granted per org (limits.org_overrides[org].captchaSolving).
  captcha: CaptchaBody.optional(),
  // "auto" (browsers/auto.ts): the browser chooses what the create leaves out (its egress, CAPTCHA
  // solving) and moves to the residential exit when a site blocks it. Granted per org
  // (limits.org_overrides[org].browserAuto); anything else given is an override it keeps.
  mode: z.enum(['auto']).optional(),
  // Record every running period as video (browsers/recordings.ts): GET /:id/recordings.
  record: z.boolean().optional(),
  // The page's viewport (window.innerWidth x innerHeight) in a headless browser (fingerprint.ts
  // withViewport); bounds are checked by the create, which words them.
  viewport: z.object({ width: z.number().int(), height: z.number().int() }).strict().optional(),
  // Chrome extensions from the org's store (browsers/extensions.ts), loaded at Chromium's start.
  extensions: z.array(z.string().min(1).max(64)).max(EXTENSIONS_PER_BROWSER).optional(),
  // The org's login credentials it may sign in with (browsers/credentials.ts), by name or id.
  // Restricted CDP only: left out, cdp_access is "restricted"; "full" with credentials is refused.
  credentials: CredentialRefs.optional(),
}).strict();

// web_bot_auth: true signs under the platform's key, { key_id } under one of the org's own
// (browsers/signingKeys.ts). Still strict: extend keeps the object's unknown-key refusal.
const CreateBody = CreateFields.extend({ web_bot_auth: WebBotAuthBody.optional() });

// `live`: the live template of that class (browsers/liveImage.ts), baked now when it has none,
// whatever browsers.live_image says: the giga check browsers.live_image_randomness proves a host's
// CPU vendor on it before the flag may take effect there.
// vcpu: a size's own template (browsers/image.ts browserSpec), 2 (the default) or 4.
const TemplateBody = z.object({ headful: z.boolean().default(false), live: z.enum(['us-en-managed', 'us-en-bare']).optional(), vcpu: z.union([z.literal(2), z.literal(4)]).default(2) }).strict();

const CdpBody = z.object({
  ttl_seconds: z.number().int().min(60).max(86400).default(DEFAULT_CDP_TTL_S),
  rotate: z.boolean().default(false),
}).strict();

const bad = (c: any, e: z.ZodError) =>
  c.json({ error: e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), code: 'bad_request' }, 400);

// BrowserError is the module's answer; anything else is a real fault for apiOnError.
function refusal(c: any, e: BrowserError) {
  if (e.retryAfterS) c.header('Retry-After', String(spreadRetryAfterSeconds(e.retryAfterS)));
  upstreamRetryHint(c, e);
  return c.json({ error: e.message, code: e.code, ...e.extra }, e.status as any);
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

// Create and resume wait for Chromium (up to ~3.5 min), and a persist browser's pause or delete
// waits for its save: longer than the server's idle timeout would hold a silent connection.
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
  .route('/extensions', browserExtensionsRoute)
  .route('/credentials', browserCredentialsRoute)
  // A browser's downloads and uploads (browsers/files.ts).
  .route('/', browserFilesRoute)
  .route('/', browserCredentialUseRoute)

  .post('/', async (c) => {
    const auth = c.get('auth');
    // Where this create's point of no return is (createCommit.ts): createBrowser sets it once a pool claim
    // or the browser's row may have reached the database; a database failure before answers 503 retryable.
    const createCommit = trackCreateCommit(c as any);
    const idemKey = c.req.header('idempotency-key')?.trim() || null;
    if (idemKey && idemKeyInvalid(idemKey)) {
      return c.json({ error: `Idempotency-Key must be ${IDEM_KEY_MIN}-${IDEM_KEY_MAX} characters`, code: 'idempotency_key_invalid' }, 400);
    }
    const parsed = CreateBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return bad(c, parsed.error);
    if (parsed.data.persist && !parsed.data.profile_id) {
      return c.json({ error: 'persist: needs profile_id, the profile the browser saves into', code: 'bad_request' }, 400);
    }
    // `pt.compat.` metadata is the SDK compatibility layer's alone (browsers/metadata.ts), checked
    // before the regional hop, so no region takes one from outside.
    const reserved = reservedMetadataKeys(parsed.data.metadata);
    if (reserved.length && !internalAuth(c.req.raw)) return c.json(reservedMetadataRefusal(reserved), 400);
    // A browser's row lives in its sandbox's region (db/ownership.ts), so a create that names a
    // region this control plane does not serve goes there whole, with the caller's own
    // credential, before anything is made here. The in-process sandbox create cannot forward it:
    // its request carries no Authorization and a dispatcher-local URL, so the hop reached the
    // other region as an unauthenticated POST / and every such create failed.
    // An org's default browser region (limits.org_overrides[org].browserRegion): a create that names none
    // lands there, as if it had named it. Every control plane reads the same override, so the hop below and
    // the landing on the other side agree. A default the org may no longer use is no default. Not for an
    // in-process create (the vendor compat layers, internalAuth): its body carries pt.compat.* metadata the
    // other region refuses from outside, and the compat layer forwards a region it is asked for itself.
    // GET /v1/me's browser_create_region (createRegion.ts) answers this default for the SDK: change both together.
    if (!parsed.data.region && !internalAuth(c.req.raw)) {
      const preset = browserRegionFor(auth?.orgId);
      if (preset && orgMayUseRegion(auth?.orgId, preset)) parsed.data.region = preset;
    }
    if (parsed.data.region) {
      const regional = await regionalCreate(c, parsed.data.region);
      if (regional) return regional;
    }
    try {
      // A profile is checked before any sandbox exists; its state loads once Chromium answers.
      const { profile_id, web_bot_auth, extensions: extensionIds, credentials, exclusive, captcha, ...input } = parsed.data;
      if (exclusive !== undefined && !accountsOn(auth)) return accountsOff(c, 'exclusive');
      if (exclusive && !profile_id) return c.json({ error: 'exclusive: holds a profile, so it needs a profile_id', code: 'bad_request' }, 400);
      // Saved logins ship off: an org without the grant may not name any.
      if (credentials && !credentialsOn(auth)) throw new BrowserError(403, NOT_ENABLED.code, NOT_ENABLED.error);
      // Credentials sign in where no CDP client can see (browsers/credentialGuest.ts), which only a
      // restricted browser's filter guarantees. Checked, like a key, before anything is made.
      if (credentials && input.cdp_access === 'full') {
        throw new BrowserError(400, 'credentials_need_restricted_cdp',
          'credentials sign in only on a browser with cdp_access "restricted": a full CDP client can read a filled field and the request that sends it. Leave cdp_access out, or set it to "restricted"');
      }
      // Nor where the display is captured: a headful browser's live view or a recording could show
      // the username and the code while they are typed. `record` is #4031's create field.
      if (credentials && input.headful) {
        throw new BrowserError(400, 'credentials_not_on_headful', 'credentials are not offered on headful browsers yet: the display (live view, recordings) could show the username and the code while they are typed');
      }
      if (credentials && (parsed.data as Record<string, unknown>).record === true) {
        throw new BrowserError(400, 'credentials_not_with_recording', 'credentials are not offered on a browser that records: a recording could show the username and the code while they are typed');
      }
      // Nor through a proxy the caller runs: a network path it controls is where a certificate check
      // would be the only defence. The managed proxy only.
      if (credentials && input.proxy && input.proxy.type !== 'managed') {
        throw new BrowserError(400, 'credentials_need_managed_proxy', 'credentials sign in only without a proxy or through the managed proxy (type "managed"): a proxy you run sits on the path the password travels');
      }
      if (credentials) input.cdp_access = 'restricted';
      const credentialIds = credentials ? await credentialIdsFor(auth, credentials) : undefined;
      // An org key is checked before anything is made: another org's or a retired one is refused here.
      const wbaKey = typeof web_bot_auth === 'object' ? await signingKeyForCreate(auth, web_bot_auth.key_id) : undefined;
      // A proxy this installation cannot serve is refused before anything is made.
      if (input.proxy) checkProxy(input.proxy, auth.orgId);
      // A create that holds the profile (persist, or exclusive) reads it only once it holds it
      // (service.ts), so it starts from the last save its previous holder made, and presents the
      // machine pinned then; any other create reads it here, from the one read its pinned machine
      // (fingerprint.ts Machine), seal and holder come from: the create's own fingerprint.platform
      // still wins over the pin for this browser.
      const holds = !!profile_id && (!!input.persist || !!exclusive);
      const loadProfile = profile_id ? () => profileLoader(auth, profile_id) : undefined;
      const loaded = loadProfile && !holds ? await loadProfile() : undefined;
      // An unknown profile is a 404 before anything else, held or not.
      const heldView = holds ? await getProfile(auth, profile_id!) : undefined;
      // A sealed profile's browser has restricted CDP (browsers/sealedSandbox.ts SEALED_NEEDS_RESTRICTED):
      // left out, cdp_access is "restricted"; "full" is refused before anything is made. A holding create
      // reads the seal again at its lease (browsers/service.ts), and refuses a profile sealed in between.
      if (loaded ? loaded.sealed : heldView ? !heldView.exportable : false) {
        if (input.cdp_access === 'full') throw new BrowserError(400, SEALED_NEEDS_RESTRICTED, sealedNeedsRestrictedMessage('create'));
        input.cdp_access = 'restricted';
      }
      // Extensions are the org's own, and none that could export cookies goes into a browser with
      // restricted CDP or a sealed profile: refused here, before anything is made. The seal is the
      // one the read above saw (the mark the browser gets); a holding create's is read at its lease,
      // and checked again there (service.ts).
      const extensions = extensionIds?.length
        ? await extensionsForCreate(auth, extensionIds, { restricted: input.cdp_access === 'restricted', profileId: profile_id, sealed: loaded?.sealed })
        : undefined;
      // One browser per held profile (browsers/profileLease.ts), checked against the holder the read
      // above saw: no statement unless the profile is held.
      if (loaded) await checkNotHeld(profile_id!, loaded.holder);
      // The request's own signal: a create without an Idempotency-Key whose client disconnects
      // before it answers is stopped and leaves nothing behind (browsers/service.ts abandon).
      const out = await held(c, () => createBrowser(auth, {
        ...input, web_bot_auth: !!web_bot_auth, web_bot_auth_key: wbaKey, profileId: profile_id, profilePin: loaded?.pin,
        prepare: loaded?.prepare, extensions, credentialIds, sealed: loaded?.sealed, exclusive, captcha: captcha === undefined ? undefined : captchaSettingsFrom(captcha),
        loadProfile: holds ? loadProfile : undefined,
      }, idemKey, c.req.raw.signal, createCommit));
      await audit(c, 'browser.create', { ...on(out.body.id, true), ...(input.solve_captchas ? { metadata: { solve_captchas: true } } : {}) });
      return c.json(out.body, out.status);
    } catch (e) {
      await audit(c, 'browser.create', { ...on(null, false), ...(parsed.data.solve_captchas ? { metadata: { solve_captchas: true, ...(e instanceof BrowserError ? { code: e.code } : {}) } } : {}) });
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

  // GET /events and GET /:id/events (api/browserEvents.ts): before GET /:id, so /events is no browser id.
  .route('/', browserEventsRoute)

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
    const out = parsed.data.live
      ? await (await import('../browsers/liveImage')).liveTemplateNow(parsed.data.live, auth)
      : await buildTemplate(auth, parsed.data.headful ? 'headful' : 'headless', parsed.data.vcpu);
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

  // Session recordings (browsers/recordings.ts): newest first, `before` (a started_at) pages back.
  .get('/:id/recordings', (c) => answer(c, async () => {
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '50') || 50, 1), 200);
    const before = c.req.query('before');
    if (before !== undefined && Number.isNaN(Date.parse(before))) throw new BrowserError(400, 'bad_request', 'before must be a timestamp (a recording\'s started_at)');
    return listRecordings(c.get('auth'), c.req.param('id'), limit, before);
  }))
  // One recording, with a URL to its MP4 that plays without a credential until url_expires_at.
  .get('/:id/recordings/:rid', (c) => answer(c, () => getRecording(c.get('auth'), c.req.param('id'), c.req.param('rid'))))
  .delete('/:id/recordings/:rid', async (c) => {
    const id = c.req.param('id');
    const res = await answer(c, () => deleteRecording(c.get('auth'), id, c.req.param('rid')));
    await audit(c, 'browser.recording_delete', { ...on(id, res.status < 400), metadata: { recording_id: c.req.param('rid') } });
    return res;
  })

  // CAPTCHA solving (browsers/captcha.ts), loaded on use: what the browser solved and spent, and
  // one manual pass of its agent over the open pages.
  .get('/:id/captcha', (c) => answer(c, async () => {
    const [{ captchaRow }, { captchaReport }] = await Promise.all([import('../browsers/service'), import('../browsers/captcha')]);
    const row = await captchaRow(c.get('auth'), c.req.param('id'), { deleted: true });
    return captchaReport(row, Math.min(Math.max(parseInt(c.req.query('limit') ?? '50') || 50, 1), 200));
  }))
  .post('/:id/captcha/solve', async (c) => {
    const id = c.req.param('id');
    const parsed = ManualSolveBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return bad(c, parsed.error);
    const res = await held(c, () => answer(c, async () => {
      const [{ captchaRow }, { CaptchaError, manualSolve }] = await Promise.all([import('../browsers/service'), import('../browsers/captcha')]);
      const row = await captchaRow(c.get('auth'), id);
      try { return await manualSolve(row, parsed.data); }
      catch (e) { if (e instanceof CaptchaError) throw new BrowserError(e.status, e.code, e.message); throw e; }
    }));
    await audit(c, 'browser.captcha_solve', on(id, res.status < 400));
    return res;
  })

  // A persist browser saves into its profile before it pauses or is deleted (browsers/persist.ts):
  // up to a few minutes for a large full profile, so both are held like a create.
  .post('/:id/pause', async (c) => {
    const id = c.req.param('id');
    const res = await held(c, () => answer(c, () => pauseBrowser(c.get('auth'), id)));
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
    // Instant release (browserInstantReleaseEnabled): an org that has it is answered `deleting`
    // before its sandbox goes.
    const res = await held(c, () => answer(c, () => deleteBrowser(c.get('auth'), id, undefined, { instant: true })));
    await audit(c, 'browser.delete', on(id, res.status < 400));
    return res;
  });
