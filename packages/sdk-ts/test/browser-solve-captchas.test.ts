// browsers.create({ solve_captchas }): sent only when given, as given, and read back from the answer.
import { expect, test } from 'bun:test';
import { Platinum } from '../src/index';

test('browsers.create sends solve_captchas when given, and nothing when not', async () => {
  const bodies: unknown[] = [];
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: 'brw_1', cdp_url: 'wss://x', cdp_url_expires_at: 'z', solve_captchas: true }), { status: 201 });
  }) as typeof globalThis.fetch;
  const dn = new Platinum({ token: 'tok', apiUrl: 'http://t', fetch });
  const b = await dn.browsers.create({ solve_captchas: true, proxy: { type: 'managed' } });
  await dn.browsers.create({ solve_captchas: false });
  await dn.browsers.create();
  expect(b.solve_captchas).toBe(true);
  expect(bodies).toEqual([{ proxy: { type: 'managed' }, solve_captchas: true }, { solve_captchas: false }, {}]);
});
