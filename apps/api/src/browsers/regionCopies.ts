// Every region keeps its own copy of the current browser templates.
//
// A template is built in one region, into that region's bucket, and a host materializes only from
// its own region's bucket (templateResidency.ts). The browser templates are built in the home
// region, so until someone copies them, a browser created in another region (Kortix runs its agents
// in us-east) is refused with 409 template_not_resident, and the create that is refused is what
// starts the copy. After every recipe change (a new template name) that repeats: the first browsers
// of each region fail while gigabytes of chunks cross the ocean.
//
// So each region's leader asks for the copy itself, at boot and every REGION_COPY_INTERVAL_MS while
// Browsers are on, for every kind's current template that is built and ready. requestResidency
// queues one background copy per template and region and backs off a failed one; a template already
// here costs one read. Once the copy lands, this region's seed baker warms it like any template here.
// Inert on a single-bucket deployment, where every template is resident everywhere.
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db } from '../db/client';
import { templates } from '../db/schema';
import { K, cfgBool } from '../config';
import { PT_REGION } from '../cpRegion';
import { publicRegionForDatacenter } from '../regions';
import { residencyFor, requestResidency, type Residency, type TemplateLike } from '../templateResidency';

export const REGION_COPY_INTERVAL_MS = 10 * 60_000;
const FIRST_PASS_MS = 15_000;

type Deps = {
  names?: string[];
  region?: string | null;
  residency?: (tpl: TemplateLike, region: string) => Promise<Residency>;
  request?: (tpl: TemplateLike, r: Extract<Residency, { resident: false }>) => string;
};

/** One pass: what each current browser template's residency in this region was, and what was done. */
export async function copyBrowserTemplatesHere(deps: Deps = {}): Promise<Array<{ name: string; outcome: string }>> {
  if (!cfgBool(K.BROWSERS_ENABLED)) return [];
  const region = deps.region !== undefined ? deps.region : publicRegionForDatacenter(PT_REGION);
  if (!region) return [];
  const names = deps.names ?? Object.values((await import('./image')).BROWSER_KINDS).map((k) => k.template);
  if (!names.length) return [];
  const rows = await db.select({
    id: templates.id, name: templates.name, manifestS3Key: templates.manifestS3Key,
    manifestS3Bucket: templates.manifestS3Bucket, region: templates.region,
  }).from(templates).where(and(isNull(templates.orgId), eq(templates.state, 'ready'), inArray(templates.name, names)));
  const residency = deps.residency ?? residencyFor;
  const request = deps.request ?? ((t, r) => requestResidency(t, r));
  const out: Array<{ name: string; outcome: string }> = [];
  for (const t of rows) {
    const tpl: TemplateLike = { id: t.id, manifestS3Key: t.manifestS3Key ?? null, manifestS3Bucket: t.manifestS3Bucket ?? null, region: t.region ?? null };
    const r = await residency(tpl, region);
    if (r.resident) { out.push({ name: t.name, outcome: 'resident' }); continue; }
    const outcome = request(tpl, r);
    out.push({ name: t.name, outcome });
    if (outcome === 'queued') console.log(`[browsers] template ${t.name} is not in ${region} yet: copying it here`);
    else if (outcome === 'unavailable') console.warn(`[browsers] template ${t.name} cannot be copied into ${region} (${r.state}): browsers created here are refused until it is`);
  }
  return out;
}

/** Each region's leader keeps the current browser templates copied here (see the top of this file). */
export function startBrowserTemplateCopies(isLeader: () => boolean): void {
  const pass = async () => {
    if (!isLeader()) return;
    try { await copyBrowserTemplatesHere(); }
    catch (e) { console.warn(`[browsers] template copy pass: ${(e as Error)?.message ?? e}`); }
  };
  setTimeout(pass, FIRST_PASS_MS).unref?.();
  setInterval(pass, REGION_COPY_INTERVAL_MS).unref?.();
}
