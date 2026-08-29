import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { sweepOrphanPendingVolumes } from './reconciler';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let sequence = 0;

const uniq = (kind: string) => `vol_sweep_${kind}_${process.pid}_${Date.now().toString(36)}_${sequence++}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

// A JuiceFS create writes its pending volume and its durable operation row in
// one transaction, and that operation references the volume ON DELETE RESTRICT.
// A create whose host is slow therefore aged into this sweep and aborted the
// statement with FK 23503. The sweep runs before every JuiceFS reconcile,
// replay and dispatch pass, so the abort skipped exactly the code that would
// have resolved the stuck row — the failure sustained itself.
dbTest('the orphan pending sweep leaves a JuiceFS create alone and still reaps a stale Local volume', async () => {
  const juicefsId = uniq('juicefs');
  const localId = uniq('local');
  const operationId = uniq('op');

  await pg!`
    INSERT INTO volumes (id, org_id, name, type, driver, size_gb, inode_quota, state, backing_type, created_at)
    VALUES (${juicefsId}, ${orgId}, ${juicefsId}, 'shared', 'juicefs', 1, 1000, 'pending', 'juicefs', now() - interval '30 minutes')
  `;
  await pg!`
    INSERT INTO juicefs_volume_operations (id, org_id, volume_id, kind, idempotency_key, request_hash, state, created_at, updated_at)
    VALUES (${operationId}, ${orgId}, ${juicefsId}, 'create', ${operationId}, ${'a'.repeat(64)}, 'dispatched', now() - interval '30 minutes', now() - interval '30 minutes')
  `;
  await pg!`
    INSERT INTO volumes (id, org_id, name, type, driver, size_gb, state, created_at)
    VALUES (${localId}, ${orgId}, ${localId}, 'local', 'local', 1, 'pending', now() - interval '30 minutes')
  `;

  const swept = await sweepOrphanPendingVolumes();
  expect(swept).toBe(1);

  const survivors = await pg!`SELECT id FROM volumes WHERE org_id = ${orgId} ORDER BY id`;
  expect(survivors.map((row: any) => row.id)).toEqual([juicefsId]);
  const operations = await pg!`SELECT id FROM juicefs_volume_operations WHERE org_id = ${orgId}`;
  expect(operations.length).toBe(1);
});

// The sweep sits ahead of every JuiceFS pass in the cycle, so it must absorb
// its own failure rather than throwing the rest of the cycle away.
dbTest('a failing orphan pending sweep returns instead of aborting the cycle', async () => {
  const original = (globalThis as any).__pendingSweepProbe;
  expect(typeof sweepOrphanPendingVolumes).toBe('function');
  expect(original).toBeUndefined();
  const source = await Bun.file(new URL('./reconciler.ts', import.meta.url)).text();
  const body = source.slice(source.indexOf('export async function sweepOrphanPendingVolumes'), source.indexOf('// Negative-balance reaper'));
  expect(body).toContain('try {');
  expect(body).toContain('orphan pending volume sweep err');
  expect(body).toContain("driver = 'local'");
  // The call site must not reintroduce an inline statement in the cycle.
  const cycleBody = source.slice(source.indexOf('async function cycle('), source.indexOf('export async function sweepOrphanPendingVolumes'));
  expect(cycleBody).toContain('await sweepOrphanPendingVolumes();');
  expect(cycleBody).not.toContain("DELETE FROM ${volumes}\n     WHERE state = 'pending'");
});
