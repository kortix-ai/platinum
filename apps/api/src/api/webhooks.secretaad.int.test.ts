// A WEBHOOK SIGNING SECRET IS ONLY VALID IN THE ROW IT WAS WRITTEN FOR.
//
// Security review: the webhook secret ciphertext (secrets.ts `{n,c}`) carries
// no associated data, unlike org secrets (orgSecrets/crypto.ts), which bind
// org and row. An attacker with write access to Postgres and no key copies
// webhook A's `secret_enc` into a webhook B he controls (his own org, his own
// URL), and B then signs every delivery with A's secret: a signing oracle for
// A's receiver. Measured on main: the copied row delivered, signed with A's
// secret, to B's URL.
//
// The fix is two-phase so a blue-green overlap or a rollback never meets a row
// it cannot read (webhookSecret.ts):
//   - the reader opens BOTH the legacy `{n,c}` shape and the new `{v:2,n,c}`
//     shape, whose AAD binds (org id, webhook id);
//   - the writer emits v2 only while flags.webhook_secret_aad is on (default
//     off), so with the flag off every new row is byte-for-byte the shape the
//     previous build's decrypt() opens.
//
// Everything goes through the real route, the real delivery path and a real
// receiver on loopback; the relocation is the attacker's single UPDATE.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Hono } from 'hono';
import type postgres from 'postgres';
import type { AuthCtx } from '../auth';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

// The delivery path refuses loopback targets unless this is set, and reads it
// once at module load, so the emitter is imported only after it is in place.
process.env.PT_WEBHOOK_ALLOW_PRIVATE = '1';
process.env.PT_SECRETS_KEY = '5e'.repeat(32);
const { webhooksRoute } = await import('./webhooks');
const { fireWebhook, invalidateWebhookSubs } = await import('../webhookEmitter');
const { encrypt, decrypt } = await import('../secrets');
const { loadConfig } = await import('../config');

const FLAG = 'flags.webhook_secret_aad';

type Hit = { path: string; headers: Record<string, string>; raw: string };
const hits: Hit[] = [];
const receiver = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(req) {
    hits.push({ path: new URL(req.url).pathname, headers: Object.fromEntries(req.headers), raw: await req.text() });
    return new Response(null, { status: 204 });
  },
});
const base = `http://127.0.0.1:${receiver.port}`;

let pg: ReturnType<typeof postgres>;
let orgA = '', orgB = '';
const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId: c.req.header('x-test-org')!, apiKeyId: null, role: 'org', scopes: [] });
  await next();
});
app.route('/v1/webhooks', webhooksRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
});

afterAll(async () => {
  receiver.stop(true);
  if (!pg) return;
  await setFlag(null);
  await pg`DELETE FROM webhooks WHERE org_id IN (${orgA}, ${orgB})`;
  await cleanupOrg(pg, orgA);
  await cleanupOrg(pg, orgB);
  await pg.end();
});

async function setFlag(on: boolean | null): Promise<void> {
  if (on === null) await pg`DELETE FROM app_config WHERE key = ${FLAG}`;
  else await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
                VALUES (${FLAG}, ${pg.json(on)}, 'webhooks.secretaad.int', now())
                ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await loadConfig();
}

let seq = 0;
async function createHook(org: string, secret: string): Promise<string> {
  const res = await app.request('/v1/webhooks', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-org': org },
    body: JSON.stringify({ url: `${base}/h/${org}/${seq++}`, secret, events: ['*'] }),
  });
  expect(res.status).toBe(201);
  const { id } = await res.json() as { id: string };
  invalidateWebhookSubs(org);
  return id;
}

async function secretEnc(id: string): Promise<any> {
  const [row] = await pg`SELECT secret_enc FROM webhooks WHERE id = ${id}`;
  return row.secret_enc;
}

const signs = (h: Hit, secret: string) =>
  h.headers['x-pt-signature'] === `sha256=${createHmac('sha256', secret).update(h.raw).digest('hex')}`;

// The two ways a delivery reads its webhook row: the test endpoint and the
// retry loop hand over a drizzle row (camelCase), fireWebhook hands over the
// subscription cache's raw-SQL row (snake_case). Both must resolve the secret.
type Outcome = { hits: Hit[]; row: { status: string; error_message: string | null } };
async function deliverViaTestEndpoint(org: string, id: string): Promise<Outcome> {
  const before = hits.length;
  const res = await app.request(`/v1/webhooks/${id}/test`, { method: 'POST', headers: { 'x-test-org': org } });
  expect(res.status).toBe(202);
  const { delivery_id } = await res.json() as { delivery_id: string };
  const [row] = await pg`SELECT status, error_message FROM webhook_deliveries WHERE id = ${delivery_id}`;
  return { hits: hits.slice(before).filter((h) => h.headers['x-pt-delivery-webhook-id'] === id), row: row as any };
}

async function deliverViaFire(org: string, id: string): Promise<Outcome> {
  // A fire fans out to every hook of the org; a fresh sandbox id names this one.
  const sid = `sbx_fire_${process.pid}_${seq++}`;
  invalidateWebhookSubs(org);
  fireWebhook(org, 'sandbox.deleted', { sandbox_id: sid });
  let row: any;
  for (let i = 0; i < 100; i++) {
    [row] = await pg`SELECT status, error_message FROM webhook_deliveries
                      WHERE webhook_id = ${id} AND payload->>'sandbox_id' = ${sid}`;
    if (row && row.status !== 'pending') break;
    await Bun.sleep(50);
  }
  return { hits: hits.filter((h) => h.headers['x-pt-delivery-webhook-id'] === id && h.raw.includes(sid)), row };
}

dbTest('flag on: webhook A\'s ciphertext copied into another tenant\'s webhook does not sign for it', async () => {
  await setFlag(true);
  const secretA = 'victim-signing-secret-AAAAAAAA';
  const secretB = 'attacker-signing-secret-BBBBBB';
  const a = await createHook(orgA, secretA);
  const b = await createHook(orgB, secretB);
  // The attacker's single statement: no key needed.
  await pg`UPDATE webhooks SET secret_enc = (SELECT secret_enc FROM webhooks WHERE id = ${a}) WHERE id = ${b}`;

  const viaTest = await deliverViaTestEndpoint(orgB, b);
  const viaFire = await deliverViaFire(orgB, b);
  // On main both deliveries arrived at B's URL signed with A's secret.
  expect(viaTest.hits.filter((h) => signs(h, secretA)).length).toBe(0);
  expect(viaFire.hits.filter((h) => signs(h, secretA)).length).toBe(0);
  // Refused before the request is made, and said so on the delivery row.
  expect(viaTest.hits.length).toBe(0);
  expect(viaFire.hits.length).toBe(0);
  expect(viaTest.row).toMatchObject({ status: 'failed' });
  expect(viaTest.row.error_message).toContain('no usable signing secret');
  expect(viaFire.row).toMatchObject({ status: 'failed' });
  expect(viaFire.row.error_message).toContain('no usable signing secret');

  // Same tenant, other row: the webhook id is bound too.
  const a2 = await createHook(orgA, 'second-hook-in-org-A-secret');
  await pg`UPDATE webhooks SET secret_enc = (SELECT secret_enc FROM webhooks WHERE id = ${a}) WHERE id = ${a2}`;
  const sameOrg = await deliverViaTestEndpoint(orgA, a2);
  expect(sameOrg.hits.filter((h) => signs(h, secretA)).length).toBe(0);
  expect(sameOrg.row.error_message).toContain('no usable signing secret');

  // Downgrade: strip the version so the reader takes the legacy branch. The
  // tag was computed over the AAD, so the no-AAD open fails as well.
  const enc = await secretEnc(a);
  const stripped = { n: enc.n, c: enc.c };
  await pg`UPDATE webhooks SET secret_enc = ${pg.json(stripped)} WHERE id = ${b}`;
  const downgraded = await deliverViaTestEndpoint(orgB, b);
  expect(downgraded.hits.filter((h) => signs(h, secretA)).length).toBe(0);
  expect(downgraded.row.error_message).toContain('no usable signing secret');
}, 30_000);

dbTest('flag on: the row is stored versioned, without plaintext, and still signs with its own secret on every path', async () => {
  await setFlag(true);
  const secret = 'own-secret-flag-on-0123456789';
  const id = await createHook(orgA, secret);
  const [row] = await pg`SELECT secret, secret_enc FROM webhooks WHERE id = ${id}`;
  expect(row.secret).toBeNull();
  expect(Object.keys(row.secret_enc).sort()).toEqual(['c', 'n', 'v']);
  expect(row.secret_enc.v).toBe(2);
  expect(JSON.stringify(row.secret_enc)).not.toContain(secret);

  const viaTest = await deliverViaTestEndpoint(orgA, id);
  expect(viaTest.row.status).toBe('success');
  expect(viaTest.hits.length).toBe(1);
  expect(signs(viaTest.hits[0], secret)).toBe(true);
  const viaFire = await deliverViaFire(orgA, id);
  expect(viaFire.row.status).toBe('success');
  expect(viaFire.hits.length).toBe(1);
  expect(signs(viaFire.hits[0], secret)).toBe(true);
}, 30_000);

dbTest('flag off (the default): the writer stores the legacy {n,c} shape the previous build\'s decrypt() opens', async () => {
  await setFlag(null);
  const secret = 'own-secret-flag-off-012345678';
  const id = await createHook(orgA, secret);
  const enc = await secretEnc(id);
  // Exactly the old shape — an older control plane in a blue-green overlap, or
  // after a rollback, reads this row with the context-free decrypt() it has.
  expect(Object.keys(enc).sort()).toEqual(['c', 'n']);
  expect(decrypt(enc as any)).toBe(secret);
  const viaTest = await deliverViaTestEndpoint(orgA, id);
  expect(viaTest.row.status).toBe('success');
  expect(signs(viaTest.hits[0], secret)).toBe(true);
}, 30_000);

dbTest('rows written before this change keep delivering whatever the flag says', async () => {
  for (const on of [false, true]) {
    await setFlag(on);
    // Encrypted by the previous build's writer.
    const legacyEnc = `wh_legacyenc_${process.pid}_${seq++}`;
    await pg`INSERT INTO webhooks (id, org_id, url, secret_enc, events)
             VALUES (${legacyEnc}, ${orgA}, ${`${base}/legacy/${seq++}`}, ${pg.json(encrypt('legacy-encrypted-secret-0001'))}, '["*"]'::jsonb)`;
    // Older still: plaintext, never backfilled.
    const legacyPlain = `wh_legacyplain_${process.pid}_${seq++}`;
    await pg`INSERT INTO webhooks (id, org_id, url, secret, events)
             VALUES (${legacyPlain}, ${orgA}, ${`${base}/plain/${seq++}`}, 'legacy-plaintext-secret-0001', '["*"]'::jsonb)`;
    invalidateWebhookSubs(orgA);
    for (const [id, secret] of [[legacyEnc, 'legacy-encrypted-secret-0001'], [legacyPlain, 'legacy-plaintext-secret-0001']]) {
      const viaTest = await deliverViaTestEndpoint(orgA, id);
      expect({ flag: on, id, status: viaTest.row.status }).toEqual({ flag: on, id, status: 'success' });
      expect(signs(viaTest.hits[0], secret)).toBe(true);
      const viaFire = await deliverViaFire(orgA, id);
      expect({ flag: on, id, status: viaFire.row.status }).toEqual({ flag: on, id, status: 'success' });
      expect(signs(viaFire.hits[0], secret)).toBe(true);
    }
  }
}, 60_000);
