// Which sandboxes on a host get the residential proxy URL right now
// (POST /internal/hosts/:id/residential-proxy, residentialProxy.ts).

import { and, eq, inArray } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes } from './db/schema';
import { storedPolicy } from './api/network';
import { creditGateBlockReason } from './billingGate';
import { cfgBool, K } from './config';
import { residentialProxyConfigured, residentialProxyUrl } from './residentialProxy';

/** A credential is configured AND flags.residential_proxy_enabled is on. */
export function residentialProxyEnabled(): boolean {
  if (!residentialProxyConfigured()) return false;
  try { return cfgBool(K.RESIDENTIAL_PROXY); } catch { return true; }
}

/**
 * The proxy URL for each of `sandboxIds` that is placed on `hostId`, has the
 * residential proxy in its policy, and belongs to an org the credit gate lets
 * spend. Every other id is left out, which the host reads as a refusal.
 */
export async function residentialGrants(hostId: string, sandboxIds: string[]): Promise<Array<{ sandboxId: string; url: string }>> {
  if (!residentialProxyEnabled() || sandboxIds.length === 0) return [];
  const rows = await db.select({ id: sandboxes.id, orgId: sandboxes.orgId, metadata: sandboxes.metadata })
    .from(sandboxes)
    .where(and(inArray(sandboxes.id, sandboxIds), eq(sandboxes.hostId, hostId)));
  const out: Array<{ sandboxId: string; url: string }> = [];
  for (const r of rows) {
    const res = storedPolicy(r)?.residential;
    if (!res || await creditGateBlockReason(r.orgId)) continue;
    out.push({ sandboxId: r.id, url: residentialProxyUrl(r.id, { country: res.country }) });
  }
  return out;
}
