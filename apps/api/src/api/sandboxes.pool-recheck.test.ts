// THE ORG POOL IS RE-CHECKED WHERE THE ALLOCATION IS WRITTEN.
//
// /resume, /clone and /fork each checked the org pool on a plain read and then
// allocated: /resume claimed the row, clone and fork inserted a new one (a fork
// after waiting up to 180 s for its snapshot). Concurrent calls all read the
// same sum and all passed, so an org at its pool could go past it by as many
// boxes as it sent at once. Create (the sbx-spawn advisory lock) and /start
// (claim first, then count with the claim in the sum) did not have the gap.
//
// The clone test drives the real route over a stubbed database whose pool sum
// is empty on a plain read and full inside a transaction: the state a
// concurrent clone that committed in between leaves behind. Before the fix the
// clone was admitted (201); now the in-transaction re-check refuses it (429)
// and gives back the host capacity it reserved. The fork and resume orderings
// are pinned at the source, as their routes wait on host commands.

import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { readFileSync } from 'fs';
import { join } from 'path';
import { PgDialect } from 'drizzle-orm/pg-core';

const dialect = new PgDialect();
const sqlText = (q: any): string => { try { return dialect.sqlToQuery(q).sql; } catch { return ''; } };

let selectQueue: any[][] = [];
let sbxInserts = 0;
let lockKeys: string[] = [];
const selectChain: any = {
  from() { return this; }, innerJoin() { return this; }, where() { return this; },
  orderBy() { return this; }, offset() { return this; },
  limit() { return Promise.resolve(selectQueue.shift() ?? []); },
  then(onFulfilled: any, onRejected: any) { return Promise.resolve(selectQueue.shift() ?? []).then(onFulfilled, onRejected); },
};
const insert = () => ({
  values: async (v: any) => { if (v && 'vsockCid' in v) sbxInserts++; return undefined; },
  onConflictDoNothing: () => ({}),
});
const dbStub: any = {
  select: () => selectChain,
  // A plain read: the org holds nothing.
  execute: async () => [],
  insert,
  update: () => ({ set: () => ({ where: async () => undefined }) }),
};
const txStub: any = {
  ...dbStub,
  // Inside the insert transaction: a concurrent clone has filled the pool.
  execute: async (q: any) => {
    const text = sqlText(q);
    if (text.includes('pg_advisory_xact_lock')) { lockKeys.push(String(dialect.sqlToQuery(q).params[0])); return []; }
    if (text.includes('SUM(cpu)')) return [{ cpu: 1_000_000, ram_mb: 0, disk_gb: 0 }];
    return [];
  },
};
dbStub.transaction = async (cb: any) => cb(txStub);
mock.module('../db/client', () => ({ db: dbStub, sql: {}, url: '' }));

const released: any[] = [];
const actualSched = await import('../scheduler');
mock.module('../scheduler', () => ({
  ...actualSched,
  reserveCapacity: async () => true,
  releaseCapacity: async (...args: any[]) => { released.push(args); },
}));

const { sandboxesRoute } = await import('./sandboxes');

const ORG = 'org_poolrecheck';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: 'key_x', userId: 'usr_x' }); await next(); });
app.onError((err: any, c: any) => c.json({ error: String(err?.message ?? err), code: 'internal' }, 500));
app.route('/', sandboxesRoute);

test('a clone whose org filled up after the early check is refused inside the insert transaction, and its capacity given back', async () => {
  const src = { id: 'sbx_src', orgId: ORG, templateId: 'tpl_1', hostId: 'host_1', region: null, cpu: 1, ramMb: 512, diskGb: 2, state: 'running', deletedAt: null };
  selectQueue = [[src], [src], [{ id: 'snap_1' }], [{ id: 'tpl_1', kernelPath: '/k', rootfsPath: '/r' }]];
  sbxInserts = 0; lockKeys = []; released.length = 0;
  const res = await app.request('/sbx_src/clone', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ snapshot_id: 'snap_1' }),
  });
  const body = await res.json() as any;
  expect({ status: res.status, code: body.code }).toEqual({ status: 429, code: 'pool_exceeded' });
  expect(sbxInserts).toBe(0);
  expect(lockKeys).toEqual([`sbx-spawn:${ORG}:any`]);
  expect(released).toEqual([['host_1', 1, 512, 2, 0]]);
});

const SRC = readFileSync(join(import.meta.dir, 'sandboxes.ts'), 'utf8');
const route = (path: string): string => {
  const start = SRC.indexOf(`.post('${path}'`);
  expect(start).toBeGreaterThan(-1);
  const next = SRC.indexOf('\n  .', start + 10);
  return SRC.slice(start, next > start ? next : undefined);
};

test('clone and fork re-check the pool under the spawn lock before their sandbox insert', () => {
  // Clone and from-snapshot share their insert (restoreSnapshotAsNewSandbox):
  // both routes must go through it, and it must hold the property.
  const shared = SRC.slice(SRC.indexOf('async function restoreSnapshotAsNewSandbox('), SRC.indexOf('\nasync function forkRootVolumeSandbox('));
  for (const path of ['/:id/clone', '/from-snapshot']) expect({ path, shared: route(path).includes('restoreSnapshotAsNewSandbox(') }).toEqual({ path, shared: true });
  for (const [path, r] of [['restoreSnapshotAsNewSandbox', shared], ['/:id/fork', route('/:id/fork')]] as const) {
    const tx = r.indexOf('db.transaction(async (tx) => {\n', r.indexOf('writeWithVsockCid('));
    expect(tx).toBeGreaterThan(-1);
    // `src`: the source as the copy counts it (diskCopyRam: a disk copy of a burst RAM source at its ask).
    const recheck = r.indexOf('await lockedPoolRecheck(tx, src);', tx);
    const ins = r.indexOf('tx.insert(sandboxes)', tx);
    expect({ path, recheckBeforeInsert: recheck > tx && recheck < ins }).toEqual({ path, recheckBeforeInsert: true });
    // Its arguments may call (guestRamMb(src): the copy's guest RAM).
    expect(r).toMatch(/await releaseCapacity\((?:[^()]|\([^()]*\))*\)\.catch\(\(\) => \{\}\);\n\s*(\/\/[^\n]*\n\s*)?if \(error instanceof PoolRefusedError\) return (\{ ok: false, res: )?c\.json\(/);
  }
  const fn = SRC.slice(SRC.indexOf('async function lockedPoolRecheck('), SRC.indexOf('async function lockedPoolRecheck(') + 800);
  expect(fn).toContain('`sbx-spawn:${sbx.orgId}:${normalizeToPublicRegion(sbx.region) ?? \'any\'}`');
  expect(fn).toContain('pg_advisory_xact_lock(hashtext(${key}))');
  // A copy of a burst RAM sandbox's image has its guest's RAM (scheduler.ts guestRamMb).
  expect(fn).toContain('await poolViolation(tx, sbx.orgId, sbx.cpu, guestRamMb(sbx), sbx.diskGb)');
});

test('/resume counts the pool after its claim, excluding itself, and gives the claim back on refusal', () => {
  const r = route('/:id/resume');
  const claim = r.indexOf('const resumeClaim = await db.execute(');
  const pool = r.indexOf('await poolViolation(db, sbx.orgId, sbx.cpu, guestRamMb(sbx), sbx.diskGb, id)');
  expect(claim).toBeGreaterThan(-1);
  expect(pool).toBeGreaterThan(claim);
  // Exactly one pool read in the route: none left in front of the claim.
  expect(r.split('poolViolation(').length - 1).toBe(1);
  const refusal = r.slice(pool, pool + 400);
  expect(refusal).toContain("await dropStartClaim(id, claim, claim.state === 'unarchiving' ? 'archived' : 'stopped');");
  expect(refusal.indexOf('dropStartClaim')).toBeLessThan(refusal.indexOf('poolExceededBody(pv), 429'));
});
