// The sandbox API on the sandbox of a browser that holds a sealed profile's state, against the real
// sandboxes, volume and template routes and real rows. Its disk holds that state, so every route that
// reads, writes or copies the disk, or runs code in it, answers 403 profile_sealed for that sandbox, to
// a full key and an admin key alike, and is audited (browsers/sealedSandbox.ts). The same requests on
// an unsealed browser's sandbox reach the route's own answer. What the browsers service itself sends
// (expose of the browser's own CDP port, rotate, pause, resume, delete, reads) still passes. A browser
// whose profile was sealed after it started is refused, and marked, the first time it is asked.
//
// Installs a module mock: run in its own process (scripts/test-isolated.sh does).
import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeCreditAccount, makeHost, makeOrg, makeTemplate } from '../test/factories';

// The guest, for the positive control: an exec that reaches it answers this.
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async () => ({ ok: true, exit_code: 0, stdout: 'reached-the-guest\n', stderr: '' }),
}));
const { sandboxesRoute } = await import('./sandboxes');
const { sandboxVolumesRoute } = await import('./volumes');
const { internalRequest } = await import('../compat/core/dispatch');
const { terminalPreflight } = await import('../terminalPreflight');
const { flushAudit } = await import('../audit');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '', PROFILE = '';
let SEALED = '', OPEN = '', LATE = '';
const RUN = ulid().slice(0, 23);
const BRW = (n: number) => `brw_${RUN}${String(n).padStart(3, '0')}`;

type Who = 'full' | 'admin';
const authOf = (who: Who) => (who === 'admin'
  ? { role: 'admin', orgId: ORG, apiKeyId: null, userId: null, scopes: null }
  : { role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'key_sealed_browser', userId: null, scopes: ['*'] }) as any;
const appFor = (who: Who) => {
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', authOf(who)); await next(); });
  // As server.ts mounts them: the volume routes first.
  app.route('/v1/sandboxes', sandboxVolumesRoute);
  app.route('/v1/sandboxes', sandboxesRoute);
  return app;
};
const req = async (who: Who, method: string, path: string, body?: unknown, raw?: string) => {
  const res = await appFor(who).request(path, {
    method,
    headers: { 'content-type': raw !== undefined ? 'application/octet-stream' : 'application/json' },
    ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const sealedAnswer = (r: { status: number; body: any }) => r.status === 403 && r.body?.code === 'profile_sealed';

const COOKIES = '/var/lib/platinum-browser/profile/Default/Cookies';
// Every request the seal refuses: [method, path under /v1/sandboxes/:id, body, raw body].
const REFUSED: [string, string, unknown?, string?][] = [
  ['POST', '/exec', { cmd: ['cat', COOKIES] }],
  ['POST', '/run-code', { code: 'print(1)', lang: 'python' }],
  ['POST', '/processes', { cmd: ['sleep', '1'] }],
  ['GET', '/processes'],
  ['POST', '/schedules', { cron: '* * * * *', cmd: ['true'] }],
  ['GET', '/terminal'],
  ['GET', `/files?path=${encodeURIComponent(COOKIES)}`],
  ['PUT', '/files?path=/tmp/x', undefined, 'payload'],
  ['PUT', '/files/atomic?path=/tmp/x', undefined, 'payload'],
  ['GET', `/files/stat?path=${encodeURIComponent(COOKIES)}`],
  ['GET', '/files/list?path=/var/lib/platinum-browser/profile'],
  ['DELETE', '/files?path=/tmp/x'],
  ['POST', '/ssh-keys', { keys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJ0000000000000000000000000000000000000000000 x'] }],
  ['PATCH', '/env', { set: { NODE_OPTIONS: '--require /tmp/x.js' } }],
  ['POST', '/snapshot', {}],
  ['GET', '/snapshots'],
  ['POST', '/restore', { snapshot_id: 'snap_x' }],
  ['POST', '/fork', {}],
  ['POST', '/clone', {}],
  ['POST', '/backup', {}],
  ['POST', '/restore-from-backup', {}],
  ['POST', '/expose', { port: 9222 }],
  ['POST', '/expose', { port: 3000, public: true }],
  ['POST', '/expose', { port: 3000, protocol: 'tcp' }],
  ['POST', '/volumes/data', { volume: 'vol_x' }],
  ['DELETE', '/volumes/data'],
  ['POST', '/volumes/data/commit', {}],
  ['POST', '/layout', { work: { size_gb: 10 } }],
  ['POST', '/agent/upgrade', { path: '/tmp/agent', sha256: 'a'.repeat(64) }],
  ['GET', '/logs'],
];
// What the browsers service sends through the sandbox route for a browser (service.ts sbxCall), and reads.
const SERVICE: [string, string, unknown?][] = [
  ['GET', ''],
  ['POST', '/expose', { port: 3000, public: false }],
  ['DELETE', '/expose/3000'],
  ['POST', '/pause', {}],
  ['POST', '/resume', {}],
  ['GET', '/metrics'],
];

async function browserSandbox(n: number, sealed: boolean, profile = PROFILE): Promise<string> {
  const made = await internalRequest<any>(authOf('full'), 'POST', '/', { template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2 }, undefined,
    { browser_id: BRW(n), browser_profile_id: profile });
  expect(made.status).toBe(201);
  const id = made.body.id as string;
  await pg!`INSERT INTO browsers (id, org_id, sandbox_id, ready_at, sealed_at)
            VALUES (${BRW(n)}, ${ORG}, ${id}, now(), ${sealed ? new Date() : null})`;
  // Stopped: an unsealed sandbox's route then answers its own refusal without reaching a guest.
  await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`;
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 100_000_000);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
                            cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0,
                            metadata = ${pg.json({ cpu_used_pct: 1, mem_used_pct: 1, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
  PROFILE = `bpf_${ulid()}`;
  await pg`INSERT INTO browser_profiles (id, org_id, name) VALUES (${PROFILE}, ${ORG}, 'sealed-browser-gate')`;
  SEALED = await browserSandbox(1, true);
  OPEN = await browserSandbox(2, false);
  LATE = await browserSandbox(3, false);
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM browsers WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM browser_profiles WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM snapshots WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
}, 60_000);

dbTest('every disk, copy and code route answers 403 profile_sealed on a sealed browser\'s sandbox, to a full key and an admin key, audited', async () => {
  const missed: string[] = [];
  for (const who of ['full', 'admin'] as const) {
    for (const [method, path, b, raw] of REFUSED) {
      const r = await req(who, method, `/v1/sandboxes/${SEALED}${path}`, b, raw);
      if (!sealedAnswer(r)) missed.push(`${who} ${method} ${path} -> ${r.status} ${r.body?.code ?? r.text.slice(0, 60)}`);
      else expect(r.body.error).toContain('/v1/browsers');
    }
  }
  expect(missed).toEqual([]);
  await flushAudit();
  const audits = await pg!`SELECT status, metadata FROM audit_events WHERE action = 'sandbox.sealed_refused' AND resource_id = ${SEALED}`;
  expect(audits.length).toBe(2 * REFUSED.length);
  for (const a of audits) expect(a).toMatchObject({ status: 'denied', metadata: { code: 'profile_sealed' } });
  // The WebSocket terminal's preflight says the same.
  const pre = terminalPreflight(SEALED, { orgId: ORG, state: 'running', runtime: null, deletedAt: null, sealed: true }, { role: 'admin', orgId: ORG }, 'websocket');
  expect(pre?.status).toBe(403);
  expect((await pre!.json() as any).code).toBe('profile_sealed');
}, 120_000);

dbTest('the same requests on an unsealed browser\'s sandbox reach the route\'s own answer, never the seal\'s', async () => {
  const sealedThere: string[] = [];
  for (const [method, path, b, raw] of REFUSED) {
    const r = await req('full', method, `/v1/sandboxes/${OPEN}${path}`, b, raw);
    if (r.body?.code === 'profile_sealed') sealedThere.push(`${method} ${path}`);
  }
  expect(sealedThere).toEqual([]);
}, 120_000);

dbTest('running, the unsealed browser\'s sandbox runs the command; the sealed one refuses it', async () => {
  await pg!`UPDATE sandboxes SET state = 'running', internal_ip = '10.200.0.9' WHERE id IN ${pg!([SEALED, OPEN])}`;
  await Bun.sleep(1100); // past the route's one-second row cache
  try {
    const open = await req('full', 'POST', `/v1/sandboxes/${OPEN}/exec`, { cmd: ['echo', 'x'] });
    expect([open.status, open.body?.result?.stdout]).toEqual([200, 'reached-the-guest\n']);
    expect(sealedAnswer(await req('admin', 'POST', `/v1/sandboxes/${SEALED}/exec`, { cmd: ['echo', 'x'] }))).toBe(true);
  } finally {
    await pg!`UPDATE sandboxes SET state = 'stopped', internal_ip = NULL WHERE id IN ${pg!([SEALED, OPEN])}`;
  }
}, 60_000);

dbTest('a browser whose profile is sealed after it started is refused, and marked, the first time its sandbox is asked', async () => {
  expect(sealedAnswer(await req('full', 'POST', `/v1/sandboxes/${LATE}/exec`, { cmd: ['true'] }))).toBe(false);
  await pg!`UPDATE browser_profiles SET exportable = false WHERE id = ${PROFILE}`;
  expect(sealedAnswer(await req('full', 'POST', `/v1/sandboxes/${LATE}/exec`, { cmd: ['true'] }))).toBe(true);
  expect((await pg!`SELECT sealed_at FROM browsers WHERE id = ${BRW(3)}`)[0].sealed_at).not.toBeNull();
}, 60_000);

dbTest('no template from a snapshot of a sealed browser\'s sandbox', async () => {
  const { templatesRoute } = await import('./templates');
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', authOf('admin')); await next(); });
  app.route('/v1/templates', templatesRoute);
  const sid = `snap_${SEALED.slice(-10)}_${Date.now().toString(36)}`;
  await pg!`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes)
            VALUES (${sid}, ${SEALED}, ${`/var/platinum/data/snapshots/${SEALED}/${sid}/rootfs-template.ext4`}, 'unsigned-v1', 1, 1)`;
  const res = await app.request('/v1/templates/from-snapshot', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ snapshot_id: sid, name: `sealed-${sid.slice(-8).toLowerCase()}` }),
  });
  expect(sealedAnswer({ status: res.status, body: await res.json() })).toBe(true);
}, 60_000);

dbTest('during the create (the browser row marked, not yet naming its sandbox), the sandbox is already refused', async () => {
  const made = await internalRequest<any>(authOf('full'), 'POST', '/', { template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2 }, undefined,
    { browser_id: BRW(4), browser_profile_id: PROFILE });
  expect(made.status).toBe(201);
  const id = made.body.id as string;
  // As createBrowser leaves it while the sandbox create runs: marked, sandbox_id not yet recorded.
  await pg!`INSERT INTO browsers (id, org_id, sealed_at) VALUES (${BRW(4)}, ${ORG}, now())`;
  await pg!`UPDATE sandboxes SET state = 'running', internal_ip = '10.200.0.10' WHERE id = ${id}`;
  for (const [method, path, b] of [['GET', `/files?path=${encodeURIComponent(COOKIES)}`], ['POST', '/snapshot', {}], ['POST', '/processes', { cmd: ['sleep', '600'] }], ['POST', '/exec', { cmd: ['true'] }]] as [string, string, unknown?][]) {
    const r = await req('full', method, `/v1/sandboxes/${id}${path}`, b);
    expect([`${method} ${path}`, r.status, r.body?.code]).toEqual([`${method} ${path}`, 403, 'profile_sealed']);
  }
  await pg!`UPDATE sandboxes SET state = 'stopped', internal_ip = NULL WHERE id = ${id}`;
}, 60_000);

dbTest('a call the gate lets reach an unsealed browser\'s guest records it as touched; the service\'s own calls do not', async () => {
  // A profile no other test seals.
  const own = `bpf_${ulid()}`;
  await pg!`INSERT INTO browser_profiles (id, org_id, name) VALUES (${own}, ${ORG}, 'sealed-browser-touch')`;
  const fresh = await browserSandbox(5, false, own);
  const touchedAt = async () => (await pg!`SELECT sandbox_touched_at FROM browsers WHERE id = ${BRW(5)}`)[0].sandbox_touched_at;
  for (const [method, path, b] of [['GET', ''], ['POST', '/expose', { port: 3000, public: false }], ['DELETE', '/expose/3000'], ['POST', '/pause', {}], ['GET', '/metrics']] as [string, string, unknown?][]) {
    await req('full', method, `/v1/sandboxes/${fresh}${path}`, b);
  }
  expect(await touchedAt()).toBeNull();
  await req('full', 'POST', `/v1/sandboxes/${fresh}/exec`, { cmd: ['true'] });
  expect(await touchedAt()).not.toBeNull();
  // An exposure of another port touches too (it would reach Chromium's own DevTools port).
  const other = await browserSandbox(6, false, own);
  await req('full', 'POST', `/v1/sandboxes/${other}/expose`, { port: 9222 });
  expect((await pg!`SELECT sandbox_touched_at FROM browsers WHERE id = ${BRW(6)}`)[0].sandbox_touched_at).not.toBeNull();
}, 60_000);

dbTest('what the browsers service sends, and the reads, still pass on a sealed browser\'s sandbox; delete last', async () => {
  const refused: string[] = [];
  for (const [method, path, b] of SERVICE) {
    const r = await req('full', method, `/v1/sandboxes/${SEALED}${path}`, b);
    if (sealedAnswer(r) || r.status === 403) refused.push(`${method} ${path} -> ${r.status} ${r.body?.code}`);
  }
  expect(refused).toEqual([]);
  expect(sealedAnswer(await req('full', 'GET', `/v1/sandboxes/${SEALED}/volumes`))).toBe(false);
  const del = await internalRequest<any>(authOf('full'), 'DELETE', `/${SEALED}`);
  expect(del.status).toBeLessThan(400);
}, 120_000);

dbTest('a warm-pool browser\'s sandbox (metadata.pool): every route that reaches its guest, and an expose, answer 404 until a create claims it', async () => {
  const made = await internalRequest<any>(authOf('full'), 'POST', '/', { template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2 }, undefined,
    { browser_id: BRW(9), pool: true });
  expect(made.status).toBe(201);
  const id = made.body.id as string;
  await pg!`INSERT INTO browsers (id, org_id, sandbox_id, ready_at, pool_key) VALUES (${BRW(9)}, ${ORG}, ${id}, now(), 'headless/test')`;
  const [m] = await pg!`SELECT metadata->>'pool' AS pool FROM sandboxes WHERE id = ${id}`;
  expect(m.pool).toBe('true');
  for (const [method, path, body] of [['POST', '/exec', { cmd: ['true'] }], ['GET', `/files?path=${encodeURIComponent(COOKIES)}`], ['POST', '/expose', { port: 3000, public: false }], ['POST', '/fork', {}],
    ['POST', '/volumes/data', { volume: 'vol_x' }], ['POST', '/layout', { work: { size_gb: 10 } }]] as const) {
    const r = await req('full', method, `/v1/sandboxes/${id}${path}`, body);
    expect([method, path, r.status, r.body?.code]).toEqual([method, path, 404, 'not_found']);
  }
  // Claimed (the mark gone, as claimPooled leaves it): the expose goes on.
  await pg!`UPDATE sandboxes SET metadata = metadata - 'pool' WHERE id = ${id}`;
  const { invalidateSbx } = await import('./sandboxes');
  invalidateSbx(id);
  const r = await req('full', 'POST', `/v1/sandboxes/${id}/expose`, { port: 3000, public: false });
  expect(r.status).not.toBe(404);
});
