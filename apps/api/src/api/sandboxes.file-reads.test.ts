// GET /v1/sandboxes/:id/files/{stat,list,find,grep,watch} — the per-sandbox
// file-read bucket, at route level over a stubbed DB and guest.
//
// These routes are guest RPCs through the shared host-agent, like /exec, but
// used to skip every limiter. What is pinned:
//   - a normal burst passes: 20 rapid lists (the web file browser lists once per
//     navigation) are all 200 at the default rate and burst
//   - past the burst each route answers the shared sbxRpcRefusal 429 (code
//     rate_limited, Retry-After) and the guest is never called
//   - the bucket is `sbxfile:<id>`, NOT exec's `exec:<id>`: one draining the
//     other's budget would let stdin traffic starve the file browser
//   - a foreign org's request is a 404 and spends nothing from the owner's bucket
//   - /files/watch re-checks before every poll and, refused, emits an `error`
//     event, stops polling and removes its marker files
//
// Run: cd apps/api && bun test src/api/sandboxes.file-reads.test.ts

import { test, expect, mock, beforeEach, afterEach } from 'bun:test';
import { Hono } from 'hono';

const jsonOf = async (r: { json(): Promise<unknown> }): Promise<any> => r.json();

const ORG = 'org_fread';
let seq = 0;
let ID = 'sbx_fread0';
let row: any = null;
let currentAuth: any;
const rowsFor = () => (row && (currentAuth?.role === 'admin' || currentAuth?.orgId === row.orgId) ? [row] : []);

const dbFake: any = {
  select: () => {
    const chain: any = {
      from: () => chain, where: () => chain, orderBy: () => chain,
      limit: () => Promise.resolve(rowsFor()),
      then: (res: any, rej: any) => Promise.resolve(rowsFor()).then(res, rej),
    };
    return chain;
  },
  insert: () => ({ values: async () => undefined }),
  update: () => ({ set: () => ({ where: async () => undefined }) }),
  delete: () => ({ where: async () => undefined }),
  execute: async () => [],
};
dbFake.transaction = async (cb: any) => cb(dbFake);
mock.module('../db/client', () => ({ db: dbFake, sql: {}, url: '' }));

let guest: string[] = [];
const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  statFile: async () => { guest.push('stat'); return { ok: true, size: 1, mode: 420, is_dir: false, mtime: 1 }; },
  listDir: async () => { guest.push('list'); return { ok: true, entries: [{ name: 'a', is_dir: false, size: 1 }] }; },
  execInvm: async (_id: string, cmd: string[]) => {
    const script = cmd[2] ?? '';
    const what = cmd[0] === 'touch' ? 'touch' : cmd[0] === 'rm' ? 'rm'
      : script.includes('grep -REHn') ? 'grep' : script.includes(' -newer ') ? 'poll' : 'find';
    guest.push(what);
    return { ok: true, exit_code: 0, stdout: '', stderr: '' };
  },
}));

const { sandboxesRoute, execFlood, sbxFileReadFlood } = await import('./sandboxes');

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((e: any, c: any) => c.json({ error: String(e?.message ?? e), code: 'internal' }, 500));
app.route('/', sandboxesRoute);

const OWNER = { role: 'org', orgId: ORG, userId: 'usr_a', apiKeyId: 'key_a' };
const get = async (path: string, auth: any = OWNER): Promise<Response> => { currentAuth = auth; return app.request(path); };
const READS = ['files/stat?path=/root/a', 'files/list?path=/root', 'files/find?path=/root&pattern=*', 'files/grep?path=/root&pattern=x'];

const KNOBS = ['PT_SBX_RPC_RATE', 'PT_SBX_RPC_BURST', 'PT_SHED_DELAY_MS'] as const;
const saved: Record<string, string | undefined> = {};
const tight = (burst: number) => { process.env.PT_SBX_RPC_RATE = '0.001'; process.env.PT_SBX_RPC_BURST = String(burst); };

beforeEach(() => {
  for (const k of KNOBS) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.PT_SHED_DELAY_MS = '0';             // the refusal brake is not under test
  ID = `sbx_fread${++seq}`;                        // a fresh bucket per test
  guest = [];
  row = { id: ID, orgId: ORG, state: 'running', hostId: 'host_1', deletedAt: null, internalIp: '10.0.0.5' };
});
afterEach(() => { for (const k of KNOBS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

test('a normal burst passes: 20 rapid lists at the default rate and burst are all 200', async () => {
  const codes = await Promise.all(Array.from({ length: 20 }, () => get(`/${ID}/files/list?path=/root`).then((r) => r.status)));
  expect(codes).toEqual(Array(20).fill(200));
  expect(guest.filter((g) => g === 'list').length).toBe(20);
  // And then some: the default burst is 100.
  for (let i = 0; i < 70; i++) expect((await get(`/${ID}/files/stat?path=/root/a`)).status).toBe(200);
});

test('past the burst every read route is the shared 429, and the guest is not called', async () => {
  for (const route of READS) {
    ID = `sbx_fread${++seq}`; row.id = ID; guest = [];
    tight(2);
    const codes: number[] = [];
    let refusal: any = null, retryAfter: string | null = null;
    for (let i = 0; i < 4; i++) {
      const r = await get(`/${ID}/${route}`);
      codes.push(r.status);
      if (r.status === 429 && !refusal) { refusal = await jsonOf(r); retryAfter = r.headers.get('retry-after'); }
    }
    expect(codes, route).toEqual([200, 200, 429, 429]);
    expect(refusal).toMatchObject({ code: 'rate_limited', bucket: 'sandbox_rpc', limit_per_s: 0.001, burst: 2 });
    expect(refusal.error).toBe('file read rate limit exceeded for this sandbox');
    expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
    expect(guest.length, route).toBe(2);
  }
});

test('the file bucket is separate from exec: draining one leaves the other whole', async () => {
  tight(3);
  const auth = OWNER as any;
  // Drain exec:<id>.
  for (let i = 0; i < 3; i++) expect(execFlood(ID, auth)).toBe(false);
  expect(execFlood(ID, auth)).toBe(true);
  // Files still have their whole burst.
  for (let i = 0; i < 3; i++) expect((await get(`/${ID}/files/list?path=/`)).status).toBe(200);
  expect((await get(`/${ID}/files/list?path=/`)).status).toBe(429);
  // And the other way round on a fresh sandbox.
  const other = `sbx_fread${++seq}`;
  for (let i = 0; i < 3; i++) expect(sbxFileReadFlood(other, auth)).toBe(false);
  expect(sbxFileReadFlood(other, auth)).toBe(true);
  expect(execFlood(other, auth)).toBe(false);
});

test('a foreign org is 404 and spends nothing from the owner bucket; admins are exempt', async () => {
  tight(2);
  for (let i = 0; i < 5; i++) {
    const r = await get(`/${ID}/files/list?path=/`, { role: 'org', orgId: 'org_other', apiKeyId: 'key_b' });
    expect(r.status).toBe(404);
  }
  expect((await get(`/${ID}/files/list?path=/`)).status).toBe(200);
  expect((await get(`/${ID}/files/list?path=/`)).status).toBe(200);
  expect((await get(`/${ID}/files/list?path=/`)).status).toBe(429);
  const admin = { role: 'admin', orgId: 'org_admin', apiKeyId: null };
  for (let i = 0; i < 5; i++) expect((await get(`/${ID}/files/list?path=/`, admin)).status).toBe(200);
});

test('PT_SBX_RPC_RATE=0 turns the file bucket off, as it does exec', async () => {
  process.env.PT_SBX_RPC_RATE = '0';
  process.env.PT_SBX_RPC_BURST = '1';
  for (let i = 0; i < 10; i++) expect((await get(`/${ID}/files/stat?path=/a`)).status).toBe(200);
});

test('a refused watch never opens; a watch whose poll is refused emits error, stops and cleans up', async () => {
  tight(1);
  expect((await get(`/${ID}/files/watch?path=/root`)).status).toBe(200);   // admission: the one token
  const refused = await get(`/${ID}/files/watch?path=/root`);
  expect(refused.status).toBe(429);
  expect((await jsonOf(refused)).code).toBe('rate_limited');

  // A fresh sandbox, burst 3: admission + 2 polls, then the third poll is refused.
  ID = `sbx_fread${++seq}`; row.id = ID; guest = [];
  tight(3);
  const t0 = Date.now();
  const r = await get(`/${ID}/files/watch?path=/root&interval_ms=500&max_seconds=60`);
  expect(r.status).toBe(200);
  const text = await r.text();                     // the stream ENDS: text() resolves
  expect(Date.now() - t0).toBeLessThan(10_000);    // long before max_seconds
  const events = [...text.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]);
  expect(events).toEqual(['ready', 'heartbeat', 'heartbeat', 'error']);
  expect(text).toContain('file read rate limit exceeded for this sandbox');
  expect(guest.filter((g) => g === 'poll').length).toBe(2);
  // The marker cleanup ran after the loop ended.
  await new Promise((res) => setTimeout(res, 20));
  expect(guest.at(-1)).toBe('rm');
});
