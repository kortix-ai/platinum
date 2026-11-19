// The in-flight admission's answers, without Postgres: admitted, refused, and
// what happens when the admission statement itself fails. The atomicity of the
// statement is proven against a real database in
// api/sandboxes.inflight-cap.int.test.ts.

import { test, expect, mock } from 'bun:test';

let next: () => Promise<unknown> = async () => [];
let deleted = 0;
let deleteFails = false;
mock.module('./db/client', () => ({
  db: {
    execute: () => next(),
    delete: () => ({ where: async () => { if (deleteFails) throw new Error('connection reset'); deleted++; } }),
  },
  sql: (s: any) => s,
  url: '',
}));

const { admitInflight, releaseInflight } = await import('./spawnInflightGate');

test('below the cap: admitted, with an id to consume or release', async () => {
  next = async () => [{ admitted: true, inflight: 7 }];
  const a = await admitInflight('org_a', 20);
  expect(a).toMatchObject({ admitted: true, inflight: 7, gated: true });
  expect((a as any).id).toMatch(/^spa_/);
});

test('at the cap: refused with the count and the cap the 429 reports', async () => {
  next = async () => [{ admitted: false, inflight: 20 }];
  expect(await admitInflight('org_a', 20)).toEqual({ admitted: false, kind: 'inflight', inflight: 20, cap: 20 });
});

test('the statement failing lets the create through UNGATED, so the in-tx count still runs', async () => {
  next = async () => { throw new Error('function sandbox_spawn_admit does not exist'); };
  const a = await admitInflight('org_a', 20);
  expect(a).toMatchObject({ admitted: true, gated: false });
  // Still carries an id: an admission that committed but lost its answer is
  // given back like any other.
  expect((a as any).id).toMatch(/^spa_/);

  next = async () => [];
  expect(await admitInflight('org_a', 20)).toMatchObject({ admitted: true, gated: false });
});

test('releasing never throws; a failed release is left to expire', async () => {
  deleteFails = false;
  await releaseInflight('spa_x');
  expect(deleted).toBe(1);
  deleteFails = true;
  await expect(releaseInflight('spa_y')).resolves.toBeUndefined();
});
