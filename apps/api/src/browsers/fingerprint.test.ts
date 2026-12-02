import { expect, test } from 'bun:test';
import {
  CHROME_FULL_VERSION, PLATFORMS, SUPPORTED_COUNTRIES, chromeBrands, checkFingerprintInput, fingerprintEnv, fingerprintFor,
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
