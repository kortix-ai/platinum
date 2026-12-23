// Authoritative owner closure over real HTTP and PostgreSQL.
// This process is the EU control plane; the child is the US owner CP.
import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';

process.env.PT_REGION = 'eu-west';
const PEER_TOKEN = process.env.PT_CP_PEER_TOKEN || 'regional-closure-test-peer-token';
process.env.PT_CP_PEER_TOKEN = PEER_TOKEN;

const { DB_READY, dbTest, intPg } = await import('./test/integration');
const { makeOrg, cleanupOrg } = await import('./test/factories');
const { url } = await import('./db/client');
const { closeRegionalCreateAtOwner } = await import('./regionalCreateClosure');
const { closeNativeCreatesForErasure } = await import('./fencedNativeCreate');
const { peerOriginForRegion } = await import('./peerWake');

let pg: ReturnType<typeof postgres> | null = null;
let org = '', orgErase = '', ownerOrigin = '', southOrigin = '';
const children: Bun.Subprocess<'ignore', 'pipe', 'pipe'>[] = [];
const cwd = new URL('../', import.meta.url).pathname;
const childSource = (region: string) => `
import { Hono } from 'hono';
import { authenticate } from './src/auth';
import { createRegionalCreateClosureRoute } from './src/regionalCreateClosure';
import { apiOnError } from './src/apiOnError';
const app = new Hono();
app.use('*', async (c, next) => {
  const auth = await authenticate(c.req.header('authorization')?.replace(/^Bearer /, ''));
  if (!auth) return c.json({ error: 'unauthorized' }, 401);
  c.set('auth', auth); await next();
});
app.onError(apiOnError);
app.route('/internal/regional-creates', createRegionalCreateClosureRoute('${region}'));
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
console.log('READY ' + server.url.origin);
`;
async function spawnOwner(region: string): Promise<string> {
  const child = Bun.spawn([process.execPath, '--no-env-file', '--eval', childSource(region)], { cwd,
    env: { ...process.env, DATABASE_URL: url, ADMIN_TOKEN: PEER_TOKEN, PT_REGION: region, PT_DB_POOL_MAX: '4' },
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  children.push(child);
  const reader = child.stdout.getReader(); let output = '';
  const timeout = setTimeout(() => child.kill(), 30_000);
  try {
    while (!output.split('\n').some(line => line.startsWith('READY '))) {
      const part = await reader.read();
      if (part.done) throw new Error(`owner HTTP server ended: ${output}`);
      output += new TextDecoder().decode(part.value);
    }
  } finally { clearTimeout(timeout); reader.releaseLock(); }
  const origin = output.split('\n').find(line => line.startsWith('READY '))?.slice(6) ?? '';
  if (!origin) throw new Error('no owner origin');
  return origin;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  org = await makeOrg(pg); orgErase = await makeOrg(pg);
  ownerOrigin = await spawnOwner('us-east');
  southOrigin = await spawnOwner('ap-south');
  // The unreachable peer stays unreachable; only the live owner resolves.
  process.env.PT_CP_PEER_ORIGINS = `us-east=${ownerOrigin},ap-south=http://127.0.0.1:1`;
}, 90_000);
afterAll(async () => {
  delete process.env.PT_CP_PEER_ORIGINS;
  for (const child of children) { child.kill(); await child.exited; }
  if (!pg) return;
  for (const id of [org, orgErase]) {
    await pg`DELETE FROM regional_create_generations WHERE org_id=${id}`;
    await pg`DELETE FROM webhook_create_receipts WHERE org_id=${id}`;
    await pg`DELETE FROM org_tombstones WHERE org_id=${id}`;
    await cleanupOrg(pg, id);
  }
  await pg.end();
});

dbTest('authenticated owner closure awaits the real resource lock, persists closure, and refuses a misdirected peer', async () => {
  const op = 'closure-http-1';
  await pg!`INSERT INTO regional_create_generations (org_id, operation_id, generation, resource_id)
    VALUES (${org}, ${op}, 1, 'sbx-committed')`;
  const id = { orgId: org, operationId: op, generation: 1n, ownerRegion: 'us-east' };
  // Wrong credential is refused before the route.
  await expect(closeRegionalCreateAtOwner(id, { token: 'wrong-token' })).rejects.toThrow('HTTP 401');
  // A peer that does not own the region must not manufacture a tombstone.
  const misdirected = await fetch(`${ownerOrigin}/internal/regional-creates/close`, { method: 'POST',
    headers: { authorization: `Bearer ${PEER_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ orgId: org, operationId: 'closure-wrong-region', generation: '1', ownerRegion: 'eu-west' }) });
  expect(misdirected.status).toBe(409);
  expect((await misdirected.json() as { code?: string }).code).toBe('wrong_region');
  expect(await pg!`SELECT 1 FROM regional_create_generations WHERE operation_id='closure-wrong-region'`).toHaveLength(0);
  // The owner's closure transaction waits on the same row lock as a create.
  let release = () => {};
  const pause = new Promise<void>(resolve => { release = resolve; });
  let acquired = () => {};
  const ready = new Promise<void>(resolve => { acquired = resolve; });
  const locker = intPg(1);
  try {
    const lock = (async () => { await locker.begin(async sql => {
      await sql`SELECT 1 FROM regional_create_generations WHERE org_id=${org} AND operation_id=${op} AND generation=1 FOR UPDATE`;
      acquired(); await pause;
    }); })();
    await ready;
    const closure = closeRegionalCreateAtOwner(id);
    let blocked = false;
    for (let n = 0; n < 100 && !blocked; n++) {
      const [row] = await pg!`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid))>0 AND query LIKE '%regional_create_generations%') AS blocked`;
      blocked = !!row?.blocked; if (!blocked) await Bun.sleep(10);
    }
    expect(blocked).toBe(true);
    release(); await lock;
    expect(await closure).toEqual({ ownerRegion: 'us-east', resourceId: 'sbx-committed' });
    const [row] = await pg!`SELECT closed_at IS NOT NULL AS closed, resource_id FROM regional_create_generations
      WHERE org_id=${org} AND operation_id=${op} AND generation=1`;
    expect(row?.closed).toBe(true); expect(row?.resource_id).toBe('sbx-committed');
    // Repeating the same identity is safe and preserves the resource pointer.
    expect(await closeRegionalCreateAtOwner(id)).toEqual({ ownerRegion: 'us-east', resourceId: 'sbx-committed' });
  } finally {
    release(); await locker.end({ timeout: 2 });
  }
  expect(peerOriginForRegion('us-east')).toBe(ownerOrigin);
});

dbTest('home erasure waits on an unavailable foreign owner and only closes after authoritative acknowledgement', async () => {
  await pg!`INSERT INTO org_tombstones (org_id, deleted_at) VALUES (${orgErase}, now())`;
  await pg!`INSERT INTO webhook_create_receipts
    (org_id, key, operation, request_hash, webhook_id, response, operation_id, generation, owner_region, phase)
    VALUES (${orgErase}, 'closure-unavailable', 'sandbox', 'hash', '', '{}'::jsonb, 'erasure-op-unavailable', 1, 'ap-south', 'active'),
           (${orgErase}, 'closure-available', 'sandbox', 'hash', '', '{}'::jsonb, 'erasure-op-available', 1, 'us-east', 'active')`;
  await pg!`INSERT INTO regional_create_generations (org_id, operation_id, generation, resource_id)
    VALUES (${orgErase}, 'erasure-op-unavailable', 1, NULL), (${orgErase}, 'erasure-op-available', 1, 'sbx-erased')`;
  await expect(closeNativeCreatesForErasure(orgErase, true)).rejects.toThrow();
  const [failed] = await pg!`SELECT phase FROM webhook_create_receipts WHERE org_id=${orgErase} AND key='closure-unavailable'`;
  expect(failed?.phase).toBe('closing');
  const unclosed = await pg!`SELECT closed_at IS NULL AS open FROM regional_create_generations WHERE org_id=${orgErase} AND operation_id='erasure-op-unavailable'`;
  expect(unclosed.map(r => ({ open: r.open }))).toEqual([{ open: true }]);
  // Once the owner is reachable again, retrying the exact identity closes both.
  process.env.PT_CP_PEER_ORIGINS = `us-east=${ownerOrigin},ap-south=${southOrigin}`;
  await closeNativeCreatesForErasure(orgErase, true);
  const rows = await pg!`SELECT key, phase FROM webhook_create_receipts WHERE org_id=${orgErase} ORDER BY key`;
  expect(rows.map(r => ({ key: r.key, phase: r.phase })))
    .toEqual([{ key: 'closure-available', phase: 'closed' }, { key: 'closure-unavailable', phase: 'closed' }]);
  const closed = await pg!`SELECT closed_at IS NOT NULL AS closed FROM regional_create_generations WHERE org_id=${orgErase} ORDER BY operation_id`;
  expect(closed.map(r => ({ closed: r.closed }))).toEqual([{ closed: true }, { closed: true }]);
});
