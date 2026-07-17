// Daytona wire-shape mapping. Pure functions: Daytona request <-> neutral DTO,
// and neutral sandbox -> Daytona Sandbox response. No I/O.

import type { NeutralCreateSpec, NeutralSandbox, NeutralState } from '../core/types';

// Daytona create params (CreateSandboxFromSnapshot|FromImage) → neutral spec.
//   snapshot → our template name; image → inline image spec (passed through).
//   memory is GiB → ram_mb ×1024; disk is GiB. auto* intervals are MINUTES on
//   Daytona; our archive/delete are DAYS, so convert (lossy round-up, min 1).
export function toNeutralCreate(body: any): NeutralCreateSpec {
  const spec: NeutralCreateSpec = {
    template: body?.snapshot ?? undefined,
    image: body?.image ?? undefined,
    envVars: (body?.env ?? body?.envVars ?? {}) as Record<string, string>,
    metadata: (body?.labels ?? {}) as Record<string, string>,
    cpu: typeof body?.cpu === 'number' ? body.cpu : undefined,
    ramMb: typeof body?.memory === 'number' ? body.memory * 1024 : undefined,
    diskGb: typeof body?.disk === 'number' ? body.disk : undefined,
    region: body?.target ?? undefined,
    wait: true,
  };
  if (typeof body?.autoStopInterval === 'number') spec.autoStopMinutes = body.autoStopInterval;
  if (typeof body?.autoArchiveInterval === 'number') {
    spec.autoArchiveDays = body.autoArchiveInterval <= 0 ? 0 : Math.max(1, Math.ceil(body.autoArchiveInterval / 1440));
  }
  if (typeof body?.autoDeleteInterval === 'number') {
    spec.autoDeleteDays = body.autoDeleteInterval < 0 ? 0 : Math.max(1, Math.ceil(body.autoDeleteInterval / 1440));
  }
  return spec;
}

// neutral state → Daytona's SandboxState vocabulary.
function toDaytonaState(s: NeutralState): string {
  switch (s) {
    case 'provisioning': return 'creating';
    case 'starting': return 'starting';
    case 'running': return 'started';
    case 'stopping': return 'stopping';
    case 'stopped': return 'stopped';
    case 'archiving': return 'archiving';
    case 'archived': return 'archived';
    case 'error': return 'error';
    case 'deleted': return 'destroyed';
  }
}

// neutral sandbox → Daytona Sandbox. memory/disk are GiB; intervals reported
// back in the units Daytona expects (autostop minutes, archive/delete days×1440).
// The daytona_api_client `Sandbox` model requires non-null id/organizationId/
// name/user/env/labels/public/networkBlockAll/target/cpu/gpu/memory/disk/
// toolboxProxyUrl, so every one of those is emitted with a concrete fallback
// (the SDK's pydantic StrictStr/StrictInt reject null on a required field).
export function toDaytonaSandbox(
  sbx: NeutralSandbox, runnerDomain: string, toolboxProxyUrl: string, orgId: string,
): Record<string, unknown> {
  // Daytona `labels` is Dict[str,str] — coerce every metadata value to a string
  // (Platinum metadata can hold nested telemetry objects like res/agent/vmDisk).
  const labels: Record<string, string> = {};
  for (const [k, v] of Object.entries(sbx.metadata ?? {})) {
    labels[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  if (labels['daytona.code.toolbox.language'] == null) labels['daytona.code.toolbox.language'] = 'python';

  return {
    id: sbx.id,
    name: sbx.name ?? sbx.id,
    organizationId: orgId,
    user: 'root',
    target: sbx.region ?? 'default',
    snapshot: sbx.template,
    state: toDaytonaState(sbx.state),
    cpu: sbx.cpu ?? 0,
    gpu: 0,
    memory: sbx.ramMb != null ? Math.round(sbx.ramMb / 1024) : 0,
    disk: sbx.diskGb ?? 0,
    networkBlockAll: false,
    autoStopInterval: sbx.autoStopMinutes ?? 0,
    autoArchiveInterval: sbx.autoArchiveDays != null ? sbx.autoArchiveDays * 1440 : 0,
    autoDeleteInterval: sbx.autoDeleteDays != null ? sbx.autoDeleteDays * 1440 : -1,
    labels,
    env: sbx.envVars,
    public: false,
    createdAt: sbx.createdAt,
    updatedAt: sbx.updatedAt,
    runnerDomain,
    toolboxProxyUrl,
  };
}
