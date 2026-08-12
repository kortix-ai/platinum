// Independent physical-host fencing confirmation.
//
// Heartbeat silence alone is ambiguous: the host may be dead, or the control
// plane may merely have lost its network/DB view. A cloud provider reporting
// the machine fully `stopped` is qualitatively stronger evidence: the provider
// has fenced the hardware, so restoring the sandbox elsewhere cannot create two
// live copies. Keep this module side-effect free except for the bounded provider
// read so its fail-closed behaviour is easy to test.

export interface ProviderHostRef {
  provider: string;
  providerInstanceId: string;
  providerRegion: string;
}

export function scalewayBaremetalZones(region: string): string[] {
  const value = region.trim();
  if (!/^[a-z]{2}-[a-z]+(?:-[1-9][0-9]*)?$/.test(value)) return [];
  if (/-[1-9][0-9]*$/.test(value)) return [value];
  // Legacy hosts registered `fr-par` before host-install required the
  // provider's exact zone. Probe the bounded documented zone suffixes and let
  // 404 mean "not this zone". New hosts use the single exact-zone request.
  return [`${value}-1`, `${value}-2`, `${value}-3`];
}

export function isProviderFencedStatus(provider: string, status: unknown): boolean {
  // `stopping` is NOT fenced: the old machine may still execute guest code.
  // Only the provider's terminal powered-off state permits fast failover.
  return provider === 'scaleway' && status === 'stopped';
}

export async function providerConfirmsHostFenced(
  host: ProviderHostRef,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (host.provider !== 'scaleway' || !/^[0-9a-f-]{36}$/.test(host.providerInstanceId)) return false;
  const token = process.env.SCW_SECRET_KEY;
  if (!token) return false;

  for (const zone of scalewayBaremetalZones(host.providerRegion)) {
    try {
      const response = await fetchImpl(
        `https://api.scaleway.com/baremetal/v1/zones/${zone}/servers/${host.providerInstanceId}`,
        { headers: { 'X-Auth-Token': token }, signal: AbortSignal.timeout(3_000) },
      );
      if (response.status === 404) continue;
      if (!response.ok) return false;
      const body = await response.json() as { status?: unknown };
      return isProviderFencedStatus('scaleway', body.status);
    } catch {
      // Provider uncertainty must never become permission for destructive
      // recovery. The ordinary conservative heartbeat path remains active.
      return false;
    }
  }
  return false;
}
