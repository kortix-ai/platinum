// The Hyperbrowser sessions and profiles API (the paths the official SDKs call: <baseUrl>/api/…)
// on Platinum browsers. Mounted at /compat/hyperbrowser (mount.ts), so
//   new Hyperbrowser({ apiKey: 'pt_live_…', baseUrl: 'https://api.platinum.dev/compat/hyperbrowser' })
// creates, reads, lists and stops Platinum browsers, and its profiles are Platinum profiles.
// Mapping and refusals: map.ts. Anything else Hyperbrowser serves (scrape, crawl, agents,
// sandboxes, …) answers 501.

import { BrowserCompatError, badRequest, unsupported } from '../core/errors';
import { BOOK, LINKABLE, PROFILE_BOOK, bodyObject, book, intParam, linkTtlSeconds, onlyKnown, profileId, sessionId, stringField } from '../core/mapping';
import { SCAN_MAX, allSessions, connectUrlFor, createSession, idempotentProfile, pageOf, releaseSession, walkProfiles } from '../core/session';
import type { BrowserBackend, NativeBrowser } from '../core/types';
import { canWrite, capNote, held, jsonBody, pageCharge, readCharge, vendorApp, type VendorApp, type VendorDeps } from '../core/vendorApp';
import { FIELD_NAMES, LABEL, VENDOR, createBody, envelope, listedStatuses, profileName, profileOf, sessionOf } from './map';

const PAGE_DEFAULT = 10;
const PAGE_MAX = 100;

/** The live link a session reads with: view-only when it was made with viewOnlyLiveView. Its
 *  lifetime: liveViewTtlSeconds as asked (at create or on the read), else the session's own. */
function liveLink(backend: BrowserBackend, b: NativeBrowser, ttlS?: number) {
  const asked = ttlS ?? (book(b, BOOK.liveTtl) ? Number(book(b, BOOK.liveTtl)) : undefined);
  return backend.liveUrl(b.id, book(b, BOOK.interactive) === 'false' ? 'view' : 'control', linkTtlSeconds(b, asked));
}

export function hyperbrowserRoutes(deps: VendorDeps): VendorApp {
  const { app, finish } = vendorApp({ vendor: VENDOR, label: LABEL, tokenHeaders: ['x-api-key'], envelope }, deps);

  // ── sessions ──────────────────────────────────────────────────────────────

  app.post('/api/session', async (c) => {
    const backend = c.get('backend');
    const input = bodyObject(await jsonBody(c));
    const k = createBody(input);
    // A region another control plane serves: the whole create goes there, before anything is made.
    if (k.body.region && deps.regionForward) {
      const there = await deps.regionForward(c.req.raw, k.body.region, c.get('rawBody') ?? '');
      if (there) return there;
    }
    const idempotencyKey = c.req.header('idempotency-key')?.trim() || undefined;
    const b = await held(c, deps, () => createSession(backend, k.body, {
      idempotencyKey, fieldNames: FIELD_NAMES, regionAsked: typeof input.region === 'string' ? input.region : undefined,
    }));
    const [wsEndpoint, live] = await Promise.all([connectUrlFor(backend, b, k.timeoutMin * 60), liveLink(backend, b, k.liveTtlS)]);
    return c.json(sessionOf(b, backend.orgId, { wsEndpoint, liveUrl: live.url }));
  });

  app.get('/api/session/:id', async (c) => {
    const backend = c.get('backend');
    const ttl = c.req.query('liveViewTtlSeconds');
    const ttlS = ttl === undefined ? undefined : intParam(ttl, 'liveViewTtlSeconds', 1, 86_400, 0);
    const b = await backend.get(sessionId(c.req.param('id')));
    // URLs are minted while it runs, for a key that may mint them (browsers:write), and while the
    // org's write budget allows it.
    if (!LINKABLE.has(b.status) || !canWrite(c.get('auth')) || readCharge(c, deps) !== null) {
      return c.json(sessionOf(b, backend.orgId, { wsEndpoint: '' }));
    }
    try {
      const [cdp, live] = await Promise.all([backend.cdpUrl(b.id, linkTtlSeconds(b)), liveLink(backend, b, ttlS)]);
      return c.json(sessionOf(b, backend.orgId, { wsEndpoint: cdp.cdp_url, liveUrl: live.url }));
    } catch (e) {
      if (!(e instanceof BrowserCompatError)) throw e;
      return c.json(sessionOf(await backend.get(b.id), backend.orgId, { wsEndpoint: '' }));
    }
  });

  app.put('/api/session/:id/stop', async (c) => {
    const id = sessionId(c.req.param('id'));
    await held(c, deps, () => releaseSession(c.get('backend'), id));
    return c.json({ success: true });
  });

  app.get('/api/sessions', async (c) => {
    const backend = c.get('backend');
    const status = c.req.query('status');
    const statuses = listedStatuses(status);
    if (!statuses) throw unsupported(`status=${status}`, 'a closed session leaves the list on Platinum; GET /api/session/{id} still reads it');
    const page = intParam(c.req.query('page'), 'page', 1, 10_000, 1);
    const limit = intParam(c.req.query('limit'), 'limit', 1, PAGE_MAX, PAGE_DEFAULT);
    const { rows, capped } = await allSessions(backend, { keep: (b) => statuses.has(b.status), chargePage: pageCharge(c, deps) });
    if (capped) capNote(c, rows.length, page, limit, 'sessions', SCAN_MAX);
    return c.json({ sessions: pageOf(rows, page, limit).map((b) => sessionOf(b, backend.orgId)), totalCount: rows.length, page, perPage: limit });
  });

  // ── profiles = Platinum browser profiles ─────────────────────────────────

  app.post('/api/profile', async (c) => {
    const backend = c.get('backend');
    const body = bodyObject(await jsonBody(c));
    onlyKnown(body, ['name'], '', LABEL);
    const name = stringField(body.name, 'name');
    if (name !== undefined && (name.length < 1 || name.length > 512)) throw badRequest('name must be 1-512 characters on Platinum', 'name');
    const { profile: p } = await idempotentProfile(backend, c.get('auth'), c.req.header('idempotency-key')?.trim() || undefined,
      { prefix: 'hyperbrowser-profile', metadata: name ? { [PROFILE_BOOK.name]: name } : {} });
    return c.json({ id: p.id, name: profileName(p) });
  });

  app.get('/api/profile/:id', async (c) => {
    const backend = c.get('backend');
    return c.json(profileOf(await backend.getProfile(profileId(c.req.param('id'))), backend.orgId));
  });

  app.delete('/api/profile/:id', async (c) => {
    await c.get('backend').deleteProfile(profileId(c.req.param('id')));
    return c.json({ success: true });
  });

  app.get('/api/profiles', async (c) => {
    const backend = c.get('backend');
    const page = intParam(c.req.query('page'), 'page', 1, 10_000, 1);
    const limit = intParam(c.req.query('limit'), 'limit', 1, PAGE_MAX, PAGE_DEFAULT);
    const name = c.req.query('name')?.toLowerCase();
    const { rows, more, capped } = await walkProfiles(backend, {
      keep: (p) => !name || (profileName(p) ?? '').toLowerCase().includes(name), want: SCAN_MAX, chargePage: pageCharge(c, deps),
    });
    if (capped || more) capNote(c, rows.length, page, limit, 'profiles', SCAN_MAX);
    return c.json({ profiles: pageOf(rows, page, limit).map((p) => profileOf(p, backend.orgId)), totalCount: rows.length, page, perPage: limit });
  });

  return finish();
}
