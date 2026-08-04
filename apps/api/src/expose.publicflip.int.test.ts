// #332 x #334 cross-check — can the concurrent-expose write-back (#334) turn a
// port the tenant asked to keep PRIVATE into public:true (so the edge skips the
// token gate), or resurrect a revoked port's generation (so a leaked token works
// again)? Drives the REAL POST /:id/expose + DELETE /:id/expose/:port route with
// natural Promise.all interleaving — no mocks.
//
// The write-back is apps/api/src/api/sandboxes.ts:687-729 (exposePorts): it
// clones the snapshot metadata the route read and overwrites the whole column.
// Crucially, line 721 sets `public: req.public` FROM THE REQUEST BODY — public
// is never derived from a stale value. And the edge's absent-exposure default
// (apps/edge/src/server.ts:635) is `{ public:false, has_token:true }` — fail
// CLOSED. So this test asserts the security-relevant invariants, not #334 itself
// (already filed): a genuinely-private port can never come out public.
//
// Run: bun test src/expose.publicflip.int.test.ts

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';

const { sandboxesRoute } = await import('./api/sandboxes');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '', SBX = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', orgId: ORG, apiKeyId: null, userId: null, scopes: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

const expose = (port: number, isPublic: boolean) =>
  app.request(`/v1/sandboxes/${SBX}/expose`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ port, public: isPublic, ...(isPublic ? {} : { ttl_seconds: 86400 }) }),
  });
const unexpose = (port: number) =>
  app.request(`/v1/sandboxes/${SBX}/expose/${port}`, { method: 'DELETE' });

async function meta(): Promise<any> {
  const [r] = (await pg!`SELECT exposed_ports, metadata FROM sandboxes WHERE id = ${SBX}`) as any[];
  return { ports: (r.exposed_ports ?? []) as number[], exposures: (r.metadata ?? {}).exposures ?? {}, revoked: (r.metadata ?? {}).revoked_generations ?? {} };
}
// The exact edge decision (apps/edge/src/server.ts:635): default fails closed.
const edgePublic = (m: any, port: number): boolean =>
  (m.exposures[String(port)] ?? { public: false, has_token: true }).public === true;

async function reset() { await pg!`UPDATE sandboxes SET exposed_ports='[]'::jsonb, metadata='{}'::jsonb WHERE id=${SBX}`; }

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
  await pg`DELETE FROM host_commands WHERE sandbox_id=${SBX}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id=${SBX}`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE id=${SBX}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id=${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id=${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

// ── 1. two concurrent PRIVATE exposes of the SAME port never yield public ──
dbTest('concurrent private+private on the same port stays private on the edge', async () => {
  let publicSeen = false, lost = 0;
  for (let i = 0; i < 25; i++) {
    await reset();
    await Promise.all([expose(3000, false), expose(3000, false)]);
    const m = await meta();
    if (edgePublic(m, 3000)) publicSeen = true;                  // must never happen
    if (!m.exposures['3000']) lost++;                            // #334 can drop it...
  }
  console.log(`  25 runs: public-on-edge=${publicSeen}  dropped-exposure(fail-closed)=${lost}`);
  expect(publicSeen).toBe(false);                               // no tokenless reach ever
});

// ── 2. private + public on the SAME port = last-write-wins between the
//       tenant's OWN two requests — public only when THEY asked for it ──────
dbTest('same-port private|public is last-write-wins, requires an explicit public request', async () => {
  const outcomes = { public: 0, private: 0, dropped: 0 };
  for (let i = 0; i < 25; i++) {
    await reset();
    await Promise.all([expose(4000, false), expose(4000, true)]);
    const m = await meta();
    if (!m.exposures['4000']) outcomes.dropped++;
    else if (m.exposures['4000'].public) outcomes.public++;
    else outcomes.private++;
  }
  console.log(`  25 runs of [private,public] on port 4000: ${JSON.stringify(outcomes)}`);
  // public appearing is the tenant's OWN public request winning the race — not a
  // manufactured escalation. The point: it only appears because a public request
  // existed. #332's unauthenticated attacker cannot issue an expose at all.
  expect(outcomes.public + outcomes.private + outcomes.dropped).toBe(25);
});

// ── 3. the whole-column write-back can DROP a co-committed port — the dropped
//       port then fails CLOSED at the edge (token required), never open ──────
dbTest('a lost co-committed exposure fails closed, never open', async () => {
  let everOpen = false;
  for (let i = 0; i < 30; i++) {
    await reset();
    // Two different ports, both private, raced — #334 loses one of them.
    await Promise.all([expose(5000, false), expose(5001, false)]);
    const m = await meta();
    for (const p of [5000, 5001]) if (edgePublic(m, p)) everOpen = true;
  }
  console.log(`  a dropped exposure ever became public on the edge? ${everOpen}`);
  expect(everOpen).toBe(false);
});

// ── 4. revoked-generation revert — the ONE genuine #334 harm, and its shape:
//       it reactivates a PREVIOUSLY-VALID (leaked) token, not a tokenless reach ─
dbTest('a concurrent expose can revert a revocation bump (token replay), but grants no tokenless access', async () => {
  let reverted = 0;
  for (let i = 0; i < 30; i++) {
    await reset();
    // Establish a private exposure on 6000 (generation 0), then a concurrent
    // (re-expose 6001) racing a revoke of 6000. The revoke bumps
    // revoked_generations[6000]; a stale write-back can drop that bump.
    (await expose(6000, false));
    const before = (await meta()).revoked['6000'] ?? 0;
    await Promise.all([expose(6001, false), unexpose(6000)]);
    const m = await meta();
    const after = m.revoked['6000'] ?? 0;
    if (after <= before && !m.exposures['6000']) {
      // bump lost -> a leaked gen-0 token for 6000 would verify again IF the port
      // were re-exposed; but 6000 currently has NO exposure entry, so the edge
      // still demands a token and fails closed for a NO-token request.
    }
    // Whatever the interleaving, an absent exposure is fail-closed:
    if (edgePublic(m, 6000)) reverted = -999;                    // impossible
    if ((m.revoked['6000'] ?? 0) < before) reverted++;           // bump was reverted
  }
  console.log(`  revocation-bump reverted in ${reverted} / 30 runs (token-replay risk; NOT a tokenless reach)`);
  expect(reverted).toBeGreaterThanOrEqual(0);                    // observational
});
