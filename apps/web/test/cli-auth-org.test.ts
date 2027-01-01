// The CLI login page's org choice (app/cli-auth/org-select.ts): which of the
// user's orgs `pt login --org` names, and the session switch the picker makes.
// node:test like the other web tests (the web tsconfig has no bun types).
import test from 'node:test';
import assert from 'node:assert/strict';
import { activeOrgId, resolveOrg, switchOrg } from '../app/cli-auth/org-select';

const ORGS = [
  { id: 'org_ws', name: "Vukasin Kubet's Workspace", slug: 'vukasin-3qhj6y', role: 'owner' },
  { id: 'org_ci', name: 'Platinum CI', slug: 'platinum-ci-k30e4w', role: 'owner' },
  { id: 'org_dup1', name: 'Shared Name', slug: 'shared-a', role: 'member' },
  { id: 'org_dup2', name: 'shared name', slug: 'shared-b', role: 'member' },
];

test('--org resolves by exact id, then exact slug, then case-insensitive name', () => {
  assert.equal(resolveOrg(ORGS, 'org_ci')?.id, 'org_ci');
  assert.equal(resolveOrg(ORGS, 'platinum-ci-k30e4w')?.id, 'org_ci');
  assert.equal(resolveOrg(ORGS, 'platinum ci')?.id, 'org_ci');
  assert.equal(resolveOrg(ORGS, '  Platinum CI  ')?.id, 'org_ci');
});

test('an id beats a slug that happens to spell the same thing', () => {
  const orgs = [{ id: 'org_a', name: 'A', slug: 'org_b' }, { id: 'org_b', name: 'B', slug: 'b' }];
  assert.equal(resolveOrg(orgs, 'org_b')?.id, 'org_b');
});

test('nothing outside the user\'s own orgs ever matches, and an ambiguous name matches nothing', () => {
  assert.equal(resolveOrg(ORGS, 'org_someone_else'), null);
  assert.equal(resolveOrg(ORGS, 'Kortix'), null);
  assert.equal(resolveOrg(ORGS, 'shared name'), null);      // two orgs share it: refuse to guess
  assert.equal(resolveOrg(ORGS, 'shared-a')?.id, 'org_dup1'); // the slug still picks one
  assert.equal(resolveOrg(ORGS, ''), null);
  assert.equal(resolveOrg([], 'org_ci'), null);
  assert.equal(resolveOrg(undefined, 'org_ci'), null);
});

test('the selected org is the session\'s active org, falling back to orgId', () => {
  assert.equal(activeOrgId({ activeOrg: { id: 'org_ci' }, orgId: 'org_ws' }), 'org_ci');
  assert.equal(activeOrgId({ orgId: 'org_ws' }), 'org_ws');
  assert.equal(activeOrgId(null), null);
});

type Call = { url: string; init?: RequestInit };
function fakeFetch(responses: Record<string, () => Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const make = responses[url];
    if (!make) throw new Error(`unexpected ${url}`);
    return make();
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}
const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('picking an org switches the cookie session, then reloads /me so the page shows the new org', async () => {
  const me = { orgId: 'org_ci', activeOrg: { id: 'org_ci', name: 'Platinum CI' }, orgs: ORGS };
  const { fetch: f, calls } = fakeFetch({ '/v1/auth/orgs/switch': json(200, { ok: true, orgId: 'org_ci' }), '/v1/auth/me': json(200, me) });
  const res = await switchOrg(f, 'org_ci');
  assert.equal(res.ok, true);
  assert.equal(res.me.activeOrg.id, 'org_ci');
  assert.deepEqual(calls.map((c) => c.url), ['/v1/auth/orgs/switch', '/v1/auth/me']);
  assert.equal(calls[0].init?.method, 'POST');
  assert.equal(calls[0].init?.credentials, 'include');
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { orgId: 'org_ci' });
});

test('a 403 (no longer a member) reports it and still returns the refreshed list', async () => {
  const refreshed = { orgId: 'org_ws', activeOrg: { id: 'org_ws' }, orgs: ORGS.filter((o) => o.id !== 'org_ci') };
  const { fetch: f } = fakeFetch({ '/v1/auth/orgs/switch': json(403, { error: 'not a member of that org' }), '/v1/auth/me': json(200, refreshed) });
  const res = await switchOrg(f, 'org_ci');
  assert.equal(res.ok, false);
  assert.ok(!res.ok && res.notMember);
  assert.match(!res.ok ? res.error : '', /not a member/);
  assert.equal(res.me.orgs.some((o: { id: string }) => o.id === 'org_ci'), false);
});

test('a network failure on the switch is reported, never treated as success', async () => {
  const { fetch: f } = fakeFetch({
    '/v1/auth/orgs/switch': () => { throw new Error('offline'); },
    '/v1/auth/me': json(200, { orgId: 'org_ws', orgs: ORGS }),
  });
  const res = await switchOrg(f, 'org_ci');
  assert.equal(res.ok, false);
  assert.match(!res.ok ? res.error : '', /could not switch organization: offline/);
});
