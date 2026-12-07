// First-page block recovery on the control plane (browsers/blockRecovery.ts): who has it, which route a
// switch takes, which exit it keeps, its bounds and its memory. The database, the race and the push are
// stubbed (RecoverDeps); the decisions are the module's own.
//
// Run: cd apps/api && bun test src/browsers/blockRecovery.test.ts
import { afterEach, describe, expect, test } from 'bun:test';
import { __setConfigValueForTest, blockRecoveryDirectAllowed, blockRecoveryEnabled, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from '../config';
import { exitRaceSessionKey } from '../residentialProxy';
import { targetOf } from '../residentialTargeting';
import {
  __setBlockRecoveryDepsForTests, chooseRoute, parseRouteMemory, recoverFromBlock, recoveryResult, routeStateKey, switchRefusal, withDirectHost,
  ROUTE_TTL_MS, SWITCH_CANDIDATES, type RecoverBrowser, type RecoverDeps, type RouteMemory,
} from './blockRecovery';
import type { NetworkPolicy } from '../api/network';

afterEach(() => {
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __setBlockRecoveryDepsForTests(null);
});

const NOW = Date.parse('2026-12-06T19:00:00Z');
const grant = (o: Record<string, unknown>) => __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: o });

describe('who has it', () => {
  test('off for every org unless granted; direct only with recovery and its own grant', () => {
    expect(blockRecoveryEnabled('org_a')).toBe(false);
    grant({ browserBlockDirect: true });
    expect(blockRecoveryEnabled('org_a')).toBe(false);
    expect(blockRecoveryDirectAllowed('org_a')).toBe(false);
    grant({ browserBlockRecovery: true });
    expect(blockRecoveryEnabled('org_a')).toBe(true);
    expect(blockRecoveryDirectAllowed('org_a')).toBe(false);
    grant({ browserBlockRecovery: true, browserBlockDirect: true });
    expect(blockRecoveryDirectAllowed('org_a')).toBe(true);
    expect(blockRecoveryEnabled('org_b')).toBe(false);
  });

  test('both are patchable per org and must be booleans', () => {
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserBlockRecovery')).toBe(true);
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserBlockDirect')).toBe(true);
    const def = REGISTRY[K.ORG_OVERRIDES];
    expect(configValidationError(def, { org_a: { browserBlockRecovery: true, browserBlockDirect: false } })).toBeNull();
    expect(configValidationError(def, { org_a: { browserBlockRecovery: 'yes' } })).toContain('browserBlockRecovery must be a boolean');
  });
});

describe('the route of a switch', () => {
  const ok = (route: 'direct' | 'residential', extra: Partial<RouteMemory> = {}): RouteMemory => ({ route, ok: true, until: NOW + 1, ...extra });
  test('Akamai\'s edge tries direct first where the org allows it; DataDome a new residential exit first', () => {
    expect(chooseRoute('akamai_edge', null, { directOk: true, whole: true })).toEqual({ route: 'direct', remembered: false });
    expect(chooseRoute('akamai_edge', null, { directOk: false, whole: true })).toEqual({ route: 'residential', remembered: null });
    expect(chooseRoute('datadome_banned', null, { directOk: true, whole: true })).toEqual({ route: 'residential', remembered: null });
  });

  test('past the browser\'s first site only the host can move, and only direct', () => {
    expect(chooseRoute('datadome_banned', null, { directOk: true, whole: false })).toEqual({ route: 'direct', remembered: false });
    expect(chooseRoute('datadome_banned', null, { directOk: false, whole: false })).toEqual({ route: null, code: 'not_first_site' });
    expect(chooseRoute('akamai_edge', null, { directOk: false, whole: true })).toEqual({ route: 'residential', remembered: null });
  });

  test('a route remembered as passing is taken at once (the exit with it); one remembered as failing goes last', () => {
    expect(chooseRoute('datadome_banned', ok('direct'), { directOk: true, whole: true })).toEqual({ route: 'direct', remembered: true });
    expect(chooseRoute('akamai_edge', ok('residential', { key: 'a'.repeat(16), provider: 'brightdata' }), { directOk: true, whole: true }))
      .toEqual({ route: 'residential', remembered: { key: 'a'.repeat(16), provider: 'brightdata' } });
    expect(chooseRoute('akamai_edge', { route: 'direct', ok: false, until: NOW + 1 }, { directOk: true, whole: true })).toEqual({ route: 'residential', remembered: null });
    expect(chooseRoute('datadome_banned', { route: 'residential', ok: false, until: NOW + 1 }, { directOk: true, whole: true })).toEqual({ route: 'direct', remembered: false });
    // Remembered direct, but the org no longer allows it: the usual order.
    expect(chooseRoute('akamai_edge', ok('direct'), { directOk: false, whole: true })).toEqual({ route: 'residential', remembered: null });
  });
});

describe('the memory', () => {
  test('one key per org and host that names neither; a stored value is read only for its own org and host, until it expires', () => {
    expect(routeStateKey('org_a', 'www.ebay.com')).toMatch(/^residential\.exit\.route\.[0-9a-f]{32}$/);
    expect(routeStateKey('org_a', 'www.ebay.com')).not.toBe(routeStateKey('org_b', 'www.ebay.com'));
    const v = { orgId: 'org_a', host: 'www.ebay.com', route: 'residential', key: 'b'.repeat(16), provider: 'iproyal', ok: true, until: NOW + 60_000 };
    expect(parseRouteMemory(v, 'org_a', 'www.ebay.com', NOW)).toEqual({ route: 'residential', key: 'b'.repeat(16), provider: 'iproyal', ok: true, until: NOW + 60_000 });
    expect(parseRouteMemory(JSON.stringify(v), 'org_a', 'www.ebay.com', NOW)?.route).toBe('residential');
    expect(parseRouteMemory(v, 'org_b', 'www.ebay.com', NOW)).toBeNull();
    expect(parseRouteMemory(v, 'org_a', 'www.yelp.com', NOW)).toBeNull();
    expect(parseRouteMemory(v, 'org_a', 'www.ebay.com', NOW + 60_000)).toBeNull();
    expect(parseRouteMemory({ ...v, key: 'not-a-key' }, 'org_a', 'www.ebay.com', NOW)).toEqual({ route: 'residential', ok: true, until: NOW + 60_000 });
    expect(parseRouteMemory({ ...v, route: 'mobile' }, 'org_a', 'www.ebay.com', NOW)).toBeNull();
    expect(parseRouteMemory(null, 'org_a', 'www.ebay.com', NOW)).toBeNull();
  });
});

describe('which exit a residential switch keeps', () => {
  const view = { exit_ip: '178.95.180.2', timezone: 'America/New_York' };
  const t = targetOf({ country: 'us' });
  test('a new address with the page\'s UTC offset; the refused address, or another offset, is passed over', () => {
    expect(switchRefusal({ ip: '67.245.179.25', timezone: 'America/Detroit' }, view, t)).toBeNull();
    expect(switchRefusal({ ip: '178.95.180.2', timezone: 'America/New_York' }, view, t)?.message).toContain('refused');
    expect(switchRefusal({ ip: '38.148.86.94', timezone: 'America/Denver' }, view, t)?.message).toContain('America/Denver');
    expect(switchRefusal({ ip: '38.148.86.94', timezone: null }, view, t)).not.toBeNull();
    // A browser whose zone was never known keeps any zone.
    expect(switchRefusal({ ip: '38.148.86.94', timezone: 'America/Denver' }, { exit_ip: null, timezone: null }, t)).toBeNull();
  });
  test('with the quality filter, an exit from a hosting or proxy network is passed over; without it, kept', () => {
    expect(switchRefusal({ ip: '154.6.49.203', timezone: 'America/New_York', asn: 21743 }, view, t, true)?.message).toContain('AS21743 is a hosting or proxy network');
    expect(switchRefusal({ ip: '154.6.49.203', timezone: 'America/New_York', asn: 21743 }, view, t)).toBeNull();
    expect(switchRefusal({ ip: '76.89.108.134', timezone: 'America/New_York', asn: 20001 }, view, t, true)).toBeNull();
  });
  test('a targeted browser\'s exit stays in its network', () => {
    expect(switchRefusal({ ip: '1.2.3.4', timezone: 'America/New_York', asn: 7922 }, view, targetOf({ country: 'us', asn: 701 }))?.code).toBe('proxy_exit_asn_mismatch');
  });
});

describe('a host put on the datacenter address', () => {
  const stored = { allow: [], domains: [], rules: [], allowDns: [], proxy: true, residential: { country: 'us', bypass: ['api-dev.platinum.dev'], webOnly: true } } as unknown as NetworkPolicy;
  test('joins the residential bypass beside the API host, once', () => {
    const p = withDirectHost(stored, 'www.ebay.com', 'api-dev.platinum.dev')!;
    expect(p.residential!.bypass).toEqual(['api-dev.platinum.dev', 'www.ebay.com']);
    expect(p.residential!.country).toBe('us');
    expect(withDirectHost(p, 'www.ebay.com', 'api-dev.platinum.dev')).toBe(p);
    expect(withDirectHost(null, 'www.ebay.com', 'api-dev.platinum.dev')).toBeNull();
  });
});

// ── the switch, end to end through its dependencies ──

const BROWSER: RecoverBrowser = {
  id: 'brw_01M9675Q7FND9RN0000000000A', orgId: 'org_a', sandboxId: 'sbx_1',
  proxy: { type: 'managed', server: null, authenticated: false, exit_ip: '178.95.180.2', country: 'US', timezone: 'America/New_York', locale: 'en-US' },
  captcha: { solve: 'auto' },
};
const POLICY = { allow: [], domains: [], rules: [], allowDns: [], proxy: true, residential: { country: 'us', bypass: ['api-dev.platinum.dev'], webOnly: true } } as unknown as NetworkPolicy;

function harness(over: Partial<RecoverDeps> = {}, mem: RouteMemory | null = null) {
  const seen = { moves: 0, raced: [] as string[][], races: 0, pushed: [] as Array<{ policy: NetworkPolicy | null; exit: unknown }>, recorded: [] as unknown[], events: [] as unknown[], written: [] as unknown[] };
  __setBlockRecoveryDepsForTests({
    sandbox: async () => ({ profile: false, policy: POLICY }),
    residentialAvailable: async () => true,
    readRoute: async () => mem,
    writeRoute: async (_o, _h, m) => { seen.written.push(m); },
    takeMove: async (_id, cap) => (seen.moves < cap ? ++seen.moves : null),
    candidates: (_org, _t, keys) => ({ provider: 'brightdata', candidates: keys.map((key) => ({ key, url: `http://u:p@proxy.test:22225#${key}` })) }),
    race: async (cands, opts) => {
      seen.races++;
      seen.raced.push(cands.map((c) => c.key));
      // Exit 1 is the refused one, exit 2 is in another zone, exit 3 keeps the identity.
      const answers = [{ ip: '178.95.180.2', timezone: 'America/New_York' }, { ip: '38.148.86.94', timezone: 'America/Denver' }, { ip: '67.245.179.25', timezone: 'America/Detroit' }];
      for (let i = 0; i < cands.length; i++) {
        const a = { ms: 100, country: 'US', ...answers[Math.min(i, answers.length - 1)]! };
        if (!opts?.accept?.(a)) return { win: { ...a, key: cands[i]!.key, index: i, ms: 300, wrongCountry: false }, tried: i + 1, seen: [], ms: 300, missed: [] };
      }
      return { win: null, tried: cands.length, seen: [], ms: 5000, missed: [] };
    },
    setEgress: async (_sid, next, exit) => { seen.pushed.push({ policy: next(POLICY), exit }); return true; },
    record: async (_id, rec, ip) => { seen.recorded.push({ rec, ip }); },
    emit: (_b, p) => { seen.events.push(p); },
    now: () => NOW,
    ...over,
  });
  return seen;
}

describe('a switch', () => {
  const body = { url: 'https://www.yelp.com/search?find_desc=pizza', signal: 'datadome_banned' as const, status: 403, whole: true };

  test('without the grant nothing is read, counted or pushed', async () => {
    const seen = harness();
    expect(await recoverFromBlock(BROWSER, body)).toMatchObject({ action: 'none', code: 'recovery_off' });
    expect(seen.moves + seen.races + seen.pushed.length).toBe(0);
  });

  test('only a managed browser, never a saved profile\'s', async () => {
    grant({ browserBlockRecovery: true });
    let seen = harness();
    expect(await recoverFromBlock({ ...BROWSER, proxy: { ...BROWSER.proxy!, type: 'custom' } }, body)).toMatchObject({ code: 'exit_not_movable' });
    expect(await recoverFromBlock({ ...BROWSER, proxy: null }, body)).toMatchObject({ code: 'exit_not_movable' });
    seen = harness({ sandbox: async () => ({ profile: true, policy: POLICY }) });
    expect(await recoverFromBlock(BROWSER, body)).toMatchObject({ code: 'exit_move_profile' });
    expect(seen.moves + seen.pushed.length).toBe(0);
  });

  test('a new exit, raced through fresh keys and checked before the push: the refused address and another zone are passed over', async () => {
    grant({ browserBlockRecovery: true });
    const seen = harness();
    const ans = await recoverFromBlock(BROWSER, body);
    expect(ans).toEqual({ action: 'reload', route: 'residential', exit_ip: '67.245.179.25', remembered: false });
    // Fresh keys: never the create race's (0-3), never one of the browser's earlier switches.
    expect(seen.raced[0]).toHaveLength(SWITCH_CANDIDATES);
    const createKeys = [0, 1, 2, 3].map((i) => exitRaceSessionKey(BROWSER.id, i));
    expect(seen.raced[0]!.some((k) => createKeys.includes(k))).toBe(false);
    // The policy as it was, with the checked exit's key.
    expect(seen.pushed).toEqual([{ policy: POLICY, exit: { key: seen.raced[0]![2], provider: 'brightdata', ip: '67.245.179.25', country: 'US' } }]);
    expect(seen.recorded).toEqual([{ rec: { host: 'www.yelp.com', route: 'residential', key: seen.raced[0]![2], provider: 'brightdata' }, ip: '67.245.179.25' }]);
    expect(seen.events).toEqual([expect.objectContaining({ host: 'www.yelp.com', signal: 'datadome_banned', to: 'residential', scope: 'browser', trigger: 'block_recovery' })]);
    // The next switch of the same browser asks for other keys again.
    await recoverFromBlock(BROWSER, body);
    expect(seen.raced[1]!.some((k) => seen.raced[0]!.includes(k))).toBe(false);
  });

  test('no exit keeps the identity: nothing is pushed and the browser keeps its exit (the move still counts)', async () => {
    grant({ browserBlockRecovery: true });
    const seen = harness({ race: async (c) => ({ win: null, tried: c.length, seen: ['no answer'], ms: 5000, missed: [] }) });
    expect(await recoverFromBlock(BROWSER, body)).toMatchObject({ action: 'none', code: 'no_matching_exit' });
    expect(seen.pushed).toEqual([]);
    expect(seen.moves).toBe(1);
  });

  test('bounded by the browser\'s exit moves (browsers.captcha_max_exit_moves_per_browser, 3)', async () => {
    grant({ browserBlockRecovery: true });
    const seen = harness();
    const cap = REGISTRY[K.CAPTCHA_MAX_EXIT_MOVES_PER_BROWSER]!.default as number;
    for (let i = 0; i < cap; i++) expect((await recoverFromBlock(BROWSER, body)).action).toBe('reload');
    expect(await recoverFromBlock(BROWSER, body)).toMatchObject({ action: 'none', code: 'exit_move_limit' });
    expect(seen.pushed).toHaveLength(cap);
  });

  test('Akamai\'s edge with direct allowed: the host alone goes to the datacenter address', async () => {
    grant({ browserBlockRecovery: true, browserBlockDirect: true });
    const seen = harness();
    const ans = await recoverFromBlock(BROWSER, { url: 'https://www.ebay.com/sch/i.html?_nkw=x', signal: 'akamai_edge', status: 403, whole: true });
    expect(ans).toEqual({ action: 'reload', route: 'direct', remembered: false });
    expect(seen.races).toBe(0);
    expect(seen.pushed[0]!.exit).toBeNull();
    expect(seen.pushed[0]!.policy!.residential!.bypass).toContain('www.ebay.com');
  });

  test('past the first site, with direct not allowed: nothing', async () => {
    grant({ browserBlockRecovery: true });
    const seen = harness();
    expect(await recoverFromBlock(BROWSER, { ...body, whole: false })).toMatchObject({ action: 'none', code: 'not_first_site' });
    expect(seen.moves).toBe(0);
  });

  test('the remembered exit is looked at alone first and kept when it still is the browser\'s', async () => {
    grant({ browserBlockRecovery: true });
    const key = exitRaceSessionKey('brw_other', 101);
    const raced: string[][] = [];
    const seen = harness({
      race: async (cands, opts) => {
        raced.push(cands.map((c) => c.key));
        const a = { ms: 50, ip: '24.1.2.3', country: 'US', timezone: 'America/New_York' };
        return opts?.accept?.(a) ? { win: null, tried: 1, seen: [], ms: 50, missed: [] }
          : { win: { ...a, key: cands[0]!.key, index: 0, ms: 50, wrongCountry: false }, tried: 1, seen: [], ms: 50, missed: [] };
      },
    }, { route: 'residential', key, provider: 'brightdata', ok: true, until: NOW + 1 });
    expect(await recoverFromBlock(BROWSER, body)).toEqual({ action: 'reload', route: 'residential', exit_ip: '24.1.2.3', remembered: true });
    expect(raced).toEqual([[key]]);
    expect((seen.pushed[0]!.exit as { key: string }).key).toBe(key);
  });

  test('a remembered exit from another provider than a new session gets is not used: a fresh race', async () => {
    grant({ browserBlockRecovery: true });
    const key = exitRaceSessionKey('brw_other', 101);
    const seen = harness({}, { route: 'residential', key, provider: 'iproyal', ok: true, until: NOW + 1 });
    const ans = await recoverFromBlock(BROWSER, body);
    expect(ans).toMatchObject({ action: 'reload', route: 'residential', remembered: false });
    expect(seen.raced).toHaveLength(1);
    expect(seen.raced[0]).not.toContain(key);
  });
});

describe('asked again for a host it already switched for', () => {
  test('the switch that was made is answered again: no second move, race or push', async () => {
    grant({ browserBlockRecovery: true });
    const seen = harness();
    const rec = { host: 'www.yelp.com', route: 'residential' as const, key: 'c'.repeat(16), provider: 'brightdata' };
    const b = { ...BROWSER, proxy: { ...BROWSER.proxy!, exit_ip: '67.245.179.25' }, captcha: { solve: 'auto' as const, recovery: rec } };
    expect(await recoverFromBlock(b, { url: 'https://www.yelp.com/search?find_desc=pizza', signal: 'datadome_banned', status: 403, whole: true }))
      .toEqual({ action: 'reload', route: 'residential', exit_ip: '67.245.179.25', remembered: false });
    expect(await recoverFromBlock({ ...b, captcha: { solve: 'auto', recovery: { host: 'www.ebay.com', route: 'direct' } } },
      { url: 'https://www.ebay.com/', signal: 'akamai_edge', status: 403, whole: true })).toEqual({ action: 'reload', route: 'direct', remembered: false });
    expect(seen.moves + seen.races + seen.pushed.length).toBe(0);
    // Another host is a switch of its own.
    expect((await recoverFromBlock(b, { url: 'https://www.ebay.com/sch', signal: 'datadome_banned', status: 403, whole: true })).action).toBe('reload');
    expect(seen.moves).toBe(1);
  });
});

describe('the result of a switch', () => {
  test('remembered for the org and host, as passing or failing, only for the host this browser switched for, once', async () => {
    grant({ browserBlockRecovery: true });
    const seen = harness();
    const rec = { host: 'www.yelp.com', route: 'residential' as const, key: 'c'.repeat(16), provider: 'brightdata' };
    expect(await recoveryResult({ ...BROWSER, captcha: { solve: 'auto', recovery: rec } }, 'https://www.yelp.com/search?x', true)).toBe(true);
    expect(seen.written).toEqual([{ route: 'residential', key: 'c'.repeat(16), provider: 'brightdata', ok: true, until: NOW + ROUTE_TTL_MS }]);
    expect(seen.recorded).toEqual([{ rec: null, ip: undefined }]);
    expect(await recoveryResult({ ...BROWSER, captcha: { solve: 'auto', recovery: rec } }, 'https://www.ebay.com/', true)).toBe(false);
    expect(await recoveryResult({ ...BROWSER, captcha: { solve: 'auto' } }, 'https://www.yelp.com/', false)).toBe(false);
    expect(await recoveryResult({ ...BROWSER, captcha: { solve: 'auto', recovery: { host: 'www.ebay.com', route: 'direct' } } }, 'https://www.ebay.com/', false)).toBe(true);
    expect(seen.written[1]).toEqual({ route: 'direct', ok: false, until: NOW + ROUTE_TTL_MS });
  });

  test('without the grant nothing is written', async () => {
    const seen = harness();
    expect(await recoveryResult({ ...BROWSER, captcha: { solve: 'auto', recovery: { host: 'www.yelp.com', route: 'direct' } } }, 'https://www.yelp.com/', true)).toBe(false);
    expect(seen.written).toEqual([]);
  });
});
