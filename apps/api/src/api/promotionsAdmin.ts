// Admin promotions management. Platform-admin only (mounted under
// /internal/admin/*, which the server gates on auth.role === 'admin'). Every
// mutation writes a SYNCHRONOUS audit row before returning.
//
// Post-launch immutability, enforced here: once a campaign has ANY redemption
// its code and credit cannot change and its cap can only grow; the window may be
// extended but not shortened past now; and it may be disabled instantly. A
// campaign is archived (disabled), never hard-deleted — it is a money record.

import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { auditRaw } from '../audit';
import {
  normalizeCode, isValidCustomCode, generateCode, promoStatus,
} from '../promotions';
import type { AuthCtx } from '../auth';

function adminOnly(auth: AuthCtx): boolean { return auth?.role === 'admin'; }
const bad = (c: any, msg: string, code = 'bad_request') => c.json({ error: msg, code }, 400);

// USD -> µ$, whole-cent rounded so exposure math is exact.
const toMicros = (usd: number) => Math.round(usd * 1_000_000);
const zodMsg = (e: any) => e?.issues?.[0]?.message ?? 'invalid request';

// One row shaped for the admin table: computed status + exposure figures.
function present(p: any) {
  const credit = Number(p.credit_micros);
  const cap = Number(p.max_redemptions);
  const count = Number(p.redemption_count);
  const status = promoStatus({
    enabled: p.enabled, disabledAt: p.disabled_at ? new Date(p.disabled_at) : null,
    startsAt: new Date(p.starts_at), endsAt: new Date(p.ends_at),
    redemptionCount: count, maxRedemptions: cap,
  });
  return {
    id: p.id,
    name: p.name,
    code: p.code_normalized,
    credit_usd: credit / 1_000_000,
    starts_at: p.starts_at,
    ends_at: p.ends_at,
    max_redemptions: cap,
    redemption_count: count,
    // Exposure: what has been handed out vs the ceiling this campaign can ever cost.
    exposure_used_usd: (credit * count) / 1_000_000,
    exposure_max_usd: (credit * cap) / 1_000_000,
    enabled: p.enabled,
    status,
    notes: p.notes ?? null,
    created_by: p.created_by ?? null,
    created_at: p.created_at,
    disabled_at: p.disabled_at ?? null,
    // The credit's life after each redemption (null = never expires), the offer
    // it belongs to (one per person across the group), and whether it is a
    // printed code with a claim page at platinum.dev/<code>.
    credit_ttl_seconds: p.credit_ttl_seconds == null ? null : Number(p.credit_ttl_seconds),
    claim_group: p.claim_group ?? null,
    public: p.is_public === true,
  };
}

// 60 s .. 10 years. Days arrive from the form; seconds let a test expire a code
// in a minute.
const TTL_MIN_S = 60;
const TTL_MAX_S = 3650 * 86_400;
const CLAIM_GROUP_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const promotionsAdminRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .get('/', async (c) => {
    if (!adminOnly(c.get('auth'))) return c.json({ error: 'admin only' }, 403);
    const rows = await db.execute(sql`
      SELECT * FROM billing_promotions ORDER BY created_at DESC LIMIT 500
    `) as any[];
    return c.json({ promotions: rows.map(present) });
  })

  .post('/', async (c) => {
    const auth = c.get('auth');
    if (!adminOnly(auth)) return c.json({ error: 'admin only' }, 403);
    const Body = z.object({
      name: z.string().trim().min(1).max(200),
      credit_usd: z.number().finite().positive().max(1_000_000),
      // Provide a custom code, or omit for an auto-generated one.
      code: z.string().trim().optional(),
      starts_at: z.string().datetime({ offset: true }),
      ends_at: z.string().datetime({ offset: true }),
      max_redemptions: z.number().int().positive().max(10_000_000),
      notes: z.string().trim().max(2000).optional(),
      enabled: z.boolean().default(true),
      credit_ttl_days: z.number().finite().positive().optional(),
      credit_ttl_seconds: z.number().int().positive().optional(),
      claim_group: z.string().trim().toLowerCase().regex(CLAIM_GROUP_RE, 'claim_group must be 1–64 chars of a-z, 0-9, . _ -').optional(),
      public: z.boolean().default(false),
    });
    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json()); } catch (e: any) { return bad(c, zodMsg(e)); }

    const starts = new Date(body.starts_at);
    const ends = new Date(body.ends_at);
    if (!(ends.getTime() > starts.getTime())) return bad(c, 'ends_at must be after starts_at');
    if (body.credit_ttl_days !== undefined && body.credit_ttl_seconds !== undefined) {
      return bad(c, 'give credit_ttl_days or credit_ttl_seconds, not both');
    }
    const ttlS = body.credit_ttl_seconds ?? (body.credit_ttl_days !== undefined ? Math.round(body.credit_ttl_days * 86_400) : null);
    if (ttlS !== null && (ttlS < TTL_MIN_S || ttlS > TTL_MAX_S)) return bad(c, 'credit lifetime must be between 1 minute and 10 years');
    if (body.public && !(body.code && body.code.trim() !== '')) return bad(c, 'a public code needs a custom code (it is printed)');

    // Resolve the code. Custom codes are validated + normalized; generated codes
    // retry on the vanishingly rare collision.
    let codeNorm: string;
    if (body.code && body.code.trim() !== '') {
      if (!isValidCustomCode(body.code, { public: body.public })) {
        return bad(c, body.public
          ? 'a public code must be 4–48 chars of A-Z, 0-9, - or _ and not a site page name (it becomes platinum.dev/<code>)'
          : 'code must be 6–48 chars of A-Z, 0-9, - or _ (case-insensitive)');
      }
      codeNorm = normalizeCode(body.code);
    } else {
      codeNorm = generateCode();
      for (let tries = 0; tries < 5; tries++) {
        const [hit] = await db.execute(sql`SELECT 1 FROM billing_promotions WHERE code_normalized = ${codeNorm} LIMIT 1`) as any[];
        if (!hit) break;
        codeNorm = generateCode();
      }
    }

    const id = `promo_${ulid()}`;
    try {
      await dbGlobal.execute(sql`
        INSERT INTO billing_promotions
          (id, name, code_normalized, credit_micros, starts_at, ends_at,
           max_redemptions, redemption_count, enabled, notes, created_by, created_at, updated_at,
           credit_ttl_seconds, claim_group, is_public)
        VALUES (${id}, ${body.name}, ${codeNorm}, ${toMicros(body.credit_usd)},
                ${starts.toISOString()}::timestamptz, ${ends.toISOString()}::timestamptz,
                ${body.max_redemptions}, 0, ${body.enabled}, ${body.notes ?? null},
                ${auth.userId ?? 'admin-token'}, now(), now(),
                ${ttlS}, ${body.claim_group ?? null}, ${body.public})
      `);
    } catch (e: any) {
      if (String(e?.code ?? e?.cause?.code) === '23505') return c.json({ error: 'code already exists', code: 'code_taken' }, 409);
      throw e;
    }

    await auditRaw({
      orgId: null, action: 'promotion.created', resourceType: 'promotion', resourceId: id,
      actorType: 'admin_token', actorUserId: auth.userId ?? null, status: 'ok',
      metadata: { code: codeNorm, credit_usd: body.credit_usd, max_redemptions: body.max_redemptions,
                  exposure_max_usd: body.credit_usd * body.max_redemptions,
                  starts_at: body.starts_at, ends_at: body.ends_at,
                  credit_ttl_seconds: ttlS, claim_group: body.claim_group ?? null, public: body.public },
    }, { sync: true });

    const [row] = await dbGlobal.execute(sql`SELECT * FROM billing_promotions WHERE id = ${id}`) as any[];
    return c.json({ promotion: present(row) }, 201);
  })

  .get('/:id', async (c) => {
    if (!adminOnly(c.get('auth'))) return c.json({ error: 'admin only' }, 403);
    const [row] = await db.execute(sql`SELECT * FROM billing_promotions WHERE id = ${c.req.param('id')}`) as any[];
    if (!row) return c.json({ error: 'not found', code: 'not_found' }, 404);
    return c.json({ promotion: present(row) });
  })

  .patch('/:id', async (c) => {
    const auth = c.get('auth');
    if (!adminOnly(auth)) return c.json({ error: 'admin only' }, 403);
    const id = c.req.param('id');
    const Body = z.object({
      name: z.string().trim().min(1).max(200).optional(),
      max_redemptions: z.number().int().positive().max(10_000_000).optional(),
      ends_at: z.string().datetime({ offset: true }).optional(),
      notes: z.string().trim().max(2000).nullable().optional(),
      enabled: z.boolean().optional(),
    });
    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json()); } catch (e: any) { return bad(c, zodMsg(e)); }

    // The immutability rules are checked against the row LOCKED, in the same
    // transaction as the UPDATE. Redemption takes the same row lock to count, so
    // a redemption committing between an unlocked read and the write can no
    // longer slip under a cap that was validated against the older count.
    const outcome = await dbGlobal.transaction(async (tx: any): Promise<{ error: string; status: 400 | 404 } | null> => {
      const [cur] = await tx.execute(sql`SELECT * FROM billing_promotions WHERE id = ${id} FOR UPDATE`) as any[];
      if (!cur) return { error: 'not found', status: 404 };

      const hasRedemptions = Number(cur.redemption_count) > 0;
      const sets: any[] = [];
      if (body.name !== undefined) sets.push(sql`name = ${body.name}`);
      if (body.notes !== undefined) sets.push(sql`notes = ${body.notes}`);
      if (body.enabled !== undefined) sets.push(sql`enabled = ${body.enabled}`);

      // Cap: may only GROW once redemptions exist (never strand a redeemed slot).
      if (body.max_redemptions !== undefined) {
        if (hasRedemptions && body.max_redemptions < Number(cur.max_redemptions)) {
          return { error: 'redemption cap can only be increased once a promotion has redemptions', status: 400 };
        }
        if (body.max_redemptions < Number(cur.redemption_count)) {
          return { error: 'redemption cap cannot be below the current redemption count', status: 400 };
        }
        sets.push(sql`max_redemptions = ${body.max_redemptions}`);
      }
      // Window: may be EXTENDED, not shortened past now (would retro-close a live code).
      if (body.ends_at !== undefined) {
        const newEnd = new Date(body.ends_at);
        if (hasRedemptions && newEnd.getTime() < Number(new Date(cur.ends_at).getTime())) {
          return { error: 'expiration can only be extended once a promotion has redemptions', status: 400 };
        }
        if (newEnd.getTime() <= new Date(cur.starts_at).getTime()) {
          return { error: 'ends_at must be after starts_at', status: 400 };
        }
        sets.push(sql`ends_at = ${newEnd.toISOString()}::timestamptz`);
      }
      if (sets.length === 0) return { error: 'no editable fields provided', status: 400 };

      sets.push(sql`updated_at = now()`);
      await tx.execute(sql`UPDATE billing_promotions SET ${sql.join(sets, sql`, `)} WHERE id = ${id}`);
      return null;
    });
    if (outcome?.status === 404) return c.json({ error: 'not found', code: 'not_found' }, 404);
    if (outcome) return bad(c, outcome.error);

    await auditRaw({
      orgId: null, action: 'promotion.updated', resourceType: 'promotion', resourceId: id,
      actorType: 'admin_token', actorUserId: auth.userId ?? null, status: 'ok',
      metadata: { changes: Object.keys(body) },
    }, { sync: true });

    const [after] = await dbGlobal.execute(sql`SELECT * FROM billing_promotions WHERE id = ${id}`) as any[];
    return c.json({ promotion: present(after) });
  })

  .post('/:id/disable', async (c) => {
    const auth = c.get('auth');
    if (!adminOnly(auth)) return c.json({ error: 'admin only' }, 403);
    const id = c.req.param('id');
    const rows = await dbGlobal.execute(sql`
      UPDATE billing_promotions
         SET enabled = false, disabled_at = COALESCE(disabled_at, now()), updated_at = now()
       WHERE id = ${id}
      RETURNING id
    `) as any[];
    if (rows.length === 0) return c.json({ error: 'not found', code: 'not_found' }, 404);
    await auditRaw({
      orgId: null, action: 'promotion.disabled', resourceType: 'promotion', resourceId: id,
      actorType: 'admin_token', actorUserId: auth.userId ?? null, status: 'ok',
    }, { sync: true });
    const [after] = await dbGlobal.execute(sql`SELECT * FROM billing_promotions WHERE id = ${id}`) as any[];
    return c.json({ promotion: present(after) });
  })

  .get('/:id/redemptions', async (c) => {
    if (!adminOnly(c.get('auth'))) return c.json({ error: 'admin only' }, 403);
    const id = c.req.param('id');
    const rows = await db.execute(sql`
      SELECT r.id, r.org_id, r.actor_user_id, r.amount_micros, r.ledger_id, r.redeemed_at,
             r.expires_at, r.expired_at, r.expired_micros,
             o.name AS org_name
        FROM billing_promotion_redemptions r
        LEFT JOIN bauth_organization o ON o.id = r.org_id
       WHERE r.promotion_id = ${id}
       ORDER BY r.redeemed_at DESC
       LIMIT 1000
    `) as any[];
    return c.json({
      redemptions: rows.map((r) => ({
        id: r.id, org_id: r.org_id, org_name: r.org_name ?? null,
        actor_user_id: r.actor_user_id ?? null,
        amount_usd: Number(r.amount_micros) / 1_000_000,
        ledger_id: r.ledger_id ?? null, redeemed_at: r.redeemed_at,
        expires_at: r.expires_at ?? null, expired_at: r.expired_at ?? null,
        expired_usd: r.expired_micros == null ? null : Number(r.expired_micros) / 1_000_000,
      })),
    });
  });
