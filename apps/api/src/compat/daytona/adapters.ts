// Daytona wire-shape mapping. Pure functions: Daytona request <-> neutral DTO,
// and neutral sandbox -> Daytona Sandbox response. No I/O.

// storedPolicy/ALL_TRAFFIC are pure readers of the canonical egress policy —
// imported rather than re-implemented so this file cannot drift from the shape
// the network surface actually writes (metadata.network AND legacy metadata.egress).
import { ALL_TRAFFIC, isSecretBootstrapPolicy, storedPolicy } from '../../api/network';
import type { NeutralCreateSpec, NeutralSandbox, NeutralState } from '../core/types';

/** The create spec plus fields the neutral spec does not carry yet.
 *
 *  `volumeIds` is the native create body's `volume_ids`. Mapping it is this
 *  file's half of the job; forwarding it needs `volumeIds?: string[]` on
 *  NeutralCreateSpec and one line in core/sandboxService.createSandbox
 *  (`if (spec.volumeIds?.length) body.volume_ids = spec.volumeIds`), both of
 *  which live outside this file. Until those land the ids are mapped but not
 *  sent. */
export type DaytonaCreateSpec = NeutralCreateSpec & { volumeIds?: string[] };

/** What the response mapper reads: a neutral sandbox plus row columns the
 *  neutral DTO does not carry yet (see `gpus`). Optional, so a plain
 *  NeutralSandbox is still a valid argument. */
export type DaytonaSandboxView = NeutralSandbox & {
  /** `sandboxes.gpus` — a real column (0-8, org-gated). Not on NeutralSandbox:
   *  core/sandboxService.rowToNeutral drops it. */
  gpus?: number | null;
};

/** A vendor list field. Sent as a comma-separated string; an array is tolerated
 *  because client versions differ. Blank entries dropped. */
function toList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === 'string') return v.split(',').map((s) => s.trim()).filter(Boolean);
  return [];
}

// Vendor egress fields → the native `network` body (the shape NetworkInputZ in
// api/network.ts validates). The vendor spells one policy as three flat fields
// and ours is a single allow/deny object, so this maps rather than forwards:
//   networkBlockAll: true      → deny_out ['0.0.0.0/0']
//   networkAllowList (CIDRs)   → allow_out + deny_out ['0.0.0.0/0']
//   domainAllowList (hosts)    → allow_out + deny_out ['0.0.0.0/0']
// Both allow-lists land in `allow_out`: normalizeNetwork splits numeric entries
// into CIDRs and the rest into domains itself. The deny-all is implied by any
// allow-list because an allow-list under default-allow grants nothing (and
// normalizeNetwork refuses domains without it).
//
// `networkBlockAll: false` with no lists expresses the DEFAULT (open egress), so
// no policy is emitted — writing one would store a redundant metadata.network
// and, on a create that also attaches org secrets, be read as an explicit
// default-allow and refused.
//
// The two are contradictory when sent together, and a pure mapper cannot refuse
// a request. `networkBlockAll` wins: the alternative opens egress the caller
// asked to have shut, and it is the only reading under which the create request
// and the read-back agree on that flag.
// Exported because the update path (POST /:id/network-settings) has to perform
// the identical translation. Forwarding the vendor's three fields straight into
// the native normalizer is not a degraded mapping but an INVERTED one: the
// normalizer knows none of those keys, returns null for "nothing to apply", and
// the caller substitutes a default-allow — so `networkBlockAll: true` opened the
// sandbox it was asked to seal.
export function toNetworkPolicy(body: any): { allow_out?: string[]; deny_out: string[] } | undefined {
  if (body?.networkBlockAll === true) return { deny_out: [ALL_TRAFFIC] };
  const allowOut = [...toList(body?.networkAllowList), ...toList(body?.domainAllowList)];
  if (allowOut.length === 0) return undefined;
  return { allow_out: allowOut, deny_out: [ALL_TRAFFIC] };
}

// Daytona's object form is an explicit attachment, not a hint. Preserve
// mountPath, subpath, and mode so an isolated/RO Shared Volume mount can never
// degrade into a whole-volume RW mount. Bare strings remain the historical
// Local Volume shorthand and are deliberately kept separate.
function toVolumeIds(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((e): e is string => typeof e === 'string')
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}

function toVolumeAttachments(v: unknown): DaytonaCreateSpec['volumeAttachments'] {
  if (!Array.isArray(v)) return undefined;
  const out: NonNullable<DaytonaCreateSpec['volumeAttachments']> = [];
  for (const raw of v) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const e = raw as Record<string, unknown>;
    const volumeId = e.volumeId ?? e.volume_id ?? e.id;
    const mountPath = e.mountPath ?? e.mount_path;
    const subpath = e.subpath ?? e.sub_path ?? e.subPath;
    const mode = e.mode;
    // Router validation explains malformed descriptors before we make an
    // internal create call. Do not turn them into legacy ids here.
    if (typeof volumeId !== 'string' || typeof mountPath !== 'string') continue;
    out.push({
      volumeId, mountPath,
      ...(typeof subpath === 'string' ? { subpath } : {}),
      ...(mode === 'rw' || mode === 'ro' ? { mode } : {}),
    });
  }
  return out.length ? out : undefined;
}

// Daytona create params (CreateSandboxFromSnapshot|FromImage) → neutral spec.
//   snapshot → our template name; image → inline image spec (passed through).
//   memory is GiB → ram_mb ×1024; disk is GiB. auto* intervals are MINUTES on
//   Daytona; our archive/delete are DAYS, so convert (lossy round-up, min 1).
export function toNeutralCreate(body: any): DaytonaCreateSpec {
  const spec: DaytonaCreateSpec = {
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
  const network = toNetworkPolicy(body);
  if (network) spec.network = network;
  const volumeIds = toVolumeIds(body?.volumes);
  if (volumeIds.length) spec.volumeIds = volumeIds;
  const volumeAttachments = toVolumeAttachments(body?.volumes);
  if (volumeAttachments?.length) spec.volumeAttachments = volumeAttachments;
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

/** True when at least one port is reachable WITHOUT a token.
 *
 *  Platinum records this per port. `metadata.exposures[port].public` is written
 *  by every expose path (POST /:id/expose and create-time inline expose); the
 *  create response additionally carries an `exposed[]` array, so both are read.
 *  No exposures, or only token-gated ones, ⇒ not public. */
function isPublic(sbx: DaytonaSandboxView): boolean {
  if ((sbx.exposed ?? []).some((e) => e?.public === true)) return true;
  const exposures = ((sbx.metadata ?? {}) as Record<string, unknown>).exposures;
  if (!exposures || typeof exposures !== 'object') return false;
  return Object.values(exposures as Record<string, { public?: boolean }>).some((e) => e?.public === true);
}

/** True when the stored egress policy drops everything and permits nothing.
 *
 *  An allow-list (CIDRs or domains) under default-deny is NOT "block all" — it
 *  is exactly what `networkAllowList` / `domainAllowList` create, so reporting
 *  true there would contradict the create request that produced it.
 *
 *  This reads the TENANT policy on the row. Org-secret bindings can add derived
 *  domains to the policy actually in force; computing those needs a DB read,
 *  which this file does not do (GET /v1/sandboxes/:id/network is the surface
 *  that reports the merged view). The one such case that is decidable without a
 *  read is handled below. */
function isNetworkBlockAll(sbx: DaytonaSandboxView): boolean {
  // A create-with-secrets request gets a CP-authored default-deny half, and the
  // policy actually in force adds the derived domains that make the credential's
  // host reachable. The tenant never authored a lockdown and the sandbox is not
  // under one, so this marker is reported as not-blocked.
  if (isSecretBootstrapPolicy({ metadata: sbx.metadata })) return false;
  let p: ReturnType<typeof storedPolicy>;
  try {
    p = storedPolicy({ metadata: sbx.metadata });
  } catch {
    // `metadata` is caller-writable (CreateBody strips only its own reserved
    // keys), so `metadata.network` can hold a shape the canonical reader
    // refuses. One such row must not 500 a whole list page. An unreadable policy
    // is an unknown one, and "not blocked" is the safer of the two claims:
    // asserting a lockdown we cannot see enforced is the misleading direction.
    return false;
  }
  if (!p) return false;   // no policy ever set ⇒ egress open, the documented default
  return (p.deny ?? []).includes(ALL_TRAFFIC)
    && (p.allow ?? []).length === 0
    && (p.domains ?? []).length === 0;
}

// The allow lists, reported back in the same CSV spelling the create and update
// bodies use. The client re-hydrates its Sandbox from whatever this response
// carries (processSandboxDto), so a field omitted here is not merely absent —
// it OVERWRITES the caller's own value with undefined the moment they call
// updateNetworkSettings, making a policy that is enforced look unset.
//
// Reads the tenant-owned half only: the derived org-secret domains are in force
// but were never authored by the caller, and echoing them here would invite a
// read-modify-write to freeze them into tenant policy.
function networkLists(sbx: DaytonaSandboxView): { networkAllowList?: string; domainAllowList?: string } {
  let p: ReturnType<typeof storedPolicy>;
  try {
    p = storedPolicy({ metadata: sbx.metadata });
  } catch {
    return {};   // unreadable policy — same reasoning as isNetworkBlockAll
  }
  if (!p) return {};
  const cidrs = (p.allow ?? []).join(',');
  const domains = (p.domains ?? []).join(',');
  return {
    ...(cidrs ? { networkAllowList: cidrs } : {}),
    ...(domains ? { domainAllowList: domains } : {}),
  };
}

/** Everything in a Platinum guest runs as root: the in-VM agent is PID 1 and
 *  never drops privileges (hosts/invm-agent), and neither the sandbox row nor
 *  the template records a guest user to source this from. Genuinely constant,
 *  not a placeholder — revisit only if guests gain a non-root user. */
const GUEST_USER = 'root';

// neutral sandbox → Daytona Sandbox. memory/disk are GiB; intervals reported
// back in the units Daytona expects (autostop minutes, archive/delete days×1440).
// The daytona_api_client `Sandbox` model requires non-null id/organizationId/
// name/user/env/labels/public/networkBlockAll/target/cpu/gpu/memory/disk/
// toolboxProxyUrl, so every one of those is emitted with a concrete value (the
// SDK's pydantic StrictStr/StrictInt reject null on a required field). Where the
// real value is knowable it is derived from the row, never asserted.
export function toDaytonaSandbox(
  sbx: DaytonaSandboxView, runnerDomain: string, toolboxProxyUrl: string, orgId: string,
): Record<string, unknown> {
  // Daytona `labels` is Dict[str,str] — coerce every metadata value to a string
  // (Platinum metadata can hold nested telemetry objects like res/agent/vmDisk).
  // Nothing is injected: a label we did not receive is a label we do not know,
  // and guessing one (a toolbox language, say) misreports the sandbox's runtime.
  const labels: Record<string, string> = {};
  for (const [k, v] of Object.entries(sbx.metadata ?? {})) {
    labels[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }

  return {
    id: sbx.id,
    name: sbx.name ?? sbx.id,
    organizationId: orgId,
    user: GUEST_USER,
    target: sbx.region ?? 'default',
    snapshot: sbx.template,
    state: toDaytonaState(sbx.state),
    cpu: sbx.cpu ?? 0,
    // `sandboxes.gpus` is a real allocation, so this is not constant-zero by
    // nature; it falls back to 0 (no GPU, the create default) only while the
    // neutral DTO does not carry the column — see DaytonaSandboxView.
    gpu: typeof sbx.gpus === 'number' ? sbx.gpus : 0,
    memory: sbx.ramMb != null ? Math.round(sbx.ramMb / 1024) : 0,
    disk: sbx.diskGb ?? 0,
    networkBlockAll: isNetworkBlockAll(sbx),
    ...networkLists(sbx),
    autoStopInterval: sbx.autoStopMinutes ?? 0,
    autoArchiveInterval: sbx.autoArchiveDays != null ? sbx.autoArchiveDays * 1440 : 0,
    autoDeleteInterval: sbx.autoDeleteDays != null ? sbx.autoDeleteDays * 1440 : -1,
    labels,
    env: sbx.envVars,
    public: isPublic(sbx),
    createdAt: sbx.createdAt,
    updatedAt: sbx.updatedAt,
    runnerDomain,
    toolboxProxyUrl,
  };
}
