// billedOrgOf: whose data an orphaned backup is, from billing_events. Until 2026-12-11 the query bound the id list
// as a JS array straight into drizzle's sql``, which renders one parameter per element in parentheses: Postgres
// refused it ("cannot cast type record to text[]" for two or more ids, "malformed array literal" for one), so every
// scan that found an orphan failed. The daily
// orphan-backup sweep of the org erasure (orgErasure.ts, storage.org_erasure=on) hit it on Dev on its first run.
import { afterAll, describe, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { billedOrgOf } from './orphanBackups';

const pg = intPg(2);
const orgs: string[] = [];
const ids: string[] = [];
let seq = 0;
const sandboxId = () => {
  const id = `sbx_BILLEDORG${process.pid}${Date.now().toString(36).toUpperCase()}${seq++}`;
  ids.push(id);
  return id;
};
const bill = (orgId: string, id: string) =>
  pg`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
     VALUES (${`be_${id}_${orgId}`}, ${orgId}, ${id}, 'compute', '2vcpu_2048mb_10gb', 1, 1, now() - interval '40 days')`;

afterAll(async () => {
  if (DB_READY) {
    for (const id of ids) await pg`DELETE FROM billing_events WHERE sandbox_id = ${id}`;
    for (const o of orgs) await cleanupOrg(pg, o);
  }
  await pg.end();
});

describe('billedOrgOf', () => {
  dbTest('several ids at once: each to its one org, a doubly billed id to null, an unbilled id absent', async () => {
    const a = await makeOrg(pg); const b = await makeOrg(pg);
    orgs.push(a, b);
    const one = sandboxId(), two = sandboxId(), both = sandboxId(), none = sandboxId();
    await bill(a, one);
    await bill(b, two);
    await bill(a, both);
    await bill(b, both);
    const got = await billedOrgOf([one, two, both, none]);
    expect(got.get(one)).toBe(a);
    expect(got.get(two)).toBe(b);
    expect(got.has(both)).toBe(true);
    expect(got.get(both)).toBeNull();
    expect(got.has(none)).toBe(false);
  });

  dbTest('one id and no ids', async () => {
    const a = await makeOrg(pg);
    orgs.push(a);
    const one = sandboxId();
    await bill(a, one);
    expect((await billedOrgOf([one])).get(one)).toBe(a);
    expect((await billedOrgOf([])).size).toBe(0);
  });
});
