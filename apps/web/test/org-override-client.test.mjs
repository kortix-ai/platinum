import test from 'node:test';
import assert from 'node:assert/strict';
import { patchOrgOverride } from '../app/admin/org-override-client.ts';

test('org override client sends atomic field patches and preserves unrelated state', async () => {
  const orgId = 'org/example';
  const token = '__cookie__';
  let entry = { tier: 'enterprise', inflight: 10, templates: 50, futurePolicy: { keep: true } };
  const requests = [];
  const apiFetch = async (path, receivedToken, options) => {
    requests.push({ path, token: receivedToken, options });
    const body = JSON.parse(options.body);
    entry = { ...entry, ...body.set };
    for (const field of body.unset) delete entry[field];
    return new Response(JSON.stringify({ ok: true, org_id: orgId, entry }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  await patchOrgOverride(apiFetch, token, orgId, { set: { inflight: 25 }, unset: [] });
  assert.equal(entry.inflight, 25);
  assert.equal(entry.templates, 50);

  await patchOrgOverride(apiFetch, token, orgId, { set: { tier: 'team' }, unset: ['inflight', 'templates'] });
  assert.equal(entry.tier, 'team');
  assert.equal('inflight' in entry, false);
  assert.equal('templates' in entry, false);
  assert.deepEqual(entry.futurePolicy, { keep: true });

  assert.equal(requests.length, 2);
  assert.equal(requests[0].path, '/internal/admin/org-overrides/org%2Fexample');
  assert.equal(requests[0].token, token);
  assert.equal(requests[0].options.method, 'PATCH');
  assert.deepEqual(JSON.parse(requests[0].options.body), { set: { inflight: 25 }, unset: [] });
});

test('org override client surfaces API errors and malformed responses', async () => {
  const errorFetch = async () => new Response(JSON.stringify({ error: 'stale admin session' }), { status: 409 });
  await assert.rejects(
    patchOrgOverride(errorFetch, '__cookie__', 'org_1', { set: { inflight: 1 } }),
    /stale admin session/,
  );
  const malformedFetch = async () => new Response('not json', { status: 503 });
  await assert.rejects(
    patchOrgOverride(malformedFetch, '__cookie__', 'org_1', { set: {}, unset: [] }),
    /HTTP 503/,
  );
});
