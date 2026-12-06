// The Browser Use Cloud browsers and profiles API (the paths the official SDKs call, under their
// baseUrl) on Platinum browsers, for API versions v2, v3 and v4. Mounted at /compat/browser-use
// (mount.ts), so
//   new BrowserUse({ apiKey: 'pt_live_…', baseUrl: 'https://api.platinum.dev/compat/browser-use/api/v4' })
// creates, reads, lists and stops Platinum browsers, and its profiles are Platinum profiles.
// Mapping and refusals: map.ts. Anything else Browser Use serves (agent runs, tasks, files, …)
// answers 501.

import { BrowserCompatError, badRequest, unsupported } from '../core/errors';
import { LINKABLE, METADATA_FILTER_MAX, PROFILE_BOOK, bodyObject, checkCallerKey, intParam, linkTtlSeconds, onlyKnown } from '../core/mapping';
import { SCAN_MAX, allSessions, connectUrlFor, createSession, idempotentProfile, pageOf, releaseSession, walkProfiles } from '../core/session';
import type { BrowserBackend, NativeBrowser } from '../core/types';
import { canWrite, capNote, held, jsonBody, pageCharge, readCharge, vendorApp, type VendorApp, type VendorDeps } from '../core/vendorApp';
import {
  DEFAULT_PROXY_COUNTRY, FIELD_NAMES, LABEL, NO_URLS, VENDOR, VERSIONS, createBody, envelope, idFrom, metadataTerms, profileFields,
  profileOf, sessionOf, status, withProfileFields,
} from './map';

const PAGE_DEFAULT = 10;
const PAGE_MAX = 100;

/** The live link a session reads with: Browser Use's live view takes input. */
const liveLink = (backend: BrowserBackend, b: NativeBrowser) => backend.liveUrl(b.id, 'control', linkTtlSeconds(b));

export function browserUseRoutes(deps: VendorDeps): VendorApp {
  const { app, finish } = vendorApp({ vendor: VENDOR, label: LABEL, tokenHeaders: ['x-browser-use-api-key'], envelope, status }, deps);

  for (const v of VERSIONS) {
    const at = (p: string) => `/api/${v}${p}`;

    // ── browsers ────────────────────────────────────────────────────────────

    app.post(at('/browsers'), async (c) => {
      const backend = c.get('backend');
      const input = bodyObject(await jsonBody(c));
      const k = createBody(input);
      const idempotencyKey = c.req.header('idempotency-key')?.trim() || undefined;
      let b: NativeBrowser & { cdp_url: string };
      try {
        b = await held(c, deps, () => createSession(backend, k.body, { idempotencyKey, fieldNames: FIELD_NAMES, soft: k.soft }));
      } catch (e) {
        // The residential proxy is Browser Use's default; an org without it is told how to opt out.
        if (e instanceof BrowserCompatError && k.defaultProxy && /proxy|residential/.test(`${e.code} ${e.message}`)) {
          throw new BrowserCompatError(e.status, `${e.message} (Browser Use defaults proxyCountryCode to "${DEFAULT_PROXY_COUNTRY}": send proxyCountryCode: null for a browser without a proxy)`,
            { code: e.code, param: 'proxyCountryCode', retryAfterS: e.retryAfterS });
        }
        throw e;
      }
      const [cdpUrl, live] = await Promise.all([connectUrlFor(backend, b, k.timeoutMin * 60), liveLink(backend, b)]);
      return c.json(sessionOf(b, { cdpUrl, liveUrl: live.url }, 'item'), 201);
    });

    app.get(at('/browsers'), async (c) => {
      const backend = c.get('backend');
      const pageSize = intParam(c.req.query('pageSize'), 'pageSize', 1, PAGE_MAX, PAGE_DEFAULT);
      const pageNumber = intParam(c.req.query('pageNumber'), 'pageNumber', 1, 10_000, 1);
      const filterBy = c.req.query('filterBy');
      if (filterBy !== undefined && filterBy !== 'active' && filterBy !== 'stopped') throw badRequest('filterBy must be active or stopped', 'filterBy');
      if (filterBy === 'stopped') throw unsupported('filterBy=stopped', 'a stopped session leaves the list on Platinum; GET /browsers/{id} still reads it');
      if (c.req.query('agentSessionId') !== undefined) throw unsupported('agentSessionId', 'agent sessions are not served');
      const { exact, present } = metadataTerms(c.req.queries('metadata') ?? []);
      for (const key of [...Object.keys(exact), ...present]) checkCallerKey(key, 'metadata');
      const nativeFilter = Object.keys(exact).length <= METADATA_FILTER_MAX ? exact : undefined;
      const { rows, capped } = await allSessions(backend, {
        metadata: nativeFilter && Object.keys(nativeFilter).length ? nativeFilter : undefined,
        keep: (b) => b.status !== 'failed'
          && Object.entries(exact).every(([k, val]) => b.metadata?.[k] === val)
          && present.every((k) => b.metadata?.[k] !== undefined),
        chargePage: pageCharge(c, deps),
      });
      if (capped) capNote(c, rows.length, pageNumber, pageSize, 'sessions', SCAN_MAX, 'pageNumber');
      // List rows carry no URLs: GET /browsers/{id} mints them.
      return c.json({ items: pageOf(rows, pageNumber, pageSize).map((b) => sessionOf(b, NO_URLS, 'item')), totalItems: rows.length, pageNumber, pageSize });
    });

    app.get(at('/browsers/:id'), async (c) => {
      const backend = c.get('backend');
      const b = await backend.get(idFrom('brw', c.req.param('id')!));
      // URLs are minted while it runs, for a key that may mint them (browsers:write), and while
      // the org's write budget allows it.
      if (!LINKABLE.has(b.status) || !canWrite(c.get('auth')) || readCharge(c, deps) !== null) return c.json(sessionOf(b, NO_URLS));
      try {
        const [cdp, live] = await Promise.all([backend.cdpUrl(b.id, linkTtlSeconds(b)), liveLink(backend, b)]);
        return c.json(sessionOf(b, { cdpUrl: cdp.cdp_url, liveUrl: live.url }));
      } catch (e) {
        if (!(e instanceof BrowserCompatError)) throw e;
        return c.json(sessionOf(await backend.get(b.id), NO_URLS));
      }
    });

    // Update: "stop" is the one action Browser Use takes, and it ends the session.
    app.patch(at('/browsers/:id'), async (c) => {
      const body = bodyObject(await jsonBody(c));
      onlyKnown(body, ['action'], '', LABEL);
      if (body.action !== 'stop') throw badRequest('action must be stop', 'action');
      const id = idFrom('brw', c.req.param('id')!);
      const b = await held(c, deps, () => releaseSession(c.get('backend'), id));
      return c.json(sessionOf(b, NO_URLS));
    });

    // ── profiles = Platinum browser profiles ─────────────────────────────────

    app.post(at('/profiles'), async (c) => {
      const backend = c.get('backend');
      const f = profileFields(bodyObject(await jsonBody(c)));
      const { profile } = await idempotentProfile(backend, c.get('auth'), c.req.header('idempotency-key')?.trim() || undefined,
        { prefix: 'browser-use-profile', metadata: withProfileFields({}, f) });
      return c.json(profileOf(profile), 201);
    });

    app.get(at('/profiles'), async (c) => {
      const backend = c.get('backend');
      const pageSize = intParam(c.req.query('pageSize'), 'pageSize', 1, PAGE_MAX, PAGE_DEFAULT);
      const pageNumber = intParam(c.req.query('pageNumber'), 'pageNumber', 1, 10_000, 1);
      const query = c.req.query('query')?.toLowerCase();
      const { rows, more, capped } = await walkProfiles(backend, {
        keep: (p) => !query || [p.metadata?.[PROFILE_BOOK.name] ?? p.name, p.metadata?.[PROFILE_BOOK.userId] ?? '']
          .some((x) => x.toLowerCase().includes(query)),
        want: SCAN_MAX,
        chargePage: pageCharge(c, deps),
      });
      if (capped || more) capNote(c, rows.length, pageNumber, pageSize, 'profiles', SCAN_MAX, 'pageNumber');
      return c.json({ items: pageOf(rows, pageNumber, pageSize).map(profileOf), totalItems: rows.length, pageNumber, pageSize });
    });

    app.get(at('/profiles/:id'), async (c) => c.json(profileOf(await c.get('backend').getProfile(idFrom('bpf', c.req.param('id')!)))));

    app.patch(at('/profiles/:id'), async (c) => {
      const backend = c.get('backend');
      const f = profileFields(bodyObject(await jsonBody(c)));
      const p = await backend.getProfile(idFrom('bpf', c.req.param('id')!));
      return c.json(profileOf(await backend.updateProfile(p.id, { metadata: withProfileFields(p.metadata ?? {}, f) })));
    });

    app.delete(at('/profiles/:id'), async (c) => {
      await c.get('backend').deleteProfile(idFrom('bpf', c.req.param('id')!));
      return c.body(null, 204);
    });
  }

  return finish();
}
