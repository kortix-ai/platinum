// THE DIRECT TWIN OF A PREVIEW OR CDP URL (apps/edge/src/directRouting.ts).
//
// A private preview URL or a browser's CDP URL names the region's preview domain; its direct twin
// names the host that runs the sandbox: `<port>-<sandbox>.<host label>.<PT_DIRECT_SUFFIX>`, the
// same path and the same token. It is offered only when it would work and is allowed:
//
//   - the sandbox's org holds the grant (directRoutingEnabled: flags.direct_routing, per org
//     `directRouting`, off by default); checked first, so an org without it costs no read;
//   - the direct domain is configured and allowed (directSuffix.ts: its own registrable domain,
//     never inside the dashboard's, the API's or the previews');
//   - the sandbox is placed on a host with a usable label that is ready (a lost, gone or draining
//     host's name may point at an address that is no longer it, or soon will: the token in ?t=
//     must never be sent there);
//   - that host's certificate serves now (directCert.ts certServes: issued, for the host's current
//     address, more than a day left) and is for that domain.
//
// Otherwise there is no direct URL, and the control-plane URL is the only one: every caller keeps
// working whether or not a direct twin exists. The direct listener still decides every request
// itself (the CP's admission, directRouting.ts), so an offered URL that stops working (the grant
// turned off, the sandbox moved, the certificate lapsed) is refused there, never served wrongly.

import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { directRoutingEnabled } from './config';
import { CERT_KEY_PREFIX, certServes, type CertRecord } from './directCert';
import { directSuffixConfig } from './directSuffix';
import { directHostLabel, directHostname, directWildcard } from '../../edge/src/directRouting';
import { parseSandboxHost } from '../../edge/src/sandboxHost';

const rowsOf = (r: unknown): any[] => (Array.isArray(r) ? r : ((r as { rows?: any[] })?.rows ?? []));

export type DirectTwin = (url: string) => string | null;

/**
 * A function that turns a URL minted for `sandboxId` into its direct twin, or null when the
 * sandbox has none (module comment). `orgId`, when the caller knows it, skips the read for an
 * org without the grant.
 */
export async function directTwinFor(sandboxId: string, orgId?: string | null, env: Record<string, string | undefined> = process.env): Promise<DirectTwin | null> {
  if (orgId !== undefined && !directRoutingEnabled(orgId)) return null;
  const dom = directSuffixConfig(env);
  if (dom.problem !== null) return null;
  const suffix = dom.suffix;
  const [r] = rowsOf(await db.execute(sql`
    SELECT s.org_id, s.host_id, h.public_ip, h.state AS host_state, c.value AS cert
      FROM sandboxes s
      JOIN hosts h ON h.id = s.host_id
      LEFT JOIN region_state c ON c.key = ${CERT_KEY_PREFIX}::text || h.id
     WHERE s.id = ${sandboxId} AND s.deleted_at IS NULL`));
  if (!r || !directRoutingEnabled(r.org_id) || r.host_state !== 'ready') return null;
  const label = directHostLabel(r.host_id);
  const cert = (typeof r.cert === 'string' ? JSON.parse(r.cert) : r.cert) as CertRecord | null;
  // The certificate must be for this domain: one issued under an earlier suffix serves no direct name.
  if (!label || !certServes(cert, r.public_ip) || cert?.name !== directWildcard(label, suffix)) return null;
  return (url: string) => {
    let u: URL;
    try { u = new URL(url); } catch { return null; }
    const p = parseSandboxHost(u.hostname);
    if (!p || `sbx_${p.shortId}` !== sandboxId.toLowerCase()) return null;
    // A direct URL always carries its token: the listener admits nothing without one.
    if (!u.searchParams.get('t')) return null;
    u.hostname = directHostname(p.port, sandboxId, label, suffix);
    u.port = '';
    u.protocol = u.protocol === 'ws:' || u.protocol === 'wss:' ? 'wss:' : 'https:';
    return u.toString();
  };
}
