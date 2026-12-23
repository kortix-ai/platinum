// flags.template_lookup_single_flight (templateLookup.ts SINGLE-FLIGHT): a burst of creates that misses the
// template cache together sends ONE read per (org, template), not one per create. Prod us-east 2026-12-23: a
// 100-create burst with the cache cold had 92 creates waiting 21-110 ms on 100 identical reads.
import { afterAll, afterEach, beforeAll, expect, spyOn } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { lookupTemplate, lookupFreshTemplate } from './templateLookup';
import { db } from './db/client';
import { __setConfigValueForTest } from './config';

const pg = intPg();
let org = '', other = '';
const ids: string[] = [];
let seq = 0;
const name = () => `single-flight-${process.pid}-${++seq}`;
const auth = (o = org) => ({ role: 'org' as const, orgId: o, apiKeyId: null }) as any;
async function template(owner = org) {
  const id = await makeTemplate(pg); ids.push(id);
  const n = name();
  await pg`UPDATE templates SET org_id=${owner}, name=${n} WHERE id=${id}`;
  return { id, name: n };
}
/** n concurrent lookups of `key`; the database reads they caused, and their rows. */
async function burst(n: number, key: string, as = auth()) {
  const spy = spyOn(db, 'select');
  try {
    const rows = await Promise.all(Array.from({ length: n }, () => lookupTemplate(key, as)));
    return { reads: spy.mock.calls.length, rows };
  } finally {
    spy.mockRestore();
  }
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); other = await makeOrg(pg);
});
afterEach(() => __setConfigValueForTest('flags.template_lookup_single_flight', undefined));
afterAll(async () => {
  if (!DB_READY) return;
  for (const id of ids) await pg`DELETE FROM templates WHERE id = ${id}`;
  await cleanupOrg(pg, org); await cleanupOrg(pg, other);
  await pg.end();
});

dbTest('off (default): a cold burst sends a read per lookup, as before', async () => {
  const t = await template();
  const { reads, rows } = await burst(20, t.name);
  expect(reads).toBe(20);
  expect(rows.every((r) => r?.id === t.id)).toBe(true);
});

dbTest('on: a cold burst of 20 lookups sends ONE read, and every lookup gets the row', async () => {
  __setConfigValueForTest('flags.template_lookup_single_flight', true);
  const t = await template();
  const { reads, rows } = await burst(20, t.name);
  expect(reads).toBe(1);
  expect(rows.every((r) => r?.id === t.id)).toBe(true);
});

dbTest('on: the read is shared per (org, template): another org asking the same name reads its own', async () => {
  __setConfigValueForTest('flags.template_lookup_single_flight', true);
  const mine = await template(org);
  const theirs = await template(other);
  await pg`UPDATE templates SET name=${mine.name} WHERE id=${theirs.id}`;   // same name, other org
  const spy = spyOn(db, 'select');
  try {
    const [a, b] = await Promise.all([lookupTemplate(mine.name, auth(org)), lookupTemplate(mine.name, auth(other))]);
    expect(a?.id).toBe(mine.id);
    expect(b?.id).toBe(theirs.id);
    expect(spy.mock.calls.length).toBe(2);
  } finally {
    spy.mockRestore();
  }
});

dbTest('on: a fresh-caps read never joins one, and nothing is shared once the read has answered', async () => {
  __setConfigValueForTest('flags.template_lookup_single_flight', true);
  const t = await template();
  const spy = spyOn(db, 'select');
  try {
    await Promise.all([lookupTemplate(t.name, auth()), lookupFreshTemplate(t.name, auth())]);
    expect(spy.mock.calls.length).toBe(2);   // the fresh read is its own
  } finally {
    spy.mockRestore();
  }
});

dbTest('on: a failed read fails its waiters and caches nothing; the next lookup reads again', async () => {
  __setConfigValueForTest('flags.template_lookup_single_flight', true);
  const t = await template();
  const real = db.select.bind(db);
  let failOnce = true;
  const spy = spyOn(db, 'select').mockImplementation(((...a: any[]) => {
    if (failOnce) { failOnce = false; throw new Error('db down'); }
    return (real as any)(...a);
  }) as any);
  try {
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => lookupTemplate(t.name, auth())));
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect((await lookupTemplate(t.name, auth()))?.id).toBe(t.id);
    expect(spy.mock.calls.length).toBe(2);
  } finally {
    spy.mockRestore();
  }
});
