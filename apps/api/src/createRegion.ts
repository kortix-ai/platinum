// WHERE A CREATE THAT NAMES NO REGION LANDS, for GET /v1/me (`create_region`,
// `browser_create_region`, `image_create_region`).
//
// WHY
// api.platinum.dev is served from eu-west. An organization whose default template
// lives in us-east has every region-less sandbox create forwarded there
// (api/sandboxes.ts THE REGION OWNS THE CREATE). The TypeScript SDK learns where
// such creates land from a create's answer (packages/sdk-ts/src/regional.ts
// LEARNED CREATES), but a burst from a fresh process leaves before any answer:
// on Prod (2026-12-13, us-east, 100 concurrent creates) the control plane's
// create took 1,241 ms at p50 and the client waited 2,721 ms, the difference
// being the Atlantic hop. With this field the SDK asks once, before its first
// region-less create, and the whole burst goes to the region's own API host.
//
// WHAT IT ANSWERS: the decision the create paths make, from the same inputs.
//   create_region (POST /v1/sandboxes naming no region and no template, or the
//     default alias): the org's own default template (limits.org_overrides[org]
//     .defaultTemplate, resolveOrgDefaultTemplate), else the environment's
//     (defaultTemplateName), through the create's own template lookup; the
//     template's region, else this control plane's own (landingRegionFor). The
//     default image built here when neither exists lands here too. One case
//     differs: a create naming `pt-base` where PT_DEFAULT_TEMPLATE names another
//     template that is missing also tries a template called `pt-base`; this
//     answers for the create naming none (this control plane's region), which a
//     client of this host treats as "change nothing". A default template still
//     building is answered with its region; the create is refused (409) there
//     as it is here.
//   browser_create_region (POST /v1/browsers naming no region): the org's
//     default browser region (limits.org_overrides[org].browserRegion) when the
//     org may use it. Without one a browser lands by its template, which this
//     does not read: the field is left out.
//   image_create_region (POST /v1/sandboxes with an `image`, naming no region and
//     no template, and no other field that places a create): only while
//     flags.image_creates_follow_placement (or the org's
//     imageCreatesFollowPlacement override) moves such a create
//     (imageCreateRegion.ts): the region of the org's own default template, the
//     region every control plane forwards it to. Without the flag, or when the
//     rule leaves the create where it is received (no default template of the
//     org's own, a region it may not use, a sandbox-scoped key, an in-process or
//     already forwarded caller), the field is left out: such a create lands on
//     whichever control plane takes it, so no one region can be named. The
//     TypeScript SDK sends its region-less image creates to this region's host,
//     naming it, only while the field is there (packages/sdk-ts/src/regional.ts).
// Each is left out when it is not known: a deployment with no region at all, a
// region the org may not use (the create would be refused), a name that is not a
// configured public region, the bare operator token, a host or cache key (no
// sandbox creates of their own), or a read that fails or takes longer than CREATE_REGION_READ_MS.
// Left out, a client does what it did before the field existed.
//
// COST: config reads from the in-memory cache, and at most two template reads
// through the create's own 5 s lookup cache (templateLookup.ts), the same reads
// a create of that org makes; the image decision shares them (one lookup per
// name per answer). Never throws.
import type { AuthCtx } from './auth';
import { isCrossOrgActor } from './api/_helpers';
import { browserRegionFor, orgDefaultTemplate, orgMayUseRegion } from './config';
import { PT_REGION } from './cpRegion';
import { defaultTemplateName, resolveOrgDefaultTemplate, withoutGpuTemplate } from './defaultTemplate';
import { isPublicRegion, landingRegionFor, normalizeToPublicRegion } from './regions';
import { lookupTemplate } from './templateLookup';
import { imageCreateRegion } from './imageCreateRegion';
import { scopedSandboxIds } from './sandboxScope';
import type { PlacementCaller } from './vol/defaultRegion';

/** How long GET /v1/me waits for the template reads before it answers without the fields. */
export const CREATE_REGION_READ_MS = 500;

type TemplateRow = { id: string; orgId: string | null; state: string; name?: string; region?: string | null };

export interface CreateRegionDeps {
  /** The create's template lookup: own-org row first, then a global one; ready or building only. */
  lookup: (key: string, auth: AuthCtx) => Promise<TemplateRow | null | undefined>;
  /** This control plane's region (PT_REGION); '' on a single-region deployment. */
  cpRegion: string;
  /** How long the reads may take. */
  readMs: number;
  /** imageCreateRegion: where an image create naming no region is forwarded, or null (default: the real one). */
  imageRegion?: typeof imageCreateRegion;
}

const DEFAULTS: CreateRegionDeps = { lookup: lookupTemplate, cpRegion: PT_REGION, readMs: CREATE_REGION_READ_MS, imageRegion: imageCreateRegion };

export interface CreateRegions {
  create_region?: string;
  browser_create_region?: string;
  image_create_region?: string;
}

/** The smallest image create body that names no region, no template and nothing else that places it. */
const NEUTRAL_IMAGE_CREATE = Object.freeze({ image: Object.freeze({}) });

/** The region an image create naming no region is made in when the org's placement moves it
 *  (imageCreateRegion.ts), or null: then it lands on the control plane that takes it. */
export async function imageCreateRegionOf(auth: AuthCtx, caller: PlacementCaller, given: Partial<CreateRegionDeps> = {}): Promise<string | null> {
  const deps = { ...DEFAULTS, ...given };
  // A deployment with no region of its own never moves a create (regionalCreate serves every one here).
  if (!deps.cpRegion) return null;
  // A sandbox-scoped key's creates stay in this region (imageCreateRegion.ts boundHere).
  if (scopedSandboxIds(auth.scopes).length > 0) return null;
  const region = await (deps.imageRegion ?? imageCreateRegion)(caller, NEUTRAL_IMAGE_CREATE, (key) => deps.lookup(key, auth));
  return usable(auth.orgId, region) ? region : null;
}

/** Whether `region` is one a create of this org would be placed in, not refused for. */
function usable(orgId: string, region: string | null): region is string {
  return !!region && isPublicRegion(region) && orgMayUseRegion(orgId, region);
}

/** The region a sandbox create naming no region and no template lands in, or null. */
export async function sandboxCreateRegion(auth: AuthCtx, given: Partial<CreateRegionDeps> = {}): Promise<string | null> {
  const deps = { ...DEFAULTS, ...given };
  const lookup = (key: string) => deps.lookup(key, auth);
  const own = await resolveOrgDefaultTemplate(auth.orgId, orgDefaultTemplate(auth.orgId), lookup);
  const row = own ?? withoutGpuTemplate(await lookup(defaultTemplateName()));
  const tpl = row && (row.state === 'ready' || row.state === 'building') ? row : null;
  const landing = landingRegionFor(normalizeToPublicRegion(tpl?.region ?? null), deps.cpRegion);
  return usable(auth.orgId, landing) ? landing : null;
}

/** The region a browser create naming no region lands in, when the org has a default browser region. */
export function browserCreateRegion(auth: AuthCtx): string | null {
  const preset = browserRegionFor(auth.orgId);
  return usable(auth.orgId, preset) ? preset : null;
}

/** The fields for GET /v1/me, each only when known. Never throws, and never
 *  holds the answer longer than `deps.readMs`. `caller` is the request as
 *  placement sees it (imageCreateCallerOf); without it no image_create_region. */
export async function createRegionsFor(auth: AuthCtx, given: Partial<CreateRegionDeps> = {}, caller?: PlacementCaller): Promise<CreateRegions> {
  const base = { ...DEFAULTS, ...given };
  // One template read per name for both decisions: they ask for the same default template.
  const memo = new Map<string, ReturnType<CreateRegionDeps['lookup']>>();
  const deps: CreateRegionDeps = { ...base, lookup: (key, a) => {
    let p = memo.get(key);
    if (!p) { p = base.lookup(key, a); memo.set(key, p); }
    return p;
  } };
  if (!auth?.orgId || (auth.role !== 'org' && auth.role !== 'admin') || isCrossOrgActor(auth)) return {};
  const out: CreateRegions = {};
  try {
    const browser = browserCreateRegion(auth);
    if (browser) out.browser_create_region = browser;
  } catch { /* left out */ }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), deps.readMs); });
    // Each read on its own clock: a slow one leaves out its own field, never the other.
    const image = caller ? imageCreateRegionOf(auth, caller, deps).catch(() => null) : Promise.resolve(null);
    const [sandbox, imageRegion] = await Promise.all([
      Promise.race([sandboxCreateRegion(auth, deps).catch(() => null), late]),
      Promise.race([image, late]),
    ]);
    if (sandbox) out.create_region = sandbox;
    if (imageRegion) out.image_create_region = imageRegion;
  } catch { /* left out */ } finally {
    clearTimeout(timer);
  }
  return out;
}
