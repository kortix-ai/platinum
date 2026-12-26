// /v1/browsers/credentials: an organization's browser login credentials (browsers/credentials.ts),
// and the per-browser calls that use them (mounted by api/browsers.ts): attach, detach and
// POST /v1/browsers/:id/login. Mounted inside browsersRoute ahead of its /:id routes, so it sits
// behind the same flags.browsers_enabled gate and `credentials` is never read as a browser id.
//
// Scopes come from the /v1 gate (scopes.ts requiredScope): the store is a secrets capability
// (reads need secrets:read and show no secret field; writes need secrets:write, and a change of
// origins or login_url secrets:use too); attaching, detaching and logging in need browsers:write. Every write and every login is audited,
// never with a username, a password or a TOTP secret: zod's messages for the bodies below name
// the field, never its value, and the module's own never carry the input.

import { Hono } from 'hono';
import { z } from 'zod';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { BrowserError } from '../browsers/service';
import {
  CredentialInputError, attachCredentials, createCredential, deleteCredential, detachCredential, getCredential,
  listCredentials, loginBrowser, MAX_FIELD_CHARS, MAX_ORIGINS, MAX_PER_BROWSER, updateCredential,
} from '../browsers/credentials';
import { spreadRetryAfterSeconds } from '../sheddingBrake';
import { hasSecretsUse } from './secrets';
import { credentialsEnabled } from '../config';

const Totp = z.union([
  z.string().min(1).max(2048),
  z.object({
    secret: z.string().min(1).max(512), digits: z.number().int().optional(), period: z.number().int().optional(),
    algorithm: z.string().max(16).optional(),
  }).strict(),
]);
const Field = z.string().max(MAX_FIELD_CHARS);
const Origins = z.array(z.string().min(1).max(512)).min(1).max(MAX_ORIGINS);

const CreateBody = z.object({
  name: z.string().min(1).max(64),
  origins: Origins,
  login_url: z.string().min(1).max(2048).optional(),
  username: Field,
  password: Field.min(1),
  totp_secret: Totp.optional(),
}).strict();

const UpdateBody = z.object({
  name: z.string().min(1).max(64).optional(),
  origins: Origins.optional(),
  login_url: z.string().min(1).max(2048).nullable().optional(),
  username: Field.optional(),
  password: Field.min(1).optional(),
  totp_secret: Totp.nullable().optional(),
}).strict().refine((b) => Object.keys(b).length > 0, { message: 'give at least one field' });

/** `credentials` on POST /v1/browsers and on attach: names or ids of the org's credentials. */
export const CredentialRefs = z.array(z.string().min(1).max(128)).min(1).max(MAX_PER_BROWSER);
const AttachBody = z.object({ credentials: CredentialRefs }).strict();
// No `url`: a login starts where the credential's owner said (login_url), never where the caller
// says, so an agent cannot have the password typed into a form of its choosing on the origin.
const LoginBody = z.object({ credential: z.string().min(1).max(128) }).strict();

// Messages name the field and the rule, never the value (a password or a secret).
const bad = (c: any, e: z.ZodError) =>
  c.json({ error: e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.code === 'invalid_type' ? 'wrong type' : i.message}`).join('; '), code: 'bad_request' }, 400);

async function answer(c: any, fn: () => Promise<unknown>, okStatus = 200) {
  try { return c.json(await fn(), okStatus); }
  catch (e) {
    if (e instanceof CredentialInputError) return c.json({ error: e.message, code: 'bad_request' }, 400);
    if (e instanceof BrowserError) {
      if (e.retryAfterS) c.header('Retry-After', String(spreadRetryAfterSeconds(e.retryAfterS)));
      return c.json({ error: e.message, code: e.code }, e.status as any);
    }
    throw e;
  }
}

const on = (id: string | null, ok: boolean, metadata?: Record<string, unknown>) =>
  ({ resourceType: 'browser_credential', resourceId: id, status: ok ? 'ok' as const : 'error' as const, ...(metadata ? { metadata } : {}) });
const onBrowser = (id: string, ok: boolean, metadata?: Record<string, unknown>) =>
  ({ resourceType: 'browser', resourceId: id, status: ok ? 'ok' as const : 'error' as const, ...(metadata ? { metadata } : {}) });
const body = async (res: Response): Promise<any> => (res.status < 400 ? await res.clone().json().catch(() => null) : null);

/** Saved logins ship off: an org without the grant (config.ts credentialsEnabled) gets a 404 that
 *  says so, before any handler or query runs. */
export const NOT_ENABLED = { error: 'saved logins are not enabled for this organization', code: 'credentials_not_enabled' } as const;
export const credentialsOn = (auth: AuthCtx) => credentialsEnabled(auth.orgId, auth.role === 'admin');
const gate = (c: any, next: () => Promise<void>) => (credentialsOn(c.get('auth')) ? next() : c.json(NOT_ENABLED, 404));

export function canManageBrowserCredentials(auth: AuthCtx): boolean {
  if (auth.role === 'admin') return true;
  if (auth.role === 'host' || auth.role === 'cache') return false;
  if ((auth.orgRole || auth.userId) && auth.orgRole !== 'owner' && auth.orgRole !== 'admin') {
    return false;
  }
  return true;
}

const requireSecretsManager = (c: any) => {
  const auth = c.get('auth') as AuthCtx;
  if (!canManageBrowserCredentials(auth)) {
    return c.json({ error: 'owner or admin role required to manage saved logins', code: 'forbidden' }, 403);
  }
  return null;
};

export const browserCredentialsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .use('*', gate)
  .post('/', async (c) => {
    const denied = requireSecretsManager(c);
    if (denied) return denied;
    const parsed = CreateBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      await audit(c, 'browser.credential_create', on(null, false));
      return bad(c, parsed.error);
    }
    const res = await answer(c, () => createCredential(c.get('auth'), parsed.data), 201);
    const out = await body(res);
    await audit(c, 'browser.credential_create', on(out?.id ?? null, res.status < 400, {
      name: parsed.data.name, origins: out?.origins ?? null, has_totp: parsed.data.totp_secret !== undefined,
    }));
    return res;
  })

  .get('/', async (c) => {
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '50') || 50, 1), 200);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0') || 0, 0);
    return c.json(await listCredentials(c.get('auth'), limit, offset));
  })

  .get('/:id', (c) => answer(c, () => getCredential(c.get('auth'), c.req.param('id'))))

  .patch('/:id', async (c) => {
    const denied = requireSecretsManager(c);
    if (denied) return denied;
    const id = c.req.param('id');
    const parsed = UpdateBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      await audit(c, 'browser.credential_update', on(id, false));
      return bad(c, parsed.error);
    }
    // Where a password may be typed is the routing decision of a credential: changing it needs
    // secrets:use beside secrets:write, as an org secret's allow[] does (api/secrets.ts). Keyed on
    // presence, so the shape of the refusal does not say whether the value differed.
    if ((parsed.data.origins !== undefined || parsed.data.login_url !== undefined) && !hasSecretsUse(c.get('auth'))) {
      await audit(c, 'browser.credential_update', on(id, false, { fields: Object.keys(parsed.data).sort(), refused: 'secrets:use' }));
      return c.json({ error: 'changing origins or login_url needs secrets:use, beside secrets:write', code: 'insufficient_scope', required: 'secrets:use' }, 403);
    }
    const res = await answer(c, () => updateCredential(c.get('auth'), id, parsed.data));
    const out = await body(res);
    // Which fields changed, never their values.
    await audit(c, 'browser.credential_update', on(out?.id ?? id, res.status < 400, { fields: Object.keys(parsed.data).sort() }));
    return res;
  })

  .delete('/:id', async (c) => {
    const denied = requireSecretsManager(c);
    if (denied) return denied;
    const id = c.req.param('id');
    const res = await answer(c, () => deleteCredential(c.get('auth'), id));
    const out = await body(res);
    await audit(c, 'browser.credential_delete', on(out?.id ?? id, res.status < 400));
    return res;
  });

/** The per-browser calls, mounted on browsersRoute at /:id (api/browsers.ts). */
export const browserCredentialUseRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .use('/:id/credentials', gate)
  .use('/:id/credentials/*', gate)
  .use('/:id/login', gate)
  .post('/:id/credentials', async (c) => {
    const id = c.req.param('id');
    const parsed = AttachBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      await audit(c, 'browser.credential_attach', onBrowser(id, false));
      return bad(c, parsed.error);
    }
    const res = await answer(c, () => attachCredentials(c.get('auth'), id, parsed.data.credentials));
    const out = await body(res);
    await audit(c, 'browser.credential_attach', onBrowser(id, res.status < 400, { credential_ids: out?.credential_ids ?? null }));
    return res;
  })

  .delete('/:id/credentials/:credential', async (c) => {
    const id = c.req.param('id');
    const res = await answer(c, () => detachCredential(c.get('auth'), id, c.req.param('credential')));
    await audit(c, 'browser.credential_detach', onBrowser(id, res.status < 400, { credential: c.req.param('credential') }));
    return res;
  })

  // One audit row per use: which credential, on which browser, and how it went.
  .post('/:id/login', async (c) => {
    const id = c.req.param('id');
    const parsed = LoginBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      await audit(c, 'browser.login', onBrowser(id, false));
      return bad(c, parsed.error);
    }
    const res = await answer(c, () => loginBrowser(c.get('auth'), id, parsed.data));
    const out = await body(res);
    const err = res.status >= 400 ? await res.clone().json().catch(() => null) : null;
    await audit(c, 'browser.login', onBrowser(id, res.status < 400, {
      credential: parsed.data.credential, ...(out ? { credential_id: out.credential_id, outcome: out.status, origin: out.origin } : { outcome: err?.code ?? 'error' }),
    }));
    return res;
  });
