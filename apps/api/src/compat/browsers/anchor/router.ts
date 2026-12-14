// The Anchor Browser sessions and profiles API (the paths the official SDKs call, under their base
// URL) on Platinum browsers. Mounted at /compat/anchor (mount.ts), so
//   createAnchorbrowserClient({ baseUrl: 'https://api.platinum.dev/compat/anchor', auth: () => 'pt_live_…' })
//   Anchorbrowser(api_key='pt_live_…', base_url='https://api.platinum.dev/compat/anchor')   # Python
// creates, reads, lists and ends Platinum browsers, and its profiles are Platinum profiles.
// Mapping and refusals: map.ts. Anything else Anchor serves (agent tasks, tools, mouse and
// keyboard, recordings, …) answers 501.

import { cdpOpen } from '../core/cdpPages';
import { BrowserCompatError, badRequest, notFound, unsupported } from '../core/errors';
import { BOOK, LINKABLE, PROFILE_BOOK, bodyObject, boolField, intParam, linkTtlSeconds, onlyKnown, sessionId, stringField } from '../core/mapping';
import {
  SCAN_MAX, allSessions, connectUrlFor, createSession, idempotentProfile, pageOf, profileByName, releaseSession, walkList, walkProfiles,
} from '../core/session';
import type { BrowserBackend, NativeBrowser, NativeProfile } from '../core/types';
import {
  canWrite, capNote, extraCharge, held, jsonBody, overBudget, pageCharge, readCharge, vendorApp, writeScopeNeeded,
  type VendorApp, type VendorDeps,
} from '../core/vendorApp';
import { FIELD_NAMES, LABEL, VENDOR, createBody, envelope, listRowOf, profileOf, sessionOf, statusOf, tagsOfBrowser } from './map';

const LIMITS = [10, 20, 50];
/** Profiles one session is saved into at its end (POST /v1/profiles from that session). */
export const SAVE_FROM_MAX = 20;

const liveMode = (b: NativeBrowser) => (b.metadata?.[BOOK.interactive] === 'false' ? 'view' as const : 'control' as const);

/**
 * Ends a session: first saves it into every profile made from it (POST /v1/profiles with source
 * "session": "stored once the browser session terminates"), then releases it (which saves its own
 * persisting profile). The release happens whether or not those saves worked; a failed one is the
 * answer's error, final (the session is gone, so a retry would report a success).
 */
async function endSession(backend: BrowserBackend, id: string): Promise<void> {
  const b = await backend.get(id);
  const failed: string[] = [];
  if (b.status === 'running') {
    const { rows } = await walkProfiles(backend, { metadata: { [PROFILE_BOOK.saveFrom]: id }, want: 2 * SAVE_FROM_MAX, scanMax: 2 * SAVE_FROM_MAX });
    for (const p of rows) {
      try { await backend.saveProfile(id, p.id); }
      catch (e) { if (!(e instanceof BrowserCompatError)) throw e; failed.push(`${p.name}: ${e.message}`); }
    }
  }
  await releaseSession(backend, id);
  if (failed.length) {
    throw new BrowserCompatError(502, `the session ended, but ${failed.length} profile(s) made from it were not saved: ${failed.join('; ').slice(0, 400)}`,
      { code: 'profile_save_failed', final: true });
  }
}

async function profileNamed(backend: BrowserBackend, name: string, chargePage: () => void): Promise<NativeProfile> {
  const p = await profileByName(backend, name, chargePage);
  if (!p) throw notFound('profile');
  return p;
}

const commaList = (v: string | undefined) => (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);

function dateParam(v: string | undefined, param: string): number | undefined {
  if (v === undefined || v === '') return undefined;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) throw badRequest(`${param} must be an ISO 8601 timestamp`, param);
  return t;
}

type SessionFilter = ((b: NativeBrowser) => boolean) & { profileNames: Map<string, string>; needsProfiles: boolean };

/** The filters GET /v1/sessions and /v1/sessions/all/status share, as a row predicate. */
function sessionFilter(q: (k: string) => string | undefined): SessionFilter {
  for (const k of ['domains', 'batch_id', 'extra_stealth']) {
    if (q(k) !== undefined) throw unsupported(k, 'this list filter is not served');
  }
  const taskInitiated = q('task_initiated');
  if (taskInitiated !== undefined && taskInitiated !== 'true' && taskInitiated !== 'false') throw badRequest('task_initiated must be true or false', 'task_initiated');
  const proxy = q('proxy');
  if (proxy !== undefined && proxy !== 'true' && proxy !== 'false') throw badRequest('proxy must be true or false', 'proxy');
  const tags = commaList(q('tags'));
  const search = commaList(q('search')).map((s) => s.toLowerCase());
  const from = dateParam(q('created_from'), 'created_from');
  const to = dateParam(q('created_to'), 'created_to');
  const profile = q('profile_name')?.toLowerCase();
  const profileNames = new Map<string, string>();
  return Object.assign((b: NativeBrowser) => {
    const t = tagsOfBrowser(b);
    const created = Date.parse(b.created_at);
    return taskInitiated !== 'true'
      && (proxy === undefined || (proxy === 'true') === !!b.proxy)
      && tags.every((x) => t.includes(x))
      && search.every((s) => t.some((x) => x.toLowerCase().includes(s)))
      && (from === undefined || created >= from) && (to === undefined || created <= to)
      && (!profile || (profileNames.get(b.profile_id ?? b.metadata?.[BOOK.profile] ?? '') ?? '').toLowerCase().includes(profile));
  }, { profileNames, needsProfiles: !!profile });
}

export function anchorRoutes(deps: VendorDeps): VendorApp {
  const { app, finish } = vendorApp({ vendor: VENDOR, label: LABEL, tokenHeaders: ['anchor-api-key'], envelope }, deps);

  /** The rows a session list keeps, its profile-name filter resolved first (both walks charged). */
  async function filtered(c: any, keep: SessionFilter, more?: (b: NativeBrowser) => boolean) {
    const backend: BrowserBackend = c.get('backend');
    const chargePage = pageCharge(c, deps);
    if (keep.needsProfiles) for (const p of (await walkProfiles(backend, { want: SCAN_MAX, chargePage })).rows) keep.profileNames.set(p.id, p.name);
    return allSessions(backend, { keep: (b) => keep(b) && (!more || more(b)), chargePage });
  }

  // ── sessions ──────────────────────────────────────────────────────────────

  app.post('/v1/sessions', async (c) => {
    const backend = c.get('backend');
    const k = createBody(bodyObject(await jsonBody(c)));
    const idempotencyKey = c.req.header('idempotency-key')?.trim() || undefined;
    let made: string | null = null;
    if (k.profile) {
      // A profile asked for by name; with persist, one that does not exist yet is made, to be
      // saved into (once, however often the create is retried: found again by its name).
      let p = await profileByName(backend, k.profile.name, pageCharge(c, deps));
      if (!p && !k.profile.persist) throw notFound('profile');
      if (!p) {
        if (k.profile.name.length > 64) throw badRequest('browser.profile.name must be at most 64 characters on Platinum', 'browser.profile.name');
        const r = await idempotentProfile(backend, c.get('auth'), idempotencyKey, { name: k.profile.name, prefix: 'anchor-profile' });
        p = r.profile;
        if (r.made) made = p.id;
      }
      k.body.profile_id = p.id;
      k.body.metadata = { ...k.body.metadata, [BOOK.profile]: p.id };
      if (k.profile.persist) k.body.persist = true;
    }
    let b: NativeBrowser & { cdp_url: string };
    try {
      b = await held(c, deps, () => createSession(backend, k.body, { idempotencyKey, fieldNames: FIELD_NAMES, soft: k.soft }));
    } catch (e) {
      if (made) await backend.deleteProfile(made).catch(() => {});
      throw e;
    }
    if (k.initialUrl) await cdpOpen(b.cdp_url, k.initialUrl);
    const [cdp, live] = await Promise.all([
      connectUrlFor(backend, b, k.maxDurationS ?? 86_400),
      backend.liveUrl(b.id, liveMode(b), linkTtlSeconds(b)),
    ]);
    return c.json({ data: { id: b.id, cdp_url: cdp, live_view_url: live.url } });
  });

  app.get('/v1/sessions', async (c) => {
    const page = intParam(c.req.query('page'), 'page', 1, SCAN_MAX, 1);
    const limit = intParam(c.req.query('limit'), 'limit', 1, 50, 10);
    if (!LIMITS.includes(limit)) throw badRequest('limit must be 10, 20 or 50', 'limit');
    const sortBy = c.req.query('sort_by') ?? 'created_at';
    if (sortBy !== 'created_at') throw unsupported(`sort_by=${sortBy}`, 'sessions sort by created_at');
    const order = c.req.query('sort_order') ?? 'asc';
    if (order !== 'asc' && order !== 'desc') throw badRequest('sort_order must be asc or desc', 'sort_order');
    const status = c.req.query('status');
    if (status === 'completed') throw unsupported('status=completed', 'an ended session leaves the list on Platinum; GET /v1/sessions/{id} still reads it');
    const { rows, capped } = await filtered(c, sessionFilter((k) => c.req.query(k)), (b) => status === undefined || statusOf(b) === status);
    if (capped) capNote(c, rows.length, page, limit, 'sessions', SCAN_MAX);
    // The native list is newest first; Anchor's default order is oldest first (of the rows read).
    if (order === 'asc') rows.reverse();
    return c.json({ data: { sessions: pageOf(rows, page, limit).map(listRowOf), total: rows.length, page, total_pages: Math.ceil(rows.length / limit) } });
  });

  app.get('/v1/sessions/all/status', async (c) => {
    const { rows, capped } = await filtered(c, sessionFilter((k) => c.req.query(k)));
    if (capped) c.header('X-Pt-List-Capped', String(SCAN_MAX));
    return c.json({ data: { count: rows.length, items: rows.map((b) => ({ session_id: b.id, status: statusOf(b), tags: tagsOfBrowser(b), created_at: b.created_at })) } });
  });

  // Every live session this organization made through Anchor. A browser made any other way is
  // not an Anchor session and is left alone. The call's own charge covers the first session;
  // each further one is one more write.
  app.delete('/v1/sessions/all', async (c) => {
    const backend = c.get('backend');
    const { rows, more } = await walkList(backend, {
      metadata: { [BOOK.vendor]: VENDOR }, keep: (b) => b.status !== 'failed', want: SCAN_MAX, chargePage: pageCharge(c, deps),
    });
    let failed = 0;
    let ended = 0;
    await held(c, deps, async () => {
      for (const [i, b] of rows.entries()) {
        if (i > 0) {
          const wait = extraCharge(c, deps);
          if (wait !== null) {
            throw new BrowserCompatError(429, `${ended} of ${rows.length} sessions ended before the organization's write budget ran out; call it again to end the rest`,
              { code: 'rate_limited', retryAfterS: wait });
          }
        }
        try { await endSession(backend, b.id); ended++; }
        catch (e) { if (!(e instanceof BrowserCompatError)) throw e; failed++; }
      }
    });
    if (failed) {
      throw new BrowserCompatError(502, `${ended} of ${rows.length} sessions ended; ${failed} could not be (call it again to end them)`, { code: 'release_incomplete', final: true });
    }
    if (more) return c.json({ data: { status: `${ended} sessions ended; more remain past the ${SCAN_MAX} read in one call: call it again` } });
    return c.json({ data: { status: 'success' } });
  });

  app.get('/v1/sessions/:id', async (c) => {
    const backend = c.get('backend');
    const b = await backend.get(sessionId(c.req.param('id')));
    // URLs are minted while it runs, for a key that may mint them (browsers:write), and while the
    // org's write budget allows it.
    if (!LINKABLE.has(b.status) || !canWrite(c.get('auth')) || readCharge(c, deps) !== null) return c.json({ data: sessionOf(b, backend.orgId) });
    try {
      const ttl = linkTtlSeconds(b);
      const [cdp, live] = await Promise.all([backend.cdpUrl(b.id, ttl), backend.liveUrl(b.id, liveMode(b), ttl)]);
      return c.json({ data: sessionOf(b, backend.orgId, { cdp_url: cdp.cdp_url, live_view_url: live.url }) });
    } catch (e) {
      if (!(e instanceof BrowserCompatError)) throw e;
      return c.json({ data: sessionOf(await backend.get(b.id), backend.orgId) });
    }
  });

  app.delete('/v1/sessions/:id', async (c) => {
    const backend = c.get('backend');
    const id = sessionId(c.req.param('id'));
    await held(c, deps, () => endSession(backend, id));
    return c.json({ data: { status: 'success' } });
  });

  // The open pages; each page's frontend_url is the session's live link (its page has a tab
  // strip). Reading them mints a CDP URL and a live link: a browsers:write action.
  app.get('/v1/sessions/:id/pages', async (c) => {
    const backend = c.get('backend');
    const id = sessionId(c.req.param('id'));
    if (!canWrite(c.get('auth'))) throw writeScopeNeeded();
    const b = await backend.get(id);
    if (b.status !== 'running') {
      throw new BrowserCompatError(409, `the session is ${statusOf(b)} (${b.status}); its pages are read while it runs`, { code: 'browser_not_running' });
    }
    const wait = readCharge(c, deps);
    if (wait !== null) throw overBudget(wait);
    const [live, pages] = await Promise.all([backend.liveUrl(b.id, liveMode(b), linkTtlSeconds(b)), backend.pages(b.id)]);
    return c.json({ data: { count: pages.length, items: pages.map((p) => ({ id: p.id, title: p.title, url: p.url, frontend_url: live.url })) } });
  });

  // ── profiles = Platinum browser profiles, by name ─────────────────────────

  app.post('/v1/profiles', async (c) => {
    const backend = c.get('backend');
    const body = bodyObject(await jsonBody(c));
    onlyKnown(body, ['name', 'description', 'source', 'session_id', 'dedicated_sticky_ip'], '', LABEL);
    const name = stringField(body.name, 'name');
    if (!name) throw badRequest('name is required', 'name');
    if (name.length > 64) throw badRequest('name must be at most 64 characters on Platinum', 'name');
    const description = stringField(body.description, 'description');
    if (description !== undefined && description.length > 512) throw badRequest('description must be at most 512 characters on Platinum', 'description');
    if (body.source !== undefined && body.source !== 'session') throw badRequest('source must be session', 'source');
    if (boolField(body.dedicated_sticky_ip, 'dedicated_sticky_ip')) throw unsupported('dedicated_sticky_ip', 'a sticky IP per profile is not served');
    const sid = body.session_id === undefined || body.session_id === null ? undefined : sessionId(stringField(body.session_id, 'session_id') ?? '');
    if (body.source === 'session' && !sid) throw badRequest('session_id is required when source is session', 'session_id');
    if (sid) {
      const b = await backend.get(sid);
      if (b.status !== 'running') throw new BrowserCompatError(409, `the session is ${statusOf(b)}; a profile is made from a running session`, { code: 'browser_not_running' });
      // The session's end saves into each profile made from it, at most SAVE_FROM_MAX: one more
      // would be made and never saved there, so it is refused here instead.
      const from = await walkProfiles(backend, { metadata: { [PROFILE_BOOK.saveFrom]: sid }, keep: (p) => p.name !== name, want: SAVE_FROM_MAX, scanMax: SAVE_FROM_MAX + 1 });
      if (from.rows.length >= SAVE_FROM_MAX) {
        throw new BrowserCompatError(400, `at most ${SAVE_FROM_MAX} profiles are made from one session on Platinum; this session already has ${SAVE_FROM_MAX}`,
          { code: 'bad_request', param: 'session_id' });
      }
    }
    const metadata: Record<string, string> = {};
    if (description) metadata[PROFILE_BOOK.description] = description;
    if (sid) metadata[PROFILE_BOOK.saveFrom] = sid;
    // Made once however often the SDK retries it (the Python SDK sends an Idempotency-Key); a name
    // another profile has is Anchor's 409.
    const { profile: p } = await idempotentProfile(backend, c.get('auth'), c.req.header('idempotency-key')?.trim() || undefined, { name, prefix: 'anchor-profile', metadata });
    // Saved now, and again when the session ends through DELETE /v1/sessions/{id}: a session
    // that times out instead still leaves the state it had here.
    if (sid) await held(c, deps, () => backend.saveProfile(sid, p.id));
    return c.json({ data: { status: 'success' } });
  });

  app.get('/v1/profiles', async (c) => {
    const { rows, more, capped } = await walkProfiles(c.get('backend'), { want: SCAN_MAX, chargePage: pageCharge(c, deps) });
    if (more || capped) c.header('X-Pt-List-Capped', String(SCAN_MAX));
    return c.json({ data: { count: rows.length, items: rows.map(profileOf) } });
  });

  app.get('/v1/profiles/:name', async (c) => c.json({ data: profileOf(await profileNamed(c.get('backend'), c.req.param('name'), pageCharge(c, deps))) }));

  app.delete('/v1/profiles/:name', async (c) => {
    const backend = c.get('backend');
    await backend.deleteProfile((await profileNamed(backend, c.req.param('name'), pageCharge(c, deps))).id);
    return c.json({ data: { status: 'success' } });
  });

  return finish();
}
