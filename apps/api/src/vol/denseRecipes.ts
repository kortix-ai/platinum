// Dense recipes (a recipe of up to 32768 spans instead of 4096): the host that
// writes one is gated here. A host without the reader (heartbeat
// volRecipeSpansV < 1) rejects such a recipe, and a volume moves between
// hosts, so the control plane tells mounts they may write dense recipes
// (policy.denseRecipes) only while every host that can mount volumes in its
// regions advertises the reader. Otherwise a commit's recipes stay within 4096
// spans. A host that is down still counts: it may come back on its old build.
import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { myDatacenters } from '../regions';

/** The volRecipeSpansV a host advertises once it reads recipes of up to 32768 spans. */
export const VOL_RECIPE_SPANS_V = 1;

/** The heartbeat's volRecipeSpansV of a host row (hosts.metadata), 0 when absent. */
export function hostRecipeSpansV(host: { metadata?: unknown } | null | undefined): number {
  const v = Number((host?.metadata as Record<string, unknown> | null | undefined)?.volRecipeSpansV ?? 0);
  return Number.isFinite(v) ? v : 0;
}

type GateHost = { state?: string | null; volV?: number | null; metadata?: unknown };

/**
 * Whether every host that can mount volumes reads dense recipes. Hosts that
 * are removed or disabled, or that never mount volumes (volV 0), are not
 * counted; no such host at all is not evidence, so false.
 */
export function allHostsReadDenseRecipes(rows: GateHost[]): boolean {
  const counted = rows.filter((h) => h.state !== 'removed' && h.state !== 'disabled' && Number(h.volV ?? 0) >= 1);
  return counted.length > 0 && counted.every((h) => hostRecipeSpansV(h) >= VOL_RECIPE_SPANS_V);
}

let allowed = false;
let timer: ReturnType<typeof setInterval> | null = null;

/** Read by mountPolicy: the last answer of the refresh; false until the first one. */
export function denseRecipesAllowed(): boolean { return allowed; }

/** Tests: set the answer without the database. */
export function setDenseRecipesAllowed(v: boolean): void { allowed = v; }

/**
 * The gate reads one heartbeat key of each host. It used to read the whole
 * hosts.metadata (~110 KB per prod host, mostly templatePresence) every 15 s:
 * ~740 KB a refresh, ~50 KB/s of billed PlanetScale egress, 9% of the control
 * plane's (prod 2026-11-05, [db.egress]). The row keeps the shape
 * hostRecipeSpansV reads, with that key alone in it.
 */
export async function refreshDenseRecipes(): Promise<boolean> {
  const dcs = myDatacenters();
  const rows = await db.execute(sql`
    SELECT h.state, h.vol_v AS "volV",
           jsonb_build_object('volRecipeSpansV', h.metadata->'volRecipeSpansV') AS metadata
      FROM hosts h
     WHERE h.state NOT IN ('removed', 'disabled')
       AND ${dcs ? sql`h.region = ANY(ARRAY[${sql.join(dcs.map((d) => sql`${d}`), sql`, `)}]::text[])` : sql`true`}
  `) as GateHost[];
  allowed = allHostsReadDenseRecipes(rows);
  return allowed;
}

/** Keep the answer fresh. A failed refresh closes the gate. */
export function startDenseRecipeGate(everyMs = 15_000): void {
  if (timer) return;
  const tick = () => { refreshDenseRecipes().catch(() => { allowed = false; }); };
  tick();
  timer = setInterval(tick, everyMs);
  timer.unref();
}
