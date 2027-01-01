// Webhook subscriptions per org. Matches the E2B shape:
//   POST /v1/webhooks            { url, secret, events }
//   GET  /v1/webhooks            (org-scoped)
//   DELETE /v1/webhooks/:id
//
// Events fire via fireWebhook() which lives in webhookEmitter.ts and is called
// from /internal/hosts/:id/commands/complete and other state-transition paths.
// Signature: header `x-pt-signature: sha256=<hex>` of HMAC-SHA-256 over the
// JSON body with the webhook secret as the key. The body carries `ts` (this
// attempt) and `delivery_id` (stable across retries; also `x-pt-delivery-id`),
// both under the signature — see deliveryBody() in webhookEmitter.ts.

import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { dbGlobal, type DbTx } from '../db/global';
import { webhooks, webhookCreateReceipts } from '../db/schema';
import { eq, and, sql as sqlExpr } from 'drizzle-orm';
import { audit } from '../audit';
import { orgScope, refuseOAuth } from './_helpers';
import { assertDeliverableUrl, deliverToHook, invalidateWebhookSubs, MANUAL_RETRY_TAG, WEBHOOK_EVENTS } from '../webhookEmitter';
import { openWebhookSecret, sealWebhookSecret } from '../webhookSecret';
import { canonicalJson, idemKeyInvalid, sha256hex } from '../idempotency';
import { cfgBool, K, globalCreateIdempotencyEnabled, webhookCreateIdempotencyEnabled, regionalCreateIdempotencyEnabled } from '../config';
import { createKeyReused, globalCreateReceipt, lockGlobalCreate } from '../globalCreateReceipt';
import type { AuthCtx } from '../auth';
import { rateCheck } from '../rateLimit';
import { finiteInt } from './queryInt';
import { auditTotal } from './audit';

// Subscription events: the canonical lifecycle names plus '*' (all). Validated
// at create/update so a typo'd event is a 400 instead of a subscription that
// silently never fires.
const eventsList = z.array(z.enum([...WEBHOOK_EVENTS, '*'] as [string, ...string[]]))
  .min(1, 'subscribe to at least one event (or ["*"])')
  // Every name is from the list, so more entries than the list are repeats;
  // the array is stored and copied into the audit row as sent.
  .max(WEBHOOK_EVENTS.length + 1, 'too many events (each name once)');
// A URL is stored, copied into audit rows and dialled on every delivery.
const hookUrl = z.string().max(2048, 'url too long (2048 max)').url();

/**
 * Test deliveries: each is a real outbound POST from our addresses to a URL the
 * caller chose, and a delivery row that is kept. At the org write budget (20/s)
 * that was a request flood pointed at any public endpoint, from every free org.
 * A person clicking "send test" needs a few; per webhook 5 then one per 10 s,
 * per org 20 then one per 3 s.
 */
export const WEBHOOK_TEST_PACE = Object.freeze({
  hook: { ratePerS: 1 / 10, burst: 5 },
  org:  { ratePerS: 1 / 3, burst: 20 },
});
export function takeWebhookTest(orgId: string, hookId: string, now: number = Date.now()): { ok: true } | { ok: false; retryAfterS: number } {
  const h = rateCheck(`whtest:hook:${hookId}`, WEBHOOK_TEST_PACE.hook.ratePerS, WEBHOOK_TEST_PACE.hook.burst, now);
  if (!h.ok) return { ok: false, retryAfterS: h.retryAfterS };
  const o = rateCheck(`whtest:org:${orgId}`, WEBHOOK_TEST_PACE.org.ratePerS, WEBHOOK_TEST_PACE.org.burst, now);
  if (!o.ok) return { ok: false, retryAfterS: o.retryAfterS };
  return { ok: true };
}
/**
 * Manual delivery retries: each one re-arms a row for an immediate outbound
 * POST (and resets its attempt budget), so unpaced it was the same flood as
 * an unpaced test send. A person retrying after fixing their endpoint needs a
 * handful; per webhook 10 then one per 10 s, per org 60 a minute.
 */
export const WEBHOOK_RETRY_PACE = Object.freeze({
  hook: { ratePerS: 1 / 10, burst: 10 },
  org:  { ratePerS: 1, burst: 60 },
});
export function takeWebhookRetry(orgId: string, hookId: string, now: number = Date.now()): { ok: true } | { ok: false; retryAfterS: number } {
  const h = rateCheck(`whretry:hook:${hookId}`, WEBHOOK_RETRY_PACE.hook.ratePerS, WEBHOOK_RETRY_PACE.hook.burst, now);
  if (!h.ok) return { ok: false, retryAfterS: h.retryAfterS };
  const o = rateCheck(`whretry:org:${orgId}`, WEBHOOK_RETRY_PACE.org.ratePerS, WEBHOOK_RETRY_PACE.org.burst, now);
  if (!o.ok) return { ok: false, retryAfterS: o.retryAfterS };
  return { ok: true };
}
// The largest offset a list honours: far past any real page, and a finite
// integer Postgres takes.
const LIST_OFFSET_MAX = 2_000_000_000;
// GET /:id/deliveries: deepest offset, and how many rows the total counts.
export const DELIVERIES_OFFSET_MAX = 10_000;
export const DELIVERIES_COUNT_CAP = 10_000;

// A new webhook with no events listed gets every event; an update never does.
// zod 4 (#3186) applies an inner .default() under .optional(), unlike zod 3:
// with the default shared, PATCH {} answered 200 and set events to ["*"]
// (webhooks.create_validation, 2026-11-10), and PATCH {enabled: false}
// re-subscribed a paused webhook to every event.
const eventsSchema = eventsList.default(['*']);

/** PATCH /v1/webhooks/:id body: only the fields sent change. */
export const webhookPatchBody = z.object({
  enabled: z.boolean().optional(),
  url:     hookUrl.optional(),
  events:  eventsList.optional(),
});

export const webhooksRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/', async (c) => {
    { const no = refuseOAuth(c as any, 'creating a webhook'); if (no) return no; }
    const auth = c.get('auth');
    c.header('Cache-Control', 'no-store');
    // A webhook carries the org's signed event stream to a URL: an owner or admin
    // decides where it goes (a member repointing one hands the stream to anyone).
    if (auth.orgRole === 'member') return c.json({ error: 'owner/admin only', code: 'forbidden' }, 403);
    const raw: unknown = await c.req.json();
    const enabled = globalCreateIdempotencyEnabled(auth.orgId) || webhookCreateIdempotencyEnabled(auth.orgId) || regionalCreateIdempotencyEnabled(auth.orgId);
    const suppliedKey = c.req.header('idempotency-key');
    if (!enabled && suppliedKey !== undefined && !idemKeyInvalid(suppliedKey)
      && (await globalCreateReceipt(dbGlobal, auth.orgId, suppliedKey))?.operationId) return c.json(createKeyReused.response, createKeyReused.status);
    const key = enabled ? suppliedKey : undefined;
    if (key !== undefined && idemKeyInvalid(key)) {
      return c.json({ error: 'Idempotency-Key must have 8-255 characters', code: 'idempotency_key_invalid' }, 400);
    }
    // Fingerprint BEFORE minting the optional secret. Reordered JSON is the
    // same request; a changed field (including an ignored field) is not.
    const requestHash = sha256hex(canonicalJson(raw));
    const replay = async (tx: DbTx | typeof dbGlobal) => {
      if (key !== undefined) {
        const prior = await globalCreateReceipt(tx, auth.orgId, key);
        if (prior) {
          if (prior.operation !== 'webhook' || prior.requestHash !== requestHash) return createKeyReused;
          const [hook] = await tx.select().from(webhooks).where(and(
            eq(webhooks.orgId, auth.orgId), eq(webhooks.id, prior.webhookId),
          ));
          // A deleted hook cannot disclose a secret. Keep its receipt until
          // expiry, so the retry never silently creates another subscription.
          if (!hook) return { status: 409 as const,
            response: { error: 'original webhook was deleted', code: 'idempotency_replay_gone' } };
          const secret = hook.secretEnc ? openWebhookSecret(hook.secretEnc, { orgId: auth.orgId, webhookId: hook.id }) : hook.secret;
          if (!secret) throw new Error('original webhook has no signing secret');
          await audit(c, 'webhook.created', { resourceType: 'webhook', resourceId: hook.id, metadata: { replayed: true } });
          return { status: 201 as const, response: { ...prior.response, secret_returned_once: secret } };
        }
      }
    };
    if (key !== undefined) {
      const prior = await replay(dbGlobal);
      if (prior) return c.json(prior.response, prior.status);
    }
    const body = z.object({
      url:    hookUrl,
      secret: z.string().min(16, 'use a strong secret (>=16 chars)').optional(),
      events: eventsSchema,
    }).parse(raw);
    try { await assertDeliverableUrl(body.url); }
    catch (e) { return c.json({ error: e instanceof Error ? e.message : 'webhook URL is not deliverable' }, 400); }
    const create = async (tx: DbTx | typeof dbGlobal) => {
      // All opted-in creates share one GLOBAL org lock, including unkeyed
      // creates, so admission and the key check observe the same quota.
      if (enabled) await lockGlobalCreate(tx, auth.orgId);
      const prior = key === undefined ? undefined : await replay(tx);
      if (prior) return prior;
      const [{ n }] = await tx.execute(sqlExpr`SELECT count(*)::int AS n FROM webhooks WHERE org_id = ${auth.orgId}`);
      if (Number(n) >= 20) return { status: 409 as const,
        response: { error: 'webhook limit reached (20 per org); delete one first', limit: 20 } };
      const id = `wh_${ulid()}`;
      const secret = body.secret ?? crypto.randomUUID();
      await tx.insert(webhooks).values({
        id, orgId: auth.orgId, url: body.url, events: body.events,
        secretEnc: sealWebhookSecret(secret, { webhookId: id, orgId: auth.orgId }, { bound: cfgBool(K.WEBHOOK_SECRET_AAD) }),
      });
      const response = { id, url: body.url, events: body.events };
      if (key !== undefined) {
        // Conflict can only be an expired receipt: the org lock serialized the
        // lookup and creation. No pending state or distributed-commit window.
        await tx.insert(webhookCreateReceipts).values({ orgId: auth.orgId, key, operation: 'webhook',
          requestHash, webhookId: id, response, createdAt: sqlExpr`clock_timestamp()`,
        }).onConflictDoUpdate({ target: [webhookCreateReceipts.orgId, webhookCreateReceipts.key],
          set: { operation: 'webhook', requestHash, webhookId: id, response, createdAt: sqlExpr`clock_timestamp()` } });
      }
      return { status: 201 as const, createdId: id, response: { ...response, secret_returned_once: secret } };
    };
    const result = enabled ? await dbGlobal.transaction(create) : await create(dbGlobal);
    if ('createdId' in result) {
      invalidateWebhookSubs(auth.orgId);
      await audit(c, 'webhook.created', { resourceType: 'webhook', resourceId: result.createdId,
        metadata: { url: body.url, events: body.events } });
    }
    return c.json(result.response, result.status);
  })

  .get('/', async (c) => {
    const auth = c.get('auth');
    // finiteInt, not parseInt: `?limit=abc` was NaN, and drizzle drops a NaN
    // LIMIT/OFFSET instead of failing.
    const limit  = finiteInt(c.req.query('limit'),  { min: 1, max: 200, fallback: 50 })!;
    const offset = finiteInt(c.req.query('offset'), { min: 0, max: LIST_OFFSET_MAX, fallback: 0 })!;
    const paginated = c.req.query('paginated') === 'true';
    // orgScope: cross-org only for the bare ADMIN_TOKEN (SDK super-admin, no
    // session). A session-scoped dashboard admin stays pinned to their active
    // org — matches every other resource and the /deliveries + /retry handlers
    // below (previously this used a looser `org_id=* ` check that let a logged-in
    // super-admin read every org's hooks).
    const where = orgScope(auth, webhooks);
    const rows = (await db.select().from(webhooks).where(where).limit(limit).offset(offset))
      .map(({ secret: _, secretEnc: __, ...r }) => r);   // never echo the HMAC secret (plaintext or encrypted)
    if (!paginated) return c.json(rows);
    const r = await db.execute(sqlExpr`SELECT count(*)::int AS count FROM webhooks WHERE ${where}`);
    const total = Number((r as any[])[0]?.count ?? 0);
    return c.json({ rows, total, offset, limit, has_more: offset + rows.length < total });
  })

  .delete('/:id', async (c) => {
    { const no = refuseOAuth(c as any, 'deleting a webhook'); if (no) return no; }
    const auth = c.get('auth');
    // A webhook carries the org's signed event stream to a URL: an owner or admin
    // decides where it goes (a member repointing one hands the stream to anyone).
    if (auth.orgRole === 'member') return c.json({ error: 'owner/admin only', code: 'forbidden' }, 403);
    const id = c.req.param('id');
    const deleted = await dbGlobal.delete(webhooks).where(and(
      eq(webhooks.id, id),
      orgScope(auth, webhooks),
    )).returning({ id: webhooks.id, orgId: webhooks.orgId });
    if (!deleted.length) return c.json({ error: 'webhook not found' }, 404);
    invalidateWebhookSubs(deleted[0].orgId);
    await audit(c, 'webhook.deleted', { resourceType: 'webhook', resourceId: c.req.param('id'),
      metadata: {} });
    return c.json({ ok: true });
  })

  // Update a webhook: toggle enabled (pause/resume) or change url / events.
  // The `enabled` column gates fireWebhook's fan-out and the retry loop, but
  // nothing could SET it until this endpoint existed — pausing was unreachable.
  .patch('/:id', async (c) => {
    { const no = refuseOAuth(c as any, 'changing a webhook'); if (no) return no; }
    const auth = c.get('auth');
    // A webhook carries the org's signed event stream to a URL: an owner or admin
    // decides where it goes (a member repointing one hands the stream to anyone).
    if (auth.orgRole === 'member') return c.json({ error: 'owner/admin only', code: 'forbidden' }, 403);
    const id = c.req.param('id');
    const body = webhookPatchBody.parse(await c.req.json());
    if (body.url) {
      try { await assertDeliverableUrl(body.url); }
      catch (e: any) { return c.json({ error: String(e?.message ?? e) }, 400); }
    }
    const patch: Record<string, unknown> = {};
    if (body.enabled !== undefined) patch.enabled = body.enabled;
    if (body.url !== undefined)     patch.url = body.url;
    if (body.events !== undefined)  patch.events = body.events;
    if (!Object.keys(patch).length) return c.json({ error: 'nothing to update' }, 400);
    const [updated] = await dbGlobal.update(webhooks).set(patch).where(and(
      eq(webhooks.id, id),
      orgScope(auth, webhooks),
    )).returning({ id: webhooks.id, url: webhooks.url, events: webhooks.events, enabled: webhooks.enabled, orgId: webhooks.orgId });
    if (!updated) return c.json({ error: 'webhook not found' }, 404);
    invalidateWebhookSubs(updated.orgId);
    await audit(c, 'webhook.updated', { resourceType: 'webhook', resourceId: c.req.param('id'),
      metadata: { fields: Object.keys(patch) } });
    return c.json(updated);
  })

  // Send a synthetic `ping` event through the real delivery path so a user can
  // verify their endpoint end-to-end (HMAC, reachability) without waiting for a
  // real lifecycle event. Returns the delivery id; poll GET /:id/deliveries to
  // see the result. Mirrors GitHub/Stripe's "send test" button.
  .post('/:id/test', async (c) => {
    { const no = refuseOAuth(c as any, 'sending a webhook test'); if (no) return no; }
    const auth = c.get('auth');
    // Same rule as create/patch/delete: a webhook is the owner's and admins' to drive.
    if (auth.orgRole === 'member') return c.json({ error: 'owner/admin only', code: 'forbidden' }, 403);
    const id = c.req.param('id');
    const [w] = await db.select().from(webhooks).where(and(
      eq(webhooks.id, id),
      orgScope(auth, webhooks),
    )).limit(1);
    if (!w) return c.json({ error: 'webhook not found' }, 404);
    if (auth.role !== 'admin') {
      const paced = takeWebhookTest(w.orgId, w.id);
      if (!paced.ok) {
        c.header('retry-after', String(paced.retryAfterS));
        return c.json({ error: 'too many test deliveries, try again shortly', code: 'rate_limited' }, 429);
      }
    }
    const dlvId = await deliverToHook(w, w.orgId, 'ping', {
      test: true, webhook_id: id, message: 'Platinum webhook test event',
    });
    if (!dlvId) return c.json({ error: 'could not enqueue test delivery' }, 500);
    await audit(c, 'webhook.tested', { resourceType: 'webhook', resourceId: c.req.param('id'),
      metadata: { delivery_id: dlvId } });
    return c.json({ delivery_id: dlvId, status: 'sent — poll deliveries for the result' }, 202);
  })

  // Last N delivery attempts for one webhook so the user can see whether their
  // endpoint is up. Mirrors GitHub/Stripe's "recent deliveries" panel.
  // Filters: ?status=pending|success|failed|dead_letter, ?limit=N (max 200).
  //
  // Bounded like GET /v1/audit: a busy hook has many rows in the
  // DELIVERY_RETENTION_DAYS kept, so an unbounded ?offset and a count(*) over
  // every row on every page were both a scan of its whole history. The offset
  // stops at DELIVERIES_OFFSET_MAX, the count at DELIVERIES_COUNT_CAP + 1 rows
  // (total_exact says whether total is exact), and has_more comes from reading
  // one row past the page.
  .get('/:id/deliveries', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const limit  = finiteInt(c.req.query('limit'),  { min: 1, max: 200, fallback: 50 })!;
    const offset = finiteInt(c.req.query('offset'), { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 })!;
    if (offset > DELIVERIES_OFFSET_MAX) {
      return c.json({ error: `offset exceeds ${DELIVERIES_OFFSET_MAX} rows; filter with ?status instead`, code: 'pagination_limit' }, 400);
    }
    const status = c.req.query('status');
    const [w] = await db.select().from(webhooks).where(and(
      eq(webhooks.id, id),
      orgScope(auth, webhooks),
    )).limit(1);
    if (!w) return c.json({ error: 'webhook not found' }, 404);
    const filters = sqlExpr`webhook_id = ${id} ${status ? sqlExpr`AND status = ${status}` : sqlExpr``}`;
    const page = await db.execute(sqlExpr`
      SELECT id, event, payload, status, attempt, response_code, response_body_sample,
             error_message, next_retry_at, created_at, finished_at
        FROM webhook_deliveries
       WHERE ${filters}
       ORDER BY created_at DESC
       LIMIT ${limit + 1} OFFSET ${offset}
    `) as any[];
    const hasMore = page.length > limit;
    const rows = hasMore ? page.slice(0, limit) : page;
    const cnt = await db.execute(sqlExpr`
      SELECT count(*)::int AS count
        FROM (SELECT 1 FROM webhook_deliveries WHERE ${filters} LIMIT ${DELIVERIES_COUNT_CAP + 1}) capped
    `);
    const { total, exact } = auditTotal({
      counted: Number((cnt as any[])[0]?.count ?? 0), cap: DELIVERIES_COUNT_CAP,
      offset, rows: rows.length, hasMore,
    });
    return c.json({ rows, total, total_exact: exact, offset, limit, has_more: hasMore });
  })

  // Force a single delivery to retry NOW (skip the backoff). Useful when the
  // user fixes their endpoint and doesn't want to wait the next 6 hours for
  // the retry tick. Also unwedges dead_letter rows: bump back to failed +
  // next_retry_at=now so the loop picks it up.
  .post('/:id/deliveries/:dlvId/retry', async (c) => {
    { const no = refuseOAuth(c as any, 'retrying a webhook delivery'); if (no) return no; }
    const auth = c.get('auth');
    // A retry re-arms a real, signed event (a dead letter's attempts reset to
    // 0) toward the receiver: the owner's and admins' call, like create and
    // delete. Members and OAuth clients replayed them (review 2026-11-16).
    if (auth.orgRole === 'member') return c.json({ error: 'owner/admin only', code: 'forbidden' }, 403);
    const id = c.req.param('id');
    const dlvId = c.req.param('dlvId');
    const [w] = await db.select().from(webhooks).where(and(
      eq(webhooks.id, id),
      orgScope(auth, webhooks),
    )).limit(1);
    if (!w) return c.json({ error: 'webhook not found' }, 404);
    if (auth.role !== 'admin') {
      const paced = takeWebhookRetry(w.orgId, w.id);
      if (!paced.ok) {
        c.header('retry-after', String(paced.retryAfterS));
        return c.json({ error: 'too many delivery retries, try again shortly', code: 'rate_limited', retry_after: paced.retryAfterS }, 429);
      }
    }
    // Reset attempt to 0 so a fixed endpoint gets the full retry budget again,
    // not a single shot. Without this, retrying a dead_letter row (attempt=5)
    // computes nextAttempt=6 >= MAX and re-dead-letters after one POST, while
    // the attempt counter grows unbounded across repeated manual retries.
    // MANUAL_RETRY_TAG is what makes the retry loop serve this row before the
    // org's automatic backlog (webhookEmitter.ts).
    const r = await dbGlobal.execute(sqlExpr`
      UPDATE webhook_deliveries
         SET status = 'failed', attempt = 0, next_retry_at = now(),
             error_message = COALESCE(error_message, '') || ${MANUAL_RETRY_TAG}::text
       WHERE id = ${dlvId} AND webhook_id = ${id}
         AND status IN ('failed', 'dead_letter')
       RETURNING id, status, next_retry_at
    `);
    const row = (r as any[])[0];
    if (!row) return c.json({ error: 'delivery not found or not retryable (only failed/dead_letter)' }, 404);
    await audit(c, 'webhook.delivery_retried', { resourceType: 'webhook', resourceId: c.req.param('id'),
      metadata: { delivery_id: c.req.param('dlvId') } });
    return c.json(row);
  });
