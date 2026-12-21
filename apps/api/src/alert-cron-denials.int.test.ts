import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { gather, readConfig, run, type Alert } from '../scripts/alert-cron';

const pg = intPg();
const flag = 'flags.user_denied_evidence';
let org = '';
beforeAll(async () => { if (DB_READY) org = await makeOrg(pg); });
afterAll(async () => {
  if (DB_READY) {
    await pg`DELETE FROM app_config WHERE key = ${flag}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

dbTest('denial evidence shares the count predicate, is bounded and opt-in, and never exports caller text', async () => {
  const insert = async (action: string, status = 'denied', metadata = {}, ageMin = 0) => {
    await pg`INSERT INTO audit_events (id, org_id, action, status, metadata, created_at)
      VALUES (${crypto.randomUUID()}, ${org}, ${action}, ${status}, ${pg.json(metadata)}, now() - make_interval(mins => ${ageMin}))`;
  };
  const secret = 'synthetic-private-request-text';
  await insert('sandbox.create.no_capacity', 'error', { resource: 'ram', pool: secret, pool_fallback: 'any', reason: secret });
  await insert('sandbox.create.no_capacity', 'error', { resource: 'ram', pool: secret, pool_fallback: 'any' });
  await insert('admin.access.denied', 'denied', { reason: secret });
  await insert('sandbox.create.rate_limited', 'error');
  await insert('secret.exhausted', 'error');
  await insert('synthetic.rejected', 'denied');
  await insert('synthetic.denied', 'error', { resource: secret, region: secret });
  // Same exclusions as the existing count: these must not enter the sample.
  await insert('auth.sign_in_failed');
  await insert('sandbox.create.no_capacity', 'error', { pool: 'fast', pool_fallback: 'none' });
  await insert('synthetic.denied', 'ok');
  await insert('synthetic.denied', 'denied', {}, 11);
  const cfg = readConfig({});
  const deliver = async () => {
    await pg`DELETE FROM region_state WHERE key = 'alert.last_delivered'`;
    const sent: Alert[] = [];
    await run(pg, cfg, { post: async () => {}, raise: async (a) => { sent.push(...a); return true; } });
    const alert = sent.find((a) => a.key === 'user_denied');
    if (!alert) throw new Error('missing user_denied alert');
    expect(alert.severity).toBe('critical');
    return alert;
  };
  await pg`DELETE FROM app_config WHERE key = ${flag}`;
  const off = await deliver();
  expect(off.count).toBe(7);
  expect(off.denialEvidence).toBeUndefined();
  await pg`INSERT INTO app_config (key, value) VALUES (${flag}, 'true'::jsonb)`;
  const on = await deliver();
  expect(on.count).toBe(off.count);
  expect(on.message).toBe(off.message);
  const evidence = on.denialEvidence;
  if (!evidence) throw new Error('missing denial evidence');
  expect(evidence).toHaveLength(5);
  expect(evidence[0]).toEqual({ category: 'no_capacity', status: 'error', resource: 'ram', pool: 'dedicated', fallback: 'any', count: 2 });
  expect(evidence.map((e) => e.category)).toEqual(['no_capacity', 'denied', 'denied', 'exhausted', 'limit']);
  expect(JSON.stringify(evidence)).not.toContain(secret);
  expect(Object.keys(evidence[0]).sort()).toEqual(['category', 'count', 'fallback', 'pool', 'resource', 'status']);
  await pg`UPDATE app_config SET value = 'false'::jsonb WHERE key = ${flag}`;
  expect((await deliver()).denialEvidence).toBeUndefined();
  // Empty input does not manufacture evidence or an alert.
  await pg`DELETE FROM audit_events WHERE org_id = ${org}`;
  const empty = await gather(pg, cfg);
  expect(empty.failed).not.toContain('userFacingDenials');
  expect(empty.metrics.userFacingDenials).toBe(0);
  expect(empty.denialEvidence).toBeUndefined();
}, 30_000);
