// What a sandbox with GPUs may do (docs: DEPLOY.md, GPU support).
//
// A GPU is a whole PCI device handed to one VM by its host (host-agent gpu.go).
// Its state lives in the device, so nothing that saves, copies or moves a
// running VM's memory can carry it. Such a sandbox stops without memory, its
// next start is a cold boot of the kept disk that claims a GPU again, and every
// route that needs a memory image refuses it here, before anything changes.
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { hosts } from './db/schema';
import { gpuModelsOf, gpuTypeGate, hostGpus } from './gpuModels';
import { resolveRegionToDatacenters } from './regions';
import { pgTextArray } from './scheduler';

type Sbx = { orgId: string; gpus?: number | null };

/** Does the org have GPU access? The one switch: POST /internal/admin/orgs/:id/gpu-enabled. */
async function gpuEnabled(orgId: string): Promise<boolean> {
  const [row] = (await db.execute(sql`
    SELECT COALESCE((metadata->>'gpuEnabled')::boolean, false) AS on FROM bauth_organization WHERE id = ${orgId} LIMIT 1`)) as any[];
  return !!row?.on;
}

/**
 * The answer to a boot with GPUs for an org without access, or null. Asked by
 * every route that boots one, not only create: an org switched off keeps what
 * is running and starts nothing. `bypass`: the admin token creates anywhere.
 */
export async function gpuAccessRefusal(sbx: Sbx, bypass = false) {
  if (!((sbx.gpus ?? 0) > 0) || bypass || await gpuEnabled(sbx.orgId)) return null;
  return {
    error: 'GPUs are not enabled for this organization. Contact support to turn them on.',
    code: 'gpu_not_enabled', requested_gpus: sbx.gpus,
  } as const;
}

/** The 409 body of an operation a sandbox with GPUs cannot do, or null. `instead`: what does work. */
export function gpuUnsupported(sbx: Pick<Sbx, 'gpus'>, what: string, instead: string) {
  if (!((sbx.gpus ?? 0) > 0)) return null;
  return {
    error: `${what} is not available for a sandbox with a GPU: a GPU's state cannot be saved or copied. ${instead}`,
    code: 'gpu_unsupported', gpus: sbx.gpus,
  } as const;
}

/**
 * The 400 body of a create naming a type no host it may use hands out, or null.
 * Such a create would never find room, however long it waited; one whose hosts
 * are all busy, or down, gets the scheduler's retryable 503 instead.
 */
export async function gpuTypeRefusal(type: string, region: string | null, pools: string[]) {
  const dcs = resolveRegionToDatacenters(region);
  const rows = (await db.execute(sql`
    SELECT metadata, (true${gpuTypeGate(1, type, sql`metadata`)}) AS serves
      FROM (SELECT jsonb_build_object('gpus', metadata->'gpus') AS metadata FROM ${hosts}
             WHERE state NOT IN ('installing', 'verifying', 'gone') AND jsonb_typeof(metadata->'gpus') = 'array'
               AND pool = ANY(${pgTextArray(pools)}::text[])
               AND ${dcs ? sql`region = ANY(${pgTextArray(dcs)}::text[])` : sql`true`}) h`)) as unknown as Array<{ metadata: unknown; serves: boolean }>;
  if (rows.some((r) => r.serves)) return null;
  const fleet = rows.map((r) => hostGpus(r.metadata) ?? []);
  const mixed = fleet.some((gpus) => gpus.some((g) => gpuModelsOf(type).includes(g.model)));
  const types = fleet.map((gpus) => [...new Set(gpus.map((g) => g.type))]).filter((t) => t.length === 1).flat();
  return {
    error: mixed
      ? `gpu_type '${type}' is only on hosts that mix GPU models, where a sandbox cannot be promised one of them. Omit gpu_type to take any GPU.`
      : `no host this sandbox may run on has a GPU of gpu_type '${type}'`,
    code: 'gpu_type_unavailable', gpu_type: type, valid_gpu_types: [...new Set(types)].sort(),
  } as const;
}
