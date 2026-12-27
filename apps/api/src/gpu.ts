// EXPERIMENTAL GPU sandbox prototype (docs: DEPLOY.md, GPU support).
// Off by default via the existing admin-only organization gpuEnabled grant;
// not a hosted GPU offering. Do not add a second flag beside that grant.
//
// A GPU is a whole PCI device handed to one VM by its host (host-agent gpu.go).
// Its state lives in the device, so nothing that saves, copies or moves a
// running VM's memory can carry it. Such a sandbox stops without memory, its
// next start is a cold boot of the kept disk that claims a GPU again, and every
// route that needs a memory image refuses it here, before anything changes.
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { hosts } from './db/schema';
import { gpuModelsOf, hostGpus, hostServesGpuType } from './gpuModels';
import { GPU_TEMPLATE_NAME } from './gpuTemplate';
import { resolveRegionToDatacenters } from './regions';
import { pgTextArray } from './scheduler';

/** The most vCPUs, and the most RAM on a disk that is a host file, a sandbox without GPUs can have. */
export const CPU_MAX_WITHOUT_GPU = 16;
export const RAM_MAX_MB_WITHOUT_GPU = 32768;

/** The commands that boot a sandbox with GPUs; the other boots are refused here. */
export const GPU_BOOT_OPS: readonly string[] = ['sandbox.create', 'sandbox.start', 'sandbox.resume', 'sandbox.restore_from_backup', 'sandbox.resize_boot'];

type Sbx = { orgId: string; gpus?: number | null };

/** EXPERIMENTAL feature metadata: gpuEnabled defaults off (absent/false).
 * The one opt-in: POST /internal/admin/orgs/:id/gpu-enabled {"enabled":true}.
 * Read by boot admission and mirrored in /v1/auth/me features.gpuEnabled. */
async function gpuEnabled(orgId: string): Promise<boolean> {
  const [row] = (await db.execute(sql`
    SELECT COALESCE(metadata->>'gpuEnabled' = 'true', false) AS on FROM bauth_organization WHERE id = ${orgId} LIMIT 1`)) as any[];
  return !!row?.on;
}

/**
 * gpuAccessRefusal's question about the sandbox row `s` of a query: true for one without GPUs, or whose org has
 * access. For a pass that reads a page of rows: asked after the LIMIT, the refused ones fill every page and those
 * behind them never get a turn. A sandbox without GPUs answers from its own row and reads nothing else.
 */
export const gpuBootAllowedSql = () => sql`(s.gpus = 0 OR EXISTS (
         SELECT 1 FROM bauth_organization o WHERE o.id = s.org_id AND o.metadata->>'gpuEnabled' = 'true'))`;

/**
 * Whether rows of a template list are for `orgId`: a global GPU template (`cuda`, `cuda-pytorch-...`, gpuTemplate.ts)
 * is listed only to an org with access. An org's own templates, whatever their name, are always its to see.
 */
export const gpuTemplateListedSql = (orgId: string) => sql`(NOT (org_id IS NULL AND name ~* ${GPU_TEMPLATE_NAME.source})
  OR EXISTS (SELECT 1 FROM bauth_organization o WHERE o.id = ${orgId} AND o.metadata->>'gpuEnabled' = 'true'))`;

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

/** The 409 body of a create with GPUs and no template, where no template with the driver is ready. */
export const GPU_TEMPLATE_UNAVAILABLE = {
  error: 'No GPU template is ready here, so nothing was started: a sandbox from the usual default would hold a GPU without its driver. '
    + 'Name a template with the NVIDIA driver in `template`, or ask the operator to publish cuda-pytorch.',
  code: 'gpu_template_unavailable',
} as const;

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
 * are all busy, or down, gets the scheduler's retryable 503 instead. `pinned`:
 * the one host a pinned template's sandbox can go to.
 */
export async function gpuTypeRefusal(type: string, at: { region: string | null; pools: string[]; pinned: string | null }) {
  const dcs = resolveRegionToDatacenters(at.region);
  const rows = (await db.execute(sql`
    SELECT metadata->'gpus' AS gpus FROM ${hosts}
     WHERE state NOT IN ('installing', 'verifying', 'gone')
       AND ${at.pinned ? sql`id = ${at.pinned}` : sql`pool = ANY(${pgTextArray(at.pools)}::text[])
       AND ${dcs ? sql`region = ANY(${pgTextArray(dcs)}::text[])` : sql`true`}`}`)) as unknown as Array<{ gpus: unknown }>;
  if (rows.some((r) => hostServesGpuType(r, type))) return null;
  const fleet = rows.map((r) => hostGpus(r) ?? []);
  const mixed = fleet.some((gpus) => gpus.some((g) => gpuModelsOf(type).includes(g.model)));
  const types = fleet.map((gpus) => [...new Set(gpus.map((g) => g.type))]).filter((t) => t.length === 1).flat();
  return {
    error: mixed
      ? `gpu_type '${type}' is only on hosts that mix GPU models, where a sandbox cannot be promised one of them. Omit gpu_type to take any GPU.`
      : `no host this sandbox may run on has a GPU of gpu_type '${type}'`,
    code: 'gpu_type_unavailable', gpu_type: type, valid_gpu_types: [...new Set(types)].sort(),
  } as const;
}
