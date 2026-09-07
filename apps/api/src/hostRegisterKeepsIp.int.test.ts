// A HOST THAT CANNOT LEARN ITS ADDRESS MUST NOT UNLEARN IT FOR EVERYONE.
//
// host-agent registers on every process start with the public IP it detected
// — or with '' when detection failed (PUBLIC_IP unset, one 5 s call to the
// detection service lost). Register used to copy that '' over the address the
// row already had; the host's vsock cert then failed its SAN check and the
// fleet deploy's read-back gate found no row for the host. Dev fleet,
// 2026-09-05 12:30Z. Driven against real Postgres: the CASE lives in SQL.
//
// Run: DATABASE_URL=... bun test src/hostRegisterKeepsIp.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { hostsRoute } from './api/hosts';
import { DB_READY, dbTest, intPg } from './test/integration';

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_register_keeps_ip_int';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: HOST, apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);

async function register(publicIp: string, internalIp: string): Promise<Response> {
  return app.request('/h/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: HOST, region: 'test-dc', zone: 'tz', publicIp, internalIp,
      cpuTotal: 8, ramTotalMb: 16384, diskTotalGb: 100, agentVersion: 'git:test',
    }),
  });
}
async function addresses(): Promise<{ public_ip: string; internal_ip: string }> {
  const [row] = await pg!`SELECT public_ip, internal_ip FROM hosts WHERE id = ${HOST}`;
  return row as any;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`INSERT INTO hosts (id, region, zone, public_ip, internal_ip, state, cpu_total, ram_total_mb,
                              disk_total_gb, last_heartbeat, created_at, metadata)
           VALUES (${HOST}, 'test-dc', 'tz', '203.0.113.88', '10.0.0.8', 'ready', 8, 16384, 100, now(), now(), '{}'::jsonb)`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg.end();
});

dbTest('re-registering with an empty public IP keeps the address on record — and the internal one', async () => {
  const res = await register('', '');
  expect(res.status).toBe(200);
  expect(await addresses()).toEqual({ public_ip: '203.0.113.88', internal_ip: '10.0.0.8' });
});

dbTest('a real address still replaces the old one', async () => {
  const res = await register('203.0.113.89', '10.0.0.9');
  expect(res.status).toBe(200);
  expect(await addresses()).toEqual({ public_ip: '203.0.113.89', internal_ip: '10.0.0.9' });
});
