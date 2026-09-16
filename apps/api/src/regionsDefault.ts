// Default public↔datacenter map — the code baseline that both `regions.ts` (as
// its fallback) and `config.ts` (as the `placement.regions` REGISTRY default)
// build on. It lives in its OWN leaf module (zero imports) on purpose: config.ts
// needs this value at module-eval time to seed the default, and regions.ts needs
// it as a fallback while ALSO importing config.ts for the live value — putting the
// const here is what keeps config ↔ regions from forming an import cycle.
//
// Editing regions in production happens LIVE via app_config (K.REGIONS), not here.
// This is only the code default / safety fallback.
export interface RegionDef {
  label: string;
  datacenters: string[]; // internal DC codes (hosts.region values)
  /** The API origin clients should pin a sandbox in this region to, e.g.
   *  `https://us-east.api.platinum.dev`. Optional: absent, regions.ts derives
   *  `<region>.<PT_API_HOST>` once PT_REGIONAL_API=1. Admin-editable live like
   *  the rest of the map, so a region's hostname is never a deploy. */
  api_origin?: string;
  /** The object-storage bucket this region's hosts materialize from (their
   *  PT_S3_BUCKET). Optional: absent means "the same bucket as everywhere",
   *  i.e. a single-bucket deployment, and the template residency gate stays
   *  inert. Set it per region once a second region has its own bucket, so the
   *  create path can refuse a placement the host could not materialize. */
  bucket?: string;
}

// Launch set — the public-region PRESETS. A caller picks a preset (eu-west now,
// us-east once US hosts exist); the scheduler places on any datacenter the preset
// pools, with automatic fallback. Each preset lists ITS OWN key first so a host
// can register with the region preset directly (the installer default) — the two
// bare DC codes that follow (fr-par = the EU dev box, nl-ams = the prod cluster,
// Scaleway AMS-2) are RETAINED only so already-registered hosts keep matching;
// new hosts just tag `eu-west`. Callers never see a raw DC code — GET /v1/regions
// and the admin host list both surface the preset. `us-east` resolves to itself
// and stays HIDDEN by GET /v1/regions until a US host joins: it's the ready-to-arm
// preset for the EU→US expansion. Edit LIVE in prod via app_config (K.REGIONS),
// not here — this is only the code default / safety fallback.
export const DEFAULT_REGIONS: Record<string, RegionDef> = {
  'eu-west': { label: 'EU West', datacenters: ['eu-west', 'fr-par', 'nl-ams'] },
  'us-east': { label: 'US East', datacenters: ['us-east'] },
};
