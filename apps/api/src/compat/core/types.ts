// Vendor-neutral DTOs shared by every compat adapter.
//
// The compat layer lets an UNMODIFIED third-party sandbox SDK (e2b, Daytona, …)
// talk to Platinum by pointing it at us. Each vendor speaks its own wire
// protocol; the per-vendor adapter translates that wire shape <-> these neutral
// DTOs, and core/sandboxService.ts is the ONLY code that turns a neutral DTO
// into a Platinum internal call. Add a 3rd vendor => one new adapter folder,
// zero changes here.

import type { AuthCtx } from '../../auth';

export type { AuthCtx };

// Canonical Platinum lifecycle states a neutral sandbox can be in. Each vendor
// adapter maps these onto its own vocabulary (e2b `running`, Daytona `started`).
export type NeutralState =
  | 'provisioning'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'archiving'
  | 'archived'
  | 'error'
  | 'deleted';

// A Platinum sandbox row reduced to the fields every vendor needs. `id` is the
// DNS-safe short id (no `sbx_` prefix) because vendors embed it in hostnames
// like `{port}-{id}.{domain}` and `sbx_<ulid>` contains an underscore, which is
// an invalid hostname label.
export interface NeutralSandbox {
  id: string;               // short id (sbx_ stripped)
  fullId: string;           // canonical `sbx_<ulid>` — for internal calls
  name: string | null;
  template: string | null;
  state: NeutralState;
  cpu: number | null;
  ramMb: number | null;
  diskGb: number | null;
  /** `sandboxes.gpus` — a real allocation (0-8, org-gated), not a constant. */
  gpus: number | null;
  metadata: Record<string, string>;
  envVars: Record<string, string>;
  autoStopMinutes: number | null;
  autoArchiveDays: number | null;
  autoDeleteDays: number | null;
  region: string | null;
  createdAt: string | null; // ISO
  updatedAt: string | null; // ISO
  exposed: Array<{ port: number; url: string; token?: string; public: boolean }>;
}

export interface NeutralCreateSpec {
  template?: string;
  image?: unknown;          // inline image spec (Platinum SandboxImageSpec shape)
  envVars?: Record<string, string>;
  metadata?: Record<string, string>;
  cpu?: number;
  ramMb?: number;
  diskGb?: number;
  region?: string;
  autoStopMinutes?: number;
  autoArchiveDays?: number;
  autoDeleteDays?: number;
  wait?: boolean;           // block until running (vendors' create() blocks)
  waitTimeoutMs?: number;
  /** Egress policy, in the shape apps/api/src/api/network.ts validates. Passed
   *  straight through: the vendor surfaces and Platinum's own use the same
   *  vocabulary, so translating here would only add a place to drift. */
  network?: unknown;
  allowInternetAccess?: boolean;
  /** Legacy Local Volume shorthand. */
  volumeIds?: string[];
  /** Explicit attachment descriptors. Unlike `volumeIds`, each carries its
   * own mount path and can represent a Shared Volume subpath / read-only
   * mount. Compat adapters must preserve every one of these fields. */
  volumeAttachments?: Array<{
    volumeId: string;
    mountPath: string;
    subpath?: string;
    mode?: 'rw' | 'ro';
  }>;
}

export interface NeutralExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  error?: string;
  durationMs?: number;
}

export interface NeutralFileEntry {
  name: string;
  isDir: boolean;
  size: number;
  mode: string | number;
  mtimeMs?: number;
  // Ownership as reported by the guest — absent today (the in-VM agent's
  // stat/list ops carry no uid/gid), present the moment it starts reporting it.
  // Adapters render an absent value as unknown, never as an invented owner.
  owner?: string;
  group?: string;
}

// A compat request carries the resolved Platinum auth context plus the vendor it
// arrived on (for audit/metrics). Handlers never re-authenticate.
export interface CompatCtx {
  auth: AuthCtx;
  vendor: 'e2b' | 'daytona';
}
