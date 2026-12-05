import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  CHROME_FULL_VERSION, PLATFORMS, SUPPORTED_COUNTRIES, chromeBrands, checkFingerprintInput, countryPlace, effectiveTypeOf, fingerprintEnv, fingerprintFor, siteFigures,
} from './fingerprint';

test('the same seed draws the same machine; another seed, another one', () => {
  expect(fingerprintFor('bpf_1', { country: 'DE' })).toEqual(fingerprintFor('bpf_1', { country: 'DE' }));
  const drawn = new Set(Array.from({ length: 40 }, (_, i) => JSON.stringify(fingerprintFor(`bpf_${i}`))));
  expect(drawn.size).toBeGreaterThan(10);
});

test('a country moves the languages and the zone, not the machine', () => {
  const us = fingerprintFor('bpf_1', { country: 'US' }), de = fingerprintFor('bpf_1', { country: 'DE' });
  expect(de.languages[0]).toBe('de-DE');
  expect(de.timezone).toBe('Europe/Berlin');
  expect(de.acceptLanguage).toBe(de.languages.join(','));
  for (const k of ['screen', 'hardwareConcurrency', 'deviceMemory', 'webgl', 'userAgent'] as const) expect(de[k]).toEqual(us[k]);
  const own = fingerprintFor('bpf_1', { country: 'DE', timezone: 'America/Chicago', locale: 'fr-CA' });
  expect(own.timezone).toBe('America/Chicago');
  expect(own.languages.slice(0, 2)).toEqual(['fr-CA', 'fr']);
});

test('every value agrees with the platform it is drawn for', () => {
  for (const platform of PLATFORMS) for (let i = 0; i < 30; i++) {
    const f = fingerprintFor(`s${i}`, { platform });
    const ua = f.userAgent;
    expect(ua).toContain(`Chrome/${CHROME_FULL_VERSION.split('.')[0]}.0.0.0 Safari/537.36`);
    expect(ua).not.toContain('Headless');
    if (platform === 'linux') { expect(ua).toContain('X11; Linux x86_64'); expect(f.navigatorPlatform).toBe('Linux x86_64'); expect(f.uaMetadata.platform).toBe('Linux'); expect(f.webgl.renderer).toMatch(/OpenGL|radeonsi/); }
    if (platform === 'windows') { expect(ua).toContain('Windows NT 10.0; Win64; x64'); expect(f.navigatorPlatform).toBe('Win32'); expect(f.webgl.renderer).toContain('Direct3D11'); expect(f.voices.some((v) => v.local)).toBe(true); }
    if (platform === 'mac') { expect(ua).toContain('Intel Mac OS X 10_15_7'); expect(f.navigatorPlatform).toBe('MacIntel'); expect(f.webgl.renderer).toContain('Apple'); }
    expect(f.uaMetadata.fullVersion).toBe(CHROME_FULL_VERSION);
    expect(f.window.width).toBeLessThanOrEqual(Math.min(f.screen.width, 1920));
    expect(f.window.height).toBeLessThanOrEqual(Math.min(f.screen.height - f.workArea.top - f.workArea.bottom, 1080));
    expect(f.voices.filter((v) => v.default)).toHaveLength(1);
    expect(f.network.rtt % 25).toBe(0);
    expect(f.network.effectiveType).toBe('4g');
    expect(f.network.sites).toHaveLength(22);
    expect(f.network.sites[21]).toEqual([Math.round(f.network.rtt / 50) * 50, f.network.downlink]);
  }
});

test('the brand list is the one Chrome writes for its major version', () => {
  // Read off Chrome 158 on macOS (the bench baseline) and Chrome for Testing 159 here (Chromium's own two brands).
  expect(chromeBrands(158, '158.0.1.2').brands).toEqual([
    { brand: 'Chromium', version: '158' }, { brand: 'Not.A/Brand', version: '24' }, { brand: 'Google Chrome', version: '158' }]);
  expect(chromeBrands(159, '159.0.8154.6').brands.find((b) => /Brand/.test(b.brand))).toEqual({ brand: 'Not/A)Brand', version: '8' });
  expect(chromeBrands(155, '155.0.8059.84').fullVersionList.map((b) => b.version)).toContain('155.0.8059.84');
});

test('the guest proxy draws the same brands as the API does', async () => {
  const src = await Bun.file(new URL('./guest/cdp-proxy.cjs', import.meta.url)).text();
  const body = /function chromeBrands\(major, fullVersion\) \{[\s\S]*?\n\}/.exec(src)![0];
  const guest = new Function(`${body}; return chromeBrands;`)();
  for (let m = 120; m < 200; m++) expect(guest(m, `${m}.0.1.2`)).toEqual(chromeBrands(m, `${m}.0.1.2`));
});

test('inputs are checked, and the env holds nothing a shell would read', () => {
  expect(() => checkFingerprintInput({ country: 'XX' })).toThrow(/country/);
  expect(() => checkFingerprintInput({ timezone: 'Mars/Base' })).toThrow(/timezone/);
  expect(() => checkFingerprintInput({ timezone: '$(id)' })).toThrow(/timezone/);
  expect(() => checkFingerprintInput({ locale: 'de"DE' })).toThrow(/locale/);
  expect(() => checkFingerprintInput({ platform: 'beos' as any })).toThrow(/platform/);
  for (const country of SUPPORTED_COUNTRIES) for (const platform of PLATFORMS) {
    const env = fingerprintEnv(fingerprintFor('x', { country, platform }));
    for (const [k, v] of Object.entries(env)) {
      if (k === 'PT_BROWSER_FP') continue;
      expect(v).not.toMatch(/["$`\\\n]/);
    }
    expect(env.PT_BROWSER_FP).toMatch(/^[A-Za-z0-9+/=]+$/);
  }
});

// ── countries ───────────────────────────────────────────────────────────────

// What gh/main 552b38f6a drew for these seeds on every platform, before the generated rows: a
// profile in one of the 33 hand-written countries must come back as the same machine. The key ''
// is no country (US). The Chrome version is fixed, so moving the image's pin does not move these.
// After a deliberate FINGERPRINT_VERSION bump, recompute them with pinDigest.
const PIN_SEEDS = ['bpf_01JPIN0000000000000000000', 'bpf_01JPIN0000000000000000001', 'brw_01JPIN0000000000000000002',
  'brw_01JPIN0000000000000000003', 'x', 'bpf_1'];
const PINNED: Record<string, string> = {
  '': 'd3fa9acb11194e83', US: 'd3fa9acb11194e83', CA: 'fbc46abb76d380a7', GB: '920bb699baaa5840', IE: '8312a39e0d31249d',
  AU: 'a25b0ddeec3b4560', NZ: '4265b7acc725da49', IN: 'd23701dcee12df2a', SG: 'b7ff277b80f7e9f7', DE: '401548962c619b61',
  AT: 'dbde36b5c8b925ba', CH: 'b75f7e3e27bab280', FR: 'cb1c4fa1be342c82', BE: 'ecb177f356819eda', NL: '1788fface124b4ac',
  ES: 'a808b192919384e1', PT: 'c64b04de88448525', IT: '54d89333005d19fa', PL: 'c16475685baef391', SE: '07d34ece000033be',
  NO: 'ff596f3ebc81616e', DK: '971bba376f901a85', FI: '8945e9816424018d', BR: '85f3fc14cfb113e4', MX: '7be5c8b350fc9952',
  AR: '40ea924a04948bc7', JP: '5ea1002020d08384', KR: 'd0a1032ce17e86dc', TW: '0012fcdcdb2636bb', HK: 'd87d54fe31063fe3',
  ZA: '107d2693fa6aac23', AE: '06f8db85681fb031', IL: 'ec0b0ccafe4f9416', TR: 'f8a7678ef78dca50',
};
// Over the fields drawn when these were pinned: navigator.connection's effective type and figures
// per site came later (a new label of the draw for their salt), and move nothing here.
const pinned = (f: ReturnType<typeof fingerprintFor>) => ({ ...f, network: { rtt: f.network.rtt, downlink: f.network.downlink } });
const pinDigest = (country: string) => createHash('sha256').update(JSON.stringify(PIN_SEEDS.flatMap((s) =>
  PLATFORMS.map((platform) => pinned(fingerprintFor(s, country ? { country, platform } : { platform }, '155.0.8059.84')))))).digest('hex').slice(0, 16);

test('the 33 hand-written countries draw exactly what they drew before', () => {
  expect(SUPPORTED_COUNTRIES.slice(0, 33)).toEqual(Object.keys(PINNED).filter(Boolean));
  expect(Object.fromEntries(Object.keys(PINNED).map((c) => [c, pinDigest(c)]))).toEqual(PINNED);
});

test('a Thailand exit presents Thailand: its zone, and Thai first', () => {
  const th = fingerprintFor('brw_th', { country: 'TH' });
  expect(th.timezone).toBe('Asia/Bangkok');
  expect(th.languages).toEqual(['th-TH', 'th', 'en-US', 'en']);
  expect(th.acceptLanguage).toBe('th-TH,th,en-US,en');
  expect(fingerprintFor('brw_th', { country: 'th' })).toEqual(th);
  expect(countryPlace('TH')).toEqual({ timezone: 'Asia/Bangkok', locale: 'th-TH' });
  expect(countryPlace('RU')).toEqual({ timezone: 'Europe/Moscow', locale: 'ru-RU' });
});

test('the table covers the EU and EEA and the big residential markets of every region', () => {
  const want = ['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT',
    'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'IS', 'LI', 'NO', 'CH', 'GB', 'UA', 'RS', 'RU', 'KZ',
    'CO', 'CL', 'PE', 'VE', 'EC', 'BO', 'UY', 'PY', 'CR', 'PA', 'DO', 'GT', 'PR', 'JM',
    'CN', 'TH', 'VN', 'ID', 'PH', 'MY', 'PK', 'BD', 'LK', 'NP',
    'SA', 'QA', 'KW', 'BH', 'OM', 'JO', 'LB', 'IQ', 'EG', 'MA', 'DZ', 'TN', 'NG', 'KE', 'GH', 'ET', 'TZ', 'UG', 'SN', 'CI'];
  expect(want.filter((c) => !SUPPORTED_COUNTRIES.includes(c))).toEqual([]);
  expect(SUPPORTED_COUNTRIES.length).toBeGreaterThanOrEqual(100);
  expect(new Set(SUPPORTED_COUNTRIES).size).toBe(SUPPORTED_COUNTRIES.length);
});

// Where the country's likely language (CLDR) has no Chrome UI, no Chrome there sends it first; the
// generator takes the country's most-spoken official language that Chrome has instead.
const NO_CHROME_UI: Record<string, string> = {
  BI: 'fr', BT: 'ne', CF: 'fr', CW: 'nl', ER: 'en', GH: 'en', HT: 'fr', LS: 'en', MG: 'fr', ML: 'fr', MT: 'en', MV: 'en',
  NE: 'fr', PG: 'en', PY: 'es', RW: 'en', SN: 'fr', SO: 'ar', TJ: 'ru', TM: 'ru', TO: 'en', VU: 'en', WS: 'en', ZW: 'en',
};

// A zone's UTC offset on the 15th of every month since 2000: two names with the same history are
// one zone (Europe/Kyiv is ICU's Europe/Kiev).
const offsets = new Map<string, string>();
const history = (zone: string) => {
  if (!offsets.has(zone)) {
    const f = new Intl.DateTimeFormat('en', { timeZone: zone, timeZoneName: 'longOffset' });
    const at: string[] = [];
    for (let y = 2000; y <= 2026; y++) for (let m = 0; m < 12; m++) at.push(f.formatToParts(Date.UTC(y, m, 15)).find((p) => p.type === 'timeZoneName')!.value);
    offsets.set(zone, at.join(','));
  }
  return offsets.get(zone)!;
};

// Checked against the runtime's own ICU data, not the generator's inputs: the zone is one ICU puts in
// that country, and the first language is the one ICU's likely subtags give it.
test('every generated country draws a zone in that country and leads with its main language', () => {
  for (const cc of SUPPORTED_COUNTRIES.slice(33)) {
    const icu = new Intl.Locale(`und-${cc}`);
    const own: string[] = (icu as Intl.Locale & { getTimeZones(): string[] }).getTimeZones();
    const lang = NO_CHROME_UI[cc] ?? icu.maximize().language;
    for (let i = 0; i < 20; i++) for (const platform of PLATFORMS) {
      const f = fingerprintFor(`brw_${cc}_${i}`, { country: cc, platform });
      const inCountry = own.includes(f.timezone) || own.some((z) => history(z) === history(f.timezone));
      expect(inCountry ? cc : `${cc}: ${f.timezone} is none of ${own.join(', ')}`).toBe(cc);
      expect(f.languages).toEqual(lang === 'en' ? [`en-${cc}`, 'en'] : [`${lang}-${cc}`, lang, 'en-US', 'en']);
      expect(Intl.getCanonicalLocales(f.languages[0])).toEqual([f.languages[0]]);
    }
  }
});

test("navigator.connection: Chromium's effective type for the RTT, and its figures per site, the profile's own", () => {
  // net/nqe's thresholds: 272 ms and up is 3g, 1420 2g, 2010 slow-2g.
  expect([100, 271, 272, 1419, 1420, 2009, 2010].map(effectiveTypeOf)).toEqual(['4g', '4g', '3g', '3g', '2g', '2g', 'slow-2g']);
  // Times 0.90 to 1.10, one step per entry (from the salt on), then Chromium's rounding and caps;
  // the last entry is a context with no host, at 1.
  const sites = siteFigures(75, 5.65, 0);
  expect(sites.slice(0, 3)).toEqual([[50, 5.1], [50, 5.15], [50, 5.2]]);
  expect(sites[20]).toEqual([100, 6.2]);
  expect(sites[21]).toEqual([100, 5.65]);
  expect(siteFigures(75, 5.65, 2)[0]).toEqual(sites[2]);
  expect(siteFigures(4000, 25, 0)[21]).toEqual([3000, 10]);
  expect(fingerprintFor('p1').network).toEqual(fingerprintFor('p1').network);
  expect(new Set(Array.from({ length: 60 }, (_, i) => JSON.stringify(fingerprintFor(`p${i}`).network.sites))).size).toBeGreaterThan(10);
  // The new fields move none drawn before them: these are the draws of the tables before the fields.
  expect(['p1', 'p2', 'p3'].map((p) => { const { rtt, downlink } = fingerprintFor(p).network; return [rtt, downlink]; }))
    .toEqual([[50, 10], [75, 10], [50, 3.4]]);
  expect(fingerprintFor('p2', { platform: 'windows' }).network).toMatchObject({ rtt: 50, downlink: 5.65 });
});
