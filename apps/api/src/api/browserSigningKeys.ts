// /v1/browsers/signing-keys: an organization's own Web Bot Auth signing keys
// (browsers/signingKeys.ts). Mounted inside browsersRoute ahead of its /:id
// routes, so it sits behind the same flags.browsers_enabled gate and
// `signing-keys` is never read as a browser id.
//
// Scopes come from the /v1 gate (scopes.ts requiredScope): reads need
// browsers:read and show only public material; create, rotate and delete need
// browsers:write. Every create, rotate and delete is audited, never with key
// material.

import { Hono } from 'hono';
import { z } from 'zod';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { BrowserError } from '../browsers/service';
import {
  MAX_OVERLAP_S, SigningKeyError, createSigningKey, deleteSigningKey, getSigningKey, keyForCreate,
  listSigningKeys, rotateSigningKey,
} from '../browsers/signingKeys';

// A PEM string or a JWK object. Checked (Ed25519 only) in signingKeys.ts, whose
// errors never carry the value; zod's own messages for these never do either.
const PrivateKey = z.union([z.string().min(1).max(8192), z.record(z.string(), z.unknown())]);

const CreateBody = z.object({
  name: z.string().min(1).max(64).optional(),
  signature_agent: z.string().min(1).max(2048).optional(),
  private_key: PrivateKey.optional(),
}).strict();

const RotateBody = z.object({
  overlap_seconds: z.number().int().min(0).max(MAX_OVERLAP_S).optional(),
  private_key: PrivateKey.optional(),
}).strict();

/** `web_bot_auth` on POST /v1/browsers: true signs under the platform key, `{ key_id }` under one of the org's. */
export const WebBotAuthBody = z.union([z.boolean(), z.object({ key_id: z.string().min(1).max(128) }).strict()]);

const bad = (c: any, e: z.ZodError) =>
  c.json({ error: e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), code: 'bad_request' }, 400);

async function answer(c: any, fn: () => Promise<unknown>, okStatus = 200) {
  try { return c.json(await fn(), okStatus); }
  catch (e) {
    if (e instanceof SigningKeyError || e instanceof BrowserError) return c.json({ error: e.message, code: e.code }, e.status as any);
    throw e;
  }
}

const on = (id: string | null, ok: boolean, metadata?: Record<string, unknown>) =>
  ({ resourceType: 'browser_signing_key', resourceId: id, status: ok ? 'ok' as const : 'error' as const, ...(metadata ? { metadata } : {}) });

/** For the browser create: the org's key a `{ key_id }` names, as the browsers module's own refusal. */
export async function signingKeyForCreate(auth: AuthCtx, keyId: string): Promise<{ kid: string; lineage: string }> {
  try { return await keyForCreate(auth, keyId); }
  catch (e) {
    if (e instanceof SigningKeyError) throw new BrowserError(e.status, e.code, e.message);
    throw e;
  }
}

export const browserSigningKeysRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/', async (c) => {
    const parsed = CreateBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      await audit(c, 'browser.signing_key_create', on(null, false));
      return bad(c, parsed.error);
    }
    const source = parsed.data.private_key === undefined ? 'generated' : 'uploaded';
    const res = await answer(c, () => createSigningKey(c.get('auth'), parsed.data), 201);
    const body = res.status < 400 ? await res.clone().json() : null;
    await audit(c, 'browser.signing_key_create', on(body?.id ?? null, res.status < 400, { source, hosted: parsed.data.signature_agent === undefined }));
    return res;
  })

  .get('/', async (c) => {
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '50') || 50, 1), 200);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0') || 0, 0);
    return c.json(await listSigningKeys(c.get('auth'), limit, offset));
  })

  .get('/:id', (c) => answer(c, () => getSigningKey(c.get('auth'), c.req.param('id'))))

  .post('/:id/rotate', async (c) => {
    const id = c.req.param('id');
    const parsed = RotateBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      await audit(c, 'browser.signing_key_rotate', on(id, false));
      return bad(c, parsed.error);
    }
    const res = await answer(c, () => rotateSigningKey(c.get('auth'), id, parsed.data), 201);
    const body = res.status < 400 ? await res.clone().json() : null;
    await audit(c, 'browser.signing_key_rotate', on(id, res.status < 400, {
      ...(body ? { new_key_id: body.id } : {}),
      source: parsed.data.private_key === undefined ? 'generated' : 'uploaded',
      ...(parsed.data.overlap_seconds !== undefined ? { overlap_seconds: parsed.data.overlap_seconds } : {}),
    }));
    return res;
  })

  .delete('/:id', async (c) => {
    const id = c.req.param('id');
    const res = await answer(c, () => deleteSigningKey(c.get('auth'), id));
    await audit(c, 'browser.signing_key_delete', on(id, res.status < 400));
    return res;
  });
