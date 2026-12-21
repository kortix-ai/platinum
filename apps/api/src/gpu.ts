// What a sandbox with GPUs may do (docs: DEPLOY.md, GPU support).
//
// A GPU is a whole PCI device handed to one VM by its host (host-agent gpu.go).
// Its state lives in the device, so nothing that saves, copies or moves a
// running VM's memory can carry it. Such a sandbox stops without memory, its
// next start is a cold boot of the kept disk that claims a GPU again, and every
// route that needs a memory image refuses it here, before anything changes.
import { sql } from 'drizzle-orm';
import { db } from './db/client';

/** The most vCPUs, and the most RAM on a disk that is a host file, a sandbox without GPUs can have. */
export const CPU_MAX_WITHOUT_GPU = 16;
export const RAM_MAX_MB_WITHOUT_GPU = 32768;

type Sbx = { orgId: string; gpus?: number | null };

/** Does the org have GPU access? The one switch: POST /internal/admin/orgs/:id/gpu-enabled. */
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
