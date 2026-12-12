// Browser profile accounts: external_id on saved profiles (the method, path, query and body each
// call sends, with only the options given; findByExternalId answering the one profile or null), and
// exclusive on a create from a profile.
import { expect, test } from 'bun:test';
import { Platinum } from '../src/index';

const recorder = (rows: unknown[] = []) => {
  const sent: Array<[string, string, string, unknown]> = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    sent.push([init?.method ?? 'GET', u.pathname, u.search, init?.body ? JSON.parse(String(init.body)) : undefined]);
    return new Response(JSON.stringify({ id: 'bpf_1', external_id: 'acct_1', rows, total: rows.length, has_more: false }), { status: 200 });
  }) as typeof globalThis.fetch;
  return { sent, dn: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch }) };
};

test('profiles: external_id on create, list, update; name optional with it', async () => {
  const { sent, dn } = recorder();
  await dn.browsers.profiles.create(null, { external_id: 'acct_1', exportable: false });
  await dn.browsers.profiles.create('LinkedIn alice', { external_id: 'acct_2', metadata: { workspace: 'w1' } });
  await dn.browsers.profiles.create('plain');
  await dn.browsers.profiles.list({ external_id: 'acct_1' });
  await dn.browsers.profiles.list({ limit: 3 });
  await dn.browsers.profiles.update('bpf_1', { external_id: 'acct_3' });
  await dn.browsers.profiles.update('bpf_1', { external_id: null });
  expect(sent).toEqual([
    ['POST', '/v1/browsers/profiles', '', { external_id: 'acct_1', exportable: false }],
    ['POST', '/v1/browsers/profiles', '', { name: 'LinkedIn alice', metadata: { workspace: 'w1' }, external_id: 'acct_2' }],
    ['POST', '/v1/browsers/profiles', '', { name: 'plain' }],
    ['GET', '/v1/browsers/profiles', '?external_id=acct_1', undefined],
    ['GET', '/v1/browsers/profiles', '?limit=3', undefined],
    ['PATCH', '/v1/browsers/profiles/bpf_1', '', { external_id: 'acct_3' }],
    ['PATCH', '/v1/browsers/profiles/bpf_1', '', { external_id: null }],
  ]);
});

test('findByExternalId: one list read, the profile or null; an empty id throws before any request', async () => {
  const found = recorder([{ id: 'bpf_9', external_id: 'acct:9' }]);
  expect(await found.dn.browsers.profiles.findByExternalId('acct:9')).toEqual({ id: 'bpf_9', external_id: 'acct:9' } as any);
  expect(found.sent).toEqual([['GET', '/v1/browsers/profiles', '?external_id=acct%3A9&limit=1', undefined]]);
  const none = recorder([]);
  expect(await none.dn.browsers.profiles.findByExternalId('nobody')).toBeNull();
  await expect(none.dn.browsers.profiles.findByExternalId('')).rejects.toThrow(TypeError);
  expect(none.sent).toHaveLength(1);
});

test('browsers.create sends exclusive only when given', async () => {
  const { sent, dn } = recorder();
  await dn.browsers.create({ profile_id: 'bpf_1', exclusive: true });
  await dn.browsers.create({ profile_id: 'bpf_1' });
  expect(sent.map(([m, p, , b]) => [m, p, b])).toEqual([
    ['POST', '/v1/browsers', { profile_id: 'bpf_1', exclusive: true }],
    ['POST', '/v1/browsers', { profile_id: 'bpf_1' }],
  ]);
});

test('profiles.usage: one GET of the profile\'s usage; a bad id throws before any request', async () => {
  const { sent, dn } = recorder();
  await dn.browsers.profiles.usage('bpf_1');
  expect(sent).toEqual([['GET', '/v1/browsers/profiles/bpf_1/usage', '', undefined]]);
  await expect(dn.browsers.profiles.usage('../x')).rejects.toThrow();
  expect(sent).toHaveLength(1);
});
