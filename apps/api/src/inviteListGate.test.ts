// An invitation's id is its accept code. Both ways to list an org's invitations are owner/admin only, and
// better-auth's own accept requires a verified address when this deployment sends mail (as /v1 accept does).
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const server = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
const auth = readFileSync(join(import.meta.dir, 'auth/index.ts'), 'utf8');
const routes = readFileSync(join(import.meta.dir, 'api/auth.ts'), 'utf8');

test('better-auth list-invitations is refused to a plain member before better-auth answers', () => {
  const mw = server.slice(server.indexOf("app.use('/api/auth/organization/*'"));
  const gate = mw.indexOf("pathname.endsWith('/organization/list-invitations')");
  const handler = server.indexOf("app.all('/api/auth/*'");
  expect(gate).toBeGreaterThan(0);
  expect(mw.indexOf("!roles.includes('owner') && !roles.includes('admin')", gate)).toBeGreaterThan(gate);
  expect(server.indexOf("app.use('/api/auth/organization/*'")).toBeLessThan(handler);
});

test('GET /v1/auth/orgs/invites checks the role first; accept checks a verified address after the email match', () => {
  const list = routes.slice(routes.indexOf(".get('/orgs/invites', async (c) => {"));
  expect(list.slice(0, 200)).toContain("auth.orgRole !== 'owner' && auth.orgRole !== 'admin'");
  const accept = routes.slice(routes.indexOf(".post('/orgs/invites/accept'"));
  expect(accept.indexOf("code: 'invite_email_mismatch'")).toBeLessThan(accept.indexOf("code: 'email_unverified'"));
  expect(accept).toContain('!u.emailVerified && emailEnabled()');
});

test('better-auth accept-invitation requires a verified address when mail is on', () => {
  expect(auth).toContain('requireEmailVerificationOnInvitation: emailEnabled(),');
});
