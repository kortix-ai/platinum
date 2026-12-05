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
//   - The CDP proxy answering a client's Runtime.enable itself, so no page can time the client's
//     console use (guest/cdp-proxy.cjs part 4), unless the browser was created with console_events.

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
  /** navigator.connection: the network's RTT (ms) and downlink (Mbit/s), the effective type of
   *  that RTT, and what a page reads of them on each site (`sites`, siteFigures). */
  network: { rtt: number; downlink: number; effectiveType: string; sites: [number, number][] };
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
/** Chromium's per-site noise on the RTT and downlink is 0.90 to 1.10 in 21 steps, picked by the
 *  site's host plus a salt of the browser's own (network_state_notifier.cc GetRandomMultiplier). */
const NET_SALTS: readonly (readonly [number, number])[] = Array.from({ length: 21 }, (_, i) => [i, 1] as const);

/** navigator.connection's [rtt, downlink] as Chromium shows them (network_state_notifier.cc): the
 *  network's times the site's multiplier, then the RTT in 50 ms steps to 3 s and the downlink in
 *  50 kbit/s steps to 10 Mbit/s. Entry i is the site whose host hashes to i (guest/stealth.cjs
 *  connection), at multiplier step i + salt; entry 21 is a context with no host (a worker,
 *  about:blank), at 1. Drawn here, so the guest only picks. */
export function siteFigures(rtt: number, downlink: number, salt: number): [number, number][] {
  const shown = (m: number): [number, number] => [Math.min(Math.round(rtt * m / 50) * 50, 3000), Math.min(Math.round(downlink * m * 20) / 20, 10)];
  return [...Array.from({ length: 21 }, (_, i) => shown(0.9 + ((i + salt) % 21) / 100)), shown(1)];
}

/** The effective type Chromium gives an RTT (net/nqe thresholds: 272 ms 3g, 1420 2g, 2010 slow-2g). */
export const effectiveTypeOf = (rtt: number) => rtt < 272 ? '4g' : rtt < 1420 ? '3g' : rtt < 2010 ? '2g' : 'slow-2g';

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
  // None: Chrome on Linux reads the OS's voices (speech-dispatcher) only when started with
  // --enable-speech-dispatcher (Chromium content/browser/speech/tts_linux.cc), which a desktop's is not.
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

// Country → languages (navigator.languages order; the first is the locale) and its timezones,
// weighted by population. A browser draws only from its own country's row, so a new row moves no
// fingerprint drawn before and needs no FINGERPRINT_VERSION bump; a changed row does.
// The first 33 rows are hand-written and stay as they are. The rest are generated from CLDR, the
// IANA tz database, GeoNames and Chromium's own locale list (scripts/fingerprint-countries.py).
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
  // BEGIN generated by apps/api/scripts/fingerprint-countries.py
  // Rerun it with --write; do not edit by hand. Its SOURCES pins each input by sha256:
  // CLDR 49.0.0 likely subtags, CLDR 49.0.0 territory info, IANA tzdata 2026f (zone.tab, backward), GeoNames
  // cities15000 of 2026-11-22, Chromium 155.0.8059.84 build/config/locales.gni.
  // generator sha256 9071190b122de47e2bb2cb4e62144495f7d86f9f5c7807177a1d3e632b7a968f
  // rows sha256 a3cab2b8a5a7e17e6da80680db39ca0da40f9c705a8c0ccdb1046a702073db98
  AF: { languages: ['fa-AF', 'fa', 'en-US', 'en'], zones: [['Asia/Kabul', 1]] },
  AG: { languages: ['en-AG', 'en'], zones: [['America/Antigua', 1]] },
  AL: { languages: ['sq-AL', 'sq', 'en-US', 'en'], zones: [['Europe/Tirane', 1]] },
  AM: { languages: ['hy-AM', 'hy', 'en-US', 'en'], zones: [['Asia/Yerevan', 1]] },
  AO: { languages: ['pt-AO', 'pt', 'en-US', 'en'], zones: [['Africa/Luanda', 1]] },
  AW: { languages: ['nl-AW', 'nl', 'en-US', 'en'], zones: [['America/Aruba', 1]] },
  AZ: { languages: ['az-AZ', 'az', 'en-US', 'en'], zones: [['Asia/Baku', 1]] },
  BA: { languages: ['bs-BA', 'bs', 'en-US', 'en'], zones: [['Europe/Sarajevo', 1]] },
  BB: { languages: ['en-BB', 'en'], zones: [['America/Barbados', 1]] },
  BD: { languages: ['bn-BD', 'bn', 'en-US', 'en'], zones: [['Asia/Dhaka', 1]] },
  BF: { languages: ['fr-BF', 'fr', 'en-US', 'en'], zones: [['Africa/Ouagadougou', 1]] },
  BG: { languages: ['bg-BG', 'bg', 'en-US', 'en'], zones: [['Europe/Sofia', 1]] },
  BH: { languages: ['ar-BH', 'ar', 'en-US', 'en'], zones: [['Asia/Bahrain', 1]] },
  BI: { languages: ['fr-BI', 'fr', 'en-US', 'en'], zones: [['Africa/Bujumbura', 1]] },
  BJ: { languages: ['fr-BJ', 'fr', 'en-US', 'en'], zones: [['Africa/Porto-Novo', 1]] },
  BN: { languages: ['ms-BN', 'ms', 'en-US', 'en'], zones: [['Asia/Brunei', 1]] },
  BO: { languages: ['es-BO', 'es', 'en-US', 'en'], zones: [['America/La_Paz', 1]] },
  BS: { languages: ['en-BS', 'en'], zones: [['America/Nassau', 1]] },
  BT: { languages: ['ne-BT', 'ne', 'en-US', 'en'], zones: [['Asia/Thimphu', 1]] },
  BW: { languages: ['en-BW', 'en'], zones: [['Africa/Gaborone', 1]] },
  BY: { languages: ['ru-BY', 'ru', 'en-US', 'en'], zones: [['Europe/Minsk', 1]] },
  BZ: { languages: ['en-BZ', 'en'], zones: [['America/Belize', 1]] },
  CD: { languages: ['fr-CD', 'fr', 'en-US', 'en'], zones: [['Africa/Kinshasa', 55], ['Africa/Lubumbashi', 45]] },
  CF: { languages: ['fr-CF', 'fr', 'en-US', 'en'], zones: [['Africa/Bangui', 1]] },
  CG: { languages: ['fr-CG', 'fr', 'en-US', 'en'], zones: [['Africa/Brazzaville', 1]] },
  CI: { languages: ['fr-CI', 'fr', 'en-US', 'en'], zones: [['Africa/Abidjan', 1]] },
  CL: { languages: ['es-CL', 'es', 'en-US', 'en'], zones: [['America/Santiago', 99], ['America/Punta_Arenas', 1]] },
  CM: { languages: ['fr-CM', 'fr', 'en-US', 'en'], zones: [['Africa/Douala', 1]] },
  CN: { languages: ['zh-CN', 'zh', 'en-US', 'en'], zones: [['Asia/Shanghai', 99], ['Asia/Urumqi', 1]] },
  CO: { languages: ['es-CO', 'es', 'en-US', 'en'], zones: [['America/Bogota', 1]] },
  CR: { languages: ['es-CR', 'es', 'en-US', 'en'], zones: [['America/Costa_Rica', 1]] },
  CU: { languages: ['es-CU', 'es', 'en-US', 'en'], zones: [['America/Havana', 1]] },
  CV: { languages: ['pt-CV', 'pt', 'en-US', 'en'], zones: [['Atlantic/Cape_Verde', 1]] },
  CW: { languages: ['nl-CW', 'nl', 'en-US', 'en'], zones: [['America/Curacao', 1]] },
  CY: { languages: ['el-CY', 'el', 'en-US', 'en'], zones: [['Asia/Nicosia', 86], ['Asia/Famagusta', 14]] },
  CZ: { languages: ['cs-CZ', 'cs', 'en-US', 'en'], zones: [['Europe/Prague', 1]] },
  DJ: { languages: ['fr-DJ', 'fr', 'en-US', 'en'], zones: [['Africa/Djibouti', 1]] },
  DO: { languages: ['es-DO', 'es', 'en-US', 'en'], zones: [['America/Santo_Domingo', 1]] },
  DZ: { languages: ['ar-DZ', 'ar', 'en-US', 'en'], zones: [['Africa/Algiers', 1]] },
  EC: { languages: ['es-EC', 'es', 'en-US', 'en'], zones: [['America/Guayaquil', 1]] },
  EE: { languages: ['et-EE', 'et', 'en-US', 'en'], zones: [['Europe/Tallinn', 1]] },
  EG: { languages: ['ar-EG', 'ar', 'en-US', 'en'], zones: [['Africa/Cairo', 1]] },
  EH: { languages: ['ar-EH', 'ar', 'en-US', 'en'], zones: [['Africa/El_Aaiun', 1]] },
  ER: { languages: ['en-ER', 'en'], zones: [['Africa/Asmara', 1]] },
  ET: { languages: ['am-ET', 'am', 'en-US', 'en'], zones: [['Africa/Addis_Ababa', 1]] },
  FJ: { languages: ['en-FJ', 'en'], zones: [['Pacific/Fiji', 1]] },
  GA: { languages: ['fr-GA', 'fr', 'en-US', 'en'], zones: [['Africa/Libreville', 1]] },
  GD: { languages: ['en-GD', 'en'], zones: [['America/Grenada', 1]] },
  GE: { languages: ['ka-GE', 'ka', 'en-US', 'en'], zones: [['Asia/Tbilisi', 1]] },
  GF: { languages: ['fr-GF', 'fr', 'en-US', 'en'], zones: [['America/Cayenne', 1]] },
  GH: { languages: ['en-GH', 'en'], zones: [['Africa/Accra', 1]] },
  GM: { languages: ['en-GM', 'en'], zones: [['Africa/Banjul', 1]] },
  GN: { languages: ['fr-GN', 'fr', 'en-US', 'en'], zones: [['Africa/Conakry', 1]] },
  GP: { languages: ['fr-GP', 'fr', 'en-US', 'en'], zones: [['America/Guadeloupe', 1]] },
  GQ: { languages: ['es-GQ', 'es', 'en-US', 'en'], zones: [['Africa/Malabo', 1]] },
  GR: { languages: ['el-GR', 'el', 'en-US', 'en'], zones: [['Europe/Athens', 1]] },
  GT: { languages: ['es-GT', 'es', 'en-US', 'en'], zones: [['America/Guatemala', 1]] },
  GU: { languages: ['en-GU', 'en'], zones: [['Pacific/Guam', 1]] },
  GW: { languages: ['pt-GW', 'pt', 'en-US', 'en'], zones: [['Africa/Bissau', 1]] },
  GY: { languages: ['en-GY', 'en'], zones: [['America/Guyana', 1]] },
  HN: { languages: ['es-HN', 'es', 'en-US', 'en'], zones: [['America/Tegucigalpa', 1]] },
  HR: { languages: ['hr-HR', 'hr', 'en-US', 'en'], zones: [['Europe/Zagreb', 1]] },
  HT: { languages: ['fr-HT', 'fr', 'en-US', 'en'], zones: [['America/Port-au-Prince', 1]] },
  HU: { languages: ['hu-HU', 'hu', 'en-US', 'en'], zones: [['Europe/Budapest', 1]] },
  ID: { languages: ['id-ID', 'id', 'en-US', 'en'], zones: [
    ['Asia/Jakarta', 80], ['Asia/Makassar', 15], ['Asia/Jayapura', 3], ['Asia/Pontianak', 2],
  ] },
  IQ: { languages: ['ar-IQ', 'ar', 'en-US', 'en'], zones: [['Asia/Baghdad', 1]] },
  IR: { languages: ['fa-IR', 'fa', 'en-US', 'en'], zones: [['Asia/Tehran', 1]] },
  IS: { languages: ['is-IS', 'is', 'en-US', 'en'], zones: [['Atlantic/Reykjavik', 1]] },
  JE: { languages: ['en-JE', 'en'], zones: [['Europe/Jersey', 1]] },
  JM: { languages: ['en-JM', 'en'], zones: [['America/Jamaica', 1]] },
  JO: { languages: ['ar-JO', 'ar', 'en-US', 'en'], zones: [['Asia/Amman', 1]] },
  KE: { languages: ['sw-KE', 'sw', 'en-US', 'en'], zones: [['Africa/Nairobi', 1]] },
  KG: { languages: ['ky-KG', 'ky', 'en-US', 'en'], zones: [['Asia/Bishkek', 1]] },
  KH: { languages: ['km-KH', 'km', 'en-US', 'en'], zones: [['Asia/Phnom_Penh', 1]] },
  KI: { languages: ['en-KI', 'en'], zones: [['Pacific/Tarawa', 1]] },
  KM: { languages: ['ar-KM', 'ar', 'en-US', 'en'], zones: [['Indian/Comoro', 1]] },
  KP: { languages: ['ko-KP', 'ko', 'en-US', 'en'], zones: [['Asia/Pyongyang', 1]] },
  KW: { languages: ['ar-KW', 'ar', 'en-US', 'en'], zones: [['Asia/Kuwait', 1]] },
  KZ: { languages: ['ru-KZ', 'ru', 'en-US', 'en'], zones: [
    ['Asia/Almaty', 77], ['Asia/Qostanay', 5], ['Asia/Aqtobe', 5], ['Asia/Qyzylorda', 4], ['Asia/Atyrau', 3],
    ['Asia/Oral', 3], ['Asia/Aqtau', 2],
  ] },
  LA: { languages: ['lo-LA', 'lo', 'en-US', 'en'], zones: [['Asia/Vientiane', 1]] },
  LB: { languages: ['ar-LB', 'ar', 'en-US', 'en'], zones: [['Asia/Beirut', 1]] },
  LC: { languages: ['en-LC', 'en'], zones: [['America/St_Lucia', 1]] },
  LI: { languages: ['de-LI', 'de', 'en-US', 'en'], zones: [['Europe/Vaduz', 1]] },
  LK: { languages: ['si-LK', 'si', 'en-US', 'en'], zones: [['Asia/Colombo', 1]] },
  LR: { languages: ['en-LR', 'en'], zones: [['Africa/Monrovia', 1]] },
  LS: { languages: ['en-LS', 'en'], zones: [['Africa/Maseru', 1]] },
  LT: { languages: ['lt-LT', 'lt', 'en-US', 'en'], zones: [['Europe/Vilnius', 1]] },
  LU: { languages: ['fr-LU', 'fr', 'en-US', 'en'], zones: [['Europe/Luxembourg', 1]] },
  LV: { languages: ['lv-LV', 'lv', 'en-US', 'en'], zones: [['Europe/Riga', 1]] },
  LY: { languages: ['ar-LY', 'ar', 'en-US', 'en'], zones: [['Africa/Tripoli', 1]] },
  MA: { languages: ['ar-MA', 'ar', 'en-US', 'en'], zones: [['Africa/Casablanca', 1]] },
  MD: { languages: ['ro-MD', 'ro', 'en-US', 'en'], zones: [['Europe/Chisinau', 1]] },
  ME: { languages: ['sr-ME', 'sr', 'en-US', 'en'], zones: [['Europe/Podgorica', 1]] },
  MG: { languages: ['fr-MG', 'fr', 'en-US', 'en'], zones: [['Indian/Antananarivo', 1]] },
  MK: { languages: ['mk-MK', 'mk', 'en-US', 'en'], zones: [['Europe/Skopje', 1]] },
  ML: { languages: ['fr-ML', 'fr', 'en-US', 'en'], zones: [['Africa/Bamako', 1]] },
  MM: { languages: ['my-MM', 'my', 'en-US', 'en'], zones: [['Asia/Yangon', 1]] },
  MN: { languages: ['mn-MN', 'mn', 'en-US', 'en'], zones: [['Asia/Ulaanbaatar', 92], ['Asia/Hovd', 8]] },
  MO: { languages: ['zh-MO', 'zh', 'en-US', 'en'], zones: [['Asia/Macau', 1]] },
  MQ: { languages: ['fr-MQ', 'fr', 'en-US', 'en'], zones: [['America/Martinique', 1]] },
  MR: { languages: ['ar-MR', 'ar', 'en-US', 'en'], zones: [['Africa/Nouakchott', 1]] },
  MT: { languages: ['en-MT', 'en'], zones: [['Europe/Malta', 1]] },
  MU: { languages: ['fr-MU', 'fr', 'en-US', 'en'], zones: [['Indian/Mauritius', 1]] },
  MV: { languages: ['en-MV', 'en'], zones: [['Indian/Maldives', 1]] },
  MW: { languages: ['en-MW', 'en'], zones: [['Africa/Blantyre', 1]] },
  MY: { languages: ['ms-MY', 'ms', 'en-US', 'en'], zones: [['Asia/Kuala_Lumpur', 89], ['Asia/Kuching', 11]] },
  MZ: { languages: ['pt-MZ', 'pt', 'en-US', 'en'], zones: [['Africa/Maputo', 1]] },
  NA: { languages: ['af-NA', 'af', 'en-US', 'en'], zones: [['Africa/Windhoek', 1]] },
  NC: { languages: ['fr-NC', 'fr', 'en-US', 'en'], zones: [['Pacific/Noumea', 1]] },
  NE: { languages: ['fr-NE', 'fr', 'en-US', 'en'], zones: [['Africa/Niamey', 1]] },
  NG: { languages: ['en-NG', 'en'], zones: [['Africa/Lagos', 1]] },
  NI: { languages: ['es-NI', 'es', 'en-US', 'en'], zones: [['America/Managua', 1]] },
  NP: { languages: ['ne-NP', 'ne', 'en-US', 'en'], zones: [['Asia/Kathmandu', 1]] },
  OM: { languages: ['ar-OM', 'ar', 'en-US', 'en'], zones: [['Asia/Muscat', 1]] },
  PA: { languages: ['es-PA', 'es', 'en-US', 'en'], zones: [['America/Panama', 1]] },
  PE: { languages: ['es-PE', 'es', 'en-US', 'en'], zones: [['America/Lima', 1]] },
  PF: { languages: ['fr-PF', 'fr', 'en-US', 'en'], zones: [['Pacific/Tahiti', 1]] },
  PG: { languages: ['en-PG', 'en'], zones: [['Pacific/Port_Moresby', 94], ['Pacific/Bougainville', 6]] },
  PH: { languages: ['fil-PH', 'fil', 'en-US', 'en'], zones: [['Asia/Manila', 1]] },
  PK: { languages: ['ur-PK', 'ur', 'en-US', 'en'], zones: [['Asia/Karachi', 1]] },
  PR: { languages: ['es-PR', 'es', 'en-US', 'en'], zones: [['America/Puerto_Rico', 1]] },
  PS: { languages: ['ar-PS', 'ar', 'en-US', 'en'], zones: [['Asia/Hebron', 55], ['Asia/Gaza', 45]] },
  PY: { languages: ['es-PY', 'es', 'en-US', 'en'], zones: [['America/Asuncion', 1]] },
  QA: { languages: ['ar-QA', 'ar', 'en-US', 'en'], zones: [['Asia/Qatar', 1]] },
  RE: { languages: ['fr-RE', 'fr', 'en-US', 'en'], zones: [['Indian/Reunion', 1]] },
  RO: { languages: ['ro-RO', 'ro', 'en-US', 'en'], zones: [['Europe/Bucharest', 1]] },
  RS: { languages: ['sr-RS', 'sr', 'en-US', 'en'], zones: [['Europe/Belgrade', 1]] },
  RU: { languages: ['ru-RU', 'ru', 'en-US', 'en'], zones: [
    ['Europe/Moscow', 62], ['Asia/Yekaterinburg', 14], ['Europe/Samara', 3], ['Europe/Volgograd', 2],
    ['Europe/Saratov', 2], ['Asia/Novosibirsk', 2], ['Asia/Novokuznetsk', 2], ['Asia/Krasnoyarsk', 2],
    ['Asia/Irkutsk', 2], ['Asia/Vladivostok', 2], ['Europe/Kaliningrad', 1], ['Europe/Kirov', 1],
    ['Europe/Astrakhan', 1], ['Europe/Ulyanovsk', 1], ['Asia/Omsk', 1], ['Asia/Barnaul', 1], ['Asia/Tomsk', 1],
    ['Asia/Yakutsk', 1],
  ] },
  RW: { languages: ['en-RW', 'en'], zones: [['Africa/Kigali', 1]] },
  SA: { languages: ['ar-SA', 'ar', 'en-US', 'en'], zones: [['Asia/Riyadh', 1]] },
  SB: { languages: ['en-SB', 'en'], zones: [['Pacific/Guadalcanal', 1]] },
  SD: { languages: ['ar-SD', 'ar', 'en-US', 'en'], zones: [['Africa/Khartoum', 1]] },
  SI: { languages: ['sl-SI', 'sl', 'en-US', 'en'], zones: [['Europe/Ljubljana', 1]] },
  SK: { languages: ['sk-SK', 'sk', 'en-US', 'en'], zones: [['Europe/Bratislava', 1]] },
  SL: { languages: ['en-SL', 'en'], zones: [['Africa/Freetown', 1]] },
  SN: { languages: ['fr-SN', 'fr', 'en-US', 'en'], zones: [['Africa/Dakar', 1]] },
  SO: { languages: ['ar-SO', 'ar', 'en-US', 'en'], zones: [['Africa/Mogadishu', 1]] },
  SR: { languages: ['nl-SR', 'nl', 'en-US', 'en'], zones: [['America/Paramaribo', 1]] },
  SS: { languages: ['ar-SS', 'ar', 'en-US', 'en'], zones: [['Africa/Juba', 1]] },
  ST: { languages: ['pt-ST', 'pt', 'en-US', 'en'], zones: [['Africa/Sao_Tome', 1]] },
  SV: { languages: ['es-SV', 'es', 'en-US', 'en'], zones: [['America/El_Salvador', 1]] },
  SY: { languages: ['ar-SY', 'ar', 'en-US', 'en'], zones: [['Asia/Damascus', 1]] },
  SZ: { languages: ['en-SZ', 'en'], zones: [['Africa/Mbabane', 1]] },
  TD: { languages: ['ar-TD', 'ar', 'en-US', 'en'], zones: [['Africa/Ndjamena', 1]] },
  TG: { languages: ['fr-TG', 'fr', 'en-US', 'en'], zones: [['Africa/Lome', 1]] },
  TH: { languages: ['th-TH', 'th', 'en-US', 'en'], zones: [['Asia/Bangkok', 1]] },
  TJ: { languages: ['ru-TJ', 'ru', 'en-US', 'en'], zones: [['Asia/Dushanbe', 1]] },
  TL: { languages: ['pt-TL', 'pt', 'en-US', 'en'], zones: [['Asia/Dili', 1]] },
  TM: { languages: ['ru-TM', 'ru', 'en-US', 'en'], zones: [['Asia/Ashgabat', 1]] },
  TN: { languages: ['ar-TN', 'ar', 'en-US', 'en'], zones: [['Africa/Tunis', 1]] },
  TO: { languages: ['en-TO', 'en'], zones: [['Pacific/Tongatapu', 1]] },
  TT: { languages: ['en-TT', 'en'], zones: [['America/Port_of_Spain', 1]] },
  TZ: { languages: ['sw-TZ', 'sw', 'en-US', 'en'], zones: [['Africa/Dar_es_Salaam', 1]] },
  UA: { languages: ['uk-UA', 'uk', 'en-US', 'en'], zones: [['Europe/Kyiv', 96], ['Europe/Simferopol', 4]] },
  UG: { languages: ['sw-UG', 'sw', 'en-US', 'en'], zones: [['Africa/Kampala', 1]] },
  UY: { languages: ['es-UY', 'es', 'en-US', 'en'], zones: [['America/Montevideo', 1]] },
  UZ: { languages: ['uz-UZ', 'uz', 'en-US', 'en'], zones: [['Asia/Tashkent', 66], ['Asia/Samarkand', 34]] },
  VC: { languages: ['en-VC', 'en'], zones: [['America/St_Vincent', 1]] },
  VE: { languages: ['es-VE', 'es', 'en-US', 'en'], zones: [['America/Caracas', 1]] },
  VI: { languages: ['en-VI', 'en'], zones: [['America/St_Thomas', 1]] },
  VN: { languages: ['vi-VN', 'vi', 'en-US', 'en'], zones: [['Asia/Ho_Chi_Minh', 1]] },
  VU: { languages: ['en-VU', 'en'], zones: [['Pacific/Efate', 1]] },
  WS: { languages: ['en-WS', 'en'], zones: [['Pacific/Apia', 1]] },
  YE: { languages: ['ar-YE', 'ar', 'en-US', 'en'], zones: [['Asia/Aden', 1]] },
  YT: { languages: ['fr-YT', 'fr', 'en-US', 'en'], zones: [['Indian/Mayotte', 1]] },
  ZM: { languages: ['en-ZM', 'en'], zones: [['Africa/Lusaka', 1]] },
  ZW: { languages: ['en-ZW', 'en'], zones: [['Africa/Harare', 1]] },
  // END generated
};
export const SUPPORTED_COUNTRIES = Object.keys(COUNTRIES);

/** A country's main zone (its heaviest) and locale, for a browser without a fingerprint that
 *  follows its exit there (geo.ts). Null for a country with no row. */
export function countryPlace(country: string): { timezone: string; locale: string } | null {
  const cc = country.toUpperCase();
  if (!Object.hasOwn(COUNTRIES, cc)) return null;
  const [timezone] = COUNTRIES[cc].zones.reduce((a, b) => (b[1] > a[1] ? b : a));
  return { timezone, locale: COUNTRIES[cc].languages[0] };
}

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
  const rtt = pick('rtt', RTTS), downlink = pick('downlink', DOWNLINKS);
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
    network: { rtt, downlink, effectiveType: effectiveTypeOf(rtt), sites: siteFigures(rtt, downlink, pick('netsalt', NET_SALTS)) },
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
    // Where a maximized window sits: the left edge, below the work area's top (a taskbar or menu bar).
    PT_BROWSER_WINDOW_POS: `0,${fp.workArea.top}`,
    PT_BROWSER_FP: Buffer.from(JSON.stringify(fp)).toString('base64'),
  };
}
