// POST /v1/sandboxes/:id/network on a sandbox that is not running, against a
// REAL Postgres: the store, the state matrix, and the race with a start claim.
//
// What is pinned here:
//   1. stopped / archived / failed-start STORE the policy (200, pending: true,
//      applied_at: null) and push nothing; every moving state is a retryable 409
//      that writes nothing.
//   2. the store and a start claim serialize on the row: a claim that holds the
//      row lock makes the store answer 409 (never stored-but-skipped), and a
//      store that commits first is what the start's enqueued command carries.
//   3. under a concurrent burst, every outcome is one of those two.
//   4. the boot that carries a pending policy clears the mark: the confirmed
//      re-push stamps applied_at, and an unconfirmed one leaves it pending.
//
// Run: cd apps/api && DATABASE_URL=… bun test src/api/sandboxes.network-pending.int.test.ts

import { beforeAll, afterAll, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { authenticateRequest } from '../auth';
import { DB_READY, intPg } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { db } from '../db/client';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { transitionSandboxState } from '../sandboxState';
import { pushEffectivePolicy } from './secrets';

let pg: ReturnType<typeof intPg>;
let org = '', template = '', host = '', sandbox = '', token = '';
let server: ReturnType<typeof Bun.serve>;

const OPEN = { v: 2, allow: [], deny: [], domains: [], allowDns: [], rules: [], proxy: false, applied_at: '2026-11-01T00:00:00.000Z' };

beforeAll(async () => {
  if (!DB_READY) throw new Error('requires a migrated test database');
  pg = intPg();
  org = await makeOrg(pg);
  template = await makeTemplate(pg);
  host = await makeHost(pg, { state: 'ready' });
  sandbox = await makeSandbox(pg, { orgId: org, templateId: template, hostId: host }, { state: 'stopped' });
  const prefix = `pt_live_${randomBytes(12).toString('hex')}`;
  token = `${prefix}_${randomBytes(24).toString('hex')}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
    VALUES (${prefix}, ${org}, ${prefix}, ${createHash('sha256').update(token).digest('hex')},
      ${pg.json(['sandboxes:read', 'sandboxes:write'])}, 'Synthetic pending-policy test')`;
  const app = new Hono<{ Variables: { auth: NonNullable<Awaited<ReturnType<typeof authenticateRequest>>> } }>();
  app.use('*', async (c, next) => {
    const auth = await authenticateRequest(c.req.header('authorization'), c.req.header('cookie'), c.req.raw);
    if (!auth) return c.json({ error: 'unauthorized' }, 401);
    c.set('auth', auth);
    await next();
  });
  app.route('/v1/sandboxes', sandboxesRoute);
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
});

afterAll(async () => {
  server?.stop(true);
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${sandbox}`;
  await pg`DELETE FROM audit_log WHERE resource_id = ${sandbox}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sandbox}`;
  await pg`DELETE FROM sandboxes WHERE id = ${sandbox}`;
  await pg`DELETE FROM templates WHERE id = ${template}`;
  await pg`DELETE FROM api_keys WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await pg.end();
});

async function reset(state: string) {
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${sandbox}`;
  await pg`UPDATE sandboxes SET state = ${state}, deleted_at = NULL, host_id = ${host},
    metadata = ${pg.json({ network: OPEN, keep: 'me' })} WHERE id = ${sandbox}`;
}

const post = (body: unknown) => fetch(`http://127.0.0.1:${server.port}/v1/sandboxes/${sandbox}/network`, {
  method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const get = () => fetch(`http://127.0.0.1:${server.port}/v1/sandboxes/${sandbox}/network`, {
  headers: { authorization: `Bearer ${token}` },
});
const rowNetwork = async () => (await pg`SELECT metadata FROM sandboxes WHERE id = ${sandbox}`)[0].metadata as any;

const LOCKDOWN = { allow_internet_access: false, allow_out: ['198.51.100.7'] };

// ── 1. the state matrix ─────────────────────────────────────────────────────

for (const state of ['stopped', 'archived', 'failed-start']) {
  test(`${state}: the policy is stored, pending, and nothing is pushed`, async () => {
    await reset(state);
    const r = await post(LOCKDOWN);
    const body = await r.json() as any;
    expect(r.status, JSON.stringify(body)).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.pending).toBe(true);
    expect(body.applied_at).toBeNull();
    expect(body.allow_internet_access).toBe(false);
    expect(body.allow_out).toEqual(['198.51.100.7/32']);
    const m = await rowNetwork();
    expect(m.network.deny).toEqual(['0.0.0.0/0']);
    expect(m.network.allow).toEqual(['198.51.100.7/32']);
    expect(m.network.applied_at).toBeNull();
    expect(m.keep).toBe('me');                       // a jsonb merge, not an overwrite
    expect((await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${sandbox}`)[0].n).toBe(0);
    const g = await (await get()).json() as any;
    expect(g.pending).toBe(true);
    expect(g.applied_at).toBeNull();
    expect(g.allow_internet_access).toBe(false);
  });
}

for (const state of ['provisioning', 'starting', 'resuming', 'restoring', 'migrating', 'stopping', 'archiving', 'unarchiving']) {
  test(`${state}: a retryable 409 that writes nothing`, async () => {
    await reset(state);
    const r = await post(LOCKDOWN);
    const body = await r.json() as any;
    expect(r.status).toBe(409);
    expect(body).toMatchObject({ code: 'sandbox_not_running', state, retryable: true });
    expect((await rowNetwork()).network).toEqual(OPEN);
  });
}

test('running: GET reports pending false once applied', async () => {
  await reset('running');
  const g = await (await get()).json() as any;
  expect(g.pending).toBe(false);
  expect(g.applied_at).toBe(OPEN.applied_at);
});

test('deleted: 404 and no write', async () => {
  await reset('stopped');
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${sandbox}`;
  expect((await post(LOCKDOWN)).status).toBe(404);
  expect((await rowNetwork()).network).toEqual(OPEN);
});

// ── 2. the race with a start claim, both orders ─────────────────────────────

/** The two statements a /start makes that matter here: the claim, then the
 *  enqueue whose egress replay reads the row. */
async function startClaimAndEnqueue(): Promise<{ claimed: boolean; egress: any }> {
  const claimed = await transitionSandboxState(db, sandbox, { from: 'stopped', to: 'starting' });
  if (!claimed) return { claimed, egress: null };
  const cmdId = await enqueueHostCommand({ hostId: host, sandboxId: sandbox, op: 'sandbox.start', payload: { sandboxId: sandbox } });
  const [cmd] = await pg`SELECT payload FROM host_commands WHERE id = ${cmdId}`;
  return { claimed, egress: (cmd.payload as any).egress ?? null };
}

test('a claim holding the row lock wins: the store answers a retryable 409 and stores nothing', async () => {
  await reset('stopped');
  const holder = await pg.reserve();
  try {
    await holder`BEGIN`;
    await holder`UPDATE sandboxes SET state = 'starting' WHERE id = ${sandbox} AND state = 'stopped'`;
    const pending = post(LOCKDOWN);                  // blocks on the row lock inside its UPDATE
    await Bun.sleep(300);
    await holder`COMMIT`;
    const r = await pending;
    const body = await r.json() as any;
    expect(r.status, JSON.stringify(body)).toBe(409);
    expect(body).toMatchObject({ code: 'sandbox_not_running', state: 'starting', retryable: true });
    expect((await rowNetwork()).network).toEqual(OPEN);
  } finally {
    holder.release();
  }
});

test('a store that commits first is the policy the start command carries', async () => {
  await reset('stopped');
  const r = await post(LOCKDOWN);
  expect(r.status).toBe(200);
  const s = await startClaimAndEnqueue();
  expect(s.claimed).toBe(true);
  expect(s.egress.deny).toEqual(['0.0.0.0/0']);
  expect(s.egress.allow).toEqual(['198.51.100.7/32']);
});

test('a concurrent burst never ends stored-but-not-carried', async () => {
  for (let i = 0; i < 12; i++) {
    await reset('stopped');
    const [r, s] = await Promise.all([
      i % 2 ? post(LOCKDOWN).then(async (x) => ({ status: x.status, body: await x.json() as any })) : Bun.sleep(1).then(() => post(LOCKDOWN)).then(async (x) => ({ status: x.status, body: await x.json() as any })),
      i % 2 ? Bun.sleep(1).then(startClaimAndEnqueue) : startClaimAndEnqueue(),
    ]);
    const stored = (await rowNetwork()).network;
    expect(s.claimed).toBe(true);
    if (r.status === 200) {
      // Stored before the claim: the boot carries it.
      expect(stored.deny).toEqual(['0.0.0.0/0']);
      expect(s.egress?.deny).toEqual(['0.0.0.0/0']);
    } else {
      // The claim won: nothing stored, the caller told to retry.
      expect(r.status).toBe(409);
      expect(r.body.retryable).toBe(true);
      expect(stored).toEqual(OPEN);
    }
  }
});

// ── 4. clearing the mark ────────────────────────────────────────────────────

/** Answer the first sandbox.egress_policy command for this sandbox the way a host does. */
async function hostAnswers(status: 'done' | 'failed') {
  for (let i = 0; i < 200; i++) {
    const rows = await pg`UPDATE host_commands SET status = ${status}, finished_at = now(),
        result = ${pg.json({ ok: status === 'done', v: 2 })}, error_message = ${status === 'failed' ? 'nft: refused' : null}
      WHERE sandbox_id = ${sandbox} AND op = 'sandbox.egress_policy' AND status = 'pending' RETURNING id`;
    if (rows.length) return;
    await Bun.sleep(20);
  }
  throw new Error('no egress_policy command was enqueued');
}

test('a confirmed re-push after boot stamps applied_at; a refused one leaves it pending', async () => {
  await reset('stopped');
  expect((await post(LOCKDOWN)).status).toBe(200);
  await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${sandbox}`;

  const refused = pushEffectivePolicy(sandbox, 5_000, undefined, { stampPending: true });
  await hostAnswers('failed');
  expect(await refused).toBe(false);
  expect((await rowNetwork()).network.applied_at).toBeNull();
  expect(((await (await get()).json()) as any).pending).toBe(true);

  const confirmed = pushEffectivePolicy(sandbox, 5_000, undefined, { stampPending: true });
  await hostAnswers('done');
  expect(await confirmed).toBe(true);
  const m = await rowNetwork();
  expect(typeof m.network.applied_at).toBe('string');
  expect(m.network.deny).toEqual(['0.0.0.0/0']);
  const pushed = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${sandbox} AND op = 'sandbox.egress_policy' AND status = 'done'`;
  expect((pushed[0].payload as any).deny).toEqual(['0.0.0.0/0']);
  expect(((await (await get()).json()) as any).pending).toBe(false);
});
