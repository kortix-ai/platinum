// /v1/secrets/profiles/…/chatgpt: signing a profile in to a ChatGPT plan
// (agentProfiles/chatgpt/service.ts). Same gates as a profile write: the secrets
// scope on the path, and an org owner or admin. Tokens are never in an answer.

import { Hono } from 'hono';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { chatgptSignInEnabled } from '../config';
import { findProfile, type ProfileRow } from '../agentProfiles/service';
import { ChatgptAuthError } from '../agentProfiles/chatgpt/openai';
import { loginsOf, pollSignIn, publicLogin, startSignIn } from '../agentProfiles/chatgpt/service';
import { handle } from './agentProfiles';
import { denyIfSandboxConfined, denyUnlessManager, SecretInputError } from './secrets';

async function target(c: any): Promise<{ deny: Response } | { deny: null; profile: ProfileRow }> {
  const auth = c.get('auth') as AuthCtx;
  // A sign-in writes an org secret, so a key confined to one sandbox is refused as it is there.
  const deny = denyUnlessManager(c, auth) ?? denyIfSandboxConfined(c, auth);
  if (deny) return { deny };
  if (!chatgptSignInEnabled(auth.orgId)) {
    throw new SecretInputError('ChatGPT sign-in is not available for this organization', 'chatgpt_sign_in_off', 403);
  }
  const profile = await findProfile(auth.orgId, c.req.param('ref'));
  if (!profile) throw new SecretInputError('agent profile not found', 'not_found', 404);
  return { deny: null, profile };
}

export const chatgptLoginRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  // The org's ChatGPT logins by the secret they keep fresh: the dashboard shows the plan, and a lost login.
  .get('/chatgpt-logins', handle(async (c) => c.json({ items: (await loginsOf(c.get('auth').orgId)).map(publicLogin) })))

  // Start: a code for the user to enter at OpenAI.
  .post('/:ref/chatgpt', handle(async (c) => {
    const t = await target(c);
    if (t.deny) return t.deny;
    const auth = c.get('auth') as AuthCtx;
    try {
      const s = await startSignIn(t.profile, auth.userId ?? null);
      await audit(c, 'agent_profile.chatgpt_sign_in_start', {
        resourceType: 'agent_profile', resourceId: t.profile.id,
        metadata: { name: t.profile.name, login_id: s.row.id },
      });
      return c.json({
        id: s.row.id, status: s.row.status, user_code: s.userCode, verification_url: s.verificationUrl,
        poll_interval_s: s.row.pollIntervalS, expires_at: s.row.codeExpiresAt!.toISOString(),
      }, 201);
    } catch (e) {
      if (e instanceof ChatgptAuthError) return c.json({ error: e.message, code: 'openai_unavailable' }, 502);
      throw e;
    }
  }))

  // Where it stands: pending, active, or failed with the reason. Call it every poll_interval_s.
  .post('/:ref/chatgpt/:id', handle(async (c) => {
    const t = await target(c);
    if (t.deny) return t.deny;
    const auth = c.get('auth') as AuthCtx;
    const { row, finished } = await pollSignIn(auth.orgId, t.profile, c.req.param('id'), auth.userId ?? null);
    if (finished) {
      await audit(c, 'agent_profile.chatgpt_sign_in', {
        resourceType: 'agent_profile', resourceId: t.profile.id, sync: true,
        metadata: { name: t.profile.name, secret_id: row.secretId, plan: row.account?.plan ?? null },
      });
    }
    return c.json(publicLogin(row));
  }));
