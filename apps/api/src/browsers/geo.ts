// Where a browser appears to be: the timezone and languages Chromium starts with,
// chosen to match the network it exits from. One place for it, so whatever else
// shapes the browser's fingerprint asks here too (launchGeo) rather than keeping
// its own table.
//
// Order: a timezone the exit-IP lookup names (it knows which of a country's zones
// the exit is in), else the country's main zone below; languages from the country.
// A country not in the table takes the fingerprint table's main zone and first
// language (fingerprint.ts countryPlace); one in neither keeps the image's defaults
// (UTC, en-US).

import { countryPlace, SUPPORTED_COUNTRIES } from './fingerprint';
import { asnOfLookup } from '../residentialTargeting';

export type Geo = {
  /** ISO 3166-1 alpha-2, upper case. */
  country: string | null;
  /** IANA name, e.g. Europe/Berlin. Null: the guest's own (UTC). */
  timezone: string | null;
  /** BCP 47 locale Chromium runs in (--lang), e.g. de-DE. */
  locale: string;
  /** Accept-Language order (--accept-lang), e.g. de-DE,de,en-US,en. */
  languages: string[];
};

/** country -> [main timezone, locale]. The zone is the most populous one of the country. */
const COUNTRIES: Record<string, [string, string]> = {
  US: ['America/New_York', 'en-US'], CA: ['America/Toronto', 'en-CA'], MX: ['America/Mexico_City', 'es-MX'],
  BR: ['America/Sao_Paulo', 'pt-BR'], AR: ['America/Argentina/Buenos_Aires', 'es-AR'], CL: ['America/Santiago', 'es-CL'],
  CO: ['America/Bogota', 'es-CO'], PE: ['America/Lima', 'es-PE'],
  GB: ['Europe/London', 'en-GB'], IE: ['Europe/Dublin', 'en-IE'], FR: ['Europe/Paris', 'fr-FR'], DE: ['Europe/Berlin', 'de-DE'],
  AT: ['Europe/Vienna', 'de-AT'], CH: ['Europe/Zurich', 'de-CH'], NL: ['Europe/Amsterdam', 'nl-NL'], BE: ['Europe/Brussels', 'nl-BE'],
  LU: ['Europe/Luxembourg', 'fr-LU'], ES: ['Europe/Madrid', 'es-ES'], PT: ['Europe/Lisbon', 'pt-PT'], IT: ['Europe/Rome', 'it-IT'],
  DK: ['Europe/Copenhagen', 'da-DK'], NO: ['Europe/Oslo', 'nb-NO'], SE: ['Europe/Stockholm', 'sv-SE'], FI: ['Europe/Helsinki', 'fi-FI'],
  IS: ['Atlantic/Reykjavik', 'is-IS'], PL: ['Europe/Warsaw', 'pl-PL'], CZ: ['Europe/Prague', 'cs-CZ'], SK: ['Europe/Bratislava', 'sk-SK'],
  HU: ['Europe/Budapest', 'hu-HU'], RO: ['Europe/Bucharest', 'ro-RO'], BG: ['Europe/Sofia', 'bg-BG'], GR: ['Europe/Athens', 'el-GR'],
  HR: ['Europe/Zagreb', 'hr-HR'], SI: ['Europe/Ljubljana', 'sl-SI'], RS: ['Europe/Belgrade', 'sr-RS'], UA: ['Europe/Kyiv', 'uk-UA'],
  RU: ['Europe/Moscow', 'ru-RU'], TR: ['Europe/Istanbul', 'tr-TR'], EE: ['Europe/Tallinn', 'et-EE'], LV: ['Europe/Riga', 'lv-LV'],
  LT: ['Europe/Vilnius', 'lt-LT'], IL: ['Asia/Jerusalem', 'he-IL'], AE: ['Asia/Dubai', 'ar-AE'], SA: ['Asia/Riyadh', 'ar-SA'],
  EG: ['Africa/Cairo', 'ar-EG'], ZA: ['Africa/Johannesburg', 'en-ZA'], NG: ['Africa/Lagos', 'en-NG'], KE: ['Africa/Nairobi', 'en-KE'],
  MA: ['Africa/Casablanca', 'fr-MA'], IN: ['Asia/Kolkata', 'en-IN'], PK: ['Asia/Karachi', 'en-PK'], BD: ['Asia/Dhaka', 'bn-BD'],
  CN: ['Asia/Shanghai', 'zh-CN'], HK: ['Asia/Hong_Kong', 'zh-HK'], TW: ['Asia/Taipei', 'zh-TW'], JP: ['Asia/Tokyo', 'ja-JP'],
  KR: ['Asia/Seoul', 'ko-KR'], SG: ['Asia/Singapore', 'en-SG'], MY: ['Asia/Kuala_Lumpur', 'ms-MY'], TH: ['Asia/Bangkok', 'th-TH'],
  VN: ['Asia/Ho_Chi_Minh', 'vi-VN'], ID: ['Asia/Jakarta', 'id-ID'], PH: ['Asia/Manila', 'en-PH'], AU: ['Australia/Sydney', 'en-AU'],
  NZ: ['Pacific/Auckland', 'en-NZ'],
};

export const DEFAULT_GEO: Geo = { country: null, timezone: null, locale: 'en-US', languages: ['en-US', 'en'] };

/** Countries the table knows, then those only the fingerprint's table knows. */
export const KNOWN_COUNTRIES: readonly string[] = [...new Set([...Object.keys(COUNTRIES), ...SUPPORTED_COUNTRIES])];

/** The table's row, else the fingerprint table's main zone and locale. */
function rowFor(cc: string): [string, string] | undefined {
  if (Object.hasOwn(COUNTRIES, cc)) return COUNTRIES[cc];
  const place = countryPlace(cc);
  return place ? [place.timezone, place.locale] : undefined;
}

const validZone = (tz: string): boolean => {
  if (!/^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+){1,2}$/.test(tz) && tz !== 'UTC') return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
};

/** de-DE -> [de-DE, de, en-US, en]: the order a browser of that locale sends, English after. */
function languagesFor(locale: string): string[] {
  const out = [locale, locale.split('-')[0]];
  for (const l of ['en-US', 'en']) if (!out.includes(l)) out.push(l);
  return out;
}

/**
 * The geo a browser starts with. `country` is the caller's (or a managed proxy's);
 * `lookup` is what an exit-IP lookup through the proxy answered, when one ran. The
 * caller's country wins over the lookup's; the lookup's timezone is kept only when it
 * is inside the country chosen.
 */
export function launchGeo(country?: string | null, lookup?: { country?: string | null; timezone?: string | null } | null): Geo {
  const fromLookup = lookup?.country?.toUpperCase() ?? null;
  const cc = (country?.toUpperCase() ?? fromLookup) || null;
  const row = cc ? rowFor(cc) : undefined;
  if (!cc || !row) return { ...DEFAULT_GEO, country: cc };
  const lookedUpZone = fromLookup === cc && lookup?.timezone && validZone(lookup.timezone) ? lookup.timezone : null;
  const [zone, locale] = row;
  return { country: cc, timezone: lookedUpZone ?? zone, locale, languages: languagesFor(locale) };
}

/** A place name a lookup gave, when it reads as one (at most 100 characters, no control characters). */
const placeName = (s: string | null): string | null => (s && s.length <= 100 && !/[\u0000-\u001f\u007f]/.test(s) ? s : null);

/** What an exit-IP lookup answered, in the fields the common JSON lookups use. The country is
 *  the first of them that is a two-letter code: some lookups put the country's name in
 *  `country` and its code in `country_code` (get.geojs.io). */
export function parseLookup(body: unknown): { ip: string | null; country: string | null; timezone: string | null; city?: string; region?: string; asn?: number } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const str = (...ks: string[]) => { for (const k of ks) if (typeof b[k] === 'string' && b[k]) return b[k] as string; return null; };
  const country = ['country', 'country_code', 'countryCode'].map((k) => b[k]).find((v): v is string => typeof v === 'string' && /^[A-Za-z]{2}$/.test(v));
  const ip = str('ip', 'query');
  const city = placeName(str('city')), region = placeName(str('region', 'region_name', 'regionName'));
  // The exit's AS number: ipinfo.io's `org` ("AS7922 Comcast Cable Communications, LLC"), or an
  // `asn` field (get.geojs.io, ip-api's "as"). Enforced for a target with an ASN.
  const asn = asnOfLookup(b.org ?? b.as, b.asn);
  return {
    ip: ip && /^[0-9a-fA-F:.]{2,45}$/.test(ip) ? ip : null,
    country: country ? country.toUpperCase() : null,
    timezone: str('timezone', 'time_zone'),
    // Where in the country (ipinfo.io and get.geojs.io: city, region), when the lookup says:
    // reported for a targeted proxy and compared with its state and city, best effort
    // (residentialTargeting.ts exitInTarget).
    ...(city ? { city } : {}),
    ...(region ? { region } : {}),
    ...(asn != null ? { asn } : {}),
  };
}

/** Cloudflare's trace (`key=value` lines) as an exit answer's IP and country; null without an IP. */
export function parseTrace(text: string): { ip: string; country: string | null } | null {
  const ip = /^ip=([0-9a-fA-F:.]{2,45})\s*$/m.exec(text)?.[1];
  if (!ip) return null;
  const loc = /^loc=([A-Za-z]{2})\s*$/m.exec(text)?.[1];
  return { ip, country: loc && loc.toUpperCase() !== 'XX' ? loc.toUpperCase() : null };
}
