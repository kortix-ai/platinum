// First-page block recovery on the control plane (browsers/blockRecovery.ts): who has it, which route a
// switch takes, which exit it keeps, its bounds and its memory. The database, the race and the push are
// stubbed (RecoverDeps); the decisions are the module's own.
//
// Run: cd apps/api && bun test src/browsers/blockRecovery.test.ts
import { afterEach, describe, expect, test } from 'bun:test';
import { __setConfigValueForTest, blockRecoveryCloudflareEnabled, blockRecoveryDirectAllowed, blockRecoveryEnabled, blockRecoveryPerimeterXEnabled, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from '../config';
import { exitRaceSessionKey } from '../residentialProxy';
import { targetOf } from '../residentialTargeting';
import {
  __setBlockRecoveryDepsForTests, chooseRoute, exitsStateKey, mergeExits, parseExitMemory, parseRouteMemory, recoverFromBlock, recoveryResult, routeStateKey,
  switchRefusal, withDirectHost, FAILED_KEEP, FAILED_TTL_MS, PASSED_KEEP, ROUTE_TTL_MS, SWITCH_CANDIDATES,
  type ExitMemory, type ExitNote, type RecoverBrowser, type RecoverDeps, type RouteMemory,
} from './blockRecovery';
import { RECOVER_LADDER } from './captchaBody';
import { blockRecoveryLadderEnabled } from '../config';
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

type Seen = ReturnType<typeof harness>;
function harness(over: Partial<RecoverDeps> | ((seen: Seen) => Partial<RecoverDeps>) = {}, mem: RouteMemory | null = null) {
  const seen = { moves: 0, raced: [] as string[][], races: 0, pushed: [] as Array<{ policy: NetworkPolicy | null; exit: unknown }>, recorded: [] as unknown[], events: [] as unknown[], written: [] as unknown[],
    // The exit ladder's memory, per org and host, as the module merges it; and every note it was given.
    exits: new Map<string, ExitMemory>(), notes: [] as Array<{ orgId: string; host: string; note: ExitNote }>, budgets: [] as number[] };
  __setBlockRecoveryDepsForTests({
    sandbox: async () => ({ profile: false, policy: POLICY }),
    residentialAvailable: async () => true,
    readRoute: async () => mem,
    writeRoute: async (_o, _h, m) => { seen.written.push(m); },
    readExits: async (orgId, host) => seen.exits.get(`${orgId}|${host}`) ?? { passed: [], failed: [] },
    noteExits: async (orgId, host, note, now) => {
      seen.notes.push({ orgId, host, note });
      seen.exits.set(`${orgId}|${host}`, mergeExits(seen.exits.get(`${orgId}|${host}`) ?? { passed: [], failed: [] }, note, now));
    },
    takeMove: async (_id, cap) => (seen.moves < cap ? ++seen.moves : null),
    candidates: (_org, _t, keys) => ({ provider: 'brightdata', candidates: keys.map((key) => ({ key, url: `http://u:p@proxy.test:22225#${key}` })) }),
    race: async (cands, opts) => {
      seen.races++;
      seen.raced.push(cands.map((c) => c.key));
      seen.budgets.push(opts?.budgetMs ?? -1);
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
    ...(typeof over === 'function' ? over(seen as Seen) : over),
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

// ── the exit ladder (browserBlockLadder) ──

describe('the exit ladder: who has it', () => {
  test('only with recovery and its own grant; patchable per org, a boolean', () => {
    grant({ browserBlockLadder: true });
    expect(blockRecoveryLadderEnabled('org_a')).toBe(false);
    grant({ browserBlockRecovery: true });
    expect(blockRecoveryLadderEnabled('org_a')).toBe(false);
    grant({ browserBlockRecovery: true, browserBlockLadder: true });
    expect(blockRecoveryLadderEnabled('org_a')).toBe(true);
    expect(blockRecoveryLadderEnabled('org_b')).toBe(false);
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserBlockLadder')).toBe(true);
    expect(configValidationError(REGISTRY[K.ORG_OVERRIDES], { org_a: { browserBlockLadder: 'on' } })).toContain('browserBlockLadder must be a boolean');
  });
});

describe('the exit ladder\'s memory', () => {
  const key = (c: string) => c.repeat(16);
  test('one row per org and host, apart from the route memory\'s; another org\'s or host\'s reads as empty; expired entries are gone', () => {
    expect(exitsStateKey('org_a', 'www.ebay.com')).toMatch(/^residential\.exit\.hostexits\.[0-9a-f]{32}$/);
    expect(exitsStateKey('org_a', 'www.ebay.com')).not.toBe(exitsStateKey('org_b', 'www.ebay.com'));
    expect(exitsStateKey('org_a', 'www.ebay.com').slice(-32)).toBe(routeStateKey('org_a', 'www.ebay.com').slice(-32));
    const v = { orgId: 'org_a', host: 'www.ebay.com', passed: [{ key: key('a'), provider: 'iproyal', ip: '66.117.131.128', until: NOW + 10 }, { key: 'bad', provider: 'iproyal', until: NOW + 10 }],
      failed: [{ ip: '73.22.115.92', until: NOW + 10 }, { ip: '69.142.61.253', until: NOW - 1 }, { ip: 'not an ip!', until: NOW + 10 }] };
    expect(parseExitMemory(v, 'org_a', 'www.ebay.com', NOW)).toEqual({ passed: [{ key: key('a'), provider: 'iproyal', ip: '66.117.131.128', until: NOW + 10 }], failed: [{ ip: '73.22.115.92', until: NOW + 10 }] });
    expect(parseExitMemory(JSON.stringify(v), 'org_a', 'www.ebay.com', NOW).failed).toHaveLength(1);
    expect(parseExitMemory(v, 'org_b', 'www.ebay.com', NOW)).toEqual({ passed: [], failed: [] });
    expect(parseExitMemory(v, 'org_a', 'www.yelp.com', NOW)).toEqual({ passed: [], failed: [] });
    expect(parseExitMemory(null, 'org_a', 'www.ebay.com', NOW)).toEqual({ passed: [], failed: [] });
  });

  test('newest first and bounded; a failure drops the passed exit with its address or key; a pass clears its address', () => {
    let m: ExitMemory = { passed: [], failed: [] };
    for (let i = 0; i < PASSED_KEEP + 2; i++) m = mergeExits(m, { pass: { key: key(String(i)), provider: 'iproyal', ip: `10.0.0.${i}` } }, NOW + i);
    expect(m.passed.map((p) => p.key)).toEqual([key('4'), key('3'), key('2')]);
    expect(m.passed[0]!.until).toBe(NOW + 4 + ROUTE_TTL_MS);
    m = mergeExits(m, { fail: { ip: '10.0.0.3' } }, NOW + 10);
    expect(m.passed.map((p) => p.key)).toEqual([key('4'), key('2')]);
    expect(m.failed).toEqual([{ ip: '10.0.0.3', until: NOW + 10 + FAILED_TTL_MS }]);
    m = mergeExits(m, { fail: { ip: '10.9.9.9', key: key('2') } }, NOW + 11);
    expect(m.passed.map((p) => p.key)).toEqual([key('4')]);
    m = mergeExits(m, { pass: { key: key('7'), provider: 'iproyal', ip: '10.0.0.3' } }, NOW + 12);
    expect(m.failed.map((f) => f.ip)).toEqual(['10.9.9.9']);
    for (let i = 0; i < FAILED_KEEP + 5; i++) m = mergeExits(m, { fail: { ip: `10.1.0.${i}` } }, NOW + 20 + i);
    expect(m.failed).toHaveLength(FAILED_KEEP);
    expect(m.failed[0]!.ip).toBe(`10.1.0.${FAILED_KEEP + 4}`);
  });
});

describe('the exit ladder: switches', () => {
  const ebay = { url: 'https://www.ebay.com/sch/i.html?_nkw=x', signal: 'akamai_edge' as const, status: 403, whole: true };
  const LADDER = { browserBlockRecovery: true, browserBlockLadder: true };
  // Each race answers the next address of `ips` for each candidate in turn, in the page's zone.
  const racing = (seen: { races: number; raced: string[][]; budgets: number[] }, ips: string[]) => async (cands: Array<{ key: string }>, opts?: { accept?: (a: any) => unknown; budgetMs?: number }) => {
    seen.races++; seen.raced.push(cands.map((c) => c.key)); seen.budgets.push(opts?.budgetMs ?? -1);
    for (let i = 0; i < cands.length; i++) {
      const ip = ips.shift();
      if (!ip) break;
      const a = { ms: 100, country: 'US', ip, timezone: 'America/New_York' };
      if (!opts?.accept?.(a)) return { win: { ...a, key: cands[i]!.key, index: i, ms: 100, wrongCountry: false }, tried: i + 1, seen: [], ms: 100, missed: [] };
    }
    return { win: null, tried: cands.length, seen: ['no answer'], ms: 100, missed: [] };
  };
  // The browser as its row is after each switch the module recorded (its recovery, its exit address).
  const after = (b: RecoverBrowser, seen: { recorded: unknown[] }): RecoverBrowser => {
    const last = seen.recorded.at(-1) as { rec: RecoverBrowser['captcha']['recovery']; ip?: string };
    return { ...b, proxy: { ...b.proxy!, exit_ip: last.ip ?? b.proxy!.exit_ip }, captcha: { ...b.captcha, recovery: last.rec } };
  };

  test('a PerimeterX block is a switch only with the ladder', async () => {
    grant({ browserBlockRecovery: true });
    let seen = harness();
    const px = { url: 'https://www.walmart.com/blocked?url=x', signal: 'perimeterx_block' as const, status: 200, whole: true };
    expect(await recoverFromBlock(BROWSER, px)).toMatchObject({ action: 'none', code: 'ladder_off' });
    expect(seen.moves).toBe(0);
    grant(LADDER);
    seen = harness();
    expect(await recoverFromBlock(BROWSER, px)).toMatchObject({ action: 'reload', route: 'residential' });
  });

  test('up to three exits for one host, each rung a switch of its own once the one before was refused; a rung\'s own repeat is answered with its switch', async () => {
    grant(LADDER);
    __setConfigValueForTest(K.CAPTCHA_MAX_EXIT_MOVES_PER_BROWSER, 10);
    const seen2 = harness((x) => ({ race: racing(x, ['24.0.0.1', '24.0.0.2', '24.0.0.3', '24.0.0.4']) }));
    let b = BROWSER;
    const a1 = await recoverFromBlock(b, { ...ebay, attempt: 1, budget_ms: 8000 });
    expect(a1).toEqual({ action: 'reload', route: 'residential', exit_ip: '24.0.0.1', remembered: false });
    expect(seen2.recorded.at(-1)).toMatchObject({ rec: { host: 'www.ebay.com', route: 'residential', n: 1, open: true, ip: '24.0.0.1' }, ip: '24.0.0.1' });
    b = after(b, seen2);
    // The push cut the answer: the same rung again gets the switch it made, no move, race or push.
    const moves = seen2.moves;
    expect(await recoverFromBlock(b, { ...ebay, attempt: 1, budget_ms: 6000 })).toEqual({ action: 'reload', route: 'residential', exit_ip: '24.0.0.1', remembered: false });
    expect(seen2.moves).toBe(moves);
    // The page was refused again: reported, then the next rung.
    expect(await recoveryResult(b, ebay.url, false)).toBe(true);
    b = after(b, seen2);
    expect(b.captcha.recovery).toMatchObject({ n: 1, open: false });
    expect(await recoveryResult(b, ebay.url, false)).toBe(false); // the closed record takes no second result
    expect(await recoverFromBlock(b, { ...ebay, attempt: 2, budget_ms: 6000 })).toMatchObject({ action: 'reload', exit_ip: '24.0.0.2' });
    b = after(b, seen2);
    await recoveryResult(b, ebay.url, false); b = after(b, seen2);
    expect(await recoverFromBlock(b, { ...ebay, attempt: 3, budget_ms: 4000 })).toMatchObject({ action: 'reload', exit_ip: '24.0.0.3' });
    b = after(b, seen2);
    expect(b.captcha.recovery).toMatchObject({ n: 3, open: true });
    await recoveryResult(b, ebay.url, false); b = after(b, seen2);
    expect(await recoverFromBlock(b, { ...ebay, attempt: 4, budget_ms: 2000 })).toMatchObject({ action: 'none', code: 'switch_limit' });
    expect(seen2.pushed).toHaveLength(RECOVER_LADDER.switches);
    // Every address the host refused is remembered as failed for the org and host: the first exit and the three it took.
    expect(seen2.exits.get('org_a|www.ebay.com')!.failed.map((f) => f.ip).sort()).toEqual(['178.95.180.2', '24.0.0.1', '24.0.0.2', '24.0.0.3']);
    __setConfigValueForTest(K.CAPTCHA_MAX_EXIT_MOVES_PER_BROWSER, undefined);
  });

  test('Akamai\'s edge with direct allowed: the first rung goes direct, later rungs never again (fresh exits instead)', async () => {
    grant({ ...LADDER, browserBlockDirect: true });
    const s = harness((x) => ({ race: racing(x, ['24.0.0.1', '24.0.0.2']) }));
    let b = BROWSER;
    expect(await recoverFromBlock(b, { ...ebay, attempt: 1, budget_ms: 8000 })).toMatchObject({ action: 'reload', route: 'direct' });
    b = after(b, s);
    expect(b.captcha.recovery).toMatchObject({ route: 'direct', n: 1, d: true });
    await recoveryResult(b, ebay.url, false); b = after(b, s);
    // The route memory now says direct failed, and the browser's own record that it was tried.
    expect(await recoverFromBlock(b, { ...ebay, attempt: 2, budget_ms: 8000 })).toMatchObject({ action: 'reload', route: 'residential', exit_ip: '24.0.0.1' });
    b = after(b, s);
    await recoveryResult(b, ebay.url, false); b = after(b, s);
    // Residential failed last: main's single route memory would put it last and go direct again; the ladder does not.
    const third = await recoverFromBlock(b, { ...ebay, attempt: 3, budget_ms: 8000 });
    expect(third).toMatchObject({ action: 'reload', route: 'residential', exit_ip: '24.0.0.2' });
  });

  test('an address the host refused within the hour is passed over at race time; the page\'s own exit too', async () => {
    grant(LADDER);
    const s2 = harness((x) => ({ race: racing(x, ['178.95.180.2', '24.0.0.1', '24.0.0.9']) }));
    s2.exits.set('org_a|www.ebay.com', { passed: [], failed: [{ ip: '24.0.0.1', until: NOW + FAILED_TTL_MS }] });
    expect(await recoverFromBlock(BROWSER, { ...ebay, attempt: 1, budget_ms: 8000 })).toMatchObject({ action: 'reload', exit_ip: '24.0.0.9' });
    // Without the ladder the same race keeps the address the host refused: nothing is remembered.
    grant({ browserBlockRecovery: true });
    const s3 = harness((x) => ({ race: racing(x, ['24.0.0.1']) }));
    s3.exits.set('org_a|www.ebay.com', { passed: [], failed: [{ ip: '24.0.0.1', until: NOW + FAILED_TTL_MS }] });
    expect(await recoverFromBlock(BROWSER, ebay)).toMatchObject({ action: 'reload', exit_ip: '24.0.0.1' });
    expect(s3.notes).toEqual([]);
  });

  test('exits that passed for the host are raced first, together, never one the host refused since; only the provider a new session gets', async () => {
    grant(LADDER);
    const k = (c: string) => c.repeat(16);
    const s2 = harness((x) => ({ race: racing(x, ['66.117.131.128']) }));
    s2.exits.set('org_a|www.ebay.com', { passed: [
      { key: k('a'), provider: 'brightdata', ip: '66.117.131.128', until: NOW + 1 }, { key: k('b'), provider: 'brightdata', ip: '24.0.0.5', until: NOW + 1 },
      { key: k('c'), provider: 'iproyal', ip: '24.0.0.6', until: NOW + 1 }], failed: [{ ip: '24.0.0.5', until: NOW + 1 }] });
    expect(await recoverFromBlock(BROWSER, { ...ebay, attempt: 1, budget_ms: 8000 })).toEqual({ action: 'reload', route: 'residential', exit_ip: '66.117.131.128', remembered: true });
    expect(s2.raced[0]).toEqual([k('a')]);
    // The remembered race and the fresh one both fit the ladder's budget.
    expect(s2.budgets[0]).toBeLessThanOrEqual(4000);
  });

  test('a rung\'s race fits what is left of the ladder\'s budget; none is asked under a second', async () => {
    grant(LADDER);
    const seen = harness();
    expect(await recoverFromBlock(BROWSER, { ...ebay, attempt: 1, budget_ms: 2500 })).toMatchObject({ action: 'reload' });
    expect(seen.budgets.every((x) => x <= 2500)).toBe(true);
    expect(await recoverFromBlock({ ...BROWSER, captcha: { solve: 'auto' } }, { ...ebay, url: 'https://www.yelp.com/', attempt: 2, budget_ms: 400 })).toMatchObject({ action: 'none', code: 'switch_budget' });
  });

  test('the result of a rung: a pass is remembered for the org and host with its address; the record stays, closed', async () => {
    grant(LADDER);
    const seen = harness();
    const rec = { host: 'www.ebay.com', route: 'residential' as const, key: 'd'.repeat(16), provider: 'brightdata', n: 2, open: true, ip: '24.0.0.7' };
    expect(await recoveryResult({ ...BROWSER, captcha: { solve: 'auto', recovery: rec } }, 'https://www.ebay.com/sch', true)).toBe(true);
    expect(seen.notes).toEqual([{ orgId: 'org_a', host: 'www.ebay.com', note: { pass: { key: 'd'.repeat(16), provider: 'brightdata', ip: '24.0.0.7' } } }]);
    expect(seen.recorded).toEqual([{ rec: { ...rec, open: false }, ip: undefined }]);
    // Another org's browser never reads it.
    expect(seen.exits.get('org_b|www.ebay.com')).toBeUndefined();
    expect(parseExitMemory({ orgId: 'org_a', host: 'www.ebay.com', ...seen.exits.get('org_a|www.ebay.com') }, 'org_b', 'www.ebay.com', NOW)).toEqual({ passed: [], failed: [] });
  });
});

// ── Cloudflare's edge refusing the exit outright (browserBlockCloudflare) ──

describe('Cloudflare\'s edge refusal: browserBlockCloudflare', () => {
  // Glassdoor's home through a managed US exit its edge refuses (Dev, 2026-12-09: a 9-byte "Forbidden", no cf-mitigated).
  const glassdoor = { url: 'https://www.glassdoor.com/', signal: 'cloudflare_block' as const, status: 403, whole: true };

  test('only with recovery and its own grant; patchable per org, a boolean', () => {
    grant({ browserBlockCloudflare: true });
    expect(blockRecoveryCloudflareEnabled('org_a')).toBe(false);
    grant({ browserBlockRecovery: true });
    expect(blockRecoveryCloudflareEnabled('org_a')).toBe(false);
    grant({ browserBlockRecovery: true, browserBlockCloudflare: true });
    expect(blockRecoveryCloudflareEnabled('org_a')).toBe(true);
    expect(blockRecoveryCloudflareEnabled('org_b')).toBe(false);
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserBlockCloudflare')).toBe(true);
    expect(configValidationError(REGISTRY[K.ORG_OVERRIDES], { org_a: { browserBlockCloudflare: 'on' } })).toContain('browserBlockCloudflare must be a boolean');
    expect(configValidationError(REGISTRY[K.ORG_OVERRIDES], { org_a: { browserBlockRecovery: true, browserBlockCloudflare: false } })).toBeNull();
  });

  test('with recovery alone the refusal is asked about and nothing is counted, raced or pushed', async () => {
    grant({ browserBlockRecovery: true });
    const seen = harness();
    expect(await recoverFromBlock(BROWSER, glassdoor)).toMatchObject({ action: 'none', code: 'cloudflare_block_off' });
    expect(seen.moves).toBe(0);
    expect(seen.races).toBe(0);
    expect(seen.pushed).toHaveLength(0);
  });

  test('with the grant: a new residential exit with the page\'s zone, checked, pushed, recorded; the route remembered on its result', async () => {
    grant({ browserBlockRecovery: true, browserBlockCloudflare: true });
    const seen = harness();
    const ans = await recoverFromBlock(BROWSER, glassdoor);
    expect(ans).toEqual({ action: 'reload', route: 'residential', exit_ip: '67.245.179.25', remembered: false });
    expect(seen.moves).toBe(1);
    expect(seen.pushed).toHaveLength(1);
    expect(seen.recorded.at(-1)).toMatchObject({ rec: { host: 'www.glassdoor.com', route: 'residential' }, ip: '67.245.179.25' });
    expect(seen.events.at(-1)).toMatchObject({ host: 'www.glassdoor.com', signal: 'cloudflare_block', to: 'residential', trigger: 'block_recovery' });
    // The page after it passed (the challenge there cleared): the exit is the org's remembered route for the host.
    const rec = (seen.recorded.at(-1) as { rec: RecoverBrowser['captcha']['recovery'] }).rec;
    expect(await recoveryResult({ ...BROWSER, captcha: { solve: 'auto', recovery: rec } }, 'https://www.glassdoor.com/index.htm', true)).toBe(true);
    expect(seen.written.at(-1)).toMatchObject({ route: 'residential', ok: true });
  });

  test('a site past the browser\'s first moves only its host, and only where direct is allowed', async () => {
    grant({ browserBlockRecovery: true, browserBlockCloudflare: true });
    harness();
    expect(await recoverFromBlock(BROWSER, { ...glassdoor, whole: false })).toMatchObject({ action: 'none', code: 'not_first_site' });
  });
});

// ── PerimeterX's press-and-hold challenge without the ladder (browserBlockPerimeterX) ──

describe('PerimeterX\'s challenge on a first page: browserBlockPerimeterX', () => {
  // A site's home through a managed US exit PerimeterX challenges (the agent's perimeterx_block: a 403 with its
  // press-and-hold element and its first-party config). Its URL stays the page asked for.
  const home = { url: 'https://www.example-px.test/', signal: 'perimeterx_block' as const, status: 403, whole: true };

  test('only with recovery and its own grant; patchable per org, a boolean', () => {
    grant({ browserBlockPerimeterX: true });
    expect(blockRecoveryPerimeterXEnabled('org_a')).toBe(false);
    grant({ browserBlockRecovery: true });
    expect(blockRecoveryPerimeterXEnabled('org_a')).toBe(false);
    grant({ browserBlockRecovery: true, browserBlockPerimeterX: true });
    expect(blockRecoveryPerimeterXEnabled('org_a')).toBe(true);
    expect(blockRecoveryPerimeterXEnabled('org_b')).toBe(false);
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserBlockPerimeterX')).toBe(true);
    expect(configValidationError(REGISTRY[K.ORG_OVERRIDES], { org_a: { browserBlockPerimeterX: 'on' } })).toContain('browserBlockPerimeterX must be a boolean');
    expect(configValidationError(REGISTRY[K.ORG_OVERRIDES], { org_a: { browserBlockRecovery: true, browserBlockPerimeterX: false } })).toBeNull();
  });

  test('with recovery (and Cloudflare\'s grant) alone it is refused as before, and nothing is counted, raced or pushed', async () => {
    grant({ browserBlockRecovery: true, browserBlockCloudflare: true });
    const seen = harness();
    expect(await recoverFromBlock(BROWSER, home)).toMatchObject({ action: 'none', code: 'ladder_off' });
    expect(seen.moves).toBe(0);
    expect(seen.races).toBe(0);
    expect(seen.pushed).toHaveLength(0);
  });

  test('with the grant and no ladder: one new residential exit with the page\'s zone, checked, pushed, recorded; the route remembered on its result', async () => {
    grant({ browserBlockRecovery: true, browserBlockCloudflare: true, browserBlockPerimeterX: true });
    const seen = harness();
    const ans = await recoverFromBlock(BROWSER, home);
    expect(ans).toEqual({ action: 'reload', route: 'residential', exit_ip: '67.245.179.25', remembered: false });
    expect(seen.moves).toBe(1);
    expect(seen.pushed).toHaveLength(1);
    // No ladder: the record is the one-switch record (no rung count), and no exit memory is written.
    const rec = (seen.recorded.at(-1) as { rec: RecoverBrowser['captcha']['recovery'] }).rec;
    expect(rec).toEqual({ host: 'www.example-px.test', route: 'residential', key: expect.any(String), provider: 'brightdata' });
    expect(seen.notes).toHaveLength(0);
    expect(seen.events.at(-1)).toMatchObject({ host: 'www.example-px.test', signal: 'perimeterx_block', to: 'residential', trigger: 'block_recovery' });
    // Asked again (the push cut the answer): the switch that was made, no second move.
    expect(await recoverFromBlock({ ...BROWSER, proxy: { ...BROWSER.proxy!, exit_ip: '67.245.179.25' }, captcha: { solve: 'auto', recovery: rec } }, home))
      .toEqual({ action: 'reload', route: 'residential', exit_ip: '67.245.179.25', remembered: false });
    expect(seen.moves).toBe(1);
    expect(await recoveryResult({ ...BROWSER, captcha: { solve: 'auto', recovery: rec } }, home.url, true)).toBe(true);
    expect(seen.written.at(-1)).toMatchObject({ route: 'residential', ok: true });
  });

  test('the grant switches only perimeterx_block: Cloudflare\'s edge refusal still needs its own', async () => {
    grant({ browserBlockRecovery: true, browserBlockPerimeterX: true });
    harness();
    expect(await recoverFromBlock(BROWSER, { ...home, signal: 'cloudflare_block' })).toMatchObject({ action: 'none', code: 'cloudflare_block_off' });
  });

  test('a site past the browser\'s first moves only its host, and only where direct is allowed', async () => {
    grant({ browserBlockRecovery: true, browserBlockPerimeterX: true });
    harness();
    expect(await recoverFromBlock(BROWSER, { ...home, whole: false })).toMatchObject({ action: 'none', code: 'not_first_site' });
  });
});
