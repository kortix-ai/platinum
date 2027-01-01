import type { OrgOverridePatch } from './org-override-client';

export function regionGrantPatch(current: string[], region: string, homeRegion: string, enabled: boolean): OrgOverridePatch {
  if (!region || !homeRegion || region === homeRegion) throw new Error('Home-region access is always enabled');
  const grants = new Set(current);
  if (enabled) grants.add(region);
  else grants.delete(region);
  return { set: { regions: [...grants] } };
}

export function adminHostPath(host: { id: string; publicRegion?: string }, suffix = ''): string {
  const path = `/v1/admin/hosts/${encodeURIComponent(host.id)}${suffix}`;
  return host.publicRegion ? `${path}?region=${encodeURIComponent(host.publicRegion)}` : path;
}
