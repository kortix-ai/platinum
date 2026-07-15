import type { AuthCtx } from './auth';

export type SpawnProvenance = { via: 'restore' | 'cold-boot'; warm: boolean };

export function spawnProvenance(metadata: unknown): SpawnProvenance | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const via = (metadata as Record<string, unknown>).__platinum_spawn_via;
  if (via !== 'restore' && via !== 'cold-boot') return null;
  return { via, warm: via === 'restore' };
}

export function publicSandboxMetadata(metadata: unknown): unknown {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return metadata;
  const { __platinum_spawn_via: _internal, ...publicMetadata } = metadata as Record<string, unknown>;
  return publicMetadata;
}

export function canSweepFailed(auth: Pick<AuthCtx, 'hostId' | 'role' | 'orgRole'>): boolean {
  return !auth.hostId && (
    auth.role === 'admin' || auth.orgRole === 'owner' || auth.orgRole === 'admin'
  );
}

export function guestMountObservation(
  sandboxState: string,
  probe: { exit_code?: number; ok?: boolean } | null,
): boolean | null {
  if (sandboxState !== 'running' || probe === null) return null;
  return (probe.exit_code ?? (probe.ok ? 0 : 1)) === 0;
}

export function guestMountStatus(mounted: boolean | null): 'mounted' | 'degraded' | 'unknown' {
  return mounted === true ? 'mounted' : mounted === false ? 'degraded' : 'unknown';
}
