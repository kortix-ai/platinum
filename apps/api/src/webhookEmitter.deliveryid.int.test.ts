// EVERY DELIVERY CARRIES ONE SIGNED ID, AND A RETRY CARRIES THE SAME ONE.
//
// Security review: the HMAC covers the raw body `{event, org_id, ts, data}`,
// so `ts` is signed (and re-stamped on every attempt), but nothing names the
// delivery. A receiver could refuse a stale `ts`, yet a request captured and
// replayed inside its freshness window was indistinguishable from a new event,
// and a retry of an attempt it had already acted on looked new as well.
//
// The id is the delivery row's own id (whd_…, the one GET /:id/deliveries and
// the manual retry use), sent in `x-pt-delivery-id` and inside the signed body
// as `delivery_id`. Inside the body means the existing x-pt-signature covers
// it: change the id and the signature fails, so a replay cannot dodge a
// receiver's dedupe by renaming itself. And it is additive: the signature is
// still HMAC-SHA-256 over the raw body, so a receiver verifying exactly as
// docs/webhooks.md tells it to today keeps verifying, as asserted below with
// that snippet verbatim.
import { afterAll, beforeAll, expect } from 'bun:test';
import crypto from 'node:crypto';
import type postgres from 'postgres';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';

process.env.PT_WEBHOOK_ALLOW_PRIVATE = '1';   // read at module load: loopback receiver
process.env.PT_SECRETS_KEY = '7a'.repeat(32);
const emitter = await import('./webhookEmitter');
const { encrypt } = await import('./secrets');

// docs/webhooks.md, "Verify the signature", unchanged. This is what an
// existing receiver runs.
function verify(sig: string, rawBody: string, secret: string): boolean {
  const expect = "sha256=" +
    crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  return sig.length === expect.length &&
    crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect));
}

type Hit = { headers: Record<string, string>; raw: string };
const hits: Hit[] = [];
let failNext = 0;
const receiver = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(req) {
    hits.push({ headers: Object.fromEntries(req.headers), raw: await req.text() });
    if (failNext > 0) { failNext--; return new Response('try later', { status: 503 }); }
    return new Response(null, { status: 204 });
  },
});

const SECRET = 'delivery-id-test-secret-000001';
let pg: ReturnType<typeof postgres>;
let org = '';
const hook = `wh_dlvid_${process.pid}_${Date.now().toString(36)}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  org = await makeOrg(pg);
  await pg`INSERT INTO webhooks (id, org_id, url, secret_enc, events)
           VALUES (${hook}, ${org}, ${`http://127.0.0.1:${receiver.port}/hook`}, ${pg.json(encrypt(SECRET))}, '["*"]'::jsonb)`;
});

afterAll(async () => {
  receiver.stop(true);
  if (!pg) return;
  await pg`DELETE FROM webhooks WHERE id = ${hook}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

// What a receiver checks on every request; returns the parsed envelope.
function checkHit(h: Hit, dlvId: string): any {
  expect(verify(h.headers['x-pt-signature'], h.raw, SECRET)).toBe(true);
  const body = JSON.parse(h.raw);
  // The envelope keeps every field it had, so nothing a receiver reads moved.
  expect(body).toMatchObject({ event: 'sandbox.deleted', org_id: org, data: { sandbox_id: 'sbx_dlvid' } });
  expect(typeof body.ts).toBe('string');
  expect(h.headers['x-pt-delivery-webhook-id']).toBe(hook);
  // The id, in the header and inside the signed body, is the delivery row's.
  expect(h.headers['x-pt-delivery-id']).toBe(dlvId);
  expect(body.delivery_id).toBe(dlvId);
  return body;
}

dbTest('a delivery and its retry carry the same signed delivery id, and today\'s verifier accepts both', async () => {
  const [sub] = await pg`SELECT * FROM webhooks WHERE id = ${hook}`;   // the subscription cache's row shape
  failNext = 1;
  const dlvId = await emitter.deliverToHook(sub, org, 'sandbox.deleted', { sandbox_id: 'sbx_dlvid' });
  expect(dlvId).toMatch(/^whd_/);
  expect(hits.length).toBe(1);
  const first = checkHit(hits[0], dlvId!);

  // The id is covered by the existing signature: a replay that renames itself
  // to slip past a receiver's dedupe no longer verifies.
  const renamed = hits[0].raw.replace(dlvId!, 'whd_00000000000000000000000000');
  expect(renamed).not.toBe(hits[0].raw);
  expect(verify(hits[0].headers['x-pt-signature'], renamed, SECRET)).toBe(false);

  // The first attempt failed (503), so the row is queued; make it due now and
  // run one pass of the retry loop, which rebuilds the body from the row.
  await pg`UPDATE webhook_deliveries SET next_retry_at = now() WHERE id = ${dlvId}`;
  await Bun.sleep(5);   // the retry's ts must be a later millisecond
  await emitter.__retryDueOnceForTests();
  expect(hits.length).toBe(2);
  const retry = checkHit(hits[1], dlvId!);
  // Same delivery, fresh timestamp: a receiver that refuses a stale ts still
  // takes a legitimate late retry, and dedupes it by id.
  expect(Date.parse(retry.ts)).toBeGreaterThan(Date.parse(first.ts));
  const [r] = await pg`SELECT status, attempt FROM webhook_deliveries WHERE id = ${dlvId}`;
  expect(r).toMatchObject({ status: 'success', attempt: 1 });
}, 30_000);

dbTest('two deliveries of the same event are two ids', async () => {
  const [sub] = await pg`SELECT * FROM webhooks WHERE id = ${hook}`;
  const before = hits.length;
  const a = await emitter.deliverToHook(sub, org, 'ping', { test: true });
  const b = await emitter.deliverToHook(sub, org, 'ping', { test: true });
  expect(a).not.toBe(b);
  const ids = hits.slice(before).map((h) => JSON.parse(h.raw).delivery_id);
  expect(ids).toEqual([a, b]);
}, 30_000);
