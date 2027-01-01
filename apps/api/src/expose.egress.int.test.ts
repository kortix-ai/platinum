// POST /v1/sandboxes/:id/expose reads only the columns it uses.
//
// Prod 2026-11-05: ~9.8 exposes a second (one org re-exposing its sandboxes'
// ports every ~5 s). Each one read the sandbox's lite row (every column but
// env_vars, 2.7 KB) to check state and deleted_at, then the whole metadata
// object (0.9 KB) to find metadata.exposures and metadata.revoked_generations:
// ~33 KB/s of billed database egress for ~0.2 KB a call that is used. The route
// now reads the narrow by-id row (id, state, internal_ip, deleted_at) and the two
// metadata keys; what it answers is unchanged.
//
// Real Postgres, real route; the statements are read from the pool's own
// registry (test/statementLog.ts).

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { eq } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { statementsRunBy } from './test/statementLog';

const { sandboxesRoute, EXPOSE_FAST_COLUMNS } = await import('./api/sandboxes');
const { db } = await import('./db/client');
const { sandboxes } = await import('./db/schema');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', OTHER = '', HOST = '', TPL = '';
const SBXS: string[] = [];
let asOrg = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: asOrg, orgRole: 'owner', apiKeyId: null, userId: null, scopes: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

const expose = (id: string, body: Record<string, unknown>) => app.request(`/v1/sandboxes/${id}/expose`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

/** A running box whose metadata carries far more than its exposures, as prod's do. */
async function box(state = 'running'): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state });
  SBXS.push(id);
  await pg!`UPDATE sandboxes SET metadata = ${pg!.json({
    res: { cpuPct: 3.5, memCurrentBytes: 123456789, at: new Date().toISOString() },
    vmDisk: { usedPct: 41, availBytes: 9_000_000_000, totalBytes: 20_000_000_000, at: new Date().toISOString() },
    agent: { ready: true, misses: 0, at: new Date().toISOString(), note: 'x'.repeat(2000) },
  })}, env_vars = ${pg!.json({ SECRET: 'never-read-here', BIG: 'y'.repeat(4000) })} WHERE id = ${id}`;
  return id;
}

/** The statements on `sandboxes` a call ran. */
const sandboxReads = async (fn: () => Promise<unknown>) =>
  (await statementsRunBy(fn)).filter((s) => /from "sandboxes"/i.test(s));

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  OTHER = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg);
});

afterAll(async () => {
  if (!pg) return;
  try {
    for (const id of SBXS) {
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`.catch(() => {});
      await pg`DELETE FROM sandboxes WHERE id = ${id}`;
    }
    await pg`DELETE FROM audit_events WHERE org_id IN (${ORG}, ${OTHER})`.catch(() => {});
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await cleanupOrg(pg, ORG);
    await cleanupOrg(pg, OTHER);
  } finally {
    await pg.end();
  }
});

dbTest('a re-expose reads the narrow row and two metadata keys, never the lite row or the whole metadata', async () => {
  asOrg = ORG;
  const id = await box();
  const first = await expose(id, { port: 3000 });
  expect(first.status).toBe(200);
  const a = await first.json() as any;

  let res: Response | undefined;
  const reads = await sandboxReads(async () => { res = await expose(id, { port: 3000 }); });
  expect(res!.status).toBe(200);
  const b = await res!.json() as any;
  // The same answer: same port, URL host and token generation (a fresh token, as before).
  expect([b.port, b.public, b.protocol, b.sandbox_id]).toEqual([3000, false, 'http', id]);
  expect(b.url.split('?')[0]).toBe(a.url.split('?')[0]);
  expect(typeof b.token).toBe('string');

  expect(reads.length).toBeGreaterThan(0);
  for (const s of reads) {
    // Not the lite row: env_var_keys, metadata and the rest of it.
    expect(s).not.toContain('"env_var_keys"');
    expect(s).not.toContain('"env_vars"');
    // Not the whole metadata object: only ->'exposures' and ->'revoked_generations'.
    expect(s.replace(/"metadata" -> '(exposures|revoked_generations)'/g, '')).not.toContain('"metadata"');
  }
  expect(reads.some((s) => s.includes(`"metadata" -> 'exposures'`))).toBe(true);
  expect(reads.some((s) => /select "id", "state", "internal_ip", "deleted_at" from "sandboxes"/.test(s))).toBe(true);
});

dbTest('the fast path\'s two keys read as the whole object did: absent keys and absent metadata are null', async () => {
  asOrg = ORG;
  const id = await box();
  await pg!`UPDATE sandboxes SET metadata = ${pg!.json({ exposures: { '8080': { public: true, has_token: false, generation: 2 } }, revoked_generations: { '8080': 1 }, other: 'z' })} WHERE id = ${id}`;
  const read = async () => (await db.select(EXPOSE_FAST_COLUMNS).from(sandboxes).where(eq(sandboxes.id, id)))[0]!;
  const r = await read();
  expect(Object.keys(r).sort()).toEqual(['exposedPorts', 'exposures', 'region', 'revokedGenerations']);
  expect([r.exposures, r.revokedGenerations]).toEqual([{ '8080': { public: true, has_token: false, generation: 2 } }, { '8080': 1 }]);
  await pg!`UPDATE sandboxes SET metadata = ${pg!.json({ other: 'z' })} WHERE id = ${id}`;
  expect([(await read()).exposures, (await read()).revokedGenerations] as unknown[]).toEqual([null, null]);
  await pg!`UPDATE sandboxes SET metadata = NULL WHERE id = ${id}`;
  expect([(await read()).exposures, (await read()).revokedGenerations] as unknown[]).toEqual([null, null]);
});

dbTest('the narrow read keeps the route\'s answers: another org\'s box is 404, a stopped box 409, a deleted one 404', async () => {
  asOrg = ORG;
  const mine = await box();
  asOrg = OTHER;
  expect((await expose(mine, { port: 3000 })).status).toBe(404);
  asOrg = ORG;
  const stopped = await box('stopped');
  const r = await expose(stopped, { port: 3000 });
  expect(r.status).toBe(409);
  expect((await r.json() as any).code).toBe('sandbox_not_running');
  const gone = await box();
  await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${gone}`;
  expect((await expose(gone, { port: 3000 })).status).toBe(404);
});

dbTest('a revoked generation still takes the locked path and mints past it', async () => {
  asOrg = ORG;
  const id = await box();
  expect((await expose(id, { port: 4000 })).status).toBe(200);
  // As DELETE /:id/expose/:port leaves it: generation bumped in revoked_generations.
  await pg!`UPDATE sandboxes SET metadata = metadata || jsonb_build_object('revoked_generations', jsonb_build_object('4000', 5)) WHERE id = ${id}`;
  const r = await expose(id, { port: 4000 });
  expect(r.status).toBe(200);
  const token = (await r.json() as any).token as string;
  const g = JSON.parse(atob(token.split('.')[0]!.replace(/-/g, '+').replace(/_/g, '/'))).g;
  expect(g).toBe(5);
});
