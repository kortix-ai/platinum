import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { listPtxpOrgs, ptxpStartInstructions, searchPtxpOrgs, setPtxpOrg } from '../app/admin/ptxp-beta-client.ts';

const org = (o = {}) => ({ id: 'org_1', name: 'Kortix', slug: 'kortix', created_at: '2026-01-01T00:00:00.000Z', members: 3, internal: true, ptxp: false, ...o });
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function recorder(handler) {
  const calls = [];
  const apiFetch = async (path, token, options = {}) => {
    calls.push({ path, token, method: options.method ?? 'GET', body: options.body === undefined ? undefined : JSON.parse(options.body) });
    return handler(calls.at(-1));
  };
  return { apiFetch, calls };
}

test('enable sends PUT with no external flag; disable sends DELETE; the ref is encoded', async () => {
  const { apiFetch, calls } = recorder(({ method }) => reply(200, { ok: true, changed: true, org: org({ ptxp: method === 'PUT' }) }));
  const on = await setPtxpOrg(apiFetch, '__cookie__', 'tester@kortix.ai', true);
  assert.deepEqual(on, { needsExternal: false, changed: true, org: org({ ptxp: true }) });
  const off = await setPtxpOrg(apiFetch, '__cookie__', 'org/1', false);
  assert.equal(off.org.ptxp, false);
  assert.deepEqual(calls, [
    { path: '/internal/admin/ptxp/orgs/tester%40kortix.ai', token: '__cookie__', method: 'PUT', body: {} },
    { path: '/internal/admin/ptxp/orgs/org%2F1', token: '__cookie__', method: 'DELETE', body: undefined },
  ]);
});

test('an external org is reported, not enabled, until the caller asks for an external beta', async () => {
  const ext = org({ id: 'org_ext', internal: false });
  const { apiFetch, calls } = recorder(({ body }) => body?.external
    ? reply(200, { ok: true, changed: true, org: { ...ext, ptxp: true } })
    : reply(409, { code: 'external_org', error: 'not internal', org: ext }));
  assert.deepEqual(await setPtxpOrg(apiFetch, '__cookie__', 'org_ext', true), { needsExternal: true, org: ext });
  const r = await setPtxpOrg(apiFetch, '__cookie__', 'org_ext', true, { external: true });
  assert.equal(r.needsExternal, false);
  assert.equal(r.org.ptxp, true);
  assert.deepEqual(calls.map((c) => c.body), [{}, { external: true }]);
});

test('any other failure throws the API error (ambiguous email, unknown org, not an admin)', async () => {
  const fails = [
    reply(409, { code: 'ambiguous', error: 'x@y.z belongs to 2 organizations; name one by its id' }),
    reply(404, { code: 'org_not_found', error: 'no organization matches "nope"' }),
    reply(403, { error: 'admin or confined machine credential required' }),
    new Response('not json', { status: 503 }),
  ];
  for (const [i, re] of [/belongs to 2/, /no organization/, /admin or confined/, /HTTP 503/].entries()) {
    const { apiFetch } = recorder(() => fails[i]);
    await assert.rejects(setPtxpOrg(apiFetch, '__cookie__', 'ref', i !== 2), re);
  }
});

test('list and search read the admin endpoints; an empty search asks nothing', async () => {
  const { apiFetch, calls } = recorder(({ path }) => path.includes('/search')
    ? reply(200, { orgs: [org()] })
    : reply(200, { default_enabled: false, orgs: [org({ ptxp: true })] }));
  assert.equal((await listPtxpOrgs(apiFetch, '__cookie__')).orgs[0].ptxp, true);
  assert.deepEqual(await searchPtxpOrgs(apiFetch, '__cookie__', '   '), []);
  assert.equal((await searchPtxpOrgs(apiFetch, '__cookie__', ' a b@c ')).length, 1);
  assert.deepEqual(calls.map((c) => c.path), ['/internal/admin/ptxp/orgs', '/internal/admin/ptxp/orgs/search?q=a%20b%40c']);
});

test('the start instructions use the panel origin and the tester\'s own key, never a value', () => {
  const how = ptxpStartInstructions('https://www.platinum.dev/');
  assert.equal(how.page, 'https://www.platinum.dev/ptxp');
  assert.equal(how.install, 'curl -fsSL -H "Authorization: Bearer $PLATINUM_API_KEY" https://www.platinum.dev/ptxp/install.sh | sh && ptxp');
  // Same command the private /ptxp page shows.
  const page = readFileSync(new URL('../app/ptxp/_public/copy-command.tsx', import.meta.url), 'utf8');
  assert.ok(page.includes(how.install));
});

test('the panel wires the section under orgs, labelled internal beta, through this client only', () => {
  const src = readFileSync(new URL('../app/admin/admin-app.tsx', import.meta.url), 'utf8');
  assert.match(src, /\{ id: 'ptxp',\s+label: 'internal beta · ptxp' \}/);
  assert.match(src, /activeSub === 'ptxp'\) return html`<\$\{Card\} title="internal beta · PTXP"><\$\{PtxpBetaView\}/);
  // The external path needs a typed second confirmation.
  assert.match(src, /title: 'Enable as an EXTERNAL beta\?'[\s\S]{0,400}requireType: 'external'/);
  // No other PTXP surface: the section talks to the API only through ptxp-beta-client.
  const view = src.slice(src.indexOf('const PtxpBetaView'), src.indexOf('const SETTINGS_SUBS'));
  assert.doesNotMatch(view, /\/internal\/admin\/(?!ptxp\/orgs')/);
  assert.doesNotMatch(view, /org-overrides/);
});
