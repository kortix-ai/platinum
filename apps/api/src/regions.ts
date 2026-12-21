// Public regions → internal datacenters. The top of the placement hierarchy:
//   public region (eu-west)  →  datacenters (eu-west, fr-par, nl-ams)  →  families
//   (per-DC CPU-compat groups)  →  hosts.
//
// Users pick a STANDARDIZED public region and NEVER see raw datacenter codes; a
// region maps to one-or-more DCs and the scheduler places on ANY of them with
// capacity, so a single DC running hot is invisible to users.
//
// The map is ADMIN-EDITABLE LIVE via app_config key `placement.regions`
// (K.REGIONS) in the generic admin Config panel — add a region, or move a
// datacenter between regions, with NO deploy. DEFAULT_REGIONS (in ./regionsDefault,
// a leaf module so config.ts can seed the default without a config↔regions import
// cycle) is the code fallback used when the key is unset or blanked to {}. Every
// helper below reads the live map through the config cache (a cheap Map lookup)
// and stays SYNCHRONOUS — the scheduler hot path is unchanged.
import { configuredPublicApiUrl } from './publicUrl';
import { DATACENTER_COUNTRIES, DEFAULT_REGIONS, type RegionDef } from './regionsDefault';
import { SUPPORTED_COUNTRIES } from './browsers/fingerprint';
import { cfgJson, K } from './config';
import { PT_REGION, PT_HOME_REGION, isHomeRegion } from './cpRegion';

// The datacenters THIS control plane's region owns, resolved from PT_REGION, or
// null = manage ALL hosts (single-region / legacy CP). Region-scoped singletons
// (reconciler, host-reachability probe) filter their host/sandbox queries through
// this so a US CP never probes/reaps/reschedules EU hosts and vice-versa. On a
// single-region deploy PT_REGION is unset → null → no filter → identical to today.
export function myDatacenters(): string[] | null {
  if (!PT_REGION) return null;
  // Empty/unknown resolution → null = manage ALL (fail-open), never an empty
  // list. An empty DC set would make regionScope() emit `= ANY(ARRAY[]::text[])`
  // which matches NOTHING — silently disabling this CP's reconciler/probe. A
  // mis-set PT_REGION (or a region blanked to datacenters:[]) must degrade to
  // "manage everything", the same as a single-region CP, not to "manage nothing".
  const dcs = resolveRegionToDatacenters(PT_REGION);
  return dcs && dcs.length ? dcs : null;
}

// The current map: the live app_config value, or the code default if unset/empty.
// The empty-object guard means an admin can't accidentally break ALL placement by
// blanking the key to {} — it falls back to DEFAULT_REGIONS.
function getRegions(): Record<string, RegionDef> {
  const m = cfgJson<Record<string, RegionDef>>(K.REGIONS);
  return m && typeof m === 'object' && Object.keys(m).length ? m : DEFAULT_REGIONS;
}

// Valid public region keys — for API validation + "unknown region" error messages.
export const regionKeys = (): string[] => Object.keys(getRegions());

// Every internal DC code that belongs to some public region.
const knownDatacenters = (): string[] =>
  [...new Set(Object.values(getRegions()).flatMap((r) => r.datacenters))];

export const isPublicRegion = (s: string): boolean =>
  Object.prototype.hasOwnProperty.call(getRegions(), s);
export const isKnownDatacenter = (s: string): boolean => knownDatacenters().includes(s);

// Resolve a requested region to the set of datacenter codes to place on:
//   public region        → its datacenters (fallback across them)
//   raw DC code (legacy)  → [that DC]            (existing template/sandbox pins)
//   null / empty / unknown→ null                 (anywhere — fail-open placement)
export function resolveRegionToDatacenters(input: string | null | undefined): string[] | null {
  if (!input) return null;
  const R = getRegions();
  if (R[input]) return R[input].datacenters;
  if (knownDatacenters().includes(input)) return [input];
  return null;
}

// Reverse map for API display: the public region a datacenter belongs to.
// Falls back to the DC code itself for an unmapped DC (never throws / hides it).
export function publicRegionForDatacenter(dc: string | null | undefined): string | null {
  if (!dc) return null;
  for (const [pub, def] of Object.entries(getRegions())) if (def.datacenters.includes(dc)) return pub;
  return dc;
}

// Accept a caller-supplied region (public or legacy DC) and normalize it to the
// PUBLIC region for scheduling/inheritance — so a template pinned to a DC gets
// fallback across its whole region. Unknown → null (anywhere). Used at create.
export function normalizeToPublicRegion(input: string | null | undefined): string | null {
  if (!input) return null;
  const R = getRegions();
  if (R[input]) return input;
  if (knownDatacenters().includes(input)) return publicRegionForDatacenter(input);
  return null;
}

export const listRegions = () =>
  Object.entries(getRegions()).map(([key, d]) => ({ key, label: d.label, datacenters: d.datacenters }));

/** The country of a datacenter or zone name: the DATACENTER_COUNTRIES prefix it is or starts
 *  with (nl-ams-2 is nl-ams). Null for a name that names no country (eu-west, eu-west-1). */
export function countryOfDatacenter(name: string | null | undefined): string | null {
  const n = typeof name === 'string' ? name.trim().toLowerCase() : '';
  if (!n) return null;
  for (const [prefix, cc] of Object.entries(DATACENTER_COUNTRIES)) {
    if (n === prefix || n.startsWith(`${prefix}-`)) return cc;
  }
  return null;
}

/** Where a host is: its datacenter tag (hosts.region) and zone. */
export type HostPlace = { region: string; zone?: string | null };

/**
 * The country a public region's sandboxes appear to be in when they use no proxy.
 *
 * The live map's egress_country when it names one (an override). Else from the hosts a create
 * there may land on, which the caller reads (`hosts`: those in the region's datacenters count,
 * each by its zone, else its datacenter tag); with none, from the region's datacenters as the map
 * lists them. One country across every one of them is the answer. Null when they disagree, when
 * any names no country, or for no region or an unknown one: a browser there keeps the US default.
 */
export function egressCountryForRegion(publicRegion: string | null | undefined, hosts: readonly HostPlace[] = []): string | null {
  if (!publicRegion) return null;
  const R = getRegions();
  if (!Object.hasOwn(R, publicRegion)) return null;
  // Admin-edited JSON: only a country the browser fingerprint supports counts as an override. A
  // write naming another is refused (config.ts validatePlacementRegions), but a stored value is never
  // judged at load, so one that is not usable here is skipped and the hosts decide.
  const set = R[publicRegion]?.egress_country;
  const override = typeof set === 'string' ? set.trim().toUpperCase() : '';
  if (SUPPORTED_COUNTRIES.includes(override)) return override;
  const dcs = R[publicRegion]?.datacenters;
  if (!Array.isArray(dcs) || !dcs.length) return null;
  const here = hosts.filter((h) => dcs.includes(h.region));
  const countries = new Set(here.length
    ? here.map((h) => countryOfDatacenter(h.zone) ?? countryOfDatacenter(h.region))
    : dcs.map((dc) => countryOfDatacenter(dc)));
  const [only] = countries;
  return countries.size === 1 && only ? only : null;
}

/** The bucket a public region's hosts materialize from, or null when the map
 *  does not say (single-bucket deployment, or an unknown region). See
 *  RegionDef.bucket and templateResidency.ts. */
export function bucketForRegion(publicRegion: string | null | undefined): string | null {
  if (!publicRegion) return null;
  const b = getRegions()[publicRegion]?.bucket?.trim();
  if (b) return b;
  // A control plane knows its OWN region's bucket without being told: it is
  // the bucket it writes to (PT_S3_BUCKET). The map only has to name buckets
  // for the OTHER regions, and a single-region deployment names none.
  if (publicRegion === publicRegionForDatacenter(PT_REGION)) return (process.env.PT_S3_BUCKET ?? '').trim() || null;
  // Likewise the HOME region's bucket, on a control plane outside it: that is
  // the peer store it replicates templates FROM (PT_S3_PEER_BUCKET).
  if (!isHomeRegion() && publicRegion === PT_HOME_REGION) return (process.env.PT_S3_PEER_BUCKET ?? '').trim() || null;
  return null;
}

/**
 * The API origin a client should use for a sandbox in `publicRegion`.
 *
 * WHY THIS EXISTS
 * api.platinum.dev is one anycast endpoint, and ~18 sandbox routes are pure DB
 * and correct from any control plane. But 14 routes plus the terminal
 * WebSocket, the preview gateway and the envd compat path DIAL THE HOST — and a
 * host may only be dialled by its own region's CP (invmAgent.ts). So a client
 * holding a sandbox needs to know which CP owns it.
 *
 * Two routing options were killed by measurement rather than opinion:
 *   - a cross-origin 307/308 STRIPS the Authorization header, so every SDK and
 *     the CLI would silently lose their bearer token
 *   - WebSocket clients refuse redirects outright (close 1002), so /terminal,
 *     the preview tunnel and Tabs would all break
 * Which leaves the server TELLING the client where to go, and the client
 * pinning its sandbox handle to that origin.
 *
 * Derived from PT_API_HOST (default api.platinum.dev) as
 * `<region>.<api-host>`. Returns the apex unchanged when the region is unknown
 * or when PT_REGIONAL_API is not enabled — so today every sandbox reports the
 * same api.platinum.dev it already uses, and the field is inert until the DNS
 * for a regional hostname actually exists. Turning it on before that would hand
 * clients an origin that does not resolve.
 */
// Every region key and datacenter name whose bucket this control plane can
// resolve, with that bucket. The SQL twin of bucketForRegion(publicRegionFor
// Datacenter(dc)) for selectors that must resolve a template's home bucket in
// the query (templateResidency.residencySql).
export function datacenterBuckets(): Array<{ dc: string; bucket: string }> {
  const out: Array<{ dc: string; bucket: string }> = [];
  for (const [pub, def] of Object.entries(getRegions())) {
    const bucket = bucketForRegion(pub);
    if (!bucket) continue;
    for (const dc of new Set([pub, ...def.datacenters])) out.push({ dc, bucket });
  }
  return out;
}

/** THE REGION A CREATE WILL ACTUALLY LAND IN.
 *
 *  `requested` is what the caller asked for, or what the template implies. When
 *  it is absent the sandbox does not land nowhere — it lands wherever the
 *  control plane serving the request places, which on a REGIONAL control plane
 *  is that control plane's own region. Anything deciding "may this caller be
 *  placed here" has to reason about that, not about the field, or omitting the
 *  field becomes the way around it.
 *
 *  Returns null only for a deployment with no region configured at all, which is
 *  every single-region install: there is nothing to gate and nothing changes.
 */
export function landingRegionFor(requested: string | null | undefined, cpRegion: string | null | undefined): string | null {
  if (requested) return requested;
  if (!cpRegion) return null;
  return publicRegionForDatacenter(cpRegion) ?? cpRegion;
}

/** The API origins the live region map names outright: hostnames of ours that no other setting knows. */
export const regionalApiOrigins = (): string[] =>
  Object.values(getRegions()).map((d) => d.api_origin?.trim()).filter((o): o is string => !!o);

export function apiOriginForRegion(publicRegion: string | null | undefined): string {
  // A single-region lane already publishes its reachable origin. Falling back
  // to Production here sends Development/Staging SDK handles (and their bearer
  // credentials) to the wrong environment after an otherwise successful create.
  // Regional mode retains its explicit map / apex contract: the node's public
  // URL may itself be regional and must not become the base for peer names.
  const configured = configuredPublicApiUrl()?.trim();
  if (process.env.PT_REGIONAL_API !== '1' && configured) {
    return new URL(configured).origin;
  }
  const apex = (process.env.PT_API_HOST ?? 'api.platinum.dev').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const scheme = process.env.PT_API_SCHEME ?? 'https';
  if (process.env.PT_REGIONAL_API !== '1') return `${scheme}://${apex}`;
  const def = publicRegion ? getRegions()[publicRegion] : undefined;
  if (!publicRegion || !def) return `${scheme}://${apex}`;
  // An explicit origin on the region wins over the derived hostname, so a
  // region can live on any hostname an operator chooses without a deploy.
  const explicit = def.api_origin?.trim().replace(/\/+$/, '');
  if (explicit) return explicit;
  return `${scheme}://${publicRegion}.${apex}`;
}
