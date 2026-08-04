// POST /v1/sandboxes/:id/expose — CONCURRENCY. Real Postgres, real route.
//
// Issue #334: two concurrent expose calls both return 200, only one exposure
// survives.
//
//   await Promise.all([
//     sandbox.expose(8787, { public: false, ttlSeconds: 86400 }),
//     sandbox.expose(6080, { public: true }),
//   ]);
//   // → exposedPorts: [8787], metadata.exposures: { "8787": ... }
//
// The shape that caused it: the route read the row, handed the snapshot to
// `exposePorts`, which merged into it in memory and wrote BOTH columns back
// wholesale. Anything committed between the read and the write was reverted —
// not just the other port, but every key in `metadata`, including `network`
// (an applied egress lockdown) and `revoked_generations` (whose loss makes a
// revoked preview token verify again).
//
// No gate, no mock, no instrumentation of ./hmac. These fire the real route
// concurrently, exactly the way an SDK `Promise.all` does, and count losses
// over enough rounds that a regression cannot hide behind luck. Against the
// pre-fix code the priv+pub and pub+pub loops lose ~30/30, and a staggered
// variant lost 20/20 at 0ms and 0.5ms — inside the window the loss was
// deterministic, not probabilistic. The pub+pub loop matters most: with
// `public:true` no token is minted at all, so it pins the race to the route's
// own read→write span rather than to anything about HMAC minting.
//
// An earlier version of this file drove the interleaving with a gate that
// parked a request inside mintHmacToken. That cannot work against the fix —
// the parked request now holds the row lock, so its partner blocks on FOR
// UPDATE and the barrier deadlocks. Real concurrency is both honest and
// sufficient here.
//
// Run: bun test src/expose.race.int.test.ts

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';

const { sandboxesRoute } = await import('./api/sandboxes');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '', SBX = '';

// Bare ADMIN_TOKEN super-admin (no sessionId / hostId) — orgScope() resolves to
// `true`, so the route's own load is exercised without an auth fixture.
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', orgId: ORG, apiKeyId: null, userId: null, scopes: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

const expose = (port: number, isPublic: boolean) =>
  app.request(`/v1/sandboxes/${SBX}/expose`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ port, public: isPublic, ...(isPublic ? {} : { ttl_seconds: 86400 }) }),
  });

const unexpose = (port: number) =>
  app.request(`/v1/sandboxes/${SBX}/expose/${port}`, { method: 'DELETE' });

/** The row as the API would report it. */
async function row(): Promise<{ ports: number[]; exposures: string[] }> {
  const [r] = (await pg!`SELECT exposed_ports, metadata FROM sandboxes WHERE id = ${SBX}`) as any[];
  return {
    ports: ((r.exposed_ports ?? []) as number[]).slice().sort((a, b) => a - b),
    exposures: Object.keys((r.metadata ?? {}).exposures ?? {}).sort(),
  };
}

async function meta(): Promise<any> {
  const [r] = (await pg!`SELECT metadata FROM sandboxes WHERE id = ${SBX}`) as any[];
  return r.metadata ?? {};
}

async function reset() {
  await pg!`UPDATE sandboxes SET exposed_ports = '[]'::jsonb, metadata = '{}'::jsonb WHERE id = ${SBX}`;
}

/** The `g` (generation) claim the CP baked into a minted preview token. */
function tokenGeneration(token: string): number {
  const payload = token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(atob(payload)).g;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg);
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${SBX}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${SBX}`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE id = ${SBX}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch((e) => console.warn('[expose.race] cleanup:', e?.message));
  await pg.end();
});

// ── the issue's own repro ─────────────────────────────────────────────────

dbTest('Promise.all of two exposes — both ports survive (issue #334)', async () => {
  const losses: string[] = [];
  for (let i = 0; i < 30; i++) {
    await reset();
    const [ra, rb] = await Promise.all([expose(8787, false), expose(6080, true)]);
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(200);
    const after = await row();
    if (after.ports.length !== 2 || after.exposures.length !== 2) {
      losses.push(`round ${i}: ports=${JSON.stringify(after.ports)} exposures=${JSON.stringify(after.exposures)}`);
    }
  }
  if (losses.length) console.error(`[expose.race] ${losses.length}/30 lost an exposure:\n  ` + losses.join('\n  '));
  expect(losses).toEqual([]);
});

dbTest('two PUBLIC exposes — no token is minted, and both still survive', async () => {
  // public:true skips mintHmacToken entirely. If this loop ever regresses, the
  // cause is the route's read→write span, not anything about token minting.
  let lost = 0;
  for (let i = 0; i < 30; i++) {
    await reset();
    await Promise.all([expose(7001, true), expose(7002, true)]);
    if ((await row()).ports.length !== 2) lost++;
  }
  expect(lost).toBe(0);
});

dbTest('three concurrent exposes — all three survive', async () => {
  const survivors: number[] = [];
  for (let i = 0; i < 20; i++) {
    await reset();
    await Promise.all([expose(7101, false), expose(7102, true), expose(7103, false)]);
    survivors.push((await row()).ports.length);
  }
  expect(survivors).toEqual(Array(20).fill(3));
});

dbTest('sequential exposes never lose a port (control)', async () => {
  // The control the concurrency rounds are measured against: serialised calls
  // were always fine, pre-fix and post-fix. A failure here is a different bug.
  let lost = 0;
  for (let i = 0; i < 20; i++) {
    await reset();
    await expose(7201, false);
    await expose(7202, true);
    if ((await row()).ports.length !== 2) lost++;
  }
  expect(lost).toBe(0);
});

// ── the security half: what else lived in that column ─────────────────────

dbTest('a concurrent expose does not erase a revocation bump', async () => {
  // metadata.revoked_generations is the ONLY enforcement behind
  // DELETE /:id/expose/:port — the edge reads exposures[port].generation from
  // this same column (the token_revocations table is written only by
  // POST /:id/expose/revoke, a different endpoint). Losing the bump means a
  // token the tenant revoked starts verifying again.
  let resurrected = 0;
  for (let i = 0; i < 30; i++) {
    await reset();
    expect((await expose(9001, false)).status).toBe(200);
    // Revoke 9001 while an unrelated port is exposed concurrently.
    const [, delRes] = await Promise.all([expose(9002, false), unexpose(9001)]);
    expect(delRes.status).toBe(200);
    const after = await row();
    const gens = (await meta()).revoked_generations ?? {};
    if (after.ports.includes(9001) || !gens['9001']) resurrected++;
  }
  expect(resurrected).toBe(0);
});

dbTest('a concurrent expose does not revert the sandbox network policy', async () => {
  // metadata is one column. The old write-back reverted every key committed
  // between the route's read and its UPDATE — metadata.network most of all,
  // since that is the record of an egress lockdown the tenant got 200 {ok} for.
  let reverted = 0;
  for (let i = 0; i < 30; i++) {
    await reset();
    const lockdown = pg!`UPDATE sandboxes
                            SET metadata = coalesce(metadata, '{}'::jsonb)
                              || ${pg!.json({ network: { v: 2, allow: [], deny: ['0.0.0.0/0'], applied_at: 'now' } })}::jsonb
                          WHERE id = ${SBX}`;
    const [, res] = await Promise.all([lockdown, expose(9201, false)]);
    expect(res.status).toBe(200);
    const m = await meta();
    // Both must survive: the lockdown AND the exposure.
    if (!m.network || !m.exposures?.['9201']) reverted++;
  }
  expect(reverted).toBe(0);
});

dbTest('a concurrent revoke keeps unrelated ports', async () => {
  // DELETE /:id/expose/:port computed `exposedPorts` from its own snapshot even
  // though it computed `metadata` in SQL, so the array half was a write-back
  // too — a concurrent expose could resurrect the revoked port or drop another.
  let bad = 0;
  for (let i = 0; i < 30; i++) {
    await reset();
    expect((await expose(9101, false)).status).toBe(200);
    expect((await expose(9102, false)).status).toBe(200);
    await Promise.all([unexpose(9101), expose(9103, false)]);
    const after = await row();
    if (after.ports.join(',') !== '9102,9103') bad++;
  }
  expect(bad).toBe(0);
});

// ── the trap a SQL-merge-only fix would fall into ─────────────────────────

dbTest('the minted token carries the generation that actually committed', async () => {
  // `generation` is derived from the row and then baked into the signed token.
  // Fixing only the WRITE (an atomic jsonb merge) would still mint against a
  // stale generation, so the caller gets a URL the edge rejects as `bad-token`.
  // Read, mint and write have to happen under one lock — this asserts it.
  for (let i = 0; i < 20; i++) {
    await reset();
    expect((await expose(9301, false)).status).toBe(200);
    expect((await unexpose(9301)).status).toBe(200);   // bumps generation to 1

    // Re-expose 9301 concurrently with unrelated churn on the same row.
    const [reRes] = await Promise.all([expose(9301, false), expose(9302, true)]);
    expect(reRes.status).toBe(200);
    const token = (await reRes.json() as { token: string }).token;

    const committed = (await meta()).exposures?.['9301']?.generation;
    expect(committed).toBe(1);
    expect(tokenGeneration(token)).toBe(committed);    // token must match the row
  }
});
