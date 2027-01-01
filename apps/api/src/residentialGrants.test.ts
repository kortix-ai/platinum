// Who may use the residential proxy, the pure half: the rule over the signals
// residentialProxyPaidFor reads. The reads themselves (real ledger rows, the
// grant re-check, the routes) are in residentialProxy.paid.int.test.ts.
//
// Run: cd apps/api && bun test src/residentialGrants.test.ts
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  browserProfileOf, EXIT_RACE_GRANT_WAIT_MS, exitRaceCandidates, exitRaceOpenUntil, MAX_RESIDENTIAL_SESSION, RESIDENTIAL_EXIT_KEY, RESIDENTIAL_EXIT_RACE_KEY,
  residentialGrantKey, residentialGrantUrl, residentialPayAllows, residentialSessionOf, settleExitRaces, type ResidentialPaySignals,
} from './residentialGrants';
import { exitRaceSessionKey, ResidentialProxyRequiresPayment, residentialSessionId, residentialSessionKey } from './residentialProxy';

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

  // The row's residentialSession is which exit of the session it has (browsers/exitSession.ts).
  test('a sandbox moved to its session\'s next exit is granted that exit, its own or its profile\'s', () => {
    const own = browser('sbx_a', 'brw_01KZ00000000000000000000AA');
    const moved = { ...own, metadata: { ...(own.metadata as object), residentialSession: 2 } };
    expect(session(residentialGrantUrl(moved, 'us'))).toBe(residentialSessionId('sbx_a', { country: 'us', session: 2 }));
    expect(session(residentialGrantUrl(moved, 'us'))).not.toBe(session(residentialGrantUrl(own, 'us')));
    const profiled = browser('sbx_b', 'brw_01KZ00000000000000000000AB', PROFILE);
    const profiledMoved = { ...profiled, metadata: { ...(profiled.metadata as object), residentialSession: 1 } };
    expect(session(residentialGrantUrl(profiledMoved, 'us')))
      .toBe(residentialSessionId('sbx_b', { country: 'us', profile: { orgId: ORG, profileId: PROFILE }, session: 1 }));
    expect(session(residentialGrantUrl(profiledMoved, 'us'))).not.toBe(session(residentialGrantUrl(profiled, 'us')));
  });

  test('only a whole number in range is a session number; anything else is the first exit', () => {
    for (const v of [undefined, null, 0, -1, 1.5, '2', true, MAX_RESIDENTIAL_SESSION + 1, Number.NaN]) {
      expect(residentialSessionOf({ metadata: { residentialSession: v } })).toBe(0);
    }
    expect(residentialSessionOf({ metadata: null })).toBe(0);
    expect(residentialSessionOf({ metadata: { residentialSession: 3 } })).toBe(3);
    expect(residentialSessionOf({ metadata: { residentialSession: MAX_RESIDENTIAL_SESSION } })).toBe(MAX_RESIDENTIAL_SESSION);
  });
});

// The exit race (browsers/exitRace.ts): a browser without a profile may be given the fastest of a
// few sessions. The sandbox records the winner and every grant of it carries that session; while
// the race runs, a grant waits for it, so the host never caches the sandbox's own session first.
describe('the exit race', () => {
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
  const ORG = 'org_resi_race';
  const BRW = 'brw_01KZ00000000000000000000AA';
  const PROFILE = 'bpf_01KZ00000000000000000000AA';
  const WON = exitRaceSessionKey(BRW, 1);
  const session = (url: string) => /_session-([0-9a-z]{8})_lifetime-7d$/.exec(decodeURIComponent(new URL(url).password))?.[1];
  const row = (metadata: unknown) => ({ id: 'sbx_a', orgId: ORG, metadata });

  test('a browser\'s grant carries the session its race won, for good', () => {
    const r = row({ browser_id: BRW, [RESIDENTIAL_EXIT_KEY]: WON, [RESIDENTIAL_EXIT_RACE_KEY]: 0 });
    expect(residentialGrantKey(r, 'us')).toBe(WON);
    expect(session(residentialGrantUrl(r, 'us'))).toBe(WON.slice(0, 8));
    expect(session(residentialGrantUrl(r, 'us'))).not.toBe(residentialSessionId('sbx_a', { country: 'us' }));
  });

  test('a profile\'s browser, a plain sandbox and a malformed key keep their own session', () => {
    const own = residentialSessionKey('sbx_a', { country: 'us' });
    expect(residentialGrantKey(row({ browser_id: BRW, browser_profile_id: PROFILE, [RESIDENTIAL_EXIT_KEY]: WON }), 'us'))
      .toBe(residentialSessionKey('sbx_a', { country: 'us', profile: { orgId: ORG, profileId: PROFILE } }));
    expect(residentialGrantKey(row({ [RESIDENTIAL_EXIT_KEY]: WON }), 'us')).toBe(own);
    for (const bad of ['ABCDEF0123456789', 'abc', 42, null, `${WON}x`]) {
      expect(residentialGrantKey(row({ browser_id: BRW, [RESIDENTIAL_EXIT_KEY]: bad }), 'us')).toBe(own);
    }
  });

  test('a race is open only on a browser without a profile and without a winner', () => {
    expect(exitRaceOpenUntil(row({ browser_id: BRW, [RESIDENTIAL_EXIT_RACE_KEY]: 5_000 }))).toBe(5_000);
    expect(exitRaceOpenUntil(row({ browser_id: BRW, [RESIDENTIAL_EXIT_RACE_KEY]: 0 }))).toBe(0);
    expect(exitRaceOpenUntil(row({ browser_id: BRW, [RESIDENTIAL_EXIT_RACE_KEY]: 5_000, [RESIDENTIAL_EXIT_KEY]: WON }))).toBe(0);
    expect(exitRaceOpenUntil(row({ browser_id: BRW, browser_profile_id: PROFILE, [RESIDENTIAL_EXIT_RACE_KEY]: 5_000 }))).toBe(0);
    expect(exitRaceOpenUntil(row({ browser_id: BRW, [RESIDENTIAL_EXIT_RACE_KEY]: '5000' }))).toBe(0);
    expect(exitRaceOpenUntil(row(null))).toBe(0);
  });

  test('a grant waits for an open race\'s winner and then carries it, closing nothing', async () => {
    let t = 1_000, reads = 0;
    const closed: string[][] = [];
    const open = row({ browser_id: BRW, [RESIDENTIAL_EXIT_RACE_KEY]: 4_000 });
    const waited = await settleExitRaces([open, row({ team: 'x' })],
      async () => (++reads < 3 ? [open] : [row({ browser_id: BRW, [RESIDENTIAL_EXIT_KEY]: WON, [RESIDENTIAL_EXIT_RACE_KEY]: 0 })]),
      async (ids) => { closed.push(ids); }, () => t, async (ms) => { t += ms; });
    expect(waited).toBe(true);
    expect(reads).toBe(3);
    expect(closed).toEqual([]);
  });

  test('a race that outlives its deadline, or the grant\'s longest wait, is closed and the sandbox keeps its own session', async () => {
    let t = 1_000;
    const closed: string[][] = [];
    const open = row({ browser_id: BRW, [RESIDENTIAL_EXIT_RACE_KEY]: 1_500 });
    expect(await settleExitRaces([open], async () => [open], async (ids) => { closed.push(ids); }, () => t, async (ms) => { t += ms; })).toBe(true);
    expect(closed).toEqual([['sbx_a']]);
    expect(t).toBeGreaterThanOrEqual(1_500);
    expect(t).toBeLessThan(1_500 + 100);
    // A deadline far ahead is capped at EXIT_RACE_GRANT_WAIT_MS.
    t = 0; closed.length = 0;
    const far = row({ browser_id: BRW, [RESIDENTIAL_EXIT_RACE_KEY]: 600_000 });
    await settleExitRaces([far], async () => [far], async (ids) => { closed.push(ids); }, () => t, async (ms) => { t += ms; });
    expect(t).toBeGreaterThanOrEqual(EXIT_RACE_GRANT_WAIT_MS);
    expect(t).toBeLessThan(EXIT_RACE_GRANT_WAIT_MS + 100);
    expect(closed).toEqual([['sbx_a']]);
  });

  test('no open race: no wait, no read, no close', async () => {
    let reads = 0, closes = 0;
    expect(await settleExitRaces([row({ browser_id: BRW }), row({ browser_id: BRW, [RESIDENTIAL_EXIT_KEY]: WON, [RESIDENTIAL_EXIT_RACE_KEY]: 9e12 })],
      async () => { reads++; return []; }, async () => { closes++; })).toBe(false);
    expect([reads, closes]).toEqual([0, 0]);
  });

  test('the candidates are asked through the provider a new session gets, one URL per key', () => {
    const plan = exitRaceCandidates(ORG, 'us', [exitRaceSessionKey(BRW, 0), WON], () => true);
    expect(plan?.provider).toBe('iproyal');
    expect(plan?.candidates.map((c) => session(c.url))).toEqual([exitRaceSessionKey(BRW, 0).slice(0, 8), WON.slice(0, 8)]);
    expect(exitRaceCandidates(ORG, 'us', [], () => true)).toBeNull();
  });
});
