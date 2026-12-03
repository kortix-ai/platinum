// browsers.create({ cdp_access }): sent only when given, as given.
import { expect, test } from 'bun:test';
import { Platinum } from '../src/index';

test('browsers.create sends cdp_access when given, and nothing when not', async () => {
  const bodies: unknown[] = [];
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: 'brw_1', cdp_url: 'wss://x', cdp_url_expires_at: 'z', cdp_access: 'restricted' }), { status: 201 });
  }) as typeof globalThis.fetch;
  const dn = new Platinum({ token: 'tok', apiUrl: 'http://t', fetch });
  const b = await dn.browsers.create({ cdp_access: 'restricted', profile_id: 'bpf_1' });
  await dn.browsers.create({ cdp_access: 'full' });
  await dn.browsers.create();
  expect(b.cdp_access).toBe('restricted');
  expect(bodies).toEqual([{ profile_id: 'bpf_1', cdp_access: 'restricted' }, { cdp_access: 'full' }, {}]);
});
