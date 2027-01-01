// Traces from the request an app's VM sends to the rows its owner's lists are read from: the real endpoint, telemetry
// process, store and Postgres. Everything a VM sends is hostile until proven otherwise, and most of this is about that.
import { afterAll, beforeAll, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { ulid } from 'ulid';
import { traceToken } from '../apps/traceToken';
import { __resetBucketsForTest } from '../rateLimit';
import { DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { type TestStore, haveStore, testStore } from '../telemetry/testStore';
import { type Telemetry, openTelemetry } from '../telemetry/process';
import { keptTo } from '../telemetry/sampling';
import { takeTraces } from '../telemetry/traces';

process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
process.env.EDGE_HINT_SECRET ||= 'otlp-hint-secret';

const READY = haveStore && DB_READY;
const it = test.skipIf(!READY);
const pg = intPg(4);
const dir = mkdtempSync(join(tmpdir(), 'otlp-'));
const orgs: string[] = [], templates = new Map<string, string>();
let store: TestStore, t: Telemetry, route: { request(path: string, init: RequestInit): Response | Promise<Response> };
const quick = { lingerMs: 5, saveMs: 50, paceMs: 0, tellMs: 60_000, settleMs: 0, free: async () => 1e12 };

async function processUp(o: Partial<Parameters<typeof openTelemetry>[0]> = {}): Promise<Telemetry> {
  const p = await openTelemetry({ ...quick, writeUrl: process.env.PT_TELEMETRY_WRITE_URL!, dir: join(dir, 'process'), ...o });
  takeTraces(p);
  await p.listen(process.env.PT_TELEMETRY_SOCKET!);
  for (const end = Date.now() + 10_000; !p.status().accepting;) { if (Date.now() > end) throw new Error('the process takes nothing'); await Bun.sleep(10); }
  return p;
}
beforeAll(async () => {
  if (!READY) return;
  store = await testStore();
  const { K, setConfig } = await import('../config');
  for (let i = 0; i < 2; i++) { const org = await makeOrg(pg); orgs.push(org); templates.set(org, await makeTemplate(pg)); }
  await setConfig(K.APPS_ENABLED, true, 'otlp-test');
  await setConfig(K.ORG_OVERRIDES, Object.fromEntries(orgs.map((o) => [o, { apps: 20 }])), 'otlp-test');
  process.env.PT_TELEMETRY_SOCKET = join(dir, 'socket');
  t = await processUp();
  ({ otlpRoute: route } = await import('./otlp'));
}, 60_000);
// Each test starts with the org's whole allowance of batches.
beforeEach(() => { __resetBucketsForTest(); });
afterAll(async () => {
  if (READY) {
    await t.stop();
    const { K, resetConfig } = await import('../config');
    await resetConfig(K.APPS_ENABLED, 'otlp-test'); await resetConfig(K.ORG_OVERRIDES, 'otlp-test');
    for (const org of orgs) {
      await pg`DELETE FROM apps WHERE org_id = ${org}`;
      await pg`DELETE FROM sandboxes WHERE org_id = ${org}`; await pg`DELETE FROM templates WHERE id = ${templates.get(org)!}`;
      await cleanupOrg(pg, org);
    }
    await store.stop();
  }
  await pg.end();
  delete process.env.PT_TELEMETRY_SOCKET; rmSync(dir, { recursive: true, force: true });
}, 60_000);

type Vm = { app: string; org: string; vm: string; sandbox: string; release: string; token: string };
async function vmOf(org = orgs[0]!, env: Record<string, unknown> = {}): Promise<Vm> {
  const app = `app_${ulid()}`, release = `dpl_${ulid()}`, vm = `avm_${ulid()}`;
  const sandbox = await makeSandbox(pg, { orgId: org, templateId: templates.get(org)! });
  await pg`INSERT INTO apps (id, org_id, slug, source, port) VALUES (${app}, ${org}, ${app.slice(-20).toLowerCase()}, ${pg.json({ kind: 'image', image: 'web:1' })}, 80)`;
  await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, env_snapshot) VALUES (${release}, ${app}, ${org}, 7, ${pg.json({ kind: 'image', image: 'web:1' })}, 'live', ${pg.json(env as any)})`;
  await pg`INSERT INTO app_vms (id, app_id, deployment_id, sandbox_id, state) VALUES (${vm}, ${app}, ${release}, ${sandbox}, 'serving')`;
  return { app, org, vm, sandbox, release, token: traceToken(vm) };
}
let n = 0;
const hex = (length: number) => (++n).toString(16).padStart(length, '0');
type Attributes = Record<string, string>;
const span = (name: string, attributes: Attributes = {}, more: object = {}) => {
  const end = BigInt(Date.now()) * 1_000_000n;
  return { traceId: hex(32), spanId: hex(16), name, kind: 2, startTimeUnixNano: String(end - 50_000_000n), endTimeUnixNano: String(end), attributes: Object.entries(attributes).map(([key, stringValue]) => ({ key, value: { stringValue } })), ...more };
};
const batch = (...spans: object[]) => JSON.stringify({ resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'someone-else' } }] }, scopeSpans: [{ spans }] }] });
const send = (token: string, body: Bun.BodyInit, headers: Record<string, string> = {}) =>
  Promise.resolve(route.request('/v1/otlp/v1/traces', { method: 'POST', body: body, headers: { 'x-platinum-trace-token': token, 'content-type': 'application/json', ...headers }, duplex: 'half' } as RequestInit));
/** What the store has of an app, once it has `n` spans of it. */
async function stored(vm: Vm, want: number): Promise<any[]> {
  for (const end = Date.now() + 10_000; ; await Bun.sleep(20)) {
    const rows = await store.rows(`SELECT * FROM app_spans FINAL WHERE app_id = '${vm.app}' ORDER BY started`);
    if (rows.length >= want || Date.now() > end) { expect(rows.length).toBe(want); return rows; }
  }
}
const nothingStored = async (vm: Vm) => { await Bun.sleep(300); expect(await store.rows(`SELECT * FROM app_spans WHERE app_id = '${vm.app}'`)).toEqual([]); };

it('a request an app tells of is in its list, as a request of the VM that sent it, whoever it says it is', async () => {
  const mine = await vmOf(), other = await vmOf(orgs[1]);
  const lie = { 'org_id': other.org, 'app_id': other.app, 'platinum.org': other.org };
  const res = await send(mine.token, gzipSync(batch(span('GET /a', { 'http.route': '/a/:id', 'http.request.method': 'GET', 'http.response.status_code': '200', ...lie }))), { 'content-encoding': 'gzip', 'x-org-id': other.org });
  expect([res.status, res.headers.get('content-type'), await res.json()]).toEqual([200, 'application/json', {}]);
  const [row] = await stored(mine, 1);
  expect(row).toMatchObject({ org_id: mine.org, app_id: mine.app, sandbox_id: mine.sandbox, release: 7, entry: true, status: 200, route: 'GET /a/:id' });
  await nothingStored(other);
});

it('protobuf is answered in protobuf: whole, in part, and refused', async () => {
  const vm = await vmOf(), type = { 'content-type': 'application/x-protobuf' };
  const len = (no: number, b: Uint8Array | string) => { const v = Buffer.from(b as string); return Buffer.concat([Buffer.from([no * 8 + 2, v.length & 127 | (v.length > 127 ? 128 : 0), ...(v.length > 127 ? [v.length >> 7] : [])]), v]); };
  const time = (no: number, ms: number) => { const b = Buffer.alloc(9); b[0] = no * 8 + 1; b.writeBigUInt64LE(BigInt(ms) * 1_000_000n, 1); return b; };
  const pb = (id: string, ms = Date.now()) => len(2, Buffer.concat([len(1, Buffer.from(id.padStart(32, '1'), 'hex')), len(2, Buffer.from(hex(16), 'hex')), len(5, 'GET /pb'), Buffer.from([48, 2]), time(7, ms - 5), time(8, ms)]));
  const whole = await send(vm.token, len(1, len(2, pb('a'))), type);
  expect([whole.status, whole.headers.get('content-type'), (await whole.arrayBuffer()).byteLength]).toEqual([200, 'application/x-protobuf', 0]);
  // The second one's clock is a year behind.
  const part = await send(vm.token, len(1, len(2, Buffer.concat([pb('b'), pb('c', Date.now() - 365 * 86_400_000)]))), type);
  const said = Buffer.from(await part.arrayBuffer());
  expect([part.status, said[0], said[2], said[3]]).toEqual([200, 10, 8, 1]);
  expect(said.toString()).toContain('clock');
  const no = await send(vm.token, 'not protobuf at all', type);
  const status = Buffer.from(await no.arrayBuffer());
  expect([no.status, status[0], status[1], status[2]]).toEqual([400, 8, 3, 18]);
  await stored(vm, 2);
});

it('a token that is not one of ours, or of a VM that is gone, stores nothing', async () => {
  const vm = await vmOf(), gone = await vmOf(), deleted = await vmOf(), app = await vmOf();
  const bad = async (token: string) => { const r = await send(token, batch(span('x'))); await r.body?.cancel(); return r.status; };
  expect(await bad('')).toBe(401);
  expect(await bad(vm.token.slice(0, -1) + (vm.token.endsWith('0') ? '1' : '0'))).toBe(401);
  // Another VM's id under this one's signature.
  expect(await bad(gone.token.slice(0, -64) + vm.token.slice(-64))).toBe(401);
  // Well signed, of a VM that never was: the database does not know it.
  expect(await bad(traceToken(`avm_${ulid()}`))).toBe(401);
  // A key that was good is no longer once its VM, or its app, is gone.
  await pg`DELETE FROM app_vms WHERE id = ${gone.vm}`;
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${deleted.sandbox}`;
  await pg`UPDATE apps SET deleted_at = now() WHERE id = ${app.app}`;
  expect([await bad(gone.token), await bad(deleted.token), await bad(app.token)]).toEqual([401, 401, 401]);
  await Promise.all([vm, gone, deleted, app].map(nothingStored));
});

it('a batch that unpacks to more than it may, or is broken, is refused and the next one is taken', async () => {
  const vm = await vmOf(), gz = { 'content-encoding': 'gzip' };
  const status = async (body: Uint8Array | string, headers: Record<string, string> = {}) => { const r = await send(vm.token, body, headers); return [r.status, ((await r.json()) as any).message]; };
  const bomb = gzipSync(Buffer.alloc(64 * 1024 * 1024));
  expect(bomb.length).toBeLessThan(100_000);
  const t0 = performance.now();
  expect(await status(bomb, gz)).toEqual([413, 'a batch can be 2 MiB at most, unpacked']);
  expect(performance.now() - t0).toBeLessThan(2_000);
  expect(await status('not gzip', gz)).toEqual([400, 'the body is not valid gzip']);
  expect((await status('{"resourceSpans":'))[0]).toBe(400);
  expect((await status('['.repeat(100_000)))[0]).toBe(400);
  expect((await status('', {}))[0]).toBe(400);
  expect((await status(Buffer.alloc(600 * 1024)))[0]).toBe(413);
  expect((await status('x', { 'content-type': 'text/plain' }))[0]).toBe(415);
  expect((await status('x', { 'content-encoding': 'br' }))[0]).toBe(415);
  expect((await status(batch(span('after'))))[0]).toBe(200);
  await stored(vm, 1);
}, 20_000);

it('a body that says nothing of its length is read to the limit, and no further', async () => {
  const vm = await vmOf();
  let given = 0;
  const endless = new ReadableStream({ async pull(c) { await Bun.sleep(1); given += 65_536; c.enqueue(new Uint8Array(65_536)); } });
  const res = await send(vm.token, endless as any);
  expect(res.status).toBe(413);
  expect(given).toBeLessThan(2 * 1024 * 1024);
}, 15_000);

it('a body that never ends is given up after ten seconds, and other batches are taken meanwhile', async () => {
  const slow = await vmOf(), other = await vmOf(), t0 = performance.now();
  let gone = false;
  const body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([123])); }, cancel() { gone = true; } });
  const never = send(slow.token, body as any);
  expect((await send(other.token, batch(span('GET /')))).status).toBe(200);
  expect(performance.now() - t0).toBeLessThan(5_000);
  expect([(await never).status, gone]).toEqual([408, true]);
  expect(performance.now() - t0).toBeLessThan(14_000);
}, 20_000);
it('too many batches are told to wait: of one VM first, and other VMs go on', async () => {
  const loud = await vmOf(orgs[1]), quiet = await vmOf();
  const all = await Promise.all(Array.from({ length: 40 }, () => send(loud.token, batch(span('x')))));
  const no = all.filter((r) => r.status === 429);
  expect(no.length).toBeGreaterThanOrEqual(15);
  expect(no.every((r) => Number(r.headers.get('retry-after')) >= 1)).toBe(true);
  expect((await send(quiet.token, batch(span('y')))).status).toBe(200);
  await stored(loud, all.filter((r) => r.status === 200).length);
});

it('when every VM begins at once, a few ask the database and the others are told to come back; it stays there for everyone else', async () => {
  const vms = await Promise.all(Array.from({ length: 24 }, () => vmOf()));
  const { db } = await import('../db/client'), { sql } = await import('drizzle-orm');
  const at: number[] = [], lock = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
  // A database that is slow with just this question.
  const slow = pg.begin(async (tx: any) => { await tx`LOCK TABLE app_vms IN ACCESS EXCLUSIVE MODE`; held.resolve(); await lock.promise; });
  await held.promise;
  const t0 = performance.now(), sent = vms.map((v) => send(v.token, batch(span('GET /'))).then((r) => { at.push(performance.now() - t0); return r; }));
  await Bun.sleep(500);
  const early = at.length, else_ = await Promise.race([db.execute(sql`SELECT 1`).then(() => 'answered'), Bun.sleep(2_000).then(() => 'waits')]);
  lock.resolve(); await slow;
  expect([early, else_]).toEqual([20, 'answered']);
  const answers = await Promise.all(sent), later = answers.filter((r) => r.status === 503);
  expect([later.length, answers.filter((r) => r.status === 200).length]).toEqual([20, 4]);
  for (const r of later) { const s = Number(r.headers.get('retry-after')); expect(s >= 1 && s <= 5).toBe(true); }
  // They come back, and are known then.
  for (const v of vms) expect((await send(v.token, batch(span('GET /')))).status).toBe(200);
}, 20_000);

it('after going back to a release whose VM still runs, its spans are of the release before for half a minute at most', async () => {
  const vm = await vmOf(), next = `dpl_${ulid()}`;
  expect((await send(vm.token, batch(span('GET /1')))).status).toBe(200);
  // As apps/deploys.ts does it: the same VM under a release of its own.
  await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status) VALUES (${next}, ${vm.app}, ${vm.org}, 8, ${pg.json({ kind: 'image', image: 'web:1' })}, 'live')`;
  await pg`UPDATE app_vms SET deployment_id = ${next} WHERE id = ${vm.vm}`;
  const t0 = Date.now();
  try {
    setSystemTime(t0 + 29_000); expect((await send(vm.token, batch(span('GET /2')))).status).toBe(200);
    setSystemTime(t0 + 31_000); expect((await send(vm.token, batch(span('GET /3')))).status).toBe(200);
  } finally { setSystemTime(); }
  expect((await stored(vm, 3)).map((r) => [r.name, r.release])).toEqual([['GET /1', 7], ['GET /2', 7], ['GET /3', 8]]);
});

it('a busy app has one trace in so many in its list, which says how many and since when; the sender hears of no error', async () => {
  const vm = await vmOf(orgs[1]), minute = new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString();
  // Another control plane's machine took nearly all of its day.
  await store.insert('usage', [{ org_id: vm.org, app_id: vm.app, minute, signal: 'spans', reason: 'stored', rows: 990_000, bytes: 1, writer: 'other.1', flush: 1, row: 0 }]);
  await t.stop(); rmSync(join(dir, 'process'), { recursive: true, force: true }); t = await processUp({ tellMs: 100 });
  const traces = Array.from({ length: 1_000 }, () => span('GET /')), kept = traces.filter((s) => keptTo(s.traceId) === 128).length;
  expect(kept).toBeGreaterThan(0);
  const res = await send(vm.token, batch(...traces));
  expect([res.status, await res.json()]).toEqual([200, {}]);
  expect((await stored(vm, kept)).every((r) => r.one_of === 128)).toBe(true);
  const { Hono } = await import('hono'), { appsRoute } = await import('./apps');
  const api = new Hono<{ Variables: { auth: any } }>();
  api.use('*', async (c, next) => { c.set('auth', { orgId: vm.org, role: 'org', apiKeyId: null, userId: undefined }); await next(); });
  api.route('/', appsRoute);
  let said: any;
  for (const end = Date.now() + 5_000; Date.now() < end && !said?.sampled?.length; await Bun.sleep(50)) said = await (await api.request(`/${vm.app}/traces?limit=100`)).json();
  expect(said.sampled).toMatchObject([{ since: minute, one_of: 128 }]);
  expect([said.traces.length, said.capped, said.traces.some((x: any) => x.incomplete)]).toEqual([kept, [], false]);
}, 30_000);

it('what an app keeps secret is not in the store, nor any other credential', async () => {
  const { sealEnv } = await import('../apps/env');
  const secret = 'hunter2-but-much-longer', vm = await vmOf(undefined, sealEnv({ KEY: { value: secret, secret: true }, MODE: { value: 'prod' } }));
  const ok = await send(vm.token, batch(span(`GET /${secret}`, { 'db.query.text': `SELECT '${secret}'`, 'http.request.header.authorization': 'Basic Zm9v', mode: 'prod' })));
  expect(ok.status).toBe(200);
  const [row] = await stored(vm, 1);
  expect(JSON.stringify(row)).not.toContain('hunter2');
  expect(row).toMatchObject({ name: 'GET /[REDACTED]', attributes: { 'http.request.header.authorization': '[REDACTED]', mode: 'prod' } });
  // With one that cannot be read, nobody can say what is in a span.
  const blind = await vmOf(undefined, { KEY: { secret: { n: 'AAAA', c: 'AAAA' } } });
  const refused = await send(blind.token, batch(span('x')));
  expect([refused.status, ((await refused.json()) as any).code]).toEqual([403, 7]);
  const many = await vmOf(undefined, sealEnv(Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`K${i}`, { value: `secret-number-${i}`, secret: true }]))));
  expect((await send(many.token, batch(span('x')))).status).toBe(403);
  await Promise.all([blind, many].map(nothingStored));
});

it('while the telemetry process is away it says to come back, at once, and nothing else waits for it', async () => {
  const vm = await vmOf();
  await t.stop();
  const t0 = performance.now(), res = await send(vm.token, batch(span('x')));
  expect([res.status, res.headers.get('retry-after')]).toEqual([503, '10']);
  expect(performance.now() - t0).toBeLessThan(500);
  t = await processUp();
  expect((await send(vm.token, batch(span('back')))).status).toBe(200);
  await stored(vm, 1);
}, 30_000);

it('a batch that is sent again because its answer was lost reads as the one trace it is', async () => {
  const vm = await vmOf(), other = await vmOf();
  const root = span('GET /pay', { 'http.route': '/pay', 'http.request.method': 'GET' }), again = batch(root, ...[1, 2].map((i) => span(`step ${i}`, {}, { traceId: root.traceId, parentSpanId: root.spanId, kind: 3 })));
  // The process takes the batch, and the control plane does not hear of it.
  const real = process.env.PT_TELEMETRY_SOCKET!, between = join(dir, 'between');
  const deaf = Bun.serve({ unix: between, fetch: async (req) => {
    const { pathname } = new URL(req.url), took = await fetch(`http://t${pathname}`, { unix: real, method: 'POST', headers: { 'x-client': 'deaf' }, body: await req.arrayBuffer() } as RequestInit);
    expect(await took.json()).toMatchObject({ kept: 3 });
    return new Response(new ReadableStream({ start(c) { c.error(new Error('gone')); } }));
  } });
  process.env.PT_TELEMETRY_SOCKET = between;
  try { const lost = await send(vm.token, again); expect([lost.status, lost.headers.get('retry-after')]).toEqual([503, '10']); } finally { process.env.PT_TELEMETRY_SOCKET = real; await deaf.stop(true); }
  await stored(vm, 3);
  const second = await send(vm.token, again);
  expect([second.status, await second.json()]).toEqual([200, {}]);
  // Stored in the order they came, so the second one is there too.
  expect((await send(other.token, batch(span('GET /')))).status).toBe(200);
  await stored(other, 1);
  const { appsRoute } = await import('./apps'), { Hono } = await import('hono');
  const api = new Hono<{ Variables: { auth: any } }>().use('*', async (c, next) => { c.set('auth', { orgId: vm.org, role: 'org', apiKeyId: null }); await next(); }).route('/', appsRoute);
  const get = async (path: string) => (await api.request(`/${vm.app}/traces${path}`)).json() as Promise<any>;
  expect((await get('')).traces).toMatchObject([{ id: root.traceId, span: root.spanId, route: 'GET /pay', spans: 3, partial: false }]);
  const one = await get(`/${root.traceId}`);
  expect([one.spans.map((x: any) => x.name).sort(), one.truncated, one.partial]).toEqual([['GET /pay', 'step 1', 'step 2'], false, false]);
}, 30_000);

it('while the telemetry process has no memory for it, a batch is told to come back in a few seconds, and is not counted as lost', async () => {
  const vm = await vmOf(), again = batch(span('GET /'));
  const before = t.status().dropped_rows;
  // Room for the batch and none for its rows, and not even for the batch.
  for (const left of [1024 * 1024, 16]) {
    const free = t.reserve(t.status().memory.limit_bytes - left)!;
    try {
      const res = await send(vm.token, again), after = Number(res.headers.get('retry-after'));
      expect([left, res.status, after >= 1 && after <= 5]).toEqual([left, 503, true]);
    } finally { free(); }
  }
  expect(t.status().dropped_rows).toBe(before);
  const res = await send(vm.token, again);
  expect([res.status, await res.json()]).toEqual([200, {}]);
  await stored(vm, 1);
});

it('an installation without a store has no such route', async () => {
  const vm = await vmOf(), was = process.env.PT_TELEMETRY_READ_URL;
  delete process.env.PT_TELEMETRY_READ_URL;
  try { expect((await send(vm.token, batch(span('x')))).status).toBe(404); } finally { process.env.PT_TELEMETRY_READ_URL = was; }
});
