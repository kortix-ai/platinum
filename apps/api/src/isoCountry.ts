// ISO 3166-1 alpha-2: the country codes a residential exit (network.residential_proxy)
// and a browser proxy (browsers/proxy.ts) may name. Two letters is not enough: `uk`
// is not a code (the United Kingdom is `gb`), and the residential provider targets
// by ISO code, so a request is checked against the assigned list before it is
// stored or sent anywhere.
//
// A static list, no dependency: the 249 officially assigned codes, the same set as
// tzdata's iso3166.tab. Pure on purpose, like residentialProxy.ts: api/network.ts
// imports it, and modules whose tests mock the db import network.ts.

const ASSIGNED = (
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ '
  + 'BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ '
  + 'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ '
  + 'DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR '
  + 'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU '
  + 'ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ '
  + 'LA LB LC LI LK LR LS LT LU LV LY '
  + 'MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ '
  + 'NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA '
  + 'RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ '
  + 'TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ '
  + 'VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'
).split(' ');

/** Every assigned ISO 3166-1 alpha-2 code, upper case. */
export const ISO_COUNTRY_CODES: ReadonlySet<string> = new Set(ASSIGNED);

/** Two letters people send for a country whose code is different. */
const MEANT: Readonly<Record<string, string>> = { UK: 'GB' };

/** Whether `code` is an assigned ISO 3166-1 alpha-2 code, in any case. */
export function isIsoCountry(code: string): boolean {
  return ISO_COUNTRY_CODES.has(code.toUpperCase());
}

/**
 * Why `code` is not a country code, as the tail of a 400 message; null when it is
 * one. A known mix-up names the code meant, in the case the caller wrote:
 * `uk` -> use "gb", `UK` -> use "GB".
 */
export function isoCountryProblem(code: string): string | null {
  const cc = code.toUpperCase();
  if (ISO_COUNTRY_CODES.has(cc)) return null;
  const meant = MEANT[cc];
  const quoted = JSON.stringify(code);
  if (meant) {
    const hint = code === code.toLowerCase() ? meant.toLowerCase() : meant;
    return `${quoted} is not an ISO 3166-1 alpha-2 country code: use "${hint}" for the United Kingdom`;
  }
  return `${quoted} is not an assigned ISO 3166-1 alpha-2 country code`;
}
