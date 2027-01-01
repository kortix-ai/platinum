// browsers.extensions (upload, list, get, delete) and browsers.create({ extensions }): the upload
// goes as the raw body, its options in the query.
import { expect, test } from 'bun:test';
import { Platinum, type BrowserExtension } from '../src/index';

test('browsers.extensions and create({ extensions }) send what the API takes', async () => {
  const seen: Array<{ method: string; url: URL; type: string | null; body: unknown }> = [];
  const ext = { id: 'bex_01KZ00000000000000000000AA', name: 'probe', chrome_id: 'a'.repeat(32) } as BrowserExtension;
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const h = new Headers(init?.headers);
    seen.push({ method: init?.method ?? 'GET', url: u, type: h.get('content-type'), body: init?.body });
    if (u.pathname === '/v1/browsers') return new Response(JSON.stringify({ id: 'brw_1', cdp_url: 'wss://x', cdp_url_expires_at: 'z', extensions: [ext] }), { status: 201 });
    return new Response(JSON.stringify(init?.method === 'DELETE' ? { id: ext.id, deleted: true } : ext), { status: init?.method === 'POST' ? 201 : 200 });
  }) as typeof globalThis.fetch;
  const dn = new Platinum({ token: 'tok', apiUrl: 'http://t', fetch });
  const zip = new Uint8Array([0x50, 0x4b, 5, 6]);
  expect((await dn.browsers.extensions.upload(zip, { name: 'probe', allow_permissions: ['debugger', 'proxy'] })).chrome_id).toBe(ext.chrome_id);
  await dn.browsers.extensions.upload(zip);
  await dn.browsers.extensions.list({ limit: 5 });
  await dn.browsers.extensions.get(ext.id);
  expect(await dn.browsers.extensions.delete(ext.id)).toEqual({ id: ext.id, deleted: true });
  const b = await dn.browsers.create({ extensions: [ext.id] });
  expect(b.extensions).toEqual([ext]);
  expect(seen.map((s) => `${s.method} ${s.url.pathname}${s.url.search}`)).toEqual([
    'POST /v1/browsers/extensions?name=probe&allow_permissions=debugger%2Cproxy',
    'POST /v1/browsers/extensions',
    'GET /v1/browsers/extensions?limit=5',
    `GET /v1/browsers/extensions/${ext.id}`,
    `DELETE /v1/browsers/extensions/${ext.id}`,
    'POST /v1/browsers',
  ]);
  expect(seen[0]!.type).toBe('application/octet-stream');
  expect(seen[0]!.body).toBe(zip);
  expect(JSON.parse(String(seen[5]!.body))).toEqual({ extensions: [ext.id] });
});
