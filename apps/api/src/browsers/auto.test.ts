// Mode "auto" (auto.ts), no database: the egress ladder's decisions, the state after each, the way
// back to direct, the policies a change installs, and who may create an auto browser.
import { afterEach, describe, expect, test } from 'bun:test';
import { K, __setConfigValueForTest } from '../config';
import { browserNetworkUpdate, unrestrictedNetworkPolicy } from '../api/network';
import {
  AutoError, DIRECT_PRIORS, EVIDENCE_TO_DIRECT, MAX_ADDED, MAX_ADDED_PER_SITE, MAX_CHANGES, RESERVED_CHANGES, RETURN_AFTER, autoCreateFields, autoStart, autoView,
  cleanLoadsToReturn, decideEgress, directOf, directPolicy, egressPolicy, hostKey, matchHost, nextState, type AutoState,
} from './auto';

const direct = (o: Partial<AutoState> = {}): AutoState => ({ ...autoStart('US', false), ...o });
const onExit = (o: Partial<AutoState> = {}): AutoState => direct({ egress: 'residential', kept: [...DIRECT_PRIORS], exit: ['www.walmart.com'], changes: 1, ...o });

afterEach(() => { __setConfigValueForTest(K.ORG_OVERRIDES, undefined); });

describe('decideEgress', () => {
  test('a block on the datacenter address moves the browser to the exit, when the exit may be used', () => {
    expect(decideEgress(direct(), 'www.walmart.com', { residentialOk: true })).toEqual({ action: 'residential' });
    expect(decideEgress(direct(), 'www.walmart.com', { residentialOk: false })).toEqual({ action: 'none', code: 'residential_unavailable' });
  });
  test('on the exit, one block of a host is only counted: it goes direct on repeated evidence', () => {
    expect(EVIDENCE_TO_DIRECT).toBe(2);
    expect(decideEgress(onExit(), 'shop.example', { residentialOk: true })).toEqual({ action: 'count', host: 'shop.example' });
    expect(decideEgress(onExit({ evidence: { 'shop.example': 1 } }), 'shop.example', { residentialOk: true })).toEqual({ action: 'direct', host: 'shop.example' });
  });
  test('hosts put back direct are capped per site and per browser', () => {
    const perSite = onExit({ added: ['a.shop.example', 'b.shop.example'], evidence: { 'c.shop.example': 1 } });
    expect(MAX_ADDED_PER_SITE).toBe(2);
    expect(decideEgress(perSite, 'c.shop.example', { residentialOk: true })).toEqual({ action: 'none', code: 'direct_cap' });
    const full = onExit({ added: Array.from({ length: MAX_ADDED }, (_, i) => `h${i}.site${i}.example`), evidence: { 'x.other.example': 1 } });
    expect(decideEgress(full, 'x.other.example', { residentialOk: true })).toEqual({ action: 'none', code: 'direct_cap' });
  });
  test('a host blocked on both egresses, a fixed egress and a used-up browser get no change', () => {
    const s = onExit({ added: ['search.example'] });
    expect(decideEgress(s, 'www.walmart.com', { residentialOk: true })).toEqual({ action: 'none', code: 'tried_both' });
    expect(decideEgress(s, 'www.google.com', { residentialOk: true })).toEqual({ action: 'none', code: 'tried_both' });
    expect(decideEgress(s, 'search.example', { residentialOk: true })).toEqual({ action: 'none', code: 'tried_both' });
    expect(decideEgress(direct({ egress: 'fixed' }), 'a.example', { residentialOk: true })).toEqual({ action: 'none', code: 'egress_fixed' });
    expect(decideEgress(direct({ changes: MAX_CHANGES }), 'a.example', { residentialOk: true })).toEqual({ action: 'none', code: 'egress_limit' });
  });
});

describe('nextState and the bypass list', () => {
  test('the move keeps Google and the hosts it loaded directly off the exit, never the blocked one, and starts counting afresh', () => {
    const s = nextState(direct({ evidence: { x: 1 } }), { action: 'residential' }, 'www.walmart.com', ['www.amazon.com', 'www.walmart.com', 'www.amazon.com']);
    expect(s).toEqual({ ...direct(), egress: 'residential', kept: ['google.com', '*.google.com', 'www.amazon.com'], exit: ['www.walmart.com'], changes: 1 });
  });
  test('a counted block and a host put back direct', () => {
    const counted = nextState(onExit(), { action: 'count', host: 'a.example' }, 'a.example', []);
    expect(counted.evidence).toEqual({ 'a.example': 1 });
    expect(counted.changes).toBe(1);
    const put = nextState(counted, { action: 'direct', host: 'a.example' }, 'a.example', []);
    expect([put.added, put.evidence, put.changes]).toEqual([['a.example'], {}, 2]);
  });
  test('the browser\'s own direct hosts come first: added hosts take at most their share of the 40 slots', () => {
    const kept = Array.from({ length: 40 }, (_, i) => `own${i}.example`);
    const s = onExit({ kept, added: ['p1.example', 'p2.example'] });
    const list = directOf(s);
    expect(list).toHaveLength(40);
    expect(list.slice(0, 38)).toEqual(kept.slice(0, 38));
    expect(list.slice(-2)).toEqual(['p1.example', 'p2.example']);
  });
});

describe('the way back to direct', () => {
  test(`${RETURN_AFTER} clean loads on the exit take the browser back; hosts the org remembers from other moves, and confirmed hosts, do not count`, () => {
    const s = onExit({ exit: ['www.booking.com'] });
    const five = ['a.example', 'b.example', 'a.example', 'c.example', 'd.example'];
    expect(cleanLoadsToReturn(s, five, new Set())).toBe(true);
    // N2: the host this browser moved for counts (a planted marker does not keep it on the exit), even
    // once its own move was remembered; once blocked on the datacenter address again, it no longer does.
    expect(cleanLoadsToReturn(s, [...five.slice(0, 4), 'www.booking.com'], new Set(['www.booking.com']))).toBe(true);
    expect(cleanLoadsToReturn(onExit({ exit: ['www.booking.com'], confirmed: ['www.booking.com'] }), [...five.slice(0, 4), 'www.booking.com'], new Set())).toBe(false);
    expect(cleanLoadsToReturn(s, five, new Set(['a.example']))).toBe(false);
    expect(cleanLoadsToReturn(s, ['www.google.com', ...five.slice(0, 4)], new Set())).toBe(false);
    expect(cleanLoadsToReturn(direct(), five, new Set())).toBe(false);
    expect(cleanLoadsToReturn(onExit({ changes: MAX_CHANGES }), five, new Set())).toBe(false);
  });
});

describe('N2/N3: what a page can spend', () => {
  test('a host blocked on the datacenter address again after a return is confirmed; its first block is not', () => {
    const first = nextState(direct(), { action: 'residential' }, 'www.walmart.com', []);
    expect(first.confirmed ?? []).toEqual([]);
    const back = { ...first, egress: 'direct' as const, changes: 2 };
    expect(nextState(back, { action: 'residential' }, 'www.walmart.com', []).confirmed).toEqual(['www.walmart.com']);
  });
  test(`hosts put back direct never use the last ${RESERVED_CHANGES} changes: they stay for a move and the return`, () => {
    const s = onExit({ changes: MAX_CHANGES - RESERVED_CHANGES, evidence: { 'x.s9.example': 1 } });
    expect(decideEgress(s, 'x.s9.example', { residentialOk: true })).toEqual({ action: 'none', code: 'direct_cap' });
    expect(decideEgress({ ...s, changes: MAX_CHANGES - RESERVED_CHANGES - 1 }, 'x.s9.example', { residentialOk: true })).toEqual({ action: 'direct', host: 'x.s9.example' });
  });
  test('a browser past its residential budget moves no more', () => {
    expect(decideEgress(direct(), 'www.walmart.com', { residentialOk: true, overBudget: true })).toEqual({ action: 'none', code: 'byte_budget' });
  });
});

describe('hosts', () => {
  test('a URL or a host is keyed by its exact lowercased host; an address or junk is not', () => {
    expect(hostKey('https://WWW.Booking.com:443/searchresults.html?ss=London')).toBe('www.booking.com');
    expect(hostKey('www.google.com')).toBe('www.google.com');
    expect(hostKey('https://203.0.113.4/x')).toBeNull();
    expect(hostKey('not a url at all')).toBeNull();
  });
  test('patterns match exact hosts and subtrees, as the host egress policy does', () => {
    expect(matchHost('*.google.com', 'www.google.com')).toBe(true);
    expect(matchHost('*.google.com', 'google.com')).toBe(false);
    expect(matchHost('google.com', 'google.com')).toBe(true);
    expect(matchHost('*.google.com', 'notgoogle.com')).toBe(false);
  });
});

describe('the policies a change installs', () => {
  test('on the exit: the managed browser shape, the API host and the direct hosts in bypass; back direct: no residential proxy', () => {
    const p = egressPolicy(null, 'US', ['google.com', '*.google.com', 'WWW.Amazon.com'], 'api-dev.platinum.dev');
    expect(p.proxy).toBe(true);
    expect(p.residential).toEqual({ country: 'us', bypass: ['api-dev.platinum.dev', 'google.com', '*.google.com', 'www.amazon.com'], webOnly: true });
    expect(p.allow).toEqual(unrestrictedNetworkPolicy().allow);
    const back = directPolicy(p)!;
    expect(back.residential).toBeUndefined();
    expect([back.proxy, back.allowDns]).toEqual([false, []]);
    expect(directPolicy(null)).toBeNull();
  });
  test('a tenant POST /network on a managed browser still gets no bypass but the API host', () => {
    const asked = egressPolicy(null, 'us', ['google.com'], 'api-dev.platinum.dev');
    const upd = browserNetworkUpdate({ ...asked, residential: { country: 'us', bypass: ['evil.example'] } }, asked);
    expect('policy' in upd && upd.policy.residential!.bypass.includes('evil.example')).toBe(false);
  });
});

describe('autoCreateFields', () => {
  const grant = (orgId: string) => __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: { browserAuto: true } });
  test('an org without the grant is refused with 403 auto_mode_not_enabled', async () => {
    const e = await autoCreateFields('org_none', {}, true).catch((x) => x);
    expect(e).toBeInstanceOf(AutoError);
    expect([e.status, e.code]).toEqual([403, 'auto_mode_not_enabled']);
  });
  test('a browser from a saved profile is never auto: 400 auto_mode_profile (its egress is its own for life)', async () => {
    grant('org_p');
    const e = await autoCreateFields('org_p', { profileId: 'bpf_01M93AAAAAAAAAAAAAAAAAAAAA' }, true).catch((x) => x);
    expect([e.status, e.code]).toEqual([400, 'auto_mode_profile']);
  });
  test('N4: a browser given saved logins is never auto: 400 auto_mode_credentials (a signed-in session must not change IP)', async () => {
    grant('org_c');
    const e = await autoCreateFields('org_c', { credentialIds: ['cred_01M93AAAAAAAAAAAAAAAAAAAAA'] }, true).catch((x) => x);
    expect([e.status, e.code]).toEqual([400, 'auto_mode_credentials']);
    expect((await autoCreateFields('org_c', { credentialIds: [] }, true)).auto.egress).toBe('direct');
  });
  test('fills only what the caller left out: direct in the fingerprint\'s country (US when none), CAPTCHA auto when allowed', async () => {
    grant('org_b');
    expect(await autoCreateFields('org_b', {}, true)).toEqual({ auto: direct(), fingerprint: { country: 'US' }, captcha: { solve: 'auto' } });
    expect((await autoCreateFields('org_b', { captcha: null }, true)).captcha).toBeUndefined();
    expect((await autoCreateFields('org_b', { web_bot_auth: true }, true)).captcha).toBeUndefined();
    expect(await autoCreateFields('org_b', { fingerprint: false }, true)).toEqual({ auto: direct() });
    expect(await autoCreateFields('org_b', { fingerprint: { country: 'DE', platform: 'windows' } }, false)).toEqual({ auto: autoStart('DE', false) });
    expect((await autoCreateFields('org_b', { fingerprint: { platform: 'windows' } }, false)).fingerprint).toEqual({ platform: 'windows', country: 'US' });
    expect((await autoCreateFields('org_b', {}, false)).captcha).toBeUndefined();
  });
  test('a caller\'s proxy fixes the egress: auto never changes it', async () => {
    grant('org_c');
    const f = await autoCreateFields('org_c', { proxy: { type: 'managed', country: 'US' } }, false);
    expect(f.auto.egress).toBe('fixed');
    expect(decideEgress(f.auto, 'www.walmart.com', { residentialOk: true })).toEqual({ action: 'none', code: 'egress_fixed' });
  });
  test('reads show the egress, country, the direct hosts while on the exit, and the changes; nothing for a browser that is not auto', () => {
    expect(autoView(onExit())).toEqual({ egress: 'residential', country: 'US', direct: ['google.com', '*.google.com'], changes: 1 });
    expect(autoView(direct())).toEqual({ egress: 'direct', country: 'US', direct: [], changes: 0 });
    expect(autoView(null)).toBeNull();
  });
});
