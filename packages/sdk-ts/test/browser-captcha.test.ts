// browsers.create({ captcha }) and browsers.captcha.{solve,get}: the requests the SDK sends.
import { expect, test } from 'bun:test';
import { Platinum } from '../src/index';

function client() {
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: String(init?.method), url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/captcha/solve')) return new Response(JSON.stringify({ captchas: [{ type: 'turnstile', outcome: 'solved', solve_id: 'cap_1' }] }), { status: 200 });
    if (path.endsWith('/captcha')) return new Response(JSON.stringify({ settings: { solve: 'auto' }, totals: { solved: 1, passed: 0, failed: 0, pending: 0, spend_usd: 0.0012 }, solves: [] }), { status: 200 });
    return new Response(JSON.stringify({ id: 'brw_1', cdp_url: 'wss://x', cdp_url_expires_at: 'z', captcha: { solve: 'auto', max_solves: 10 } }), { status: 201 });
  }) as typeof globalThis.fetch;
  return { pt: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch }), calls };
}

test('browsers.create sends captcha when given, and nothing when not', async () => {
  const { pt, calls } = client();
  const b = await pt.browsers.create({ captcha: { solve: 'auto', max_solves: 10, max_spend_usd: 0.05 } });
  await pt.browsers.create();
  expect(b.captcha).toEqual({ solve: 'auto', max_solves: 10 });
  expect(calls.map((c) => c.body)).toEqual([{ captcha: { solve: 'auto', max_solves: 10, max_spend_usd: 0.05 } }, {}]);
});

test('browsers.create sends mode when given', async () => {
  const { pt, calls } = client();
  await pt.browsers.create({ mode: 'auto' });
  expect(calls[0].body).toEqual({ mode: 'auto' });
});

test('browsers.captcha.solve posts type and action; get reads the report', async () => {
  const { pt, calls } = client();
  const r = await pt.browsers.captcha.solve('brw_1', { type: 'recaptcha_v3', action: 'login' });
  await pt.browsers.captcha.solve('brw_1');
  const rep = await pt.browsers.captcha.get('brw_1', { limit: 5 });
  expect(r.captchas[0].outcome).toBe('solved');
  expect(rep.totals.spend_usd).toBe(0.0012);
  expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}${new URL(c.url).search}`)).toEqual([
    'POST /v1/browsers/brw_1/captcha/solve', 'POST /v1/browsers/brw_1/captcha/solve', 'GET /v1/browsers/brw_1/captcha?limit=5',
  ]);
  expect(calls[0].body).toEqual({ type: 'recaptcha_v3', action: 'login' });
  expect(calls[1].body).toEqual({});
});
