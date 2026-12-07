// /internal/admin/browsers/*: operator actions on browsers across every org (/internal/admin/* is
// admin-only, server.ts makeAdminGate).
//
// POST /browsers/restricted-revoke-stale: run right after a deploy that raises restricted CDP's
// filter generation (OPS.md, "Restricted CDP after a deploy"). Every live restricted browser whose
// guest is not recorded at this generation loses every CDP URL and live link minted for it (its
// CDP port unexposed; nothing is resumed, so nothing is billed), and a running one's CDP proxy
// restarts, so its open WebSockets drop. Each comes back through a CDP URL, a live link or a
// resume, which brings it up to date first (browsers/service.ts keepRestrictedCurrent). A dry run
// by default: it only counts. ?dry_run=false acts.

import { Hono } from 'hono';
import type { AuthCtx } from '../auth';
import { audit } from '../audit';

export const adminBrowsersRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/browsers/restricted-revoke-stale', async (c) => {
    if (c.get('auth')?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const dryRun = !['0', 'false', 'no'].includes((c.req.query('dry_run') ?? '').toLowerCase());
    // Loaded here, not at the admin router's import: the browsers service pulls in most of the
    // control plane, which tests of other admin routes stub piece by piece.
    const { revokeStaleRestricted } = await import('../browsers/service');
    const res = await revokeStaleRestricted(c.get('auth'), dryRun);
    if (!dryRun) {
      await audit(c, 'admin.browsers.restricted_revoke_stale', {
        resourceType: 'browser', resourceId: '*', status: res.failed.length ? 'error' : 'ok',
        metadata: { generation: res.generation, stale: res.stale, revoked: res.revoked, proxies_restarted: res.proxies_restarted, failed: res.failed.length }, sync: true,
      });
    }
    return c.json(res);
  })
  // Browsers that hold a sealed profile's state without restricted CDP (browsers/service.ts
  // revokeSealedFullCdp): their URLs cut off. Dry run by default, like the sweep above.
  .post('/browsers/sealed-full-cdp-revoke', async (c) => {
    if (c.get('auth')?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const dryRun = !['0', 'false', 'no'].includes((c.req.query('dry_run') ?? '').toLowerCase());
    const { revokeSealedFullCdp } = await import('../browsers/service');
    const res = await revokeSealedFullCdp(c.get('auth'), dryRun);
    if (!dryRun) {
      await audit(c, 'admin.browsers.sealed_full_cdp_revoke', {
        resourceType: 'browser', resourceId: '*', status: res.failed.length ? 'error' : 'ok',
        metadata: { found: res.found, revoked: res.revoked, proxies_restarted: res.proxies_restarted, failed: res.failed.length }, sync: true,
      });
    }
    return c.json(res);
  });
