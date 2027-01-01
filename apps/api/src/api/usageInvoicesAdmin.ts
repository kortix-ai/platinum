// Operator levers for monthly usage statements (usageInvoices.ts).
//
//   POST /internal/admin/billing/usage-invoices          { org_id, month, dry_run? }
//     dry_run:true  → the statement's lines, regions, completeness and what the
//                     ledger charged (charged_usd, charged_in_full). No Stripe
//                     call, no write. THIS region is read live, so a month no
//                     pass has reported yet can still be previewed.
//     dry_run:false → records this region's share, then raises the statement
//                     (409 while another region's share is missing).
//   POST /internal/admin/billing/usage-invoices/report   { org_id, month }
//     records THIS region's share now. Call it on each region's API to fill a
//     month the hourly pass did not cover (an org granted after the fact).
//
// Admin credential only. Raising a statement moves no money: its total is $0.

import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthCtx } from '../auth';
import { auditRaw } from '../audit';
import { billingConfigured } from '../stripe';
import {
  STATEMENT_DELAY_MS, chargedInFull, chargedMicros, issueStatement, previewStatement, reportRegionUsage, usageInvoicesEnabled,
} from '../usageInvoices';
import { monthKey, monthOf, nextMonth, parseMonth } from '../usageInvoiceLines';

const Body = z.object({
  org_id: z.string().min(1).max(200),
  month: z.string(),
  dry_run: z.boolean().optional(),
});

function actorOf(auth: AuthCtx): string {
  return (auth?.userId as string | undefined) ?? `admin_token:${auth?.apiKeyId ?? 'env'}`;
}

/** Parse and check the body. A statement is for a CLOSED month; a dry run may
 *  preview the current one, month to date. */
function parse(raw: unknown, opts: { allowOpen: boolean }):
  { ok: true; orgId: string; monthMs: number; dryRun: boolean } | { ok: false; error: string } {
  const r = Body.safeParse(raw);
  if (!r.success) return { ok: false, error: 'body must be { org_id, month: "YYYY-MM", dry_run? }' };
  const monthMs = parseMonth(r.data.month);
  if (monthMs == null) return { ok: false, error: 'month must be "YYYY-MM"' };
  const current = monthOf(Date.now());
  if (monthMs > current) return { ok: false, error: 'month is in the future' };
  const dryRun = r.data.dry_run === true;
  if (monthMs === current && !(opts.allowOpen && dryRun)) {
    return { ok: false, error: 'month is not over yet; only a dry run can preview it' };
  }
  return { ok: true, orgId: r.data.org_id, monthMs, dryRun };
}

export const usageInvoicesAdminRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .post('/billing/usage-invoices', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin credential required' }, 403);
    const p = parse(await c.req.json().catch(() => null), { allowOpen: true });
    if (!p.ok) return c.json({ error: p.error, code: 'bad_request' }, 400);

    if (p.dryRun) {
      const preview = await previewStatement(p.orgId, p.monthMs, { live: true });
      // What the ledger says the balance was charged: a statement is raised only
      // when it covers the usage (issueStatement's not_charged).
      const charged = await chargedMicros(p.orgId, p.monthMs);
      return c.json({ dry_run: true, ...preview, charged_usd: charged / 1e6, charged_in_full: chargedInFull(charged, preview) });
    }
    if (!billingConfigured()) return c.json({ error: 'billing is not configured', code: 'billing_unavailable' }, 503);
    // The passes wait STATEMENT_DELAY_MS for the month's last settlements to
    // commit and ship; a hand-raised statement freezes its lines just the same.
    if (Date.now() < nextMonth(p.monthMs) + STATEMENT_DELAY_MS) {
      return c.json({ error: `the month closed less than ${STATEMENT_DELAY_MS / 3600_000} h ago; its last settlements may still be landing`, code: 'too_early' }, 409);
    }
    if (!usageInvoicesEnabled(p.orgId)) {
      return c.json({ error: 'usage statements are off for this org: grant limits.org_overrides[org].usageInvoices first', code: 'not_enabled' }, 409);
    }

    // This region's share first, so an operator on the home region does not
    // wait an hour for the pass to record it.
    await reportRegionUsage(p.orgId, p.monthMs);
    const r = await issueStatement(p.orgId, p.monthMs);
    await auditRaw({
      orgId: p.orgId, apiKeyId: auth.apiKeyId ?? null, actorUserId: auth.userId ?? null,
      actorType: 'admin_token', action: 'billing.admin_usage_statement', resourceType: 'usage_statement',
      resourceId: `${p.orgId}:${monthKey(p.monthMs)}`,
      metadata: { actor: actorOf(auth), outcome: r.status }, status: r.status === 'failed' ? 'error' : 'ok',
    }).catch(() => {});
    if (r.status === 'incomplete') {
      return c.json({ error: 'another region has not reported this month yet; call POST /internal/admin/billing/usage-invoices/report on its API', code: 'incomplete', ...r }, 409);
    }
    if (r.status === 'failed') return c.json({ status: r.status, error: r.error, code: 'upstream_error' }, 502);
    return c.json(r);
  })

  .post('/billing/usage-invoices/report', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin credential required' }, 403);
    const p = parse(await c.req.json().catch(() => null), { allowOpen: false });
    if (!p.ok) return c.json({ error: p.error, code: 'bad_request' }, 400);
    const r = await reportRegionUsage(p.orgId, p.monthMs);
    await auditRaw({
      orgId: p.orgId, apiKeyId: auth.apiKeyId ?? null, actorUserId: auth.userId ?? null,
      actorType: 'admin_token', action: 'billing.admin_usage_report', resourceType: 'usage_statement',
      resourceId: `${p.orgId}:${monthKey(p.monthMs)}`,
      metadata: { actor: actorOf(auth), region: r.region, total_micros: r.total_micros },
    }).catch(() => {});
    return c.json({ org_id: p.orgId, month: monthKey(p.monthMs), region: r.region, total_usd: r.total_micros / 1e6 });
  });
