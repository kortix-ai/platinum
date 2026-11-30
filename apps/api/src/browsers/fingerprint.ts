// A browser's fingerprint: the one identity a Platinum browser presents (user agent, client
// hints, platform, screen, hardware, WebGL, languages, timezone), drawn so that every value
// agrees with every other, and drawn the same way every time for the same seed.
//
// The seed is the saved profile when the browser starts from one, else the browser itself, so a
// profile that signs in somewhere comes back as the same machine (service.ts). The draw is pure:
// a change to a table below moves the fingerprints drawn from it, which is why the tables carry
// FINGERPRINT_VERSION in the seed and a change to them bumps it.
//
// What is drawn is applied in the guest in three layers (image.ts, cdpProxy.ts):
//   - Chromium's own switches and environment, which cover every context the browser makes
//     (workers included) and survive any CDP client: the UA string, the languages, the timezone,
//     the screen and window size.
//   - Overrides the CDP proxy sets on each target before it runs: the client hints that match the
//     UA (brands, platform, versions), and the init script (stealthPatch.ts) for what no switch
//     reaches: hardware, WebGL strings.
//   - The CDP proxy hiding the client's own CDP use (Runtime.enable) from the page.

import { createHash } from 'node:crypto';

/** Bump on any change to the tables or the draw: fingerprints drawn before it change. */
export const FINGERPRINT_VERSION = 1;

/** The Chromium build in the pinned image (image.ts BROWSER_IMAGE). The UA and client hints name
 *  it, so they must move with the pin; the guest logs a mismatch with what Chromium reports. */
export const CHROME_FULL_VERSION = '155.0.8059.84';

export type Platform = 'linux' | 'windows' | 'mac';
export const PLATFORMS: readonly Platform[] = ['linux', 'windows', 'mac'];

export type FingerprintInput = {
  /** ISO 3166-1 alpha-2: picks the languages and the timezone (e.g. the proxy's exit country). */
  country?: string;
  /** IANA zone, over the country's. */
  timezone?: string;
  /** BCP 47, over the country's, e.g. "de-DE". */
  locale?: string;
  /** Default linux: the guest's real OS, so its fonts, emoji and TCP stack agree with the UA. */
  platform?: Platform;
};

export type Fingerprint = {
  v: number;
  platform: Platform;
  userAgent: string;
  /** Emulation.setUserAgentOverride's userAgentMetadata. */
  uaMetadata: {
    brands: { brand: string; version: string }[];
    fullVersionList: { brand: string; version: string }[];
    fullVersion: string;
    platform: string; platformVersion: string; architecture: string; model: string;
    mobile: boolean; bitness: string; wow64: boolean; formFactors: string[];
  };
  navigatorPlatform: string;
  /** navigator.languages; the first is the locale. */
  languages: string[];
  /** Chromium's --accept-lang: the languages, from which it writes Accept-Language (with q-values). */
  acceptLanguage: string;
  timezone: string;
  screen: { width: number; height: number };
  /** The screen less the OS's own bars (a taskbar, a menu bar): screen.avail*. */
  workArea: { top: number; bottom: number };
  /** The browser window: the work area, capped so a large screen does not cost the software
   *  renderer more pixels per frame (a window smaller than its screen is an ordinary sight). */
  window: { width: number; height: number };
  hardwareConcurrency: number;
  deviceMemory: number;
  webgl: { vendor: string; renderer: string };
  /** navigator.connection.rtt (ms, a multiple of 25 like Chrome's) and downlink (Mbit/s). */
  network: { rtt: number; downlink: number };
  /** speechSynthesis.getVoices(): what Chrome on this platform lists with no speech service of
   *  the guest's own (its network voices, plus the OS's local ones). */
  voices: { name: string; lang: string; local: boolean; default?: boolean }[];
};

// ── the draw ────────────────────────────────────────────────────────────────

/** Deterministic: the same seed and label give the same pick, whatever else is drawn, so a new
 *  field does not move the old ones. */
function picker(seed: string) {
  const unit = (label: string) => createHash('sha256').update(`${FINGERPRINT_VERSION}:${seed}:${label}`).digest().readUInt32BE(0) / 2 ** 32;
  return <T>(label: string, items: readonly (readonly [T, number])[]): T => {
    const total = items.reduce((s, [, w]) => s + w, 0);
    let r = unit(label) * total;
    for (const [v, w] of items) { if ((r -= w) < 0) return v; }
    return items[items.length - 1][0];
  };
}

// Desktop screens per platform, weighted roughly by how common each is. A 1x pixel ratio only:
// the guest renders in software, so a 2x screen would double every frame's cost.
const SCREENS: Record<Platform, readonly (readonly [{ width: number; height: number }, number])[]> = {
  windows: [[{ width: 1920, height: 1080 }, 50], [{ width: 1366, height: 768 }, 12], [{ width: 1536, height: 864 }, 12],
    [{ width: 2560, height: 1440 }, 10], [{ width: 1440, height: 900 }, 6], [{ width: 1600, height: 900 }, 5], [{ width: 1680, height: 1050 }, 5]],
  linux: [[{ width: 1920, height: 1080 }, 60], [{ width: 2560, height: 1440 }, 15], [{ width: 1366, height: 768 }, 10],
    [{ width: 1600, height: 900 }, 8], [{ width: 1680, height: 1050 }, 7]],
  mac: [[{ width: 1440, height: 900 }, 40], [{ width: 1680, height: 1050 }, 20], [{ width: 1920, height: 1080 }, 25], [{ width: 2560, height: 1440 }, 15]],
};

/** The OS bars, by platform: a Windows taskbar at the bottom, a macOS menu bar and a GNOME top bar. */
const WORK_AREA: Record<Platform, { top: number; bottom: number }> = {
  windows: { top: 0, bottom: 48 }, mac: { top: 25, bottom: 0 }, linux: { top: 32, bottom: 0 },
};
/** The largest window drawn: 1920x1080's pixels, the guest's default before fingerprints. */
const MAX_WINDOW = { width: 1920, height: 1080 };

const RTTS: readonly (readonly [number, number])[] = [[50, 40], [75, 20], [100, 25], [150, 15]];
const DOWNLINKS: readonly (readonly [number, number])[] = [[10, 50], [5.65, 15], [8.75, 15], [3.4, 20]];

// Chrome's network voices (listed by Chrome on every desktop OS), then the OS's own local voices.
const NETWORK_VOICES: { name: string; lang: string }[] = [
  ['Google Deutsch', 'de-DE'], ['Google US English', 'en-US'], ['Google UK English Female', 'en-GB'],
  ['Google UK English Male', 'en-GB'], ['Google español', 'es-ES'], ['Google español de Estados Unidos', 'es-US'],
  ['Google français', 'fr-FR'], ['Google हिन्दी', 'hi-IN'], ['Google Bahasa Indonesia', 'id-ID'],
  ['Google italiano', 'it-IT'], ['Google 日本語', 'ja-JP'], ['Google 한국의', 'ko-KR'], ['Google Nederlands', 'nl-NL'],
  ['Google polski', 'pl-PL'], ['Google português do Brasil', 'pt-BR'], ['Google русский', 'ru-RU'],
  ['Google 普通话（中国大陆）', 'zh-CN'], ['Google 粤語（香港）', 'zh-HK'], ['Google 國語（臺灣）', 'zh-TW'],
].map(([name, lang]) => ({ name, lang }));
const LOCAL_VOICES: Record<Platform, { name: string; lang: string }[]> = {
  linux: [],
  windows: [['Microsoft David - English (United States)', 'en-US'], ['Microsoft Mark - English (United States)', 'en-US'],
    ['Microsoft Zira - English (United States)', 'en-US']].map(([name, lang]) => ({ name, lang })),
  mac: [['Samantha', 'en-US'], ['Alex', 'en-US'], ['Daniel', 'en-GB'], ['Karen', 'en-AU'], ['Moira', 'en-IE'],
    ['Rishi', 'en-IN'], ['Tessa', 'en-ZA'], ['Anna', 'de-DE'], ['Thomas', 'fr-FR'], ['Monica', 'es-ES'],
    ['Alice', 'it-IT'], ['Kyoko', 'ja-JP'], ['Yuna', 'ko-KR'], ['Xander', 'nl-NL'], ['Luciana', 'pt-BR']].map(([name, lang]) => ({ name, lang })),
};

/** The OS's local voices, then Chrome's network voices. The default is the OS's voice for the
 *  locale (else its first); with no local voices, the network voice for the locale (else for its
 *  language, else US English). Which voice a real Chrome marks default here is not verified. */
function voicesFor(platform: Platform, locale: string): Fingerprint['voices'] {
  const local = LOCAL_VOICES[platform];
  const lang = locale.split('-')[0];
  const lead = local.length ? (local.find((v) => v.lang === locale) ?? local[0])
    : NETWORK_VOICES.find((v) => v.lang === locale) ?? NETWORK_VOICES.find((v) => v.lang.split('-')[0] === lang)
      ?? NETWORK_VOICES.find((v) => v.lang === 'en-US');
  return [...local.map((v) => ({ ...v, local: true })), ...NETWORK_VOICES.map((v) => ({ ...v, local: false }))]
    .map((v) => v.name === lead?.name ? { ...v, default: true } : v);
}

const CORES: readonly (readonly [number, number])[] = [[4, 25], [8, 40], [12, 15], [16, 20]];
const MEMORY: readonly (readonly [number, number])[] = [[8, 85], [4, 15]];

// Unmasked WebGL vendor and renderer as Chrome reports them on each platform's usual GPUs.
const GPUS: Record<Platform, readonly (readonly [{ vendor: string; renderer: string }, number])[]> = {
  windows: [
    [{ vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)' }, 30],
    [{ vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x0000A7A0) Direct3D11 vs_5_0 ps_5_0, D3D11)' }, 25],
    [{ vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 (0x00001F99) Direct3D11 vs_5_0 ps_5_0, D3D11)' }, 20],
    [{ vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)' }, 25],
  ],
  linux: [
    [{ vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)' }, 40],
    [{ vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Mesa Intel(R) Xe Graphics (TGL GT2), OpenGL 4.6)' }, 30],
    [{ vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon Graphics (radeonsi, renoir, LLVM 15.0.7, DRM 3.54, 6.5.0-35-generic), OpenGL 4.6)' }, 30],
  ],
  mac: [
    [{ vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)' }, 40],
    [{ vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)' }, 35],
    [{ vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)' }, 25],
  ],
};

// Country → languages (navigator.languages order) and its timezones, weighted by population.
type Locale = { languages: string[]; zones: readonly (readonly [string, number])[] };
const COUNTRIES: Record<string, Locale> = {
  US: { languages: ['en-US', 'en'], zones: [['America/New_York', 47], ['America/Chicago', 29], ['America/Denver', 7], ['America/Los_Angeles', 17]] },
  CA: { languages: ['en-CA', 'en'], zones: [['America/Toronto', 60], ['America/Vancouver', 25], ['America/Edmonton', 15]] },
  GB: { languages: ['en-GB', 'en'], zones: [['Europe/London', 1]] },
  IE: { languages: ['en-IE', 'en'], zones: [['Europe/Dublin', 1]] },
  AU: { languages: ['en-AU', 'en'], zones: [['Australia/Sydney', 55], ['Australia/Melbourne', 30], ['Australia/Brisbane', 15]] },
  NZ: { languages: ['en-NZ', 'en'], zones: [['Pacific/Auckland', 1]] },
  IN: { languages: ['en-IN', 'en', 'hi'], zones: [['Asia/Kolkata', 1]] },
  SG: { languages: ['en-SG', 'en'], zones: [['Asia/Singapore', 1]] },
  DE: { languages: ['de-DE', 'de', 'en-US', 'en'], zones: [['Europe/Berlin', 1]] },
  AT: { languages: ['de-AT', 'de', 'en'], zones: [['Europe/Vienna', 1]] },
  CH: { languages: ['de-CH', 'de', 'en'], zones: [['Europe/Zurich', 1]] },
  FR: { languages: ['fr-FR', 'fr', 'en-US', 'en'], zones: [['Europe/Paris', 1]] },
  BE: { languages: ['fr-BE', 'fr', 'nl', 'en'], zones: [['Europe/Brussels', 1]] },
  NL: { languages: ['nl-NL', 'nl', 'en-US', 'en'], zones: [['Europe/Amsterdam', 1]] },
  ES: { languages: ['es-ES', 'es', 'en'], zones: [['Europe/Madrid', 1]] },
  PT: { languages: ['pt-PT', 'pt', 'en'], zones: [['Europe/Lisbon', 1]] },
  IT: { languages: ['it-IT', 'it', 'en-US', 'en'], zones: [['Europe/Rome', 1]] },
  PL: { languages: ['pl-PL', 'pl', 'en-US', 'en'], zones: [['Europe/Warsaw', 1]] },
  SE: { languages: ['sv-SE', 'sv', 'en-US', 'en'], zones: [['Europe/Stockholm', 1]] },
  NO: { languages: ['nb-NO', 'nb', 'no', 'en'], zones: [['Europe/Oslo', 1]] },
  DK: { languages: ['da-DK', 'da', 'en'], zones: [['Europe/Copenhagen', 1]] },
  FI: { languages: ['fi-FI', 'fi', 'en'], zones: [['Europe/Helsinki', 1]] },
  BR: { languages: ['pt-BR', 'pt', 'en-US', 'en'], zones: [['America/Sao_Paulo', 1]] },
  MX: { languages: ['es-MX', 'es', 'en'], zones: [['America/Mexico_City', 1]] },
  AR: { languages: ['es-AR', 'es', 'en'], zones: [['America/Argentina/Buenos_Aires', 1]] },
  JP: { languages: ['ja-JP', 'ja', 'en-US', 'en'], zones: [['Asia/Tokyo', 1]] },
  KR: { languages: ['ko-KR', 'ko', 'en-US', 'en'], zones: [['Asia/Seoul', 1]] },
  TW: { languages: ['zh-TW', 'zh', 'en-US', 'en'], zones: [['Asia/Taipei', 1]] },
  HK: { languages: ['zh-HK', 'zh', 'en'], zones: [['Asia/Hong_Kong', 1]] },
  ZA: { languages: ['en-ZA', 'en'], zones: [['Africa/Johannesburg', 1]] },
  AE: { languages: ['en-AE', 'ar', 'en'], zones: [['Asia/Dubai', 1]] },
  IL: { languages: ['he-IL', 'he', 'en-US', 'en'], zones: [['Asia/Jerusalem', 1]] },
  TR: { languages: ['tr-TR', 'tr', 'en-US', 'en'], zones: [['Europe/Istanbul', 1]] },
};
export const SUPPORTED_COUNTRIES = Object.keys(COUNTRIES);

/** Without a country: a US desktop, the most common one there is. */
const DEFAULT_COUNTRY = 'US';

// Intl knows every IANA zone and link (UTC, Asia/Calcutta); the charset keeps the value a plain word.
const validZone = (z: string) => { try { new Intl.DateTimeFormat('en', { timeZone: z }); return /^[A-Za-z0-9_+/-]{1,64}$/.test(z); } catch { return false; } };
const validLocale = (l: string) => { try { return /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(l) && Intl.getCanonicalLocales(l).length === 1; } catch { return false; } };

export class FingerprintInputError extends Error {}

export function checkFingerprintInput(input: FingerprintInput): void {
  if (input.country && !COUNTRIES[input.country.toUpperCase()]) {
    throw new FingerprintInputError(`fingerprint.country: ${input.country} is not one of ${SUPPORTED_COUNTRIES.join(', ')}`);
  }
  if (input.timezone && !validZone(input.timezone)) throw new FingerprintInputError(`fingerprint.timezone: ${input.timezone} is not an IANA timezone`);
  if (input.locale && !validLocale(input.locale)) throw new FingerprintInputError(`fingerprint.locale: ${input.locale} is not a BCP 47 locale such as de-DE`);
  if (input.platform && !PLATFORMS.includes(input.platform)) throw new FingerprintInputError(`fingerprint.platform: one of ${PLATFORMS.join(', ')}`);
}

/** Chrome's own GREASE brand for a major version (its user-agent utils): the name, the version and
 *  where the three brands go in the list all follow from the major version. */
export function chromeBrands(major: number, fullVersion: string) {
  const chars = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
  const grease = `Not${chars[major % chars.length]}A${chars[(major + 1) % chars.length]}Brand`;
  const greaseVersion = ['8', '99', '24'][major % 3];
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]][major % 6];
  const list = (full: boolean) => {
    const out: { brand: string; version: string }[] = new Array(3);
    out[orders[0]] = { brand: grease, version: full ? `${greaseVersion}.0.0.0` : greaseVersion };
    out[orders[1]] = { brand: 'Chromium', version: full ? fullVersion : String(major) };
    out[orders[2]] = { brand: 'Google Chrome', version: full ? fullVersion : String(major) };
    return out;
  };
  return { brands: list(false), fullVersionList: list(true) };
}

const OS: Record<Platform, { ua: string; navigator: string; ch: string; versions: readonly (readonly [string, number])[]; arch: string }> = {
  linux: { ua: 'X11; Linux x86_64', navigator: 'Linux x86_64', ch: 'Linux', versions: [['', 1]], arch: 'x86' },
  // Windows 11 reports 13.0.0 and up, Windows 10 10.0.0.
  windows: { ua: 'Windows NT 10.0; Win64; x64', navigator: 'Win32', ch: 'Windows', versions: [['19.0.0', 45], ['15.0.0', 20], ['10.0.0', 35]], arch: 'x86' },
  // The UA has said 10_15_7 on every Mac since Chrome froze it; the hints carry the real one.
  mac: { ua: 'Macintosh; Intel Mac OS X 10_15_7', navigator: 'MacIntel', ch: 'macOS', versions: [['15.5.0', 40], ['14.6.1', 35], ['26.1.0', 25]], arch: 'arm' },
};

/** The fingerprint for a seed. Same seed and input, same fingerprint. */
export function fingerprintFor(seed: string, input: FingerprintInput = {}, fullVersion = CHROME_FULL_VERSION): Fingerprint {
  checkFingerprintInput(input);
  const platform = input.platform ?? 'linux';
  const pick = picker(`${seed}:${platform}`);
  const os = OS[platform];
  const major = Number(fullVersion.split('.')[0]);
  const country = COUNTRIES[(input.country ?? DEFAULT_COUNTRY).toUpperCase()];

  const languages = input.locale
    ? [...new Set([input.locale, input.locale.split('-')[0], ...country.languages])]
    : country.languages;
  const acceptLanguage = languages.join(',');
  const { brands, fullVersionList } = chromeBrands(major, fullVersion);
  const screen = pick('screen', SCREENS[platform]);
  const workArea = WORK_AREA[platform];
  return {
    v: FINGERPRINT_VERSION,
    platform,
    userAgent: `Mozilla/5.0 (${os.ua}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    uaMetadata: {
      brands, fullVersionList, fullVersion,
      platform: os.ch, platformVersion: pick('os', os.versions), architecture: os.arch, model: '',
      mobile: false, bitness: '64', wow64: false, formFactors: ['Desktop'],
    },
    navigatorPlatform: os.navigator,
    languages,
    acceptLanguage,
    timezone: input.timezone ?? pick('zone', country.zones),
    screen,
    workArea,
    window: {
      width: Math.min(screen.width, MAX_WINDOW.width),
      height: Math.min(screen.height - workArea.top - workArea.bottom, MAX_WINDOW.height),
    },
    hardwareConcurrency: pick('cores', CORES),
    deviceMemory: pick('memory', MEMORY),
    webgl: pick('gpu', GPUS[platform]),
    network: { rtt: pick('rtt', RTTS), downlink: pick('downlink', DOWNLINKS) },
    voices: voicesFor(platform, languages[0]),
  };
}

/**
 * The sandbox env that carries a fingerprint into the guest: one value per Chromium switch, each
 * passed quoted by the supervisor (image.ts), never evaluated, and the whole fingerprint for the
 * CDP proxy. Every value here is drawn from the tables above or checked by checkFingerprintInput.
 */
export function fingerprintEnv(fp: Fingerprint): Record<string, string> {
  return {
    PT_BROWSER_UA: fp.userAgent,
    PT_BROWSER_LANG: fp.languages[0],
    PT_BROWSER_ACCEPT_LANG: fp.acceptLanguage,
    PT_BROWSER_TZ: fp.timezone,
    // Chromium's headless --screen-info: the screen and its work area's insets.
    PT_BROWSER_SCREEN: `{0,0 ${fp.screen.width}x${fp.screen.height} workAreaTop=${fp.workArea.top} workAreaBottom=${fp.workArea.bottom}}`,
    PT_BROWSER_WINDOW: `${fp.window.width},${fp.window.height}`,
    PT_BROWSER_FP: Buffer.from(JSON.stringify(fp)).toString('base64'),
  };
}
