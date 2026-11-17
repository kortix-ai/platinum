// POST /v1/sandboxes/:id/backup — the manual backup cooldown, at route level.
//
// The only check was "no backup command live" (LIVE_BACKUP_CMDS), so a caller
// could start the next rootfs backup the moment the last one finished, and a
// loop over a few sandboxes on one host kept the host's archive slots (4,
// host-agent buildio.go archiveGate) busy with its tar+uploads. A non-admin
// caller now gets burst 3, then one per 600 s per sandbox, refused 429
// rate_limited with Retry-After. A request that queues nothing gets its token
// back. The two burst cases fail without the fix; the per-sandbox, refund and
// admin cases are guards that the cooldown holds back nothing else.
//
// Run: cd apps/api && bun test src/api/sandboxes.backup-cooldown.test.ts

import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';

const ORG = 'org_backupcd';
let seq = 0;
let ID = 'sbx_backupcd0';
let row: any = null;
let claimWins = true;
let enqueued: any[] = [];

function mkHandle(): any {
  return {
    select: () => {
      const chain: any = {
        from: () => chain, where: () => chain, orderBy: () => chain, limit: () => chain,
        for: () => Promise.resolve(row ? [row] : []),
        then: (res: any, rej: any) => Promise.resolve(row ? [row] : []).then(res, rej),
      };
      return chain;
    },
    insert: () => ({ values: () => { const p: any = Promise.resolve(undefined); p.onConflictDoNothing = () => Promise.resolve(undefined); return p; } }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    delete: () => ({ where: async () => undefined }),
    // The claim UPDATE ... RETURNING id: won, or a backup is already live.
    execute: async () => (claimWins ? [{ id: ID }] : []),
  };
}
const dbFake: any = mkHandle();
dbFake.transaction = async (cb: any) => cb(mkHandle());
mock.module('../db/client', () => ({ db: dbFake, sql: {}, url: '' }));

const actualPolicy = await import('../hostCommandPolicy');
mock.module('../hostCommandPolicy', () => ({
  ...actualPolicy,
  enqueueHostCommand: async (a: any) => { enqueued.push(a); return `cmd_${enqueued.length}`; },
}));
const actualGate = await import('../billingGate');
mock.module('../billingGate', () => ({ ...actualGate, creditGateBlockReason: async () => null }));
const actualRoot = await import('../vol/rootVolume');
mock.module('../vol/rootVolume', () => ({ ...actualRoot, sandboxRootMount: async () => null, isRootSandbox: async () => false }));
const actualAudit = await import('../audit');
mock.module('../audit', () => ({ ...actualAudit, audit: async () => {} }));
const actualBrake = await import('../sheddingBrake');
mock.module('../sheddingBrake', () => ({ ...actualBrake, brakeShed: async () => {} }));

const { sandboxesRoute, BACKUP_BURST, BACKUP_RATE_PER_S } = await import('./sandboxes');

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((e: any, c: any) => c.json({ error: String(e?.message ?? e), code: 'internal' }, 500));
app.route('/', sandboxesRoute);

const ORG_AUTH = { role: 'org', orgId: ORG, userId: 'usr_a', apiKeyId: 'key_a' };
const backup = async (auth: any = ORG_AUTH, id = ID): Promise<Response> => {
  currentAuth = auth;
  return app.request(`/${id}/backup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
};

beforeEach(() => {
  ID = `sbx_backupcd${++seq}`;                    // a fresh `backup:<id>` bucket per test
  row = { id: ID, orgId: ORG, state: 'running', hostId: 'host_1', deletedAt: null, metadata: {}, runtime: null };
  claimWins = true; enqueued = [];
});

test('the bucket is burst 3, then one per 600 s', () => {
  expect(BACKUP_BURST).toBe(3);
  expect(BACKUP_RATE_PER_S).toBeCloseTo(1 / 600, 12);
});

test('three back-to-back manual backups pass; the fourth is 429 rate_limited with Retry-After, and queues nothing', async () => {
  for (let i = 0; i < 3; i++) expect((await backup()).status).toBe(200);
  expect(enqueued).toHaveLength(3);
  const r = await backup();
  expect(r.status).toBe(429);
  const b = await r.json() as any;
  expect(b).toMatchObject({ code: 'rate_limited', bucket: 'backup', burst: 3 });
  expect(b.retry_after_seconds).toBeGreaterThan(500);
  expect(b.retry_after_seconds).toBeLessThanOrEqual(600);
  expect(Number(r.headers.get('retry-after'))).toBeGreaterThanOrEqual(b.retry_after_seconds);
  expect(enqueued).toHaveLength(3);
});

test('the bucket is per sandbox: another sandbox of the same org is not held back', async () => {
  for (let i = 0; i < 4; i++) await backup();
  const other = `sbx_backupcd${++seq}`;
  row = { ...row, id: other };
  expect((await backup(ORG_AUTH, other)).status).toBe(200);
});

test('a backup refused as already in flight gives its token back', async () => {
  claimWins = false;
  for (let i = 0; i < 5; i++) expect((await backup()).status).toBe(409);
  claimWins = true;
  for (let i = 0; i < 3; i++) expect((await backup()).status).toBe(200);
});

test('admins are exempt', async () => {
  for (let i = 0; i < 6; i++) expect((await backup({ role: 'admin', orgId: 'org_admin', apiKeyId: null })).status).toBe(200);
  expect(enqueued).toHaveLength(6);
});
