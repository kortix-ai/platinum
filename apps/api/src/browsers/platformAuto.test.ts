// The platform rung's control-plane parts (platformAuto.ts): the identities drawn for the switch, and the org's memory.
import { describe, expect, test } from 'bun:test';
import { altIdentities, identityOf, IDENTITY_FIELDS, nextHosts, parseHosts, platformStateKey, PLATFORM_MAX_HOSTS, PLATFORM_TTL_MS } from './platformAuto';
import { drawFingerprint } from './service';

describe('altIdentities: the other targets\' identity, drawn from the browser\'s own seed', () => {
  const draw = (seed: string, fin: Record<string, unknown>) => (p: 'linux' | 'windows' | 'mac') => drawFingerprint(seed, 'headless', { ...fin, platform: p });
  test('a Windows browser gets Linux\'s, a Linux one Windows\', a macOS one both; each only identity fields', () => {
    expect(Object.keys(altIdentities('windows', draw('brw_A', {})))).toEqual(['linux']);
    expect(Object.keys(altIdentities('linux', draw('brw_A', {})))).toEqual(['windows']);
    expect(Object.keys(altIdentities('mac', draw('brw_A', {})))).toEqual(['linux', 'windows']);
    const lin = altIdentities('windows', draw('brw_A', {})).linux!;
    expect(Object.keys(lin).every((k) => (IDENTITY_FIELDS as readonly string[]).includes(k))).toBe(true);
    expect([lin.platform, lin.navigatorPlatform, lin.uaMetadata?.platform]).toEqual(['linux', 'Linux x86_64', 'Linux']);
    expect(lin.userAgent).toContain('X11; Linux x86_64');
    const win = altIdentities('linux', draw('brw_A', {})).windows!;
    expect([win.platform, win.navigatorPlatform, win.uaMetadata?.platform]).toEqual(['windows', 'Win32', 'Windows']);
  });
  test('the same browser draws the same identity whatever its place (zone and languages are not identity)', () => {
    const a = altIdentities('linux', draw('brw_B', { timezone: 'America/New_York' })).windows;
    const b = altIdentities('linux', draw('brw_B', { timezone: 'America/Los_Angeles', locale: 'en-US' })).windows;
    expect(a).toEqual(b);
    expect(altIdentities('linux', draw('brw_C', {})).windows).not.toEqual(a);
  });
  test('identityOf keeps only the identity', () => {
    const fp = drawFingerprint('brw_D', 'headless', { platform: 'windows' });
    expect(Object.keys(identityOf(fp)).sort()).toEqual([...IDENTITY_FIELDS].filter((k) => (fp as any)[k] !== undefined).sort());
  });
});

describe('the org\'s memory', () => {
  const now = 1_800_000_000_000;
  test('a pass keeps the host\'s platform for the TTL; a refusal of that platform forgets it; another\'s is left', () => {
    let h = nextHosts({}, 'www.yelp.com', 'linux', true, now);
    expect(h).toEqual({ 'www.yelp.com': { platform: 'linux', until: now + PLATFORM_TTL_MS } });
    expect(nextHosts(h, 'www.yelp.com', 'windows', false, now)).toEqual(h);
    h = nextHosts(h, 'www.yelp.com', 'linux', false, now);
    expect(h).toEqual({});
  });
  test('at most PLATFORM_MAX_HOSTS: the oldest go', () => {
    let h: ReturnType<typeof nextHosts> = {};
    for (let i = 0; i <= PLATFORM_MAX_HOSTS; i++) h = nextHosts(h, `h${i}.example`, 'linux', true, now + i);
    expect(Object.keys(h)).toHaveLength(PLATFORM_MAX_HOSTS);
    expect('h0.example' in h).toBe(false);
  });
  test('a row is read only for its own org, unexpired and well formed', () => {
    const row = { orgId: 'org_A', hosts: { 'a.example': { platform: 'linux', until: now + 1 }, 'b.example': { platform: 'linux', until: now - 1 }, 'c.example': { platform: 'beos', until: now + 1 }, 'Bad Host': { platform: 'linux', until: now + 1 } } };
    expect(parseHosts(row, 'org_A', now)).toEqual({ 'a.example': { platform: 'linux', until: now + 1 } });
    expect(parseHosts(row, 'org_B', now)).toEqual({});
    expect(parseHosts(JSON.stringify(row), 'org_A', now)).toEqual({ 'a.example': { platform: 'linux', until: now + 1 } });
    expect(parseHosts(null, 'org_A', now)).toEqual({});
  });
  test('one row per org, under the exit records\' prefix (pruned with them), naming no org', () => {
    expect(platformStateKey('org_A')).toMatch(/^residential\.exit\.platform\.[0-9a-f]{32}$/);
    expect(platformStateKey('org_A')).not.toBe(platformStateKey('org_B'));
    expect(platformStateKey('org_A')).not.toContain('org_A');
  });
});
