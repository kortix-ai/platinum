// Recreate a stopped cell from the runner template a new cell would get today,
// keeping what makes it the same cell: its id (so its preview URLs and their
// tokens), its org, its Worker and its env.
//
// WHY. A cell's rootfs is a cache. Everything that matters lives in its fleet's
// folder of the bucket (orgs/<org>/workers/<worker>/): the deployment, every
// Durable Object, the leases. What the rootfs DOES decide is which celld runs:
// the binary and its boot and stop scripts come from the template. A cell keeps
// the template it was created from for good, because a stop is disk-only and a
// start boots that same disk again (pause.go). So a celld fix reached a cell
// only through a new sandbox, with a new id, new preview URLs and new tokens.
//
// Prod 2026-11-14: its one cell, platinum-demo, still ran stock celld 0.6.2
// after #3333 pinned the fork (kortix-ai/celld v0.6.3-pt.1) that puts celld's
// operator API behind a host token. The global pt-celld could not be rebuilt
// under it either: DELETE refuses a template a sandbox pins (template_in_use).
//
// HOW. The boot the reconciler gives a cell lost with its host
// (recreateHostManagedReaped): a sandbox.create for the SAME id, from a
// template's rootfs, carrying the cell's runtime, org and Worker so the host
// scopes its storage to the fleet (cell_s3_gateway.go). On the host that holds
// the stopped disk, nothing is running, so the create proceeds and re-clones the
// template over that disk (create_admit.go). Placement follows the Worker: the
// host its live cells run on (workerFleetHost.ts), else the cell's own last
// host, else anywhere that fits.
//
// WHICH TEMPLATE. The one POST /v1/sandboxes gives a new cell of this org: the
// first allowlisted runner name, the org's own row ahead of a global one, ready,
// newest (the order of templateLookup.ts). It may be the cell's current
// template. A fresh boot of the same image is a fair ask for a cell whose disk
// is wedged, and the answer says which it was.
//
// WHAT IT REFUSES:
//   - anything but a cell, because a microVM's disk is its data;
//   - a cell that is not stopped. A stop hands its objects off to the bucket,
//     and a running node must not be re-cloned under itself;
//   - a cell below the template's minimum shape, as create would refuse it,
//     because a cell cannot be resized.
import { eq, sql } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes, templates } from './db/schema';
import { cellTemplateAllowlist, storageIsHostManaged } from './cellStorage';
import { enqueueHostCommand } from './hostCommandPolicy';
import { createEnvPayload } from './hostCommandEnv';
import { poolPlacementOf, poolTiers } from './hostPools';
import { normalizeToPublicRegion } from './regions';
import { releaseCapacity, requiredSecretPolicyVForSandbox, schedule, scheduleOnHost, writeWithVsockCid } from './scheduler';
import { workerFleetHost } from './workerFleetHost';

/** States a cell may be recreated from: nothing of it is running. */
export const CELL_RECREATABLE_STATES: ReadonlySet<string> = new Set(['stopped', 'failed-start']);

/** The fields of a sandbox row a recreate reads. */
export type CellRecreateSource = {
  id: string;
  orgId: string;
  hostId: string | null;
  templateId: string | null;
  runtime: string | null;
  worker: string | null;
  state: string;
  cpu: number;
  ramMb: number;
  diskGb: number;
  gpus: number | null;
  gpuType: string | null;
  region: string | null;
  envVars: Record<string, string> | null;
  pool?: string | null;
  poolFallback?: string | null;
};

export type CellRecreateRefusal = {
  ok: false;
  status: 400 | 409 | 501 | 503;
  body: { error: string; code: string } & Record<string, unknown>;
};

export type CellRecreateResult =
  | { ok: true; hostId: string; templateId: string; templateName: string; previousTemplateId: string | null }
  | CellRecreateRefusal;

const refuse = (
  status: CellRecreateRefusal['status'], code: string, error: string, extra: Record<string, unknown> = {},
): CellRecreateRefusal => ({ ok: false, status, body: { error, code, ...extra } });

class CellRecreateRaced extends Error {}

/**
 * The runner template POST /v1/sandboxes gives a new cell of `orgId`: the first
 * allowlisted name, ready, newest; the platform's global row ahead of the
 * org's own. An org row is used only where no global runner exists (Dev builds
 * its runners per org): anywhere else it would be an image any member who can
 * build templates chose, booted as celld (see the create path).
 */
export async function currentCellRunnerTemplate(orgId: string, dbh: any = db): Promise<CellRunnerTemplate | null> {
  const name = cellTemplateAllowlist()[0];
  if (!name) return null;
  // The columns a recreate reads, not the row: a full template row carries
  // build_logs (dbEgress.guard.test.ts).
  const [row] = await dbh.select(CELL_RUNNER_TEMPLATE_COLUMNS).from(templates)
    .where(sql`LOWER(${templates.name}) = LOWER(${name}) AND ${templates.state} = 'ready'
               AND (${templates.orgId} = ${orgId} OR ${templates.orgId} IS NULL)`)
    .orderBy(sql`CASE WHEN ${templates.orgId} IS NULL THEN 0 ELSE 1 END`, sql`${templates.createdAt} DESC`)
    .limit(1);
  return (row ?? null) as CellRunnerTemplate | null;
}

const CELL_RUNNER_TEMPLATE_COLUMNS = {
  id: templates.id, name: templates.name, region: templates.region,
  kernelPath: templates.kernelPath, rootfsPath: templates.rootfsPath, guestKernel: templates.guestKernel,
  defaultCpu: templates.defaultCpu, defaultRamMb: templates.defaultRamMb, defaultDiskGb: templates.defaultDiskGb,
  hostId: templates.hostId, manifestS3Key: templates.manifestS3Key, manifestS3Bucket: templates.manifestS3Bucket,
  totalSizeBytes: templates.totalSizeBytes,
};

export type CellRunnerTemplate = {
  id: string; name: string; region: string | null;
  kernelPath: string | null; rootfsPath: string | null; guestKernel: string | null;
  defaultCpu: number | null; defaultRamMb: number | null; defaultDiskGb: number | null;
  hostId: string | null; manifestS3Key: string | null; manifestS3Bucket: string | null; totalSizeBytes: number | null;
};

/**
 * What a host needs to boot a runner it does not have yet. A fresh boot of a
 * cell lands on whatever host fits, and a runner is usually NOT there: it was
 * built on one host and chunked to S3. Without the manifest the host can only
 * stat the rootfs path, and failed every such boot "template rootfs ... missing
 * on this host (not built here)" (Dev 2026-11-15: every recreate onto a freshly
 * built runner). With it, the host fetches the bytes, and its ETag sidecar
 * (cas.Materializer.Fresh) also refuses a stale copy left at the same
 * name-derived path by a retired runner. Same fields create sends (sandboxes.ts).
 */
export function runnerFetchPayload(t: Pick<CellRunnerTemplate, 'manifestS3Key' | 'manifestS3Bucket' | 'totalSizeBytes'>) {
  return {
    manifestS3Key: t.manifestS3Key ?? undefined,
    manifestS3Bucket: t.manifestS3Bucket ?? undefined,
    totalSizeBytes: t.totalSizeBytes ?? undefined,
  };
}

/** A runner never chunked to S3 exists only on the host that built it: it boots there or nowhere (create pins it the same way). */
export function runnerBuiltOnlyOn(t: Pick<CellRunnerTemplate, 'hostId' | 'manifestS3Key'>): string | null {
  return t.hostId && !t.manifestS3Key ? t.hostId : null;
}

/**
 * Re-place `sbx` and queue its fresh boot. The row moves to 'provisioning' on
 * the chosen host with the new template in the same transaction as the command,
 * so a caller sees either the stopped cell or the recreate, never half of it.
 */
export async function recreateCell(sbx: CellRecreateSource): Promise<CellRecreateResult> {
  if (!storageIsHostManaged(sbx.runtime ?? '')) {
    return refuse(501, 'runtime_capability_unsupported',
      `recreate boots a cell's runner template again, which is safe only because a cell's disk is a cache; a ${sbx.runtime ?? 'microvm'} sandbox's disk is its data`,
      { runtime: sbx.runtime, capability: 'recreate' });
  }
  if (!sbx.worker) {
    return refuse(409, 'cell_without_worker', 'this cell serves no Worker, so there is no fleet to boot it into');
  }
  if (!CELL_RECREATABLE_STATES.has(sbx.state)) {
    return refuse(409, 'sandbox_not_stopped',
      'stop the cell first: a stop hands its objects off to the bucket, and recreate boots a fresh disk',
      { state: sbx.state });
  }
  const tpl = await currentCellRunnerTemplate(sbx.orgId);
  if (!tpl) {
    return refuse(409, 'cell_runner_template_missing',
      `no ready ${cellTemplateAllowlist()[0] ?? 'runner'} template for this organization to boot the cell from`);
  }
  const region = normalizeToPublicRegion(sbx.region);
  const tplRegion = normalizeToPublicRegion(tpl.region);
  if (region && tplRegion && region !== tplRegion) {
    return refuse(409, 'template_region_mismatch',
      `the ${tpl.name} template a new cell would get is in ${tplRegion}, and this cell is in ${region}`,
      { template: tpl.name, template_region: tplRegion, region });
  }
  const minimums: Array<[string, number, number | null]> = [
    ['cpu', sbx.cpu, tpl.defaultCpu], ['ram_mb', sbx.ramMb, tpl.defaultRamMb], ['disk_gb', sbx.diskGb, tpl.defaultDiskGb],
  ];
  for (const [field, have, min] of minimums) {
    if (min && have < min) {
      return refuse(400, 'below_template_minimum',
        `${field}=${have} is below the minimum of template ${tpl.name} (${min}). A cell cannot be resized: build the runner template with a minimum this cell meets, or create a new cell for Worker ${sbx.worker}`,
        { template: tpl.name, field, requested: have, minimum: min });
    }
  }

  const gpus = sbx.gpus ?? 0;
  const pool = poolPlacementOf(sbx);
  const shape = {
    cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb, gpus, gpuType: sbx.gpuType,
    runtime: sbx.runtime,
    minSecretPolicyV: await requiredSecretPolicyVForSandbox(sbx.id),
    // The template's guest kernel bounds the hosts that can boot it.
    guestKernel: tpl.guestKernel,
    capacityReconcileExcludeSandboxId: sbx.id,
  };
  const fleetHost = await workerFleetHost(db, sbx.orgId, sbx.worker, sbx.id);
  const builtOn = runnerBuiltOnlyOn(tpl);
  if (builtOn && fleetHost && builtOn !== fleetHost) {
    return refuse(409, 'runner_template_host_mismatch',
      `runner template ${tpl.id} exists only on ${builtOn} (it has no S3 manifest), but Worker ${sbx.worker}'s live cells run on ${fleetHost}`,
      { template_id: tpl.id, template_host: builtOn, worker_host: fleetHost });
  }
  const target = builtOn ?? fleetHost;
  let placement = target
    ? await scheduleOnHost(target, { ...shape, pools: poolTiers(pool) })
    : await schedule({ ...shape, ...pool, region: region ?? undefined, preferHostId: sbx.hostId });
  // No live sibling and nowhere else fits: its own last host, where its disk is.
  if (!placement && !target && sbx.hostId) {
    placement = await scheduleOnHost(sbx.hostId, { ...shape, pools: poolTiers(pool) });
  }
  if (!placement) {
    return refuse(503, 'capacity', target
      ? `no room to boot this cell on ${target}, ${builtOn ? `the only host its runner template is on` : `where Worker ${sbx.worker}'s live cells run`}`
      : 'no capacity to boot this cell right now', { state: sbx.state, retry_after: 5 });
  }
  const hostId = placement.hostId;

  const previousTemplateId = sbx.templateId;
  try {
    await writeWithVsockCid(hostId, (cid) => db.transaction(async (tx: any) => {
      const [locked] = await tx.select({
        state: sandboxes.state, orgId: sandboxes.orgId, deletedAt: sandboxes.deletedAt,
        templateId: sandboxes.templateId, hostId: sandboxes.hostId,
      }).from(sandboxes).where(eq(sandboxes.id, sbx.id)).limit(1).for('update');
      // Re-checked under the lock: a /start, a delete or a second recreate may
      // have taken the row since it was read.
      if (!locked || locked.deletedAt || locked.orgId !== sbx.orgId
        || !CELL_RECREATABLE_STATES.has(locked.state) || locked.templateId !== previousTemplateId) {
        throw new CellRecreateRaced();
      }
      await tx.update(sandboxes).set({
        state: 'provisioning', prevHostId: locked.hostId, hostId, vsockCid: cid,
        internalIp: null, errorMessage: null, templateId: tpl.id,
      }).where(eq(sandboxes.id, sbx.id));
      await enqueueHostCommand({
        hostId, sandboxId: sbx.id, op: 'sandbox.create',
        payload: {
          sandboxId: sbx.id,
          cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb, gpus,
          vsockCid: cid,
          kernelPath: tpl.kernelPath ?? undefined,
          rootfsPath: tpl.rootfsPath ?? undefined,
          templateId: tpl.id,
          ...runnerFetchPayload(tpl),
          // The env its creator set. A big one goes by reference: the poll reads
          // it from this row at delivery (hostCommandEnv.ts).
          ...createEnvPayload(sbx.envVars),
          // orgId and worker from the ROW, never from the caller: they are the
          // storage fence (orgs/<org>/workers/<worker>/).
          runtime: sbx.runtime, orgId: sbx.orgId, worker: sbx.worker,
        },
      }, tx);
    }));
  } catch (e) {
    await releaseCapacity(hostId, sbx.cpu, sbx.ramMb, sbx.diskGb, gpus).catch(() => {});
    if (e instanceof CellRecreateRaced) {
      return refuse(409, 'recreate_state_changed', 'the cell changed while the recreate was being admitted; read it again and retry');
    }
    throw e;
  }
  return { ok: true, hostId, templateId: tpl.id, templateName: tpl.name, previousTemplateId };
}
