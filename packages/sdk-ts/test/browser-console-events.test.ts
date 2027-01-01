// browsers.create({ console_events }): sent only when given, as given.
import { expect, test } from 'bun:test';
import { Platinum } from '../src/index';

test('browsers.create sends console_events when given, and nothing when not', async () => {
  const bodies: unknown[] = [];
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: 'brw_1', cdp_url: 'wss://x', cdp_url_expires_at: 'z', console_events: true }), { status: 201 });
  }) as typeof globalThis.fetch;
  const dn = new Platinum({ token: 'tok', apiUrl: 'http://t', fetch });
  const b = await dn.browsers.create({ console_events: true });
  await dn.browsers.create({ console_events: false });
  await dn.browsers.create();
  expect(b.console_events).toBe(true);
  expect(bodies).toEqual([{ console_events: true }, { console_events: false }, {}]);
});
