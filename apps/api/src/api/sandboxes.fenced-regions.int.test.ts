// Real HTTP callers, one global database and independent regional databases.
// Local synthetic hosts never execute the committed commands.
import { afterAll, beforeAll, expect } from 'bun:test';
import postgres from 'postgres';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { url } from '../db/client';
import { makeOrg, cleanupOrg, makeTemplate, makeHost } from '../test/factories';

let pg: ReturnType<typeof postgres>, org = '', template = '';
const regions: Array<{ name: string; client: ReturnType<typeof postgres>; server: Bun.Subprocess<'ignore', 'pipe', 'pipe'>; origin: string }> = [];
const cwd = new URL('../../', import.meta.url).pathname;
const childSource = `
import { Hono } from 'hono';
import { authenticate } from './src/auth';
import { sandboxesRoute } from './src/api/sandboxes';
import { apiOnError } from './src/apiOnError';
import { loadConfig } from './src/config';
import { trackCreatesFromTheStart } from './src/createCommit';
await loadConfig();
const app = new Hono();
app.use('*', trackCreatesFromTheStart);
app.use('*', async (c, next) => {
  const auth = await authenticate(c.req.header('authorization')?.replace(/^Bearer /, ''));
  if (!auth) return c.json({ error: 'unauthorized' }, 401);
  c.set('auth', auth); await next();
});
app.onError(apiOnError);
app.route('/v1/sandboxes', sandboxesRoute);
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
console.log('READY '+server.url.origin);
`;
function dbUrl(name: string) { const target = new URL(url); target.pathname = '/' + name; return target.toString(); }
const keys: string[] = [];
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4); org = await makeOrg(pg);
  const { sha256Hex, b32 } = await import('../crypto');
  for (let n = 0; n < 2; n++) {
    const pub = b32(8).toLowerCase(), token = `pt_live_${pub}_${b32(32).toLowerCase()}`;
    await pg`INSERT INTO api_keys(id, org_id, prefix, hash, scopes) VALUES (${`key_fenced_${pub}`}, ${org}, ${`pt_live_${pub}`}, ${await sha256Hex(token)}, '["*"]')`;
    keys.push(token);
  }
  template = await makeTemplate(pg, { region: 'us-east' });
  for (const owner of ['eu-west', 'us-east']) {
    const name = `platinum_test_fenced_${process.pid}_${regions.length}`;
    await pg.unsafe(`CREATE DATABASE ${name}`);
    const client = postgres(dbUrl(name), { max: 2, onnotice() {} });
    // Each region receives both real migration lanes, never a fence-only fixture.
    const migrate = Bun.spawnSync([process.execPath, '--no-env-file', 'src/db/migrate.ts'], { cwd,
      env: { ...process.env, DATABASE_URL: dbUrl(name) } });
    if (migrate.exitCode !== 0) throw new Error(`region migration failed: ${migrate.stderr.toString().slice(-1000)}`);
    for (const file of [...new Bun.Glob('migrations/*.sql').scanSync({ cwd })].sort()) {
      if (file.endsWith('bauth_cutover.sql')) continue;
      const applied = Bun.spawnSync(['psql', dbUrl(name), '-q', '-v', 'ON_ERROR_STOP=1', '-f', file], { cwd });
      if (applied.exitCode !== 0) throw new Error(`region SQL failed: ${applied.stderr.toString().slice(-1000)}`);
    }
    const orgRows = await pg`SELECT * FROM bauth_organization WHERE id=${org}`;
    await client`INSERT INTO bauth_organization ${client(orgRows)}`;
    const keyRows = await pg`SELECT * FROM api_keys WHERE org_id=${org}`;
    await client`INSERT INTO api_keys ${client(keyRows)}`;
    const tplRows = await pg`SELECT * FROM templates WHERE id=${template}`;
    await client`INSERT INTO templates ${client(tplRows)}`;
    const host = await makeHost(client, { state: 'ready', region: owner });
    await client`UPDATE hosts SET cpu_total=100, ram_total_mb=131072, disk_total_gb=1000,
      metadata=${client.json({ cpu_used_pct: 1, mem_used_pct: 1, s3Configured: 'true' })} WHERE id=${host}`;
    const config = {
      'flags.regional_create_idempotency': true,
      'limits.org_overrides': { [org]: { regions: ['eu-west', 'us-east'] } },
    };
    for (const [key, value] of Object.entries(config)) await client`INSERT INTO app_config(key,value) VALUES (${key},${client.json(value)})`;
    const child = Bun.spawn([process.execPath, '--no-env-file', '--eval', childSource], { cwd,
      env: { ...process.env, DATABASE_URL: dbUrl(name), PT_DATABASE_URL_GLOBAL: url, PT_REGION: owner,
        PT_HOME_REGION: 'eu-west', PT_REGIONAL_API: '1', PT_DB_POOL_MAX: '4' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const reader = child.stdout.getReader(); let output = '';
    const timeout = setTimeout(() => child.kill(), 30_000);
    try {
      while (!output.split('\n').some(line => line.startsWith('READY '))) {
        const part = await reader.read();
        if (part.done) throw new Error(`regional HTTP server ended: ${output}`);
        output += new TextDecoder().decode(part.value);
      }
    } finally { clearTimeout(timeout); reader.releaseLock(); }
    const origin = output.split('\n').find(line => line.startsWith('READY '))?.slice(6);
    if (!origin) throw new Error('no regional origin');
    regions.push({ name, client, server: child, origin });
  }
  // Existing forwarding is the real HTTP adapter, configured only to these local peers.
  for (const region of regions) {
    const mapping = { 'eu-west': { label: 'EU', datacenters: ['eu-west'], api_origin: regions[0]?.origin },
      'us-east': { label: 'US', datacenters: ['us-east'], api_origin: regions[1]?.origin } };
    await region.client`INSERT INTO app_config(key,value) VALUES ('placement.regions',${region.client.json(mapping)})`;
    region.server.kill(); await region.server.exited;
    // Fixed port preserves peer origins across the configuration reload.
    const source = childSource.replace('port: 0', `port: ${new URL(region.origin).port}`);
    region.server = Bun.spawn([process.execPath, '--no-env-file', '--eval', source], { cwd,
      env: { ...process.env, DATABASE_URL: dbUrl(region.name), PT_DATABASE_URL_GLOBAL: url,
        PT_REGION: region === regions[0] ? 'eu-west' : 'us-east', PT_HOME_REGION: 'eu-west', PT_REGIONAL_API: '1', PT_DB_POOL_MAX: '4' },
      stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const reader = region.server.stdout.getReader(); let out = '';
    while (!out.includes('READY ')) { const part = await reader.read(); if (part.done) throw new Error('regional restart failed'); out += new TextDecoder().decode(part.value); }
    reader.releaseLock();
  }
}, 90_000);
afterAll(async () => {
  for (const region of regions) { region.server.kill(); await region.server.exited; await region.client.end({ timeout: 2 }); }
  if (!pg) return;
  for (const region of regions) await pg.unsafe(`DROP DATABASE ${region.name} WITH (FORCE)`);
  await pg`DELETE FROM webhook_create_receipts WHERE org_id=${org}`;
  await pg`DELETE FROM api_keys WHERE org_id=${org}`;
  await pg`DELETE FROM templates WHERE id=${template}`;
  await cleanupOrg(pg, org); await pg.end();
});
async function create(ingress: number, actor: number, key: string, extra: Record<string, unknown> = {}) {
  const region = regions[ingress]; if (!region) throw new Error('missing ingress');
  const result = await fetch(region.origin+'/v1/sandboxes', { method: 'POST', headers: {
    authorization: `Bearer ${keys[actor]}`, 'content-type': 'application/json', 'idempotency-key': key,
  }, body: JSON.stringify({ template, cpu: 1, ram_mb: 512, disk_gb: 2, ...extra }) });
  const body: unknown = await result.json();
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('expected response object');
  return { status: result.status, body: Object.fromEntries(Object.entries(body)) };
}
dbTest('template-inferred and explicit owner, different actors/ingresses: one object in authoritative regional DB', async () => {
  const first = await create(0, 0, 'fenced-http-inferred');
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  expect(first.body.region).toBe('us-east');
  expect(await create(1, 1, 'fenced-http-inferred')).toEqual(first);
  const race = await Promise.all([create(0, 0, 'fenced-http-explicit', { region: 'us-east' }), create(1, 1, 'fenced-http-explicit', { region: 'us-east' })]);
  expect(race[0]?.status).toBe(201); expect(race[1]).toEqual(race[0]);
  expect((await create(0, 1, 'fenced-http-inferred', { ignored_vendor_field: true })).status).toBe(422);
  const [eu, us] = regions;
  if (!eu || !us) throw new Error('both regions required');
  expect(await eu.client`SELECT id FROM sandboxes WHERE org_id=${org}`).toHaveLength(0);
  expect(await us.client`SELECT id FROM sandboxes WHERE org_id=${org}`).toHaveLength(2);
});
