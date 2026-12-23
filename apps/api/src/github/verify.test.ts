// The installer checks Apps and Runners share: the forms that throw when GitHub does not answer, and the ones Apps uses,
// for which no answer is a no.
import { afterEach, expect, test } from 'bun:test';
import { exchangeOAuthCode, findUserInstallation, redeemOAuthCode, userHasInstallation } from './client';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const answer = (f: () => Response) => { globalThis.fetch = (async () => f()) as unknown as typeof fetch; };
const json = (b: unknown, status = 200) => () => Response.json(b, { status });
const lost = (): Response => { throw new TypeError('closed'); };
const cut = () => new Response('{"x":');
const threw = (p: Promise<unknown>) => p.catch(() => 'threw');

test('a code: its token, null when refused; no answer throws, and is null for Apps', async () => {
  for (const [f, strict, loose] of [
    [json({ access_token: 't' }), 't', 't'], [json({ error: 'bad_verification_code' }), null, null], [json({}, 404), null, null],
    [json({}, 500), 'threw', null], [json({}, 429), 'threw', null], [lost, 'threw', null], [cut, 'threw', null],
  ] as const) {
    answer(f);
    expect([await threw(redeemOAuthCode('i', 's', 'c')), await exchangeOAuthCode('i', 's', 'c')]).toEqual([strict, loose]);
  }
});

test('an installation: listed or not; no answer throws, and is false for Apps', async () => {
  for (const [f, strict, loose] of [
    [json({ installations: [{ id: 7 }] }), true, true], [json({ installations: [{ id: 8 }] }), false, false],
    [json({}, 401), 'threw', false], [json({}, 500), 'threw', false], [lost, 'threw', false], [cut, 'threw', false],
  ] as const) {
    answer(f);
    expect([await threw(findUserInstallation('t', 7)), await userHasInstallation('t', 7)]).toEqual([strict, loose]);
  }
});
