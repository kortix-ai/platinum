// /v1/browsers/profiles and /v1/browsers/:id/save-profile: saved browser
// profiles (browsers/profiles.ts). Mounted inside browsersRoute ahead of its
// /:id routes, so it sits behind the same flags.browsers_enabled gate and
// `profiles` is never read as a browser id.

import { Hono } from 'hono';
import { z } from 'zod';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { scopeAllows } from '../scopes';
import { JsonBodyTooLargeError, readTextCapped } from '../jsonBodyCap';
import { BrowserError } from '../browsers/service';
import {
  MAX_PROFILE_STATE_BYTES, createProfile, deleteProfile, getProfile, getProfileState,
  listProfiles, putProfileState, saveProfile,
} from '../browsers/profiles';

const NameBody = z.object({ name: z.string().min(1).max(64) }).strict();
const SaveBody = z.object({ profile_id: z.string().min(1).max(64) }).strict();

const bad = (c: any, e: z.ZodError) =>
  c.json({ error: e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), code: 'bad_request' }, 400);

async function answer(c: any, fn: () => Promise<unknown>, okStatus = 200) {
  try { return c.json(await fn(), okStatus); }
  catch (e) {
    if (e instanceof BrowserError) return c.json({ error: e.message, code: e.code }, e.status as any);
    throw e;
  }
}

const on = (id: string | null, ok: boolean) =>
  ({ resourceType: 'browser_profile', resourceId: id, status: ok ? 'ok' as const : 'error' as const });

// Reading a profile's state hands out live session cookies: a write-class
// capability, so a browsers:read key may see the metadata but not the state.
const mayReadState = (auth: AuthCtx) => !Array.isArray(auth.scopes) || scopeAllows(auth.scopes, 'browsers', 'write');

export const browserProfilesRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/profiles', async (c) => {
    const parsed = NameBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return bad(c, parsed.error);
    const res = await answer(c, () => createProfile(c.get('auth'), parsed.data.name), 201);
    const body = res.status < 400 ? await res.clone().json() : null;
    await audit(c, 'browser.profile_create', on(body?.id ?? null, res.status < 400));
    return res;
  })

  .get('/profiles', async (c) => {
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '50') || 50, 1), 200);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0') || 0, 0);
    return c.json(await listProfiles(c.get('auth'), limit, offset));
  })

  .get('/profiles/:id', (c) => answer(c, () => getProfile(c.get('auth'), c.req.param('id'))))

  .delete('/profiles/:id', async (c) => {
    const pid = c.req.param('id');
    const res = await answer(c, () => deleteProfile(c.get('auth'), pid));
    await audit(c, 'browser.profile_delete', on(pid, res.status < 400));
    return res;
  })

  .put('/profiles/:id/state', async (c) => {
    const pid = c.req.param('id');
    let body: unknown;
    try { body = JSON.parse(await readTextCapped(c.req.raw, MAX_PROFILE_STATE_BYTES)); }
    catch (e) {
      await audit(c, 'browser.profile_upload', on(pid, false));
      if (e instanceof JsonBodyTooLargeError) {
        return c.json({ error: `a profile state is at most ${MAX_PROFILE_STATE_BYTES} bytes`, code: 'payload_too_large', max_bytes: MAX_PROFILE_STATE_BYTES }, 413);
      }
      return c.json({ error: 'body: expected a storage state JSON object', code: 'bad_request' }, 400);
    }
    const res = await answer(c, () => putProfileState(c.get('auth'), pid, body));
    await audit(c, 'browser.profile_upload', on(pid, res.status < 400));
    return res;
  })

  .get('/profiles/:id/state', async (c) => {
    const auth = c.get('auth');
    const pid = c.req.param('id');
    if (!mayReadState(auth)) {
      await audit(c, 'browser.profile_download', on(pid, false));
      return c.json({ error: 'reading a profile state needs browsers:write', code: 'forbidden' }, 403);
    }
    try {
      const { json } = await getProfileState(auth, pid);
      // A credential leaves: every download is recorded.
      await audit(c, 'browser.profile_download', on(pid, true));
      return c.body(json, 200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    } catch (e) {
      await audit(c, 'browser.profile_download', on(pid, false));
      if (e instanceof BrowserError) return c.json({ error: e.message, code: e.code }, e.status as any);
      throw e;
    }
  })

  .post('/:id/save-profile', async (c) => {
    const id = c.req.param('id');
    const parsed = SaveBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return bad(c, parsed.error);
    const res = await answer(c, () => saveProfile(c.get('auth'), id, parsed.data.profile_id));
    await audit(c, 'browser.save_profile', { ...on(parsed.data.profile_id, res.status < 400), metadata: { browser_id: id } });
    return res;
  });
