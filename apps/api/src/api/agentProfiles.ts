// /v1/secrets/profiles: agent profiles (agentProfiles/service.ts).
//
// Under /v1/secrets because a profile is a way of handing org secrets to
// sandboxes: the path is graded with the secrets scope (scopes.ts), and every
// write needs an org owner or admin, as a secret write does. Reads are open to
// any member, and return secret names, never values. Mounted ahead of
// secretsRoute in server.ts so `profiles` is never read as a secret id.

import { Hono } from 'hono';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { denyIfSandboxConfined, denyUnlessManager, handle as handleSecrets, jsonBody, SecretInputError } from './secrets';
import { agentProfilesEnabled, chatgptSignInEnabled } from '../config';
import { AGENTS, isChatgptProvider, PROVIDERS } from '../agentProfiles/catalog';
import {
  createProfile, deleteProfile, findProfile, listProfiles, publicProfile, secretsNamed, updateProfile,
} from '../agentProfiles/service';

const notFound = () => new SecretInputError('agent profile not found', 'not_found', 404);

/** A profile decides which secrets later sandboxes spend, so a key confined to one sandbox is refused as it is there. */
const denyWrite = (c: any, auth: AuthCtx) => denyUnlessManager(c, auth) ?? denyIfSandboxConfined(c, auth);

/**
 * A profile route's handler. With profiles off for the org it passes the request on, so the routes
 * mounted behind it (secretsRoute, then the app's 404) answer exactly as if profiles did not exist.
 */
export const handle = (fn: (c: any) => Promise<Response>) => async (c: any, next: () => Promise<void>) =>
  agentProfilesEnabled((c.get('auth') as AuthCtx).orgId) ? handleSecrets(fn)(c) : next();

export const agentProfilesRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  // The agents and providers a profile can hold, for the dashboard.
  .get('/catalog', handle(async (c) => {
    const shown = (id: string) => !isChatgptProvider(id) || chatgptSignInEnabled(c.get('auth').orgId);
    return c.json({
      agents: AGENTS.map((a) => ({ ...a, providers: a.providers.filter(shown) })), providers: PROVIDERS.filter((p) => shown(p.id)),
    });
  }))

  .get('/', handle(async (c) => {
    const auth = c.get('auth');
    const rows = await listProfiles(auth.orgId);
    const named = await secretsNamed(auth.orgId, rows);
    return c.json({ items: rows.map((r) => publicProfile(r, named)) });
  }))

  .post('/', handle(async (c) => {
    const auth = c.get('auth');
    const deny = denyWrite(c, auth);
    if (deny) return deny;
    const row = await createProfile(auth.orgId, auth.userId ?? null, await jsonBody(c));
    await audit(c, 'agent_profile.create', { resourceType: 'agent_profile', resourceId: row.id, metadata: { name: row.name } });
    return c.json(publicProfile(row, await secretsNamed(auth.orgId, [row])), 201);
  }))

  .get('/:ref', handle(async (c) => {
    const auth = c.get('auth');
    const row = await findProfile(auth.orgId, c.req.param('ref'));
    if (!row) throw notFound();
    return c.json(publicProfile(row, await secretsNamed(auth.orgId, [row])));
  }))

  .patch('/:ref', handle(async (c) => {
    const auth = c.get('auth');
    const deny = denyWrite(c, auth);
    if (deny) return deny;
    const current = await findProfile(auth.orgId, c.req.param('ref'));
    if (!current) throw notFound();
    const body = await jsonBody(c);
    const row = await updateProfile(auth.orgId, current, body);
    await audit(c, 'agent_profile.update', {
      resourceType: 'agent_profile', resourceId: row.id, metadata: { name: row.name, fields: Object.keys(body) },
    });
    return c.json(publicProfile(row, await secretsNamed(auth.orgId, [row])));
  }))

  .delete('/:ref', handle(async (c) => {
    const auth = c.get('auth');
    const deny = denyWrite(c, auth);
    if (deny) return deny;
    const current = await findProfile(auth.orgId, c.req.param('ref'));
    if (!current) throw notFound();
    await deleteProfile(auth.orgId, current);
    await audit(c, 'agent_profile.delete', { resourceType: 'agent_profile', resourceId: current.id, metadata: { name: current.name } });
    return c.json({ id: current.id, deleted: true });
  }));
