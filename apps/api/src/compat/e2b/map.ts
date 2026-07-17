// e2b wire-shape mapping. Pure functions: e2b request <-> neutral DTO, and
// neutral sandbox -> e2b Sandbox response. No I/O.

import type { NeutralCreateSpec, NeutralSandbox } from '../core/types';
import type { AuthCtx } from '../core/types';
import { mintEnvdAccessToken } from './accessToken';

// e2b default template aliases → Platinum template names. `base` and the
// code-interpreter default map onto our equivalents. Unknown aliases pass
// through unchanged (a user's own Platinum template name works directly).
const TEMPLATE_ALIASES: Record<string, string> = {
  base: 'pt-base',
  'code-interpreter-v1': 'code-interpreter',
};

export function resolveTemplate(templateID: string | undefined): string {
  if (!templateID) return 'pt-base';
  return TEMPLATE_ALIASES[templateID] ?? templateID;
}

// e2b POST /sandboxes body → neutral create spec. e2b sends `timeout` in SECONDS
// (sandbox lifetime); we map it to auto_stop_minutes (idle-stop) as the closest
// analog. metadata/envVars pass through.
export function toNeutralCreate(body: any): NeutralCreateSpec {
  const timeoutSec: number | undefined = typeof body?.timeout === 'number' ? body.timeout : undefined;
  return {
    template: resolveTemplate(body?.templateID ?? body?.templateId ?? body?.template),
    envVars: (body?.envVars ?? body?.envs ?? {}) as Record<string, string>,
    metadata: (body?.metadata ?? {}) as Record<string, string>,
    autoStopMinutes: timeoutSec != null ? Math.max(1, Math.ceil(timeoutSec / 60)) : undefined,
    wait: true,
  };
}

// neutral sandbox → e2b Sandbox (getInfo / list item shape). e2b embeds the
// DNS-safe short id everywhere (`sandboxID`), which is what NeutralSandbox.id is.
export function toE2bSandbox(sbx: NeutralSandbox): Record<string, unknown> {
  // e2b's state vocabulary is essentially running | paused | stopped-ish.
  const e2bState =
    sbx.state === 'running' ? 'running'
    : sbx.state === 'stopped' || sbx.state === 'archived' ? 'paused'
    : sbx.state;
  return {
    sandboxID: sbx.id,
    templateID: sbx.template,
    alias: sbx.name,
    clientID: '',
    metadata: sbx.metadata,
    state: e2bState,
    cpuCount: sbx.cpu,
    memoryMB: sbx.ramMb,
    startedAt: sbx.createdAt,
    endAt: sbx.createdAt && sbx.autoStopMinutes
      ? new Date(Date.parse(sbx.createdAt) + sbx.autoStopMinutes * 60_000).toISOString()
      : sbx.createdAt,
  };
}

// e2b create response. `envdVersion` must clear the SDK's minimum-version gate;
// `envdAccessToken` secures the per-sandbox envd channel (filled once the envd
// auth lands in P2 — empty string = insecure/dev until then).
export function toE2bCreateResponse(sbx: NeutralSandbox, domain: string, auth: AuthCtx): Record<string, unknown> {
  return {
    sandboxID: sbx.id,
    templateID: sbx.template,
    alias: sbx.name,
    clientID: '',
    envdVersion: '0.6.4',
    envdAccessToken: mintEnvdAccessToken(auth, sbx.id),
    trafficAccessToken: '',
    domain,
  };
}
