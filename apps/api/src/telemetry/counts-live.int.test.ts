// Visits to real apps, through real control planes (src/server.ts), the real telemetry process (scripts/telemetry.ts)
// and a real store: what is sent is what is read back, over a release and a crash.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { DB_READY, intPg } from '../test/integration';
import { Rig } from '../apps/testRig';
import { statement } from './http';
import { FLUSH_MS } from './requests';
import { storedUntil } from './store';
import { haveStore, storeTest, type TestStore, testStore } from './testStore';

setDefaultTimeout(150_000);
const pg = intPg(4), rig = new Rig(pg), dir = mkdtempSync('/tmp/tele-counts-');
const live = haveStore && DB_READY;
/** A port the kernel says is free: a guessed one is in use now and then. */
const freePort = () => { const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') }), { port } = s; s.stop(true); return port!; };
const [BLUE, GREEN, THIRD] = [freePort(), freePort(), freePort()];
let store: TestStore, env: Record<string, string>;
const procs: ReturnType<typeof Bun.spawn>[] = [];
const run = (file: string, name: string, more: Record<string, string> = {}) => {
  const p = Bun.spawn([process.execPath, file], { cwd: join(import.meta.dir, '../..'), env: { ...process.env, ...env, ...more } as any, stdout: Bun.file(`${dir}/${name}.log`), stderr: Bun.file(`${dir}/${name}.err`) });
  procs.push(p); return p;
};
const until = async (what: string, f: () => Promise<any>, ms = 20_000) => { for (const by = Date.now() + ms; ;) { const v = await f().catch(() => null); if (v) return v; if (Date.now() > by) throw new Error(`timed out: ${what}`); await Bun.sleep(100); } };
const process_ = async () => { const p = run('scripts/telemetry.ts', `process-${procs.length}`); await until('the process', () => fetch('http://t/v1/status', { unix: `${dir}/s` } as any).then((r) => r.json() as any).then((s) => s.accepting)); return p; };
const plane = async (name: string, port: number) => { const p = run('src/server.ts', name, { PORT: String(port), PT_RUNTIME_DIR: `${dir}/${name}` }); await until(name, () => fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok)); return p; };

beforeAll(async () => {
  if (!live) return;
  process.env.PT_APPS_DOMAIN = 'apps.test'; process.env.ADMIN_TOKEN ||= crypto.randomUUID(); process.env.EDGE_HMAC_SECRET ||= crypto.randomUUID() + crypto.randomUUID();
  store = await testStore();
  await rig.up();
  Object.assign((await import('../apps/worker')).TUNING, { pollMs: 60, drainMs: 200, healthMaxMs: 1500, leaseMs: 3000 });
  env = { PT_TELEMETRY_READ_URL: store.readUrl, PT_TELEMETRY_WRITE_URL: store.writeUrl, PT_TELEMETRY_DIR: dir, PT_TELEMETRY_SOCKET: `${dir}/s` };
});
afterAll(async () => {
  for (const p of procs) if (p.exitCode === null) p.kill(9);
  if (live) { await rig.down(); await store.stop(); }
  await pg.end();
  if (!process.env.LIVE_KEEP) rmSync(dir, { recursive: true, force: true });
});

const visit = (port: number, slug: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}/`, { ...init, headers: { host: `${slug}.apps.test` }, keepalive: false } as any).then(async (r) => { await r.text(); return r.status; });
/** A WebSocket client that sets its own Host: one masked text frame a message, answers of under 126 bytes. */
async function socket(port: number, slug: string) {
  const s = connect(port, '127.0.0.1'); let got = Buffer.alloc(0), closed = false;
  s.on('data', (d) => { got = Buffer.concat([got, d as Buffer]); }); s.on('close', () => { closed = true; }); s.on('error', () => {});
  s.write(`GET / HTTP/1.1\r\nHost: ${slug}.apps.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64')}\r\n\r\n`);
  await until('the upgrade', async () => got.includes('\r\n\r\n'));
  if (!got.toString('latin1').startsWith('HTTP/1.1 101')) throw new Error(got.toString('latin1').slice(0, 200));
  got = got.subarray(got.indexOf('\r\n\r\n') + 4);
  return {
    get closed() { return closed; },
    async echo(m: string) { const b = Buffer.from(m); s.write(Buffer.concat([Buffer.from([0x81, 0x80 | b.length, 0, 0, 0, 0]), b])); await until(`echo of ${m}`, async () => got.includes(b)); got = Buffer.alloc(0); },
    end() { s.write(Buffer.from([0x88, 0x80, 0, 0, 0, 0])); s.end(); },
  };
}
/** What the store has, read as this org through the read login. */
const read = async () => (await statement(store.readUrl, `SELECT kind, status, answered_by, toUInt32(sum(requests)) AS visits, toUInt32(sum(messages)) AS messages, toUInt32(sum(bytes_in)) AS bytes_in, toUInt32(sum(bytes_out)) AS bytes_out, uniqExact(splitByChar(':', writer)[1]) AS writers
  FROM app_requests FINAL WHERE org_id = {org:String} GROUP BY kind, status, answered_by ORDER BY kind, status FORMAT JSONEachRow`, { params: { org: rig.org }, settings: { readonly: 1, SQL_org_id: rig.org }, timeoutMs: 10_000 })).split('\n').filter(Boolean).map((l) => JSON.parse(l));
const wholeUntil = (ms: number) => until('the store to have all of it', async () => { const s = await storedUntil('requests'); return s && s.until.getTime() > ms && s; }, 60_000);

(DB_READY ? storeTest : test.skip)('every visit of two control planes that swap, and of a process that restarts between them, is in the store once', async () => {
  const a = await rig.create('web:1', 'v1', { sleep_after_minutes: 5 });
  const { sandbox_id: vm, status } = await rig.ended(a.d);
  expect(status).toBe('live');
  const one = await process_();
  const blue = await plane('blue', BLUE), green = await plane('green', GREEN);
  const said: number[] = [];
  const many = async (port: number, n: number, init?: RequestInit) => { for (let i = 0; i < n; i += 10) said.push(...await Promise.all(Array.from({ length: Math.min(10, n - i) }, () => visit(port, a.slug, init)))); };
  await many(BLUE, 300);
  rig.answers.set('v1', { status: 500 }); await many(BLUE, 40); rig.answers.clear();
  await many(BLUE, 60, { method: 'POST', body: 'x'.repeat(1000) });
  const ws = await socket(BLUE, a.slug), other = await socket(BLUE, a.slug);
  for (const m of ['one', 'two', 'three']) await ws.echo(m);
  ws.end();
  // The release: the old one is told to end right after its last visit, long before its next flush, while the process
  // beside it is restarted too and the new one is already visited.
  await many(BLUE, 100);
  const t = performance.now();
  blue.kill('SIGTERM'); one.kill('SIGTERM');
  const during = many(GREEN, 200);
  expect(await one.exited).toBe(0);
  const two = await process_();
  await during;
  expect(await blue.exited).toBe(0);
  const swap = performance.now() - t;
  expect(other.closed).toBe(true);
  // A visit that wakes the app.
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${vm}`;
  await Bun.sleep(6_000);
  const woke = await visit(GREEN, a.slug);
  const last = Date.now();
  const state = await wholeUntil(last + FLUSH_MS); // a visit is handed over at the next flush
  const rows = await read();
  console.log(JSON.stringify({ swap_ms: Math.round(swap), stored_after_ms: Date.now() - last, state, woke, rows }));
  expect(said.filter((s) => s === 200).length).toBe(660);
  expect(said.filter((s) => s === 500).length).toBe(40);
  expect(state.lost_at).toBeNull();
  const of = (kind: string, status: number) => rows.filter((r) => r.kind === kind && r.status === status).reduce((n, r) => n + r.visits, 0);
  expect(of('http', 200) + of('wake', 200)).toBe(661);
  expect(of('http', 500)).toBe(40);
  expect(rows.find((r) => r.kind === 'http' && r.status === 200)).toMatchObject({ bytes_in: 60_000 });
  expect(rows.find((r) => r.kind === 'websocket')).toMatchObject({ status: 101, visits: 2, messages: 6, bytes_in: 11, bytes_out: 11 });

  // A crash loses what was counted since the last flush, and the time is marked: it is not read as no visits.
  await many(GREEN, 30);
  const crash = Date.now();
  green.kill(9);
  const third = await plane('third', THIRD);
  const marked = await until('the mark', async () => { const s = await storedUntil('requests'); return s?.lost_at && s; }, 120_000);
  console.log(JSON.stringify({ crash: new Date(crash).toISOString(), marked, after_ms: Date.now() - crash, left_in_clients: readdirSync(`${dir}/state/clients`).length }));
  expect(marked.lost_at.getTime()).toBeGreaterThan(crash);
  third.kill('SIGTERM'); expect(await third.exited).toBe(0);
  two.kill('SIGTERM'); expect(await two.exited).toBe(0);
  await rig.call('DELETE', `/${a.id}`);
});
