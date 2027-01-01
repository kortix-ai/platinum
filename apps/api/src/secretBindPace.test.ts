import { beforeEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { __resetBucketsForTest } from './rateLimit';
import { SECRET_BIND_PACE, secretBindPaceWait, spendSecretBindPace } from './secretBindPace';

beforeEach(() => __resetBucketsForTest());

test('an org gets the burst of inserting binding calls, then waits; checking spends nothing', () => {
  // Before: PUT /:id/secrets alternating a 16-secret set with [] wrote ~8 never-pruned rows per call, unpaced.
  const org = { orgId: 'org_pace_a', role: 'member' };
  for (let i = 0; i < 100; i++) expect(secretBindPaceWait(org)).toBeNull();   // looking is free
  for (let i = 0; i < SECRET_BIND_PACE.burst; i++) {
    expect(secretBindPaceWait(org)).toBeNull();
    spendSecretBindPace(org);
  }
  const wait = secretBindPaceWait(org);
  expect(wait).not.toBeNull();
  expect(wait!).toBeGreaterThanOrEqual(1);
  // Another org and an admin are not held.
  expect(secretBindPaceWait({ orgId: 'org_pace_b', role: 'member' })).toBeNull();
  expect(secretBindPaceWait({ orgId: 'org_pace_a', role: 'admin' })).toBeNull();
});

test('both routes that write binding rows check before their transaction and spend only after an insert', () => {
  const put = readFileSync(join(import.meta.dir, 'api/sandboxSecrets.ts'), 'utf8');
  const bind = readFileSync(join(import.meta.dir, 'api/secrets.ts'), 'utf8');
  for (const [src, spend] of [[put, "out.kind === 'ok' && out.insertedBindingIds.length) spendSecretBindPace(auth)"],
                              [bind, "out.kind === 'ok') spendSecretBindPace(auth)"]] as const) {
    const wait = src.indexOf('secretBindPaceWait(auth)');
    const tx = src.indexOf('db.transaction', wait);
    expect(wait).toBeGreaterThan(0);
    expect(tx).toBeGreaterThan(wait);
    expect(src.indexOf(spend)).toBeGreaterThan(tx);
  }
});
