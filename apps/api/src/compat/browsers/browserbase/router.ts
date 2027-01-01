// The Browserbase REST API (the paths the official SDKs call, under their baseURL) on Platinum
// browsers. Mounted at /compat/browserbase (mount.ts), so
//   new Browserbase({ apiKey: 'pt_live_…', baseURL: 'https://api.platinum.dev/compat/browserbase' })
// creates, reads, lists and releases Platinum browsers, and its contexts are Platinum profiles.
// Mapping and refusals: map.ts. Anything else Browserbase serves answers 501.

import { ulid } from 'ulid';
import { BrowserCompatError, badRequest, unsupported } from '../core/errors';
import { BOOK, bodyObject, linkTtlSeconds, onlyKnown, profileId, sessionId, stringField } from '../core/mapping';
import { connectUrlFor, createSession, releaseSession, walkList } from '../core/session';
import { canWrite, held, jsonBody, overBudget, pageCharge, readCharge, vendorApp, writeScopeNeeded, type VendorApp, type VendorDeps } from '../core/vendorApp';
import {
  FIELD_NAMES, LABEL, VENDOR, contextCreatedOf, contextName, contextOf, createBody, createdOf, envelope,
  nativeStatusesFor, parseQuery, sessionOf, statusOf,
} from './map';

/** GET /v1/sessions has no paging in Browserbase: it answers this many, newest first. */
export const LIST_MAX = 1000;

const expiresIn = (v: string | undefined): number | undefined => {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 60 || n > 21600) throw badRequest('expiresIn must be an integer from 60 to 21600 seconds', 'expiresIn');
  return n;
};

export function browserbaseRoutes(deps: VendorDeps): VendorApp {
  const { app, finish } = vendorApp({ vendor: VENDOR, label: LABEL, tokenHeaders: ['x-bb-api-key'], envelope }, deps);

  // ── sessions ──────────────────────────────────────────────────────────────

  app.post('/v1/sessions', async (c) => {
    const backend = c.get('backend');
    const input = bodyObject(await jsonBody(c));
    const { body, timeoutS } = createBody(input);
    if (body.region && deps.regionForward) {
      const there = await deps.regionForward(c.req.raw, body.region, c.get('rawBody') ?? '');
      if (there) return there;
    }
    const idempotencyKey = c.req.header('idempotency-key')?.trim() || undefined;
    const b = await held(c, deps, () => createSession(backend, body, {
      idempotencyKey, fieldNames: FIELD_NAMES, regionAsked: typeof input.region === 'string' ? input.region : undefined,
      // Browserbase saves a context when the client disconnects, which a Platinum browser cannot
      // see. Saving at REQUEST_RELEASE matches only a keepAlive session's lifecycle.
      beforeReleasePersist: () => {
        if (body.metadata?.[BOOK.keepAlive] !== 'true') {
          throw unsupported(FIELD_NAMES.persist!, 'this deployment saves a context when the session is released (REQUEST_RELEASE), '
            + 'not when the client disconnects: create the session with keepAlive: true and release it with REQUEST_RELEASE');
        }
      },
    }));
    return c.json(createdOf(b, backend.orgId, await connectUrlFor(backend, b, timeoutS)), 201);
  });

  app.get('/v1/sessions', async (c) => {
    const backend = c.get('backend');
    const status = c.req.query('status');
    let keep: ((b: { status: string }) => boolean) | undefined;
    if (status) {
      const statuses = nativeStatusesFor(status);
      if (!statuses) {
        throw unsupported(`status=${status}`, 'an ended session leaves the list on Platinum; GET /v1/sessions/{id} still reads it');
      }
      keep = (b) => statuses.has(b.status);
    }
    const q = c.req.query('q');
    const metadata = q ? parseQuery(q) : undefined;
    const { rows } = await walkList(backend, { metadata, keep, want: LIST_MAX, scanMax: LIST_MAX, chargePage: pageCharge(c, deps) });
    return c.json(rows.map((b) => sessionOf(b, backend.orgId)));
  });

  app.get('/v1/sessions/:id', async (c) => {
    const backend = c.get('backend');
    const id = sessionId(c.req.param('id'));
    const b = await backend.get(id);
    const out: Record<string, unknown> = sessionOf(b, backend.orgId);
    // How a keepAlive session is reconnected to: a fresh CDP URL, while it runs, for a key that may
    // mint one (browsers:write) and while the org's write budget allows it (connectUrl is optional
    // in Browserbase's Session).
    if (b.status === 'running' && canWrite(c.get('auth')) && readCharge(c, deps) === null) {
      try { out.connectUrl = (await backend.cdpUrl(id, linkTtlSeconds(b))).cdp_url; }
      catch (e) { if (!(e instanceof BrowserCompatError)) throw e; /* stopped between the two reads: no URL */ }
    }
    // Labels are not served, so a session has none.
    if (c.req.query('includeLabels') === 'true') out.labels = [];
    return c.json(out);
  });

  // Update: REQUEST_RELEASE is the one status Browserbase takes, and it ends the session.
  app.post('/v1/sessions/:id', async (c) => {
    const backend = c.get('backend');
    const body = bodyObject(await jsonBody(c));
    onlyKnown(body, ['status', 'projectId'], '', LABEL);
    if (body.status !== 'REQUEST_RELEASE') throw badRequest('status must be REQUEST_RELEASE', 'status');
    const id = sessionId(c.req.param('id'));
    const b = await held(c, deps, () => releaseSession(backend, id));
    return c.json(sessionOf(b, backend.orgId));
  });

  // Live URLs. debuggerFullscreenUrl and debuggerUrl are a Platinum live link that takes input
  // (Browserbase's live view is interactive); its page has a tab strip, so each page's URLs are
  // that same link. wsUrl is a CDP URL for the whole browser.
  app.get('/v1/sessions/:id/debug', async (c) => {
    const backend = c.get('backend');
    const id = sessionId(c.req.param('id'));
    const asked = expiresIn(c.req.query('expiresIn'));
    // Minting live links is a browsers:write action: refused before the org's write budget is charged.
    if (!canWrite(c.get('auth'))) throw writeScopeNeeded();
    const b = await backend.get(id);
    if (b.status !== 'running') {
      throw new BrowserCompatError(409, `the session is ${statusOf(b)} (${b.status}); live view URLs exist while it runs`, { code: 'browser_not_running' });
    }
    const wait = readCharge(c, deps);
    if (wait !== null) throw overBudget(wait);
    const ttl = linkTtlSeconds(b, asked);
    const [live, cdp] = await Promise.all([backend.liveUrl(id, 'control', ttl), backend.cdpUrl(id, ttl)]);
    // The page list is read over CDP; a browser too busy to answer in 5 s gets an empty list
    // rather than no live view at all.
    const pages = await backend.pages(id).catch((e) => { if (e instanceof BrowserCompatError) return []; throw e; });
    return c.json({
      debuggerFullscreenUrl: live.url,
      debuggerUrl: live.url,
      wsUrl: cdp.cdp_url,
      pages: pages.map((p) => ({ id: p.id, url: p.url, title: p.title, faviconUrl: '', debuggerUrl: live.url, debuggerFullscreenUrl: live.url })),
    });
  });

  // ── contexts = Platinum browser profiles ───────────────────────────────────

  app.post('/v1/contexts', async (c) => {
    const backend = c.get('backend');
    const body = bodyObject(await jsonBody(c));
    onlyKnown(body, ['projectId', 'name'], '', LABEL);
    stringField(body.projectId, 'projectId');
    const name = contextName(body.name, () => `browserbase-context-${ulid().toLowerCase()}`);
    const p = await backend.createProfile({ name });
    return c.json(contextCreatedOf(p), 201);
  });

  app.get('/v1/contexts/:id', async (c) => {
    const backend = c.get('backend');
    return c.json(contextOf(await backend.getProfile(profileId(c.req.param('id'))), backend.orgId));
  });

  // Deprecated in Browserbase, where it only hands out new upload keys: the same keys here.
  app.put('/v1/contexts/:id', async (c) => {
    const backend = c.get('backend');
    return c.json(contextCreatedOf(await backend.getProfile(profileId(c.req.param('id')))));
  });

  app.delete('/v1/contexts/:id', async (c) => {
    await c.get('backend').deleteProfile(profileId(c.req.param('id')));
    return c.body(null, 204);
  });

  return finish();
}
