// QR card links: platinum.dev/cm/<id> (cardLinks.ts). Two surfaces.
//
// ADMIN, /internal/admin/card-links (server.ts gates /internal/admin/* on
// auth.role === 'admin'; every handler checks again, like promotionsAdmin.ts).
// Every mutation writes a SYNCHRONOUS audit row before it answers. A card is
// disabled, never deleted: once its id is printed it must resolve forever.
//
//   GET  /                 every card with scan_count and last_scan_at
//   POST /                 make one: a generated id, or a custom one in the alphabet
//   POST /import           load printed cards with their exact text; idempotent
//   POST /:id/disable      stop serving it and stop recording its scans
//   GET  /:id/scans        its last 200 scan records
//
// PUBLIC, /v1/public/card-links (no auth; mounted before the /v1 auth
// middleware, like /v1/contact). The web server is the caller: the /cm/<id>
// page reads the card and, after answering a person, records the open.
//
//   GET  /:id              { label, offer, subject, body } for an enabled card, else 404
//   POST /:id/scan         { device, city, country, choice? } -> one scan record: an
//                          open of the page, or (with choice book|email|self) the
//                          choice the person clicked there; only opens add to scan_count
//
// The scan records cannot be inflated past SCANS_PER_MINUTE per card per
// minute (opens and choices together): one UPDATE checks the card's minute window and counts it under the
// row lock, and the scan row is inserted only when that UPDATE took. It stores
// no IP address, no User-Agent string and no cookie; the per-IP token buckets
// below are in memory only.

import { Hono } from 'hono';
import { z } from 'zod';
import { JsonBodyTooLargeError, readTextCapped } from '../jsonBodyCap';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { cardLinks } from '../db/schema';
import { auditRaw } from '../audit';
import { rateAllow, clientIp, rateIpKey } from '../rateLimit';
import {
  CARD_LINK_ID_RE, SCANS_PER_MINUTE, SCAN_CHOICES, SCAN_LIST_LIMIT, generateCardLinkId, isCardLinkId, scanFields,
} from '../cardLinks';
import type { AuthCtx } from '../auth';

function adminOnly(auth: AuthCtx): boolean { return auth?.role === 'admin'; }
const bad = (c: any, msg: string, code = 'bad_request') => c.json({ error: msg, code }, 400);
const notFound = (c: any) => c.json({ error: 'not found', code: 'not_found' }, 404);
const zodMsg = (e: any) => e?.issues?.[0]?.message ?? 'invalid request';

// What the card's page shows. Everything here is readable by anyone holding
// the link; private context belongs in notes.
const Text = {
  label: z.string().trim().min(1).max(80),
  offer: z.string().trim().min(1).max(200),
  subject: z.string().trim().min(1).max(150),
  body: z.string().trim().max(1000),
};
const ID_MSG = 'id must be 6 characters from a-z and 2-9 without l, o, 0 or 1';

function present(r: any) {
  return {
    id: r.id,
    label: r.label,
    offer: r.offer,
    subject: r.subject,
    body: r.body,
    notes: r.notes ?? null,
    enabled: r.enabled === true,
    created_by: r.created_by ?? null,
    created_at: r.created_at,
    disabled_at: r.disabled_at ?? null,
    scan_count: Number(r.scan_count ?? 0),
    last_scan_at: r.last_scan_at ?? null,
  };
}

const COLUMNS = sql`id, label, offer, subject, body, notes, enabled, created_by, created_at, disabled_at, scan_count, last_scan_at`;

async function readLink(id: string, handle: { execute: (q: any) => Promise<unknown> } = db): Promise<any | null> {
  const [row] = await handle.execute(sql`SELECT ${COLUMNS} FROM card_links WHERE id = ${id}`) as any[];
  return row ?? null;
}

const audit = (auth: AuthCtx, action: string, id: string, metadata?: Record<string, unknown>) => auditRaw({
  orgId: null, action, resourceType: 'card_link', resourceId: id,
  actorType: 'admin_token', actorUserId: auth.userId ?? null, status: 'ok',
  ...(metadata ? { metadata } : {}),
}, { sync: true });

export const cardLinksAdminRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .get('/', async (c) => {
    if (!adminOnly(c.get('auth'))) return c.json({ error: 'admin only' }, 403);
    const rows = await db.execute(sql`SELECT ${COLUMNS} FROM card_links ORDER BY created_at DESC, id LIMIT 1000`) as any[];
    return c.json({ card_links: rows.map(present) });
  })

  .post('/', async (c) => {
    const auth = c.get('auth');
    if (!adminOnly(auth)) return c.json({ error: 'admin only' }, 403);
    const Body = z.object({
      // Omit for a generated id; a custom one must already be in the alphabet.
      id: z.string().trim().optional(),
      label: Text.label,
      offer: Text.offer,
      subject: Text.subject.optional(),
      body: Text.body.optional(),
      notes: z.string().trim().max(2000).optional(),
    });
    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json()); } catch (e: any) { return bad(c, zodMsg(e)); }
    const custom = body.id !== undefined && body.id !== '' ? body.id : null;
    if (custom !== null && !CARD_LINK_ID_RE.test(custom)) return bad(c, ID_MSG, 'invalid_id');

    const values = {
      label: body.label,
      offer: body.offer,
      subject: body.subject ?? `${body.label} × Platinum`,
      body: body.body ?? '',
      notes: body.notes || null,
      createdBy: auth.userId ?? 'admin-token',
    };
    // A custom id that exists is a 409; a generated one that collides (one in
    // ~1e9 per existing card) draws again.
    let id: string | null = null;
    for (let tries = 0; tries < (custom ? 1 : 8) && !id; tries++) {
      const candidate = custom ?? generateCardLinkId();
      const rows = await dbGlobal.insert(cardLinks).values({ id: candidate, ...values })
        .onConflictDoNothing({ target: cardLinks.id }).returning({ id: cardLinks.id });
      if (rows.length) id = rows[0].id;
      else if (custom) return c.json({ error: 'that id is already a card link', code: 'id_taken' }, 409);
    }
    if (!id) return c.json({ error: 'could not draw an unused id', code: 'id_exhausted' }, 503);

    await audit(auth, 'card_link.created', id, { custom_id: custom !== null, label: values.label });
    return c.json({ card_link: present(await readLink(id, dbGlobal)) }, 201);
  })

  // The printed cards, with their exact text, from apps/web/lib/cm-links.ts
  // (the admin panel sends that table). A card that already exists is left
  // exactly as it is, so running it again changes nothing.
  .post('/import', async (c) => {
    const auth = c.get('auth');
    if (!adminOnly(auth)) return c.json({ error: 'admin only' }, 403);
    const Body = z.object({
      links: z.array(z.object({
        id: z.string().regex(CARD_LINK_ID_RE, ID_MSG),
        label: Text.label, offer: Text.offer, subject: Text.subject, body: Text.body,
      })).min(1).max(500),
    });
    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json()); } catch (e: any) { return bad(c, zodMsg(e)); }
    const ids = body.links.map((l) => l.id);
    if (new Set(ids).size !== ids.length) return bad(c, 'an id appears twice in links');

    const createdBy = auth.userId ?? 'admin-token';
    const inserted = await dbGlobal.insert(cardLinks)
      .values(body.links.map((l) => ({ ...l, createdBy })))
      .onConflictDoNothing({ target: cardLinks.id })
      .returning({ id: cardLinks.id });
    const imported = inserted.map((r) => r.id).sort();
    await audit(auth, 'card_link.imported', 'import', { imported, existing: ids.length - imported.length });
    return c.json({ imported, existing: ids.length - imported.length });
  })

  .post('/:id/disable', async (c) => {
    const auth = c.get('auth');
    if (!adminOnly(auth)) return c.json({ error: 'admin only' }, 403);
    const id = c.req.param('id');
    if (!isCardLinkId(id)) return notFound(c);
    const rows = await dbGlobal.execute(sql`
      UPDATE card_links SET enabled = false, disabled_at = COALESCE(disabled_at, now())
       WHERE id = ${id}
      RETURNING ${COLUMNS}
    `) as any[];
    if (rows.length === 0) return notFound(c);
    await audit(auth, 'card_link.disabled', id);
    return c.json({ card_link: present(rows[0]) });
  })

  .get('/:id/scans', async (c) => {
    if (!adminOnly(c.get('auth'))) return c.json({ error: 'admin only' }, 403);
    const id = c.req.param('id');
    if (!isCardLinkId(id)) return notFound(c);
    const link = await readLink(id);
    if (!link) return notFound(c);
    const scans = await db.execute(sql`
      SELECT id, scanned_at, action, device, city, country FROM card_link_scans
       WHERE link_id = ${id}
       ORDER BY scanned_at DESC, id DESC
       LIMIT ${SCAN_LIST_LIMIT}
    `) as any[];
    return c.json({
      card_link: present(link),
      scans: scans.map((s) => ({
        id: s.id, scanned_at: s.scanned_at, action: s.action, device: s.device, city: s.city ?? null, country: s.country ?? null,
      })),
    });
  });

// Per-IP courtesy buckets (in memory, never stored). The web server is the
// real caller, so its egress IPs share them: sized well above a person's rate.
const throttled = (c: any, kind: string, ratePerS: number, burst: number) =>
  !rateAllow(`card-link-${kind}:ip:${rateIpKey(clientIp(c.req.raw.headers)) || 'noip'}`, ratePerS, burst);
const MAX_SCAN_BODY = 2048;

export const cardLinksPublicRoute = new Hono()

  .get('/:id', async (c) => {
    if (throttled(c, 'read', 5, 60)) return c.json({ error: 'too many requests', code: 'rate_limited' }, 429);
    c.header('cache-control', 'no-store');
    const id = c.req.param('id');
    if (!isCardLinkId(id)) return notFound(c);
    const [row] = await db.execute(sql`
      SELECT label, offer, subject, body FROM card_links WHERE id = ${id} AND enabled
    `) as any[];
    if (!row) return notFound(c);
    return c.json({ label: row.label, offer: row.offer, subject: row.subject, body: row.body });
  })

  .post('/:id/scan', async (c) => {
    if (throttled(c, 'scan', 2, 30)) return c.json({ error: 'too many requests', code: 'rate_limited' }, 429);
    const id = c.req.param('id');
    if (!isCardLinkId(id)) return notFound(c);
    // Anonymous: read through the counted reader. The Content-Length check
    // alone let a chunked body (no header) buffer up to Bun's 128 MiB per
    // request before the length test below ever ran.
    let raw: string;
    try {
      raw = await readTextCapped(c.req.raw, MAX_SCAN_BODY);
    } catch (e) {
      if (e instanceof JsonBodyTooLargeError) return c.json({ error: 'body too large', code: 'too_large' }, 413);
      throw e;
    }
    if (raw.length > MAX_SCAN_BODY) return c.json({ error: 'body too large', code: 'too_large' }, 413);
    let input: unknown = {};
    if (raw.trim() !== '') {
      try { input = JSON.parse(raw); } catch { return bad(c, 'body must be JSON', 'invalid_json'); }
    }
    const choice = (input as { choice?: unknown } | null)?.choice;
    if (choice !== undefined && choice !== null && !(typeof choice === 'string' && SCAN_CHOICES.has(choice))) {
      return bad(c, 'choice must be book, email or self', 'invalid_choice');
    }
    const f = scanFields(input);

    const open = f.action === 'open' ? 1 : 0;
    const recorded = await dbGlobal.execute(sql`
      WITH bump AS (
        UPDATE card_links
           SET scan_count = scan_count + ${open},
               last_scan_at = CASE WHEN ${open} = 1 THEN now() ELSE last_scan_at END,
               scan_window_count = CASE WHEN scan_window_start = date_trunc('minute', now())
                                        THEN scan_window_count + 1 ELSE 1 END,
               scan_window_start = date_trunc('minute', now())
         WHERE id = ${id} AND enabled
           AND (scan_window_start IS DISTINCT FROM date_trunc('minute', now())
                OR scan_window_count < ${SCANS_PER_MINUTE})
        RETURNING id
      )
      INSERT INTO card_link_scans (id, link_id, scanned_at, action, device, city, country)
      SELECT ${ulid()}::text, id, now(), ${f.action}::text, ${f.device}::text, ${f.city}::text, ${f.country}::text FROM bump
      RETURNING id
    `) as any[];
    if (recorded.length) return c.json({ recorded: true }, 202);

    // Not recorded: an unknown or disabled card (404), or this minute's cap.
    const [cur] = await dbGlobal.execute(sql`SELECT enabled FROM card_links WHERE id = ${id}`) as any[];
    if (!cur || cur.enabled !== true) return notFound(c);
    return c.json({ recorded: false, reason: 'capped' }, 202);
  });
