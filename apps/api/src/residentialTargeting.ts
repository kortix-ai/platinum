// Residential exit targeting beyond the country: a state (ISO 3166-2), a city,
// an ASN, and the mobile pool. What a caller may ask for, how each provider
// spells it, which provider can serve which combination, and how a looked-up
// exit is compared with what was asked.
//
// ── The request ─────────────────────────────────────────────────────────────
// network.residential_proxy (api/network.ts) and a managed browser proxy
// (browsers/proxy.ts) take, beside `country`:
//   state    ISO 3166-2, e.g. "US-CA" (or "CA" with country "US"). Its country
//            prefix must be the country asked for; with no country, the prefix is
//            the country. Checked against the full list for US, CA and AU (the
//            tables below), by format elsewhere.
//   city     A city name, e.g. "New York". Needs a country. Whitespace is
//            collapsed; letters, marks, digits, space, ' - . only.
//   asn      An autonomous system number, 1..4294967295 ("AS7018" or 7018).
//   network  "residential" (the default) or "mobile": exits on mobile carriers.
//   strict_target  true: an exit a lookup places outside the state or city is
//            refused rather than reported (needs a state or a city).
// A request is stored with only the fields it set, so a policy without
// targeting reads, keys and serializes exactly as before.
//
// ── Providers ───────────────────────────────────────────────────────────────
// Each provider documents its own grammar and its own limits (read 2026-12-04):
//
//   iproyal     password `_country-us_state-iowa_city-berlin`
//               (https://docs.iproyal.com/proxies/residential/proxy/location.md).
//               State is US only and takes the state's NAME; city needs a
//               country. No ASN targeting (its `_isp-` filter is by ISP name,
//               chained to a city, and needs a verified $1,000 account). Its
//               mobile proxies are a separate product (dedicated ports), not a
//               filter on the residential pool. State and city together are not
//               documented, so not sent.
//   brightdata  username `-country-us-state-ny-city-newyork-asn-56386`
//               (https://docs.brightdata.com/api-reference/proxy/geolocation-targeting,
//               https://docs.brightdata.com/proxy-networks/config-options). State
//               is the ISO 3166-2 subdivision, lowercase; city lowercase with no
//               spaces; ASN on residential zones. Mobile is not an option of a
//               residential zone (no mobile network in the current docs). ASN with
//               a state or city is not documented, so not sent.
//   massive     username `-country-US-subdivision-NY-city-New%20York-asn-7018-type-mobile`
//               (https://docs.joinmassive.com/residential/geotargeting.md,
//               .../asn-type-targeting.md, .../device-type-targeting.md). City is
//               the GeoNames English name, case sensitive, with spaces and
//               punctuation percent-encoded; subdivision and city are both matched
//               strictly; ASN "0-65536"; `-type-mobile` combines with everything.
//
// A combination no configured provider serves is refused before anything is
// made (400 residential_targeting_unsupported), and a grant never goes to a
// provider that cannot serve its session's targeting: targeting is never dropped
// on the way to a provider. A provider that silently ignored a filter would hand
// out an exit the caller did not ask for, which is the failure this refuses.
//
// ── Checking the exit ───────────────────────────────────────────────────────
// The country is what the browser's exit check verifies (browsers/proxy.ts).
// An ASN is enforced like it: the lookup names the exit's AS number (ipinfo.io
// `org`, "AS7922 Comcast ..."), which comes from routing, not a geo database,
// so an exit in another AS is not served (502 proxy_exit_asn_mismatch).
// City and state are best effort: the provider places its exits with its own
// geo database, the lookup through the exit (ipinfo.io) with another, and the
// two disagree more often at city level than at country level. So a managed
// browser reports what the lookup saw (exit_city, exit_region) and whether it
// matched (exit_in_target), and is not refused over a city or a state unless
// it asked to be (strict_target: 502 proxy_exit_outside_target). The mobile pool
// is not checked: a lookup names no carrier type. A sandbox's targeted
// network.residential_proxy gets the same check from the control plane
// (residentialExit.ts).
//
// Pure on purpose, like residentialProxy.ts: no config, no db (api/network.ts
// imports it, and network.ts is imported under db mocks).

import { ISO_COUNTRY_CODES, isoCountryProblem } from './isoCountry';

export type ResidentialNetwork = 'residential' | 'mobile';

/** One residential session's targeting, normalized. Only set fields are present. */
export interface ResidentialTarget {
  /** ISO 3166-1 alpha-2, lowercase. null = any country. */
  country: string | null;
  /** ISO 3166-2, upper case, e.g. US-CA. */
  state?: string;
  /** The city as asked, whitespace collapsed, e.g. "New York". */
  city?: string;
  /** Autonomous system number. */
  asn?: number;
  /** Only 'mobile' is stored; residential is the default and is left out. */
  network?: 'mobile';
  /** Refuse an exit a lookup places outside the state or city asked for, rather than report it
   *  (an ASN is always enforced). Only `true` is stored. Not part of the session key. */
  strict_target?: true;
}

/** What a caller sends (either surface), before normalization. */
export interface ResidentialTargetInput {
  country?: string | null;
  state?: string | null;
  city?: string | null;
  asn?: number | string | null;
  network?: ResidentialNetwork | null;
  strict_target?: boolean | null;
}

/** A targeting field that is malformed: answered 400 with the message. */
export class ResidentialTargetInvalid extends Error {}

// ── Subdivision tables ──────────────────────────────────────────────────────
// ISO 3166-2 code -> [English name, the IANA zone most of its people live in].
// Countries with more than one zone, where a state says which; a state elsewhere
// is checked by format and takes its country's zone.

const US: Record<string, [string, string]> = {
  AL: ['Alabama', 'America/Chicago'], AK: ['Alaska', 'America/Anchorage'], AZ: ['Arizona', 'America/Phoenix'],
  AR: ['Arkansas', 'America/Chicago'], CA: ['California', 'America/Los_Angeles'], CO: ['Colorado', 'America/Denver'],
  CT: ['Connecticut', 'America/New_York'], DE: ['Delaware', 'America/New_York'], DC: ['District of Columbia', 'America/New_York'],
  FL: ['Florida', 'America/New_York'], GA: ['Georgia', 'America/New_York'], HI: ['Hawaii', 'Pacific/Honolulu'],
  ID: ['Idaho', 'America/Boise'], IL: ['Illinois', 'America/Chicago'], IN: ['Indiana', 'America/Indiana/Indianapolis'],
  IA: ['Iowa', 'America/Chicago'], KS: ['Kansas', 'America/Chicago'], KY: ['Kentucky', 'America/New_York'],
  LA: ['Louisiana', 'America/Chicago'], ME: ['Maine', 'America/New_York'], MD: ['Maryland', 'America/New_York'],
  MA: ['Massachusetts', 'America/New_York'], MI: ['Michigan', 'America/Detroit'], MN: ['Minnesota', 'America/Chicago'],
  MS: ['Mississippi', 'America/Chicago'], MO: ['Missouri', 'America/Chicago'], MT: ['Montana', 'America/Denver'],
  NE: ['Nebraska', 'America/Chicago'], NV: ['Nevada', 'America/Los_Angeles'], NH: ['New Hampshire', 'America/New_York'],
  NJ: ['New Jersey', 'America/New_York'], NM: ['New Mexico', 'America/Denver'], NY: ['New York', 'America/New_York'],
  NC: ['North Carolina', 'America/New_York'], ND: ['North Dakota', 'America/Chicago'], OH: ['Ohio', 'America/New_York'],
  OK: ['Oklahoma', 'America/Chicago'], OR: ['Oregon', 'America/Los_Angeles'], PA: ['Pennsylvania', 'America/New_York'],
  RI: ['Rhode Island', 'America/New_York'], SC: ['South Carolina', 'America/New_York'], SD: ['South Dakota', 'America/Chicago'],
  TN: ['Tennessee', 'America/Chicago'], TX: ['Texas', 'America/Chicago'], UT: ['Utah', 'America/Denver'],
  VT: ['Vermont', 'America/New_York'], VA: ['Virginia', 'America/New_York'], WA: ['Washington', 'America/Los_Angeles'],
  WV: ['West Virginia', 'America/New_York'], WI: ['Wisconsin', 'America/Chicago'], WY: ['Wyoming', 'America/Denver'],
};
const CA: Record<string, [string, string]> = {
  AB: ['Alberta', 'America/Edmonton'], BC: ['British Columbia', 'America/Vancouver'], MB: ['Manitoba', 'America/Winnipeg'],
  NB: ['New Brunswick', 'America/Moncton'], NL: ['Newfoundland and Labrador', 'America/St_Johns'], NS: ['Nova Scotia', 'America/Halifax'],
  NT: ['Northwest Territories', 'America/Yellowknife'], NU: ['Nunavut', 'America/Iqaluit'], ON: ['Ontario', 'America/Toronto'],
  PE: ['Prince Edward Island', 'America/Halifax'], QC: ['Quebec', 'America/Toronto'], SK: ['Saskatchewan', 'America/Regina'],
  YT: ['Yukon', 'America/Whitehorse'],
};
const AU: Record<string, [string, string]> = {
  ACT: ['Australian Capital Territory', 'Australia/Sydney'], NSW: ['New South Wales', 'Australia/Sydney'],
  NT: ['Northern Territory', 'Australia/Darwin'], QLD: ['Queensland', 'Australia/Brisbane'], SA: ['South Australia', 'Australia/Adelaide'],
  TAS: ['Tasmania', 'Australia/Hobart'], VIC: ['Victoria', 'Australia/Melbourne'], WA: ['Western Australia', 'Australia/Perth'],
};
const SUBDIVISIONS: Readonly<Record<string, Record<string, [string, string]>>> = { US, CA, AU };
/** US territories have country codes of their own, which every provider targets as a country. */
const US_TERRITORIES: Readonly<Record<string, string>> = { AS: 'AS', GU: 'GU', MP: 'MP', PR: 'PR', UM: 'UM', VI: 'VI' };

/** The subdivision's English name and main zone, when a table knows it. */
export function subdivisionOf(state: string): { name: string; zone: string } | null {
  const [cc, sub] = state.split('-');
  const row = SUBDIVISIONS[cc ?? '']?.[sub ?? ''];
  return row ? { name: row[0], zone: row[1] } : null;
}

// ── Normalization ───────────────────────────────────────────────────────────

const STATE_RE = /^([A-Za-z]{2})-([A-Za-z0-9]{1,3})$/;
const SUB_RE = /^[A-Za-z0-9]{1,3}$/;
// It starts with a letter or digit: a name of combining marks alone names nothing.
const CITY_RE = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} '.-]*$/u;
export const CITY_MAX = 64;
const ASN_MAX = 4_294_967_295;

function normalizeState(raw: string, country: string | null): { state: string; country: string } {
  const s = raw.trim();
  let cc: string, sub: string;
  const full = STATE_RE.exec(s);
  if (full) { cc = full[1]!.toUpperCase(); sub = full[2]!.toUpperCase(); }
  else if (SUB_RE.test(s) && country) { cc = country.toUpperCase(); sub = s.toUpperCase(); }
  else {
    throw new ResidentialTargetInvalid(`state must be an ISO 3166-2 subdivision code such as "US-CA"${country ? ` (or "CA" with country ${country.toUpperCase()})` : ''}; got ${JSON.stringify(raw)}`);
  }
  if (!ISO_COUNTRY_CODES.has(cc)) throw new ResidentialTargetInvalid(`state ${JSON.stringify(raw)}: ${cc} is not an ISO 3166-1 country code`);
  if (country && country.toUpperCase() !== cc) {
    throw new ResidentialTargetInvalid(`state ${cc}-${sub} is not in country ${country.toUpperCase()}`);
  }
  if (cc === 'US' && Object.hasOwn(US_TERRITORIES, sub)) {
    throw new ResidentialTargetInvalid(`state US-${sub}: a US territory is a country of its own here; ask for country ${US_TERRITORIES[sub]}`);
  }
  const table = SUBDIVISIONS[cc];
  if (table && !Object.hasOwn(table, sub)) {
    throw new ResidentialTargetInvalid(`state ${cc}-${sub} is not an ISO 3166-2 subdivision of ${cc} (one of ${Object.keys(table).map((k) => `${cc}-${k}`).slice(0, 6).join(', ')}, ...)`);
  }
  return { state: `${cc}-${sub}`, country: cc.toLowerCase() };
}

// The scripts a city name may be written in, each its own group but the CJK ones (a Japanese name
// mixes Han and kana). A letter of a script not listed (Common, Inherited) belongs to none.
const SCRIPTS: ReadonlyArray<[string, RegExp]> = [
  ['Latin', /\p{Script=Latin}/u], ['Cyrillic', /\p{Script=Cyrillic}/u], ['Greek', /\p{Script=Greek}/u],
  ['Arabic', /\p{Script=Arabic}/u], ['Hebrew', /\p{Script=Hebrew}/u], ['Thai', /\p{Script=Thai}/u],
  ['Devanagari', /\p{Script=Devanagari}/u], ['Bengali', /\p{Script=Bengali}/u], ['Georgian', /\p{Script=Georgian}/u],
  ['Armenian', /\p{Script=Armenian}/u], ['Ethiopic', /\p{Script=Ethiopic}/u], ['Tamil', /\p{Script=Tamil}/u],
  ['CJK', /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u],
];
/** The script groups the letters of `s` are written in. */
export function scriptsOf(s: string): string[] {
  const out = new Set<string>();
  for (const ch of s) {
    if (!/\p{L}/u.test(ch)) continue;
    const hit = SCRIPTS.find(([, re]) => re.test(ch));
    out.add(hit ? hit[0] : 'other');
  }
  return [...out];
}

/**
 * A city name: NFKC (a full-width "Ｔｏｋｙｏ" is "Tokyo"), whitespace collapsed, the typographic
 * apostrophe the plain one. Written in one script: a name that mixes two ("Pаris" with a Cyrillic
 * а) is refused, since it names no place and would be read as another.
 */
export function normalizeCity(raw: string): string {
  const c = raw.normalize('NFKC').replace(/[‘’ʼ]/g, "'").replace(/\s+/g, ' ').trim();
  if (!c) throw new ResidentialTargetInvalid('city is empty');
  if (c.length > CITY_MAX) throw new ResidentialTargetInvalid(`city is at most ${CITY_MAX} characters`);
  if (!CITY_RE.test(c)) throw new ResidentialTargetInvalid(`city ${JSON.stringify(raw)}: letters, digits, spaces and ' - . only, e.g. "New York"`);
  const scripts = scriptsOf(c);
  if (scripts.length > 1) throw new ResidentialTargetInvalid(`city ${JSON.stringify(raw)} mixes ${scripts.join(' and ')} letters: write it in one script, e.g. "Paris"`);
  return c;
}

function normalizeAsn(raw: number | string): number {
  const s = typeof raw === 'number' ? String(raw) : raw.trim().replace(/^AS/i, '');
  const n = /^[0-9]{1,10}$/.test(s) ? Number(s) : NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > ASN_MAX) {
    throw new ResidentialTargetInvalid(`asn must be an autonomous system number from 1 to ${ASN_MAX}, e.g. 7018 or "AS7018"; got ${JSON.stringify(raw)}`);
  }
  return n;
}

/**
 * The normalized target of a request. `country` is checked by the caller's own
 * rules first (both surfaces already refuse a non-ISO country); a state with no
 * country gives the country. Throws ResidentialTargetInvalid.
 */
export function normalizeTarget(input: ResidentialTargetInput): ResidentialTarget {
  let country = input.country?.trim().toLowerCase() || null;
  if (country) {
    const why = /^[a-z]{2}$/.test(country) ? isoCountryProblem(country) : 'an ISO 3166-1 alpha-2 country code, e.g. US';
    if (why) throw new ResidentialTargetInvalid(`country: ${why}`);
  }
  const out: ResidentialTarget = { country };
  if (input.state != null && input.state !== '') {
    const s = normalizeState(input.state, country);
    out.state = s.state;
    out.country = country = s.country;
  }
  if (input.city != null && input.city !== '') {
    if (!country) throw new ResidentialTargetInvalid('city needs a country (or a state): a city name alone names places in many countries');
    out.city = normalizeCity(input.city);
  }
  if (input.asn != null && input.asn !== '') out.asn = normalizeAsn(input.asn);
  if (input.network != null) {
    if (input.network !== 'residential' && input.network !== 'mobile') {
      throw new ResidentialTargetInvalid(`network must be "residential" or "mobile"; got ${JSON.stringify(input.network)}`);
    }
    if (input.network === 'mobile') out.network = 'mobile';
  }
  if (input.strict_target != null && typeof input.strict_target !== 'boolean') throw new ResidentialTargetInvalid('strict_target must be true or false');
  if (input.strict_target) {
    if (!out.state && !out.city) throw new ResidentialTargetInvalid('strict_target needs a state or a city to hold the exit to');
    out.strict_target = true;
  }
  return out;
}

/** The target has more than a country: a state, city, ASN or the mobile pool. */
export function hasTargeting(t: ResidentialTarget | null | undefined): boolean {
  return !!t && (!!t.state || !!t.city || t.asn != null || t.network === 'mobile');
}

/** A stored residential policy's target. Reads only well-formed fields, so a row
 *  written before targeting (country only) is that country, nothing else. */
export function targetOf(r: { country?: unknown; state?: unknown; city?: unknown; asn?: unknown; network?: unknown; strict_target?: unknown } | null | undefined): ResidentialTarget {
  const country = typeof r?.country === 'string' && /^[a-z]{2}$/.test(r.country) ? r.country : null;
  const t: ResidentialTarget = { country };
  if (typeof r?.state === 'string' && STATE_RE.test(r.state)) t.state = r.state;
  if (typeof r?.city === 'string' && r.city && r.city.length <= CITY_MAX) t.city = r.city;
  if (typeof r?.asn === 'number' && Number.isSafeInteger(r.asn) && r.asn > 0 && r.asn <= ASN_MAX) t.asn = r.asn;
  if (r?.network === 'mobile') t.network = 'mobile';
  if (r?.strict_target === true) t.strict_target = true;
  return t;
}

/** The set fields only, for a stored policy or a view: `{}` when there is no targeting. */
export function targetFields(t: ResidentialTarget): { state?: string; city?: string; asn?: number; network?: 'mobile'; strict_target?: true } {
  return {
    ...(t.state ? { state: t.state } : {}),
    ...(t.city ? { city: t.city } : {}),
    ...(t.asn != null ? { asn: t.asn } : {}),
    ...(t.network === 'mobile' ? { network: 'mobile' as const } : {}),
    ...(t.strict_target ? { strict_target: true as const } : {}),
  };
}

// ── The session key ─────────────────────────────────────────────────────────

/**
 * A targeted session's key: the untargeted key (residentialProxy.ts
 * residentialSessionKey) hashed again with the targeting. A provider keeps one
 * exit per key, so a profile used with another city or the mobile pool must not
 * ask for the exit its other sessions have. With no targeting the key is
 * returned unchanged, so every existing session keeps its exit.
 */
export function targetedSessionKey(key: string, t: ResidentialTarget | null | undefined, hash: (s: string) => string): string {
  if (!t || !hasTargeting(t)) return key;
  // The city as written, case folded: never its ASCII reduction, which names no city for a name
  // in another script and would give every such city one session.
  const seed = JSON.stringify([key, t.state ?? '', t.city ? cityKey(t.city) : '', t.asn ?? 0, t.network ?? 'residential']);
  return hash(`pt-resi-target:${seed}`).slice(0, 16);
}

// ── Provider grammar ────────────────────────────────────────────────────────

/** A city as one session's key: NFKC, whitespace collapsed, case folded. */
export const cityKey = (city: string) => city.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

/** Latin letters with no decomposition into a base letter and a mark. */
const TRANSLIT: Readonly<Record<string, string>> = {
  ł: 'l', ø: 'o', æ: 'ae', ß: 'ss', đ: 'd', þ: 'th', ı: 'i', œ: 'oe', ð: 'd', ħ: 'h', ŧ: 't', ŋ: 'ng', ĳ: 'ij', ſ: 's', ŀ: 'l', ƒ: 'f', ĸ: 'k',
};

/**
 * Lowercase ASCII letters and digits: São Paulo -> saopaulo, Łódź -> lodz, Tromsø -> tromso,
 * Gießen -> giessen. Null when a letter has no ASCII form (Москва, 東京) or nothing is left: such a
 * name cannot be sent where the grammar is ASCII, and dropping the letter would name another place.
 */
export function citySlug(city: string): string | null {
  const s = city.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/./gu, (ch) => TRANSLIT[ch] ?? ch);
  if (/[^\x00-\x7f]/.test(s.replace(/[^\p{L}\p{N}]/gu, ''))) return null;
  const out = s.replace(/[^a-z0-9]/g, '');
  return out || null;
}

/**
 * IPRoyal's own code for a city whose name in its list is not the name people ask for, by the asked
 * name's slug. Its list names New York as GeoNames does, "New York City": `_city-newyork` is refused
 * by the provider with 503 within ~80 ms on every session, `_city-newyorkcity` lands in New York (Dev,
 * 2026-12-06, IPRoyal alone: "New York" 0/10 creates, every race try 503 in 33-88 ms; "New York City"
 * 10/10, ipinfo.io "New York City/New York"). Other multi-word names land as slugged ("Los Angeles":
 * `_city-losangeles`, Los Angeles/California). Only names measured this way belong here.
 */
const IPROYAL_CITY_CODES: Readonly<Record<string, string>> = { newyork: 'newyorkcity' };

/** The city as IPRoyal's password names it: its own code where it has one, else the slug. Null as citySlug. */
export function iproyalCity(city: string): string | null {
  const s = citySlug(city);
  return s ? IPROYAL_CITY_CODES[s] ?? s : null;
}

/** Why a provider whose grammar is ASCII cannot take this city, or null. */
const asciiCityProblem = (city: string | undefined) =>
  city !== undefined && citySlug(city) === null ? 'a city name in Latin letters (its English name, e.g. "Moscow" for Москва)' : null;

/** Every character but an ASCII letter or digit percent-encoded (Massive: "spaces and
 *  punctuation must be URL-encoded"; `-` too, since `-` separates its options). */
const pctAll = (s: string) => [...Buffer.from(s, 'utf8')].map((b) => (
  (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`
)).join('');

/** Words of a place name GeoNames writes in lowercase after the first word ("Frankfurt am Main",
 *  "Aix-en-Provence", "Rio de Janeiro", "Stratford-upon-Avon"). */
const PARTICLES = new Set([
  'am', 'an', 'and', 'aux', 'bei', 'da', 'das', 'de', 'del', 'della', 'der', 'des', 'di', 'do', 'dos', 'du',
  'en', 'et', 'im', 'in', 'la', 'le', 'les', 'of', 'on', 'op', 'sur', 'the', 'upon', 'van', 'von', 'y', 'zu',
]);

/**
 * The name Massive matches: it compares the city case-sensitively with the GeoNames English name.
 * A name with any capital letter is sent as written (the caller knows its spelling). One written
 * all in lowercase gets GeoNames' capitalization: the first letter of each word, across spaces and
 * hyphens, except a particle after the first word; after an apostrophe only in an O' name
 * ("frankfurt am main" -> "Frankfurt am Main", "o'fallon" -> "O'Fallon", "coeur d'alene" ->
 * "Coeur D'alene": write such a name as it is spelled).
 */
export function massiveCityName(city: string): string {
  // All capitals ("NEW YORK") is not a spelling either: it is capitalized like all lowercase.
  if (city === city.toUpperCase() && city !== city.toLowerCase()) city = city.toLowerCase();
  if (city !== city.toLowerCase()) return city;
  const word = (w: string, first: boolean) => {
    if (!first && PARTICLES.has(w)) return w;
    const o = /^o'(\p{L})/u.exec(w);
    if (o) return `O'${o[1]!.toUpperCase()}${w.slice(3)}`;
    return w.replace(/^\p{L}/u, (ch) => ch.toUpperCase());
  };
  let first = true;
  return city.split(/([ -])/).map((part) => {
    if (part === ' ' || part === '-' || !part) return part;
    const out = word(part, first);
    first = false;
    return out;
  }).join('');
}

/** massiveCityName, with every character but an ASCII letter or digit percent-encoded. */
export const massiveCity = (city: string): string => pctAll(massiveCityName(city));

export interface ProviderTargeting {
  /** Why this provider cannot serve `t`, or null when it can. */
  problem: (t: ResidentialTarget) => string | null;
  /** The provider's targeting options for `t`, in its own grammar, country included. */
  options: (t: ResidentialTarget) => string;
}

const sub = (state: string) => state.split('-')[1]!;

export const PROVIDER_TARGETING: Readonly<Record<string, ProviderTargeting>> = {
  iproyal: {
    problem: (t) => {
      if (t.network === 'mobile') return 'no mobile pool';
      if (t.asn != null) return 'no ASN targeting';
      if (t.state && !t.state.startsWith('US-')) return 'states in the US only';
      if (t.state && !subdivisionOf(t.state)) return 'a US state it knows by name';
      if (t.state && t.city) return 'a city or a US state, not both';
      return asciiCityProblem(t.city);
    },
    // problem() is asked first (residentialProxy.ts residentialProviderUrl): a state is known, a city has a slug.
    options: (t) => (t.country ? `_country-${t.country}` : '')
      + (t.state ? `_state-${citySlug(subdivisionOf(t.state)?.name ?? '') ?? ''}` : '')
      + (t.city ? `_city-${iproyalCity(t.city) ?? ''}` : ''),
  },
  brightdata: {
    problem: (t) => {
      if (t.network === 'mobile') return 'no mobile pool on a residential zone';
      if (t.asn != null && (t.state || t.city)) return 'an ASN, or a state or city, not both';
      return asciiCityProblem(t.city);
    },
    options: (t) => (t.country ? `-country-${t.country}` : '')
      + (t.state ? `-state-${sub(t.state).toLowerCase()}` : '')
      + (t.city ? `-city-${citySlug(t.city) ?? ''}` : '')
      + (t.asn != null ? `-asn-${t.asn}` : ''),
  },
  massive: {
    problem: (t) => {
      if (t.asn != null && t.asn > 65_536) return 'ASNs up to 65536';
      // It matches the GeoNames English name: a name in another script never matches, and the
      // create would fail at the exit instead of here.
      if (t.city && scriptsOf(t.city).some((sc) => sc !== 'Latin')) return 'a city\'s English name in Latin letters (e.g. "Tokyo" for 東京)';
      return null;
    },
    options: (t) => (t.country ? `-country-${t.country.toUpperCase()}` : '')
      + (t.state ? `-subdivision-${sub(t.state)}` : '')
      + (t.city ? `-city-${massiveCity(t.city)}` : '')
      + (t.asn != null ? `-asn-${t.asn}` : '')
      + (t.network === 'mobile' ? '-type-mobile' : ''),
  },
};

/** Why `provider` cannot serve `t` (null: it can). A provider this file does not know
 *  serves no targeting beyond the country. */
export function providerTargetingProblem(provider: string, t: ResidentialTarget | null | undefined): string | null {
  if (!t || !hasTargeting(t)) return null;
  const p = Object.hasOwn(PROVIDER_TARGETING, provider) ? PROVIDER_TARGETING[provider]! : null;
  return p ? p.problem(t) : 'no targeting beyond the country';
}

/** What `t` asks for, in words: `state US-CA, city "Los Angeles", the mobile pool`. */
export function describeTarget(t: ResidentialTarget): string {
  return [
    t.country && !t.state ? `country ${t.country.toUpperCase()}` : null,
    t.state ? `state ${t.state}` : null,
    t.city ? `city ${JSON.stringify(t.city)}` : null,
    t.asn != null ? `ASN ${t.asn}` : null,
    t.network === 'mobile' ? 'the mobile pool' : null,
  ].filter(Boolean).join(', ');
}

/**
 * Why none of `providers` (the configured ones, in order) can serve `t`, as the
 * 400 says it; null when one can, or when nothing is configured (the caller's
 * residential_proxy_unavailable says that).
 */
export function targetingRefusal(providers: readonly string[], t: ResidentialTarget): string | null {
  if (!hasTargeting(t) || !providers.length) return null;
  const why = providers.map((n) => [n, providerTargetingProblem(n, t)] as const);
  if (why.some(([, w]) => w === null)) return null;
  return `no residential provider on this deployment can target ${describeTarget(t)} (${why.map(([n, w]) => `${n}: ${w}`).join('; ')})`;
}

// ── The exit ────────────────────────────────────────────────────────────────

/** The zone a target's state is in, when the subdivision tables know it. */
export function targetZone(t: { state?: string | null } | null | undefined): string | null {
  return t?.state ? subdivisionOf(t.state)?.zone ?? null : null;
}

/** What a lookup through the exit placed it in. `asn`: the exit network's AS number, from the
 *  lookup's `org` ("AS7922 Comcast Cable Communications, LLC"); null when it named none. */
export interface ExitPlace { city: string | null; region: string | null; asn?: number | null }

/** The AS number an exit-IP lookup's `org` (ipinfo.io) or `asn` field names, or null. */
export function asnOfLookup(org: unknown, asn?: unknown): number | null {
  if (typeof asn === 'number' && Number.isSafeInteger(asn) && asn > 0 && asn <= ASN_MAX) return asn;
  const m = /^AS(\d{1,10})\b/i.exec(typeof asn === 'string' ? asn : typeof org === 'string' ? org : '');
  const n = m ? Number(m[1]) : NaN;
  return Number.isSafeInteger(n) && n > 0 && n <= ASN_MAX ? n : null;
}

/**
 * Whether the exit is outside an ASN the target asked for: true only when the lookup named the
 * exit's AS number and it is another. Enforced like the country: the exit is not served.
 */
export const exitAsnMismatch = (t: ResidentialTarget, place: ExitPlace | null | undefined): boolean =>
  t.asn != null && place?.asn != null && place.asn !== t.asn;

/** A place name compared whole: its ASCII slug, without a trailing " City" ("New York City" is
 *  New York, as ipinfo.io names it). Null when it has no ASCII form. */
const placeKey = (s: string): string | null => {
  const k = citySlug(s);
  return k && k.length > 4 && k.endsWith('city') ? k.slice(0, -4) : k;
};

/**
 * Whether the exit a lookup placed is in the target's state, city and ASN: true when
 * every asked field matched, false when one did not, null when nothing it can check
 * was asked (the mobile pool alone: a lookup names no carrier type), the lookup did
 * not say, the wanted name has no ASCII form to compare (the lookups name places in
 * English), or a state's name is not in the tables. Names are compared whole
 * (placeKey). A state or city outside is reported, and refused only with strict_target;
 * an ASN outside is refused (exitAsnMismatch).
 */
export function exitInTarget(t: ResidentialTarget, place: ExitPlace | null | undefined): boolean | null {
  const checks: Array<boolean | null> = [];
  if (t.asn != null) checks.push(place?.asn != null ? place.asn === t.asn : null);
  const where = placeInTarget(t, place);
  if (where !== undefined) checks.push(where);
  if (checks.includes(false)) return false;
  if (!checks.length || checks.includes(null)) return null;
  return true;
}

/** The state and city part of exitInTarget; undefined when neither was asked. */
function placeInTarget(t: ResidentialTarget, place: ExitPlace | null | undefined): boolean | null | undefined {
  const checks: Array<boolean | null> = [];
  if (t.city) {
    const want = placeKey(t.city), got = place?.city ? placeKey(place.city) : null;
    checks.push(want && got ? want === got : null);
  }
  if (t.state) {
    const name = subdivisionOf(t.state)?.name;
    const got = place?.region ? placeKey(place.region) : null;
    checks.push(got && name ? got === placeKey(name) || got === sub(t.state).toLowerCase() : null);
  }
  if (!checks.length) return undefined;
  if (checks.includes(false)) return false;
  return checks.includes(null) ? null : true;
}

/** Why an exit a lookup placed is not served: its AS number is not the one asked for, or
 *  (strict_target) the lookup placed it outside the state or city. Null when it is served. */
export function exitTargetRefusal(t: ResidentialTarget, place: ExitPlace | null | undefined): { code: 'proxy_exit_asn_mismatch' | 'proxy_exit_outside_target'; message: string } | null {
  if (exitAsnMismatch(t, place)) {
    return { code: 'proxy_exit_asn_mismatch', message: `the residential exit is in AS${place!.asn}, not AS${t.asn} as asked: the provider gave an exit outside the network. Create it again for another exit` };
  }
  if (t.strict_target && placeInTarget(t, place) === false) {
    const got = [place?.city, place?.region].filter(Boolean).join(', ') || 'elsewhere';
    return { code: 'proxy_exit_outside_target', message: `the residential exit was placed in ${got}, outside ${describeTarget(t)} (strict_target): create it again for another exit, or leave strict_target off to take the provider's placement` };
  }
  return null;
}
