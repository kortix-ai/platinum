// What one large exec reply costs the control plane: the largest read measured
// (241,748,892 bytes of stdout, a 233.5 MiB frame), passed through from a
// stand-in host agent in a process of its own (execLargeHost.fixture.ts) to a
// client reading as fast as it comes. This process holds the control plane and
// the client; its peak RSS over the transfer is what the reply costs them.
// Linux only: the high-water mark is reset with /proc/self/clear_refs.
//
// Holding the reply whole (the previous design) added +273..+314 MiB; parse
// plus c.json of a 171 MiB frame peaked at 707 MiB.
//
// The bounds asserted, and why: a stream holds a few MiB while it runs (the
// fetch's read-ahead, one chunk being validated, one queued for the client)
// plus garbage not yet collected, measured at 4..10 MiB each. Each stream is
// allowed STREAM_MIB (16 MiB, a quarter of a 64 MiB reply): one reply held whole
// (64 MiB) or 24 held a quarter each fails it, and the GC's lag on a loaded
// machine (+30% seen) does not. The single largest read is allowed 64 MiB,
// a quarter of its 233.5 MiB.
import { afterAll, expect, mock, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { hostA_CERT, hostA_KEY } from '../orgSecrets/testCerts';

const MiB = 1024 * 1024;
const dir = mkdtempSync(join(tmpdir(), 'pt-exec-large-mem-'));
writeFileSync(join(dir, 'host.crt'), hostA_CERT);
writeFileSync(join(dir, 'host.key'), hostA_KEY);
const host = Bun.spawn([process.execPath, join(import.meta.dir, 'execLargeHost.fixture.ts')], {
  env: { ...process.env, HOST_CERT_FILE: join(dir, 'host.crt'), HOST_KEY_FILE: join(dir, 'host.key') },
  stdout: 'pipe', stderr: 'inherit',
});
// Its port, and the sha256 and length of the answer for its frame: this
// process never builds the frame (its freed pages would hide the measure).
const [port, wantSha, frameBytes, sha64] = await (async () => {
  const reader = host.stdout.getReader();
  let text = '';
  while (!text.includes('\n')) { const { value, done } = await reader.read(); if (done) break; text += new TextDecoder().decode(value); }
  reader.releaseLock();
  const [p, sha, n, s64] = text.trim().split(' ');
  return [Number(p), sha, Number(n), s64] as const;
})();
afterAll(() => { host.kill(); rmSync(dir, { recursive: true, force: true }); });

process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_URL = `https://127.0.0.1:${port}`;
process.env.PT_VSOCK_PROXY_CA = join(dir, 'host.crt');

/** A query that names one of the test's sandboxes gets its row (each org has its own); any other gets SBX's. */
const SANDBOXES: Record<string, any> = {};
function namedSbx(v: unknown, seen = new Set<unknown>(), depth = 0): string | null {
  if (typeof v === 'string') return Object.hasOwn(SANDBOXES, v) ? v : null;
  if (!v || typeof v !== 'object' || depth > 8 || seen.has(v)) return null;
  seen.add(v);
  for (const x of Array.isArray(v) ? v : Object.values(v)) { const id = namedSbx(x, seen, depth + 1); if (id) return id; }
  return null;
}
const selectChain = () => {
  let rows: any[] = [SBX];
  const c: any = {
    from() { return c; }, innerJoin() { return c; }, leftJoin() { return c; }, orderBy() { return c; }, offset() { return c; },
    where(...args: unknown[]) { const id = namedSbx(args); if (id) rows = [SANDBOXES[id]]; return c; },
    limit() { return Promise.resolve(rows); },
    then(resolve: any, reject: any) { return Promise.resolve(rows).then(resolve, reject); },
  };
  return c;
};
mock.module('../db/client', () => ({
  db: {
    select: () => selectChain(),
    execute: async () => [{ public_ip: '127.0.0.1', internal_ip: null, region: null, host_alive: true }],
    insert: () => ({ values: async () => undefined, onConflictDoNothing: () => ({}) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    transaction: async (cb: any) => cb({}),
  },
  sql: {}, url: '',
}));

const { sandboxesRoute } = await import('./sandboxes');
const { apiOnError } = await import('../apiOnError');
const { __setConfigValueForTest } = await import('../config');
const replyBudget = await import('../execReplyBudget');

const ORG = 'org_big';
const SBX = {
  id: 'sbx_big', orgId: ORG, templateId: 'tpl_1', hostId: 'host_1', state: 'running', deletedAt: null,
  internalIp: '10.0.0.2', vsockCid: 4242, envVars: {}, metadata: {}, language: 'python',
};
/** Three orgs with the setting, one sandbox each: 3 x 8 large replies is this process's bound (24). */
const ORGS = [ORG, 'org_b', 'org_c'];
const SBX_OF: Record<string, typeof SBX> = Object.fromEntries(ORGS.map((o, i) => [o, i === 0 ? SBX : { ...SBX, id: `sbx_${o}`, orgId: o }]));
for (const s of Object.values(SBX_OF)) SANDBOXES[s.id] = s;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: c.req.header('x-test-org') ?? ORG, apiKeyId: 'key_x', userId: 'usr_x' }); await next(); });
app.onError(apiOnError);
app.route('/', sandboxesRoute);
__setConfigValueForTest('limits.org_overrides', Object.fromEntries(ORGS.map((o) => [o, { execOutputMaxMiB: 256 }])));
/** What each stream may cost (see the top of this file). */
const STREAM_MIB = 16;

const canMeasure = (() => { try { writeFileSync('/proc/self/clear_refs', '5'); return true; } catch { return false; } })();
const status = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(readFileSync('/proc/self/status', 'utf8'))![1]) * 1024;
const { MIN_BUN_VERSION } = await import('../bunRuntime');
const onCpRuntime = Bun.semver.satisfies(Bun.version, `>=${MIN_BUN_VERSION}`);

/** Peak RSS growth, and the event loop's worst lateness (a 1 ms timer), while `f` runs. */
async function measure<T>(f: () => Promise<T>): Promise<{ out: T; peakMiB: number; lagMs: number; ms: number }> {
  Bun.gc(true);
  const base = canMeasure ? status('VmRSS') : 0;
  if (canMeasure) writeFileSync('/proc/self/clear_refs', '5');
  let worst = 0;
  let last = performance.now();
  const t = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last - 1); last = now; }, 1);
  const t0 = performance.now();
  try {
    const out = await f();
    return { out, peakMiB: canMeasure ? (status('VmHWM') - base) / MiB : 0, lagMs: worst, ms: performance.now() - t0 };
  } finally { clearInterval(t); }
}
const read64 = async (pauseMs: number, org = ORG) => {
  const res = await app.request(`/${SBX_OF[org].id}/exec`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-test-org': org },
    body: JSON.stringify({ cmd: ['sh', '-c', '[ -f /tmp/f64 ] || exit 2; base64 < /tmp/f64'], timeout_ms: 60000 }),
  });
  const h = new Bun.CryptoHasher('sha256');
  if (res.status !== 200) return { status: res.status, sha: '' };
  for await (const c of res.body as any) { h.update(c); if (pauseMs) await Bun.sleep(pauseMs); }
  return { status: res.status, sha: h.digest('hex') };
};

test('the largest read measured costs the control plane tens of MiB, not its size', async () => {
  const status = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(readFileSync('/proc/self/status', 'utf8'))![1]) * 1024;
  expect(frameBytes).toBe(244_888_525);
  Bun.gc(true);
  const base = canMeasure ? status('VmRSS') : 0;
  if (canMeasure) writeFileSync('/proc/self/clear_refs', '5');
  const t0 = performance.now();
  const res = await app.request('/sbx_big/exec', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd: ['sh', '-c', '[ -f /tmp/f ] || exit 2; base64 < /tmp/f'], timeout_ms: 60000 }),
  });
  expect(res.status).toBe(200);
  const got = new Bun.CryptoHasher('sha256');
  let n = 0;
  for await (const c of res.body as any) { got.update(c); n += c.length; }
  const ms = performance.now() - t0;
  const peak = canMeasure ? status('VmHWM') - base : 0;
  console.log(`[exec-large] control plane + client, reply ${frameBytes} B (${(frameBytes / MiB).toFixed(1)} MiB): ${ms.toFixed(0)} ms, peak RSS +${(peak / MiB).toFixed(0)} MiB over ${(base / MiB).toFixed(0)} MiB`);
  expect(n).toBe(frameBytes + 11);
  expect(got.digest('hex')).toBe(wantSha);
  expect(replyBudget.execReplyBudgetStats()).toMatchObject({ activeStreams: 0, started: 1 });
  // Held to the runtime the control plane runs on (bunRuntime.ts refuses to boot below MIN_BUN_VERSION).
  const { MIN_BUN_VERSION } = await import('../bunRuntime');
  if (canMeasure && Bun.semver.satisfies(Bun.version, `>=${MIN_BUN_VERSION}`)) expect(peak).toBeLessThan(64 * MiB);
}, 60000);

test('16 parallel 64 MiB reads (two orgs, 8 each): tens of MiB, the event loop never held long', async () => {
  replyBudget.__resetExecReplyBudgetForTest();
  const m = await measure(() => Promise.all(Array.from({ length: 16 }, (_, i) => read64(0, ORGS[i % 2]))));
  const st = replyBudget.execReplyBudgetStats();
  console.log(`[exec-large] 16 x 64 MiB: ${m.ms.toFixed(0)} ms, peak RSS +${m.peakMiB.toFixed(0)} MiB, peak streams ${st.peakActive} of ${st.maxStreams}, worst event-loop lag ${m.lagMs.toFixed(1)} ms`);
  expect(m.out.every((r) => r.status === 200 && r.sha === sha64)).toBe(true);
  expect(st.refused).toBe(0);
  if (canMeasure && onCpRuntime) expect(m.peakMiB).toBeLessThan(16 * STREAM_MIB);
}, 120000);

test('24 slow 64 MiB reads at once (three orgs, 8 each): every slot of the process streams, none refused', async () => {
  replyBudget.__resetExecReplyBudgetForTest();
  // ~2 MiB/s each (a 64 KiB piece every 30 ms): well above the floor, slow enough that all 24 stream together.
  const m = await measure(() => Promise.all(Array.from({ length: 24 }, (_, i) => read64(30, ORGS[i % 3]))));
  const st = replyBudget.execReplyBudgetStats();
  console.log(`[exec-large] 24 x 64 MiB slow: ${m.ms.toFixed(0)} ms, peak RSS +${m.peakMiB.toFixed(0)} MiB, peak streams ${st.peakActive} of ${st.maxStreams}, worst event-loop lag ${m.lagMs.toFixed(1)} ms`);
  expect(m.out.map((r) => r.status)).toEqual(Array(24).fill(200));
  expect(m.out.every((r) => r.sha === sha64)).toBe(true);
  expect(st).toMatchObject({ peakActive: 24, maxStreams: 24, refused: 0, activeStreams: 0 });
  if (canMeasure && onCpRuntime) expect(m.peakMiB).toBeLessThan(24 * STREAM_MIB);
}, 240000);
