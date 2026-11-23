// Referral payouts, the operator's side: /internal/admin/referral-payouts.
// server.ts gates /internal/admin/* on auth.role === 'admin' (and the admin IP
// allowlist); every handler checks again, like cardLinksAdmin.ts. Every state
// change writes a SYNCHRONOUS audit row before it answers.
//
//   GET  /?state=requested|paid|rejected|all   the requests, newest first, with totals per state
//   GET  /:id                                  one request: the user, the method, every earning it pays
//   POST /:id/paid     { reference }           requested -> paid: its earnings move to paid
//   POST /:id/reject   { reason }              requested -> rejected: its earnings return to available
//   POST /reconcile                            run the referral sweep now (release due holds, accrue missed cash)
//
// Credits payouts are granted at once and arrive here already paid; they are
// listed for the record and cannot be decided.

import { Hono } from 'hono';
import { z } from 'zod';
import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { audit } from '../audit';
import { decidePayout, presentPayout, reconcileReferrals } from '../referrals';
import type { AuthCtx } from '../auth';

const adminOnly = (auth: AuthCtx | undefined) => auth?.role === 'admin';
const forbid = (c: any) => c.json({ error: 'admin only', code: 'forbidden' }, 403);
const zodMsg = (e: any) => e?.issues?.[0]?.message ?? 'invalid request';
const STATES = new Set(['requested', 'paid', 'rejected']);
const ID_RE = /^rp_[0-9A-Z]{26}$/;
const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

const Note = (field: string) => z.object({ [field]: z.string().trim().min(1, `${field} is required`).max(500) });

export const referralsAdminRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .get('/', async (c) => {
    if (!adminOnly(c.get('auth'))) return forbid(c);
    const q = c.req.query('state') ?? 'requested';
    const state = q === 'all' ? null : (STATES.has(q) ? q : 'requested');
    const filter = state ? sql`WHERE p.state = ${state}` : sql``;
    const rows = await db.execute(sql`
      SELECT p.*, u.email AS user_email,
             (SELECT COUNT(*)::int FROM referral_earnings e WHERE e.payout_id = p.id) AS earnings
        FROM referral_payouts p LEFT JOIN bauth_user u ON u.id = p.user_id
        ${filter}
       ORDER BY p.requested_at DESC, p.id DESC LIMIT 500`) as any[];
    const totals = await db.execute(sql`
      SELECT state, method, COUNT(*)::int AS count, COALESCE(SUM(amount_micros), 0)::bigint AS amount_micros
        FROM referral_payouts GROUP BY state, method`) as any[];
    const [ledger] = await db.execute(sql`
      SELECT COALESCE(SUM(amount_micros) FILTER (WHERE state = 'pending'), 0)::bigint AS pending,
             COALESCE(SUM(amount_micros) FILTER (WHERE state = 'available'), 0)::bigint AS available,
             COALESCE(SUM(amount_micros) FILTER (WHERE state = 'in_payout'), 0)::bigint AS in_payout,
             COALESCE(SUM(amount_micros) FILTER (WHERE state = 'paid'), 0)::bigint AS paid,
             COUNT(*) FILTER (WHERE state = 'rejected_self')::int AS rejected_self
        FROM referral_earnings`) as any[];
    return c.json({
      state: state ?? 'all',
      payouts: rows.map((r) => ({ ...presentPayout(r), user_id: r.user_id, user_email: r.user_email ?? null, earnings: n(r.earnings), decided_by: r.decided_by ?? null })),
      totals: totals.map((t) => ({ state: t.state, method: t.method, count: n(t.count), amount_micros: n(t.amount_micros) })),
      earnings: {
        pending_micros: n(ledger?.pending), available_micros: n(ledger?.available),
        in_payout_micros: n(ledger?.in_payout), paid_micros: n(ledger?.paid), rejected_self: n(ledger?.rejected_self),
      },
    });
  })

  .post('/reconcile', async (c) => {
    if (!adminOnly(c.get('auth'))) return forbid(c);
    const r = await reconcileReferrals();
    await audit(c, 'referral.reconciled', { resourceType: 'referral', resourceId: 'sweep', sync: true, metadata: r });
    return c.json(r);
  })

  .get('/:id', async (c) => {
    if (!adminOnly(c.get('auth'))) return forbid(c);
    const id = c.req.param('id');
    if (!ID_RE.test(id)) return c.json({ error: 'not found', code: 'not_found' }, 404);
    const [p] = await db.execute(sql`
      SELECT p.*, u.email AS user_email, u.name AS user_name FROM referral_payouts p
        LEFT JOIN bauth_user u ON u.id = p.user_id WHERE p.id = ${id}`) as any[];
    if (!p) return c.json({ error: 'not found', code: 'not_found' }, 404);
    const earnings = await db.execute(sql`
      SELECT e.id, e.kind, e.state, e.cash_cents, e.rate_bp, e.amount_micros, e.note, e.source_at, e.referred_org_id,
             e.source_ledger_id, r.referred_user_id, u.email AS referred_email
        FROM referral_earnings e
        JOIN referrals r ON r.id = e.referral_id
        LEFT JOIN bauth_user u ON u.id = r.referred_user_id
       WHERE e.payout_id = ${id}
       ORDER BY e.source_at, e.id`) as any[];
    return c.json({
      payout: { ...presentPayout(p), user_id: p.user_id, user_email: p.user_email ?? null, user_name: p.user_name ?? null, decided_by: p.decided_by ?? null, credit_ledger_id: p.credit_ledger_id ?? null },
      earnings: earnings.map((e) => ({
        id: e.id, kind: e.kind, state: e.state, cash_cents: n(e.cash_cents), rate_bp: n(e.rate_bp), amount_micros: n(e.amount_micros),
        note: e.note ?? null, source_at: e.source_at, referred_org_id: e.referred_org_id, referred_user_id: e.referred_user_id,
        referred_email: e.referred_email ?? null, source_ledger_id: e.source_ledger_id,
      })),
    });
  })

  .post('/:id/paid', async (c) => {
    const auth = c.get('auth');
    if (!adminOnly(auth)) return forbid(c);
    const id = c.req.param('id');
    let body: { reference: string };
    try { body = Note('reference').parse(await c.req.json()) as { reference: string }; } catch (e: any) {
      return c.json({ error: zodMsg(e), code: 'bad_request' }, 400);
    }
    const r = ID_RE.test(id)
      ? await decidePayout({ id, decision: 'paid', note: body.reference, adminUserId: auth.userId ?? null })
      : { ok: false as const, status: 404 as const, code: 'not_found', message: 'no such payout' };
    await audit(c, 'referral.payout_paid', {
      resourceType: 'referral_payout', resourceId: id, sync: true, status: r.ok ? 'ok' : 'denied',
      metadata: r.ok ? { amount_micros: r.payout.amount_micros, method: r.payout.method, reference: body.reference, earnings: r.earnings } : { refused: r.code },
    });
    if (!r.ok) return c.json({ error: r.message, code: r.code }, r.status);
    return c.json({ payout: r.payout, earnings: r.earnings });
  })

  .post('/:id/reject', async (c) => {
    const auth = c.get('auth');
    if (!adminOnly(auth)) return forbid(c);
    const id = c.req.param('id');
    let body: { reason: string };
    try { body = Note('reason').parse(await c.req.json()) as { reason: string }; } catch (e: any) {
      return c.json({ error: zodMsg(e), code: 'bad_request' }, 400);
    }
    const r = ID_RE.test(id)
      ? await decidePayout({ id, decision: 'rejected', note: body.reason, adminUserId: auth.userId ?? null })
      : { ok: false as const, status: 404 as const, code: 'not_found', message: 'no such payout' };
    await audit(c, 'referral.payout_rejected', {
      resourceType: 'referral_payout', resourceId: id, sync: true, status: r.ok ? 'ok' : 'denied',
      metadata: r.ok ? { amount_micros: r.payout.amount_micros, method: r.payout.method, reason: body.reason, earnings_returned: r.earnings } : { refused: r.code },
    });
    if (!r.ok) return c.json({ error: r.message, code: r.code }, r.status);
    return c.json({ payout: r.payout, earnings: r.earnings });
  });
