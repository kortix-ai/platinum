// What one org may see of the runtimes. celld is not safe for hostile
// multi-tenant use (runtimes.ts), so the `cell` runtime and its Workers are
// granted org by org: cellRuntimeEnabled (flags.cell_runtime_enabled, or the
// org's `cell` override) is the one question, asked here for the routes.
import { cellRuntimeEnabled } from './config';
import { storageIsHostManaged } from './cellStorage';
import { listRuntimes, type RuntimeDef } from './runtimes';

/** GET /v1/runtimes: a runtime the org cannot create is not listed. */
export function orgRuntimes(orgId: string | null | undefined): RuntimeDef[] {
  return listRuntimes().filter((r) => !storageIsHostManaged(r.key) || cellRuntimeEnabled(orgId));
}

/** /v1/workers: off for the org, the namespace is an unknown path (404). */
export const workersGate = (c: any, next: any) =>
  cellRuntimeEnabled(c.get('auth')?.orgId) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404);
