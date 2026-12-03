// Who may use the residential proxy, the pure half: the rule over the signals
// residentialProxyPaidFor reads. The reads themselves (real ledger rows, the
// grant re-check, the routes) are in residentialProxy.paid.int.test.ts.
//
// Run: cd apps/api && bun test src/residentialGrants.test.ts
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { browserProfileOf, residentialGrantUrl, residentialPayAllows, type ResidentialPaySignals } from './residentialGrants';
import { ResidentialProxyRequiresPayment, residentialSessionId } from './residentialProxy';

const unpaid: ResidentialPaySignals = { override: undefined, internal: false, postpaid: false, cashPaidCents: 0 };

describe('residentialPayAllows', () => {
  test('an org that never paid is refused, whatever its balance came from', () => {
    expect(residentialPayAllows(unpaid)).toBe(false);
  });

  test('any net real cash paid lets it in; a fully refunded payment does not', () => {
    expect(residentialPayAllows({ ...unpaid, cashPaidCents: 1 })).toBe(true);
    expect(residentialPayAllows({ ...unpaid, cashPaidCents: 1000 })).toBe(true);
    // Refunds and lost chargebacks carry negative cash, so the sum is net.
    expect(residentialPayAllows({ ...unpaid, cashPaidCents: 0 })).toBe(false);
    expect(residentialPayAllows({ ...unpaid, cashPaidCents: -500 })).toBe(false);
  });

  test('internal and postpaid orgs pass without a payment', () => {
    expect(residentialPayAllows({ ...unpaid, internal: true })).toBe(true);
    expect(residentialPayAllows({ ...unpaid, postpaid: true })).toBe(true);
  });

  test('an operator override decides, both ways, ahead of everything else', () => {
    expect(residentialPayAllows({ ...unpaid, override: true })).toBe(true);
    expect(residentialPayAllows({ override: false, internal: true, postpaid: true, cashPaidCents: 10_000 })).toBe(false);
  });
});

test('the refusal has a stable code and tells the caller what to do', () => {
  const e = new ResidentialProxyRequiresPayment();
  expect(e.code).toBe('residential_proxy_requires_payment');
  expect(e.message).toMatch(/buy credits/i);
  expect(e.message).toMatch(/trial/);
});

// Which session a granted sandbox's URL carries. A browser started from a saved
// profile shares the profile's (residentialProxy.ts residentialSessionId); every
// other sandbox keeps its own. The rows here are what residentialGrants reads.
describe('the session a grant carries', () => {
  const ENV = ['IPROYAL_PROXY_USERNAME', 'IPROYAL_PROXY_PASSWORD', 'RESIDENTIAL_PROXY_PROVIDER'] as const;
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    process.env.IPROYAL_PROXY_USERNAME = 'resiuser';
    process.env.IPROYAL_PROXY_PASSWORD = 'resipass';
    delete process.env.RESIDENTIAL_PROXY_PROVIDER;
  });
  afterEach(() => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  });

  const ORG = 'org_resi_grant';
  const PROFILE = 'bpf_01KZ00000000000000000000AA';
  const session = (url: string) => /_session-([0-9a-z]{8})_lifetime-7d$/.exec(decodeURIComponent(new URL(url).password))?.[1];
  const row = (id: string, metadata: unknown) => ({ id, orgId: ORG, metadata });
  const browser = (id: string, browserId: string, profileId?: string) =>
    row(id, { browser_id: browserId, ...(profileId ? { browser_profile_id: profileId } : {}), network: { proxy: true } });

  test('a browser started from a profile gets the profile\'s session, the same for every browser of it', () => {
    const a = residentialGrantUrl(browser('sbx_a', 'brw_01KZ00000000000000000000AA', PROFILE), 'us');
    const b = residentialGrantUrl(browser('sbx_b', 'brw_01KZ00000000000000000000AB', PROFILE), 'us');
    const want = residentialSessionId('sbx_a', { country: 'us', profile: { orgId: ORG, profileId: PROFILE } });
    expect(session(a)).toBe(want);
    expect(session(b)).toBe(want);
    expect(want).not.toBe(residentialSessionId('sbx_a', { country: 'us' }));
    // The same profile asked for another country is another session.
    expect(session(residentialGrantUrl(browser('sbx_c', 'brw_01KZ00000000000000000000AC', PROFILE), 'de'))).not.toBe(want);
  });

  test('a browser without a profile keeps its sandbox\'s session', () => {
    const url = residentialGrantUrl(browser('sbx_a', 'brw_01KZ00000000000000000000AA'), 'us');
    expect(session(url)).toBe(residentialSessionId('sbx_a', { country: 'us' }));
    expect(session(residentialGrantUrl(browser('sbx_b', 'brw_01KZ00000000000000000000AB'), 'us'))).not.toBe(session(url));
  });

  test('a plain sandbox is unchanged, and a profile key without a browser is not read', () => {
    const plain = residentialGrantUrl(row('sbx_a', { team: 'growth' }), 'us');
    expect(decodeURIComponent(new URL(plain).password)).toBe(`resipass_country-us_session-${residentialSessionId('sbx_a', { country: 'us' })}_lifetime-7d`);
    expect(residentialGrantUrl(row('sbx_a', null), null)).toBe(residentialGrantUrl(row('sbx_a', {}), null));
    // Only the browsers service writes either key (sandboxes.ts serviceMetadataOf), always together.
    expect(residentialGrantUrl(row('sbx_a', { browser_profile_id: PROFILE }), 'us')).toBe(plain);
    expect(browserProfileOf(row('sbx_a', { browser_profile_id: PROFILE }))).toBeNull();
    expect(browserProfileOf(row('sbx_a', { browser_id: 'brw_01KZ00000000000000000000AA', browser_profile_id: 42 }))).toBeNull();
    expect(browserProfileOf(row('sbx_a', { browser_id: 'brw_01KZ00000000000000000000AA', browser_profile_id: PROFILE })))
      .toEqual({ orgId: ORG, profileId: PROFILE });
  });
});
