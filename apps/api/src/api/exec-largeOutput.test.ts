// POST /exec for an org with its own execOutputMaxMiB (config.ts
// orgExecOutputMaxBytes): output past the 16 MiB every other org is held to,
// passed through as it arrives (api/execLargeReply.ts), never held whole. A
// benchmark client reads a file with one exec, `base64 < file`: a 64 MB file is
// ~85 MiB of stdout, and every read of 16 MB or more was a 413.
//
// Drives the REAL handler, the REAL invmAgent client (fetch, TLS, framing) and
// a stand-in host agent that answers as vsockrpc_largereply.go does: by default
// a new one (holds a frame to x-pt-max-reply-bytes, or 16 MiB without it, names
// the cap it refused at, streams a frame over 16 MiB with its Content-Length
// and the client's backpressure), or an old one (16 MiB, the header ignored).
// The DB is stubbed; mock.module is process-global, so this file runs alone
// (CI: one process per file).
import { afterAll, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { createServer } from 'node:net';
import { createServer as createHttpsServer, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { hostA_CERT, hostA_KEY } from '../orgSecrets/testCerts';
import { base64TextFrame, base64TextReply } from './execLargeFrames.fixture';

const MiB = 1024 * 1024;

// Before any import that reads them.
const tmp = createServer();
await new Promise<void>((r) => tmp.listen(0, '127.0.0.1', () => r()));
const port = (tmp.address() as { port: number }).port;
await new Promise<void>((r) => tmp.close(() => r()));
const caDir = mkdtempSync(join(tmpdir(), 'pt-exec-large-'));
writeFileSync(join(caDir, 'host.crt'), hostA_CERT);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_URL = `https://127.0.0.1:${port}`;
process.env.PT_VSOCK_PROXY_CA = join(caDir, 'host.crt');
// The default bounds (8 large replies per org, 24 per process), and a client or
// a source cut after a 1 s window under its floor (30 s by default). Not
// shorter: 30 streams beside this process's own TLS host starve one now and
// then for a few hundred ms.
delete process.env.PT_EXEC_LARGE_STREAMS_MAX;
delete process.env.PT_EXEC_LARGE_STREAMS_PER_ORG;
process.env.PT_EXEC_LARGE_REPLY_RATE_WINDOW_MS = '1000';
process.env.PT_EXEC_STREAM_KEEPALIVE_MS = '40'; // the streamed path's keepalive, shortened

let selectQueue: any[][] = [];
/** The test's sandboxes by id: a query that names one gets its row, so calls on two orgs' sandboxes at once never swap rows. */
const SANDBOXES: Record<string, any> = {};
function namedSbx(v: unknown, seen = new Set<unknown>(), depth = 0): string | null {
  if (typeof v === 'string') return Object.hasOwn(SANDBOXES, v) ? v : null;
  if (!v || typeof v !== 'object' || depth > 8 || seen.has(v)) return null;
  seen.add(v);
  for (const x of Array.isArray(v) ? v : Object.values(v)) { const id = namedSbx(x, seen, depth + 1); if (id) return id; }
  return null;
}
const selectChain = () => {
  let rows: any[] | null = null;
  const rowsNow = () => rows ?? selectQueue.shift() ?? [];
  const c: any = {
    from() { return c; }, innerJoin() { return c; }, leftJoin() { return c; }, orderBy() { return c; }, offset() { return c; },
    where(...args: unknown[]) { const id = namedSbx(args); if (id) rows = [SANDBOXES[id]]; return c; },
    limit() { return Promise.resolve(rowsNow()); },
    then(resolve: any, reject: any) { return Promise.resolve(rowsNow()).then(resolve, reject); },
  };
  return c;
};
mock.module('../db/client', () => ({
  db: {
    select: () => selectChain(),
    // The host lookup of the vsock dial (and the activity bumps, which ignore it).
    execute: async () => [{ public_ip: '127.0.0.1', internal_ip: null, region: null, host_alive: true }],
    insert: () => ({ values: async () => undefined, onConflictDoNothing: () => ({}) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    transaction: async (cb: any) => cb({}),
  },
  sql: {}, url: '',
}));
let enqueued = 0;
const actualPolicy = await import('../hostCommandPolicy');
mock.module('../hostCommandPolicy', () => ({ ...actualPolicy, enqueueHostCommand: async () => { enqueued++; return 'cmd_stub'; } }));
const actualHelpers = await import('./_helpers');
mock.module('./_helpers', () => ({ ...actualHelpers, waitForCommand: async () => ({ result: { ok: true }, errorMessage: null }) }));

const { sandboxesRoute } = await import('./sandboxes');
const { finishStreams, streamHolds, _resetStreamHoldsForTests } = await import('../streamHolds');
const { apiOnError } = await import('../apiOnError');
const { __setConfigValueForTest } = await import('../config');
const replyBudget = await import('../execReplyBudget');
const rateLimit = await import('../rateLimit');

const ORG = 'org_big';
const ORG2 = 'org_other';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: c.req.header('x-test-org') ?? ORG, apiKeyId: 'key_x', userId: 'usr_x' }); await next(); });
app.onError(apiOnError);
app.route('/', sandboxesRoute);
const SBX = {
  id: 'sbx_big', orgId: ORG, templateId: 'tpl_1', hostId: 'host_1', state: 'running', deletedAt: null,
  internalIp: '10.0.0.2', vsockCid: 4242, envVars: {}, metadata: {}, language: 'python',
};
const SBX2 = { ...SBX, id: 'sbx_other', orgId: ORG2 };
/** A sandbox of ORG with its own exec rate bucket (50/s, bursts of 100), for the bursts; beforeEach refills it. */
const SBX_BURST = { ...SBX, id: 'sbx_burst' };
Object.assign(SANDBOXES, { [SBX.id]: SBX, [SBX2.id]: SBX2, [SBX_BURST.id]: SBX_BURST });

// ── the stand-in host agent ─────────────────────────────────────────────────
type Seen = { cap: string | undefined; frame: Record<string, unknown> };
const seen: Seen[] = [];
/** The guest's reply JSON to a command (the shell string it runs). */
let guestReply: (cmd: string) => Uint8Array = () => json({ ok: true, stdout: '', exit_code: 0 });
/** How the host answers: 'new' (vsockrpc_largereply.go with this change), 'old' (before it), or a custom answer. */
let hostMode: 'new' | 'old' | ((res: ServerResponse) => void) = 'new';
let beforeAnswer: () => Promise<void> = async () => {};
/** The host drops the connection after this many bytes of a large frame (a guest or host that died mid-reply). */
let cutAfter: number | null = null;
/**
 * While set and pending, a large frame's first MiB goes out, then 32 KiB every
 * 20 ms (above every floor) until it resolves: replies held in flight, so a
 * burst finds them all still streaming.
 */
let holdLarge: Promise<void> | null = null;
/** Commands whose large response the CP stopped reading before its end (the host and guest then stop). */
const abandoned: string[] = [];

function json(v: unknown): Uint8Array { return new TextEncoder().encode(JSON.stringify(v)); }
/** {"ok":true,"stdout":"<n bytes of a..z>","exit_code":0}, built without a JS string of n. */
function stdoutReply(n: number, extra = ''): Uint8Array {
  const pre = new TextEncoder().encode('{"ok":true,"stdout":"');
  const post = new TextEncoder().encode(`"${extra},"exit_code":0}`);
  const out = new Uint8Array(pre.length + n + post.length);
  out.set(pre, 0);
  for (let i = 0; i < 26; i++) out[pre.length + i] = 97 + i;
  for (let filled = 26; filled < n;) { const k = Math.min(filled, n - filled) - (Math.min(filled, n - filled) % 26 || 0) || Math.min(filled, n - filled); out.copyWithin(pre.length + filled, pre.length, pre.length + k); filled += k; }
  out.set(post, pre.length + n);
  return out;
}

/** Write `b` from `from` in 1 MiB slices, waiting for the client each time; `cut` drops the connection partway. */
async function writeSliced(res: ServerResponse, b: Uint8Array, cut: number | null = null, from = 0) {
  for (let i = from; i < b.length; i += MiB) {
    if (cut !== null && i >= cut) { res.socket?.destroy(); return; }
    if (res.destroyed) return;
    if (!res.write(b.subarray(i, Math.min(b.length, i + MiB)))) {
      await new Promise<void>((r) => {
        const done = () => { res.off('drain', done); res.off('close', done); r(); };
        res.once('drain', done); res.once('close', done);
      });
    }
  }
}

let server: Server;
beforeAll(async () => {
  server = createHttpsServer({ cert: hostA_CERT, key: hostA_KEY }, (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks);
      const frame = JSON.parse(raw.subarray(4).toString('utf8'));
      seen.push({ cap: req.headers['x-pt-max-reply-bytes'] as string | undefined, frame });
      await beforeAnswer();
      if (typeof hostMode === 'function') return hostMode(res);
      const cmd = String((frame.cmd as string[]).at(-1));
      const body = guestReply(cmd);
      const asked = Number(req.headers['x-pt-max-reply-bytes']);
      const named = hostMode === 'new' && Number.isSafeInteger(asked) && asked > 16 * MiB;
      const cap = named ? Math.min(asked, 256 * MiB) : 16 * MiB; // vsockrpc_largereply.go maxLargeReplyBytes
      if (body.length > cap) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
        return res.end(`oversized framed reply ${body.length}${named ? ` > ${cap}` : ''}\n`);
      }
      const head = new Uint8Array(4);
      new DataView(head.buffer).setUint32(0, body.length, false);
      if (body.length > 16 * MiB) {
        // Streamed with its length, as the host agent streams a large frame.
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(4 + body.length) });
        res.on('close', () => { if (!res.writableFinished) abandoned.push(cmd); });
        res.write(head);
        let from = 0;
        const hold = holdLarge;
        if (hold) {
          let open = false;
          void hold.then(() => { open = true; });
          res.write(body.subarray(0, MiB));
          for (from = MiB; !open && !res.destroyed && from + 32 * 1024 < body.length; from += 32 * 1024) {
            res.write(body.subarray(from, from + 32 * 1024));
            await Bun.sleep(20);
          }
        }
        await writeSliced(res, body, cutAfter, from);
        if (!res.destroyed) res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' }); // chunked, as the host's buffered replies are
      res.write(head);
      await writeSliced(res, body);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(caDir, { recursive: true, force: true });
});
beforeEach(() => {
  seen.length = 0; abandoned.length = 0; enqueued = 0; hostMode = 'new'; beforeAnswer = async () => {}; cutAfter = null; holdLarge = null;
  replyBudget.__resetExecReplyBudgetForTest();
  // Every test starts with full rate buckets. The per-sandbox exec bucket (50/s, burst 100) is not under test
  // here, but the bursts share sandboxes: the two large-burst tests spend 42 of sbx_burst's tokens, and the
  // 100-call test after them only passed once ~0.8 s had refilled them. On a fast runner they took 0.66 s and
  // the last 10 of the 100 calls were 429 (staging deploy-cp 48375954900, both attempts, 2026-12-09).
  rateLimit.__resetBucketsForTest();
  __setConfigValueForTest('limits.org_overrides', {});
});

const setOrgMiB = (v: number | undefined, more: Record<string, unknown> = {}) =>
  __setConfigValueForTest('limits.org_overrides', v === undefined ? {} : { [ORG]: { execOutputMaxMiB: v, ...more } });

const request = async (cmd: string, timeout_ms = 30000, org = ORG, sbx = org === ORG ? SBX : SBX2): Promise<Response> => {
  selectQueue = Array.from({ length: 8 }, () => [sbx]);
  return app.request(`/${sbx.id}/exec`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-test-org': org }, body: JSON.stringify({ cmd: ['sh', '-c', cmd], timeout_ms }),
  });
};
const exec = async (cmd: string, timeout_ms = 30000, org = ORG, sbx?: typeof SBX) => {
  const res = await request(cmd, timeout_ms, org, sbx);
  return { res, body: await res.json() as any };
};
/** Read a response body whole: its bytes, or the error that ended it. */
async function drain(res: Response, pauseMs = 0): Promise<{ n: number; sha: string; error: unknown }> {
  const h = new Bun.CryptoHasher('sha256');
  let n = 0;
  try {
    for await (const c of res.body as any) { h.update(c); n += c.length; if (pauseMs) await Bun.sleep(pauseMs); }
    return { n, sha: h.digest('hex'), error: null };
  } catch (e) { return { n, sha: '', error: e }; }
}
const answerSha = (frame: Uint8Array, tail = '}') => {
  const h = new Bun.CryptoHasher('sha256');
  h.update('{"result":'); h.update(frame); h.update(tail);
  return h.digest('hex');
};
/** Until `cond` holds or `ms` pass; the last reading either way. */
async function until(cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await Bun.sleep(20);
  return cond();
}

// The 413 every org has always had, word for word.
const USUAL_413 = {
  error: 'the command ran, but its output (stdout and stderr together) is larger than the 16 MiB one call can return, '
    + 'so it was not returned. Sending the call again runs the command again. Redirect the output to a file '
    + '(`cmd > /tmp/out.log 2>&1`) and download it with GET /v1/sandboxes/:id/files, or start it as a managed '
    + 'process (POST /v1/sandboxes/:id/processes) and page through its logs.',
  code: 'output_too_large',
  max_bytes: 16 * MiB,
};

// ── the largest read measured ─────────────────────────────────────────────
// A file is read with `[ -f p ] || exit 2; base64 < p` (GNU base64, 76-column
// lines). The largest test file is itself base64 text (178,956,972 bytes), so
// one exec returns 241,748,892 bytes of stdout: 3,139,596 lines of 76 + "\n",
// 244,888,488 bytes once each "\n" is escaped, a 244,888,525-byte frame
// (~233.5 MiB). Built here, never a fixture.
// That reply through the real path, byte for byte (its memory is measured in
// exec-largeOutput.memory.test.ts, with the stand-in host out of process).
test('the largest read measured (241,748,892 bytes of stdout, a 233.5 MiB frame) passes through whole', async () => {
  setOrgMiB(256);
  const frame = base64TextReply(241_748_892);
  expect(frame.length).toBe(244_888_525);
  guestReply = () => frame;
  const t0 = performance.now();
  const res = await request('[ -f /tmp/f ] || exit 2; base64 < /tmp/f', 60000);
  expect(res.status).toBe(200);
  const got = await drain(res);
  console.log(`[exec-large] reply ${frame.length} B (233.5 MiB, 241748892 B stdout) through a stand-in host in this process: ${(performance.now() - t0).toFixed(0)} ms`);
  expect(got.error).toBeNull();
  expect(got.n).toBe(frame.length + 11);
  expect(got.sha).toBe(answerSha(frame));
  expect(seen[0].cap).toBe(String(256 * MiB));
  expect(replyBudget.execReplyBudgetStats()).toMatchObject({ activeStreams: 0, started: 1 });
}, 60000);

test('one byte over the org\'s cap is the usual 413, with that cap; at the cap it passes', async () => {
  setOrgMiB(234);
  const over = base64TextFrame(234 * MiB + 1);
  expect(over.length).toBe(234 * MiB + 1);
  guestReply = () => over;
  const { res, body } = await exec('[ -f /tmp/f ] || exit 2; base64 < /tmp/f');
  expect(res.status).toBe(413);
  expect(body.code).toBe('output_too_large');
  expect(body.max_bytes).toBe(234 * MiB);
  expect(body.error).toContain('larger than the 234 MiB one call can return');
  const at = base64TextFrame(234 * MiB);
  guestReply = () => at;
  const ok = await request('[ -f /tmp/f ] || exit 2; base64 < /tmp/f');
  expect(ok.status).toBe(200);
  expect((await drain(ok)).sha).toBe(answerSha(at));
}, 60000);

// ── every other org: as before ────────────────────────────────────────────
test('an org without the setting: 16 MiB for the host and the guest, and the usual 413 body whichever refuses', async () => {
  guestReply = () => stdoutReply(17 * MiB);
  const { res, body } = await exec('base64 < /tmp/f');
  expect(res.status).toBe(413);
  expect(body).toEqual(USUAL_413);
  expect(seen).toHaveLength(1);
  expect(seen[0].cap).toBeUndefined();
  expect(seen[0].frame.max_output_bytes).toBe(16 * MiB);
  expect(enqueued).toBe(0);

  // The guest keeps no more than the cap and says so itself: never the 500 of an agent that ran out of memory.
  guestReply = () => json({ ok: false, exit_code: 0, error: 'output_too_large', output_too_large: true, output_bytes: 64 * MiB });
  const held = await exec('base64 < /tmp/f');
  expect(held.res.status).toBe(413);
  expect(held.body).toEqual(USUAL_413);
  expect(enqueued).toBe(0);

  guestReply = () => json({ ok: true, stdout: 'hi\n', exit_code: 0 });
  const small = await exec('echo hi');
  expect(small.res.status).toBe(200);
  expect(small.body).toEqual({ result: { ok: true, stdout: 'hi\n', exit_code: 0 } });
  expect(replyBudget.execReplyBudgetStats().started).toBe(0);
});

test('an org with execOutputMaxMiB 192 gets a 64 MiB reply whole; the cap went to the host and the guest', async () => {
  setOrgMiB(192);
  guestReply = () => stdoutReply(64 * MiB);
  const { res, body } = await exec('base64 < /tmp/f');
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('application/json');
  expect(body.result.ok).toBe(true);
  expect(body.result.exit_code).toBe(0);
  expect(body.result.stdout.length).toBe(64 * MiB);
  expect(body.result.stdout.slice(0, 26)).toBe('abcdefghijklmnopqrstuvwxyz');
  expect(Object.keys(body)).toEqual(['result']);
  expect(seen[0].cap).toBe(String(192 * MiB));
  expect(seen[0].frame.max_output_bytes).toBe(192 * MiB);
  expect(replyBudget.execReplyBudgetStats()).toMatchObject({ activeStreams: 0, started: 1 });
});

test('a large reply that failed answers as the small path does: result, then error, then the clamp echo', async () => {
  setOrgMiB(64);
  // stderr carries the escapes a scan of the reply must step over.
  const raw = stdoutReply(20 * MiB, ',"stderr":"quote \\" and \\\\\\" <tag> \\u2028 \\"ok\\":true"');
  const text = new TextDecoder().decode(raw).replace('{"ok":true', '{"ok":false').replace('"exit_code":0}', '"exit_code":-1,"error":"timeout","timed_out":true}');
  guestReply = () => new TextEncoder().encode(text);
  const { res, body } = await exec('cat big; sleep 100', 30000);
  expect(res.status).toBe(200);
  expect(Object.keys(body)).toEqual(['result', 'error']);
  expect(body).toEqual({ result: JSON.parse(text), error: 'timeout' });
});

test('over the org\'s own cap: 413 with that cap as max_bytes', async () => {
  setOrgMiB(20);
  guestReply = () => stdoutReply(25_000_000);
  const { res, body } = await exec('base64 < /tmp/f');
  expect(res.status).toBe(413);
  expect(body.code).toBe('output_too_large');
  expect(body.max_bytes).toBe(20 * MiB);
  expect(body.error).toContain('larger than the 20 MiB one call can return');
  expect(enqueued).toBe(0);
});

test('a guest that holds the output to the cap answers small, and that is the same 413', async () => {
  setOrgMiB(192);
  guestReply = () => json({ ok: false, exit_code: 0, error: 'output_too_large', output_too_large: true, output_bytes: 250_000_000 });
  const { res, body } = await exec('base64 < /tmp/huge');
  expect(res.status).toBe(413);
  expect(body.max_bytes).toBe(192 * MiB);
  expect(body.error).toContain('192 MiB');
});

test('mixed versions: a host that predates the header holds the reply to 16 MiB and the org gets the usual 413', async () => {
  setOrgMiB(192);
  hostMode = 'old';
  guestReply = () => stdoutReply(64 * MiB);
  const { res, body } = await exec('base64 < /tmp/f');
  expect(res.status).toBe(413);
  expect(body).toEqual(USUAL_413);
  expect(enqueued).toBe(0);
  // An old guest ignores max_output_bytes: a new host still passes what fits the cap.
  hostMode = 'new';
  guestReply = () => stdoutReply(30 * MiB);
  const ok = await request('base64 < /tmp/f');
  expect(ok.status).toBe(200);
  expect((await drain(ok)).error).toBeNull();
});

// ── stream slots: taken when a large reply starts, at once or never ───────
/** A large reply held in flight until the returned open() (holdLarge). */
function holdReplies(): () => void {
  let open!: () => void;
  holdLarge = new Promise<void>((r) => { open = r; });
  return open;
}
type Started = { status: number; body?: any; drained?: Promise<{ n: number; sha: string; error: unknown }> };
/** One large call: a 200 is read at once (so no floor cuts it), anything else is its JSON body. */
async function startLarge(org = ORG, sbx: typeof SBX = org === ORG ? SBX_BURST : SBX2): Promise<Started> {
  const res = await request('base64 < /tmp/f', 30000, org, sbx);
  return res.status === 200 ? { status: 200, drained: drain(res) } : { status: res.status, body: await res.json() };
}
const BUSY_ORG = { code: 'exec_output_busy', command_ran: true, retryable: false, limit_scope: 'org', limit: 8 };

test('a burst of 30 large replies from one org: exactly 8 stream at once, the other 22 are refused at once (500 exec_output_busy, command ran)', async () => {
  setOrgMiB(192);
  guestReply = () => CHECKED_20;
  const open = holdReplies();
  const t0 = performance.now();
  const started = await Promise.all(Array.from({ length: 30 }, () => startLarge()));
  const decidedMs = performance.now() - t0;
  // Every refusal is in while all 8 are still streaming (held): none of them waited for a slot.
  const st = replyBudget.execReplyBudgetStats();
  console.log(`[exec-large] 30 large replies of one org: 8 streaming, 22 refused, all decided in ${decidedMs.toFixed(0)} ms`);
  expect(st).toMatchObject({ activeStreams: 8, peakActive: 8, started: 8, refusedOrg: 22, refusedProcess: 0 });
  expect(started.filter((s) => s.status === 200)).toHaveLength(8);
  const busy = started.filter((s) => s.status !== 200);
  expect(busy.map((s) => s.status)).toEqual(Array(22).fill(500));
  for (const b of busy) {
    expect(b.body).toMatchObject(BUSY_ORG);
    expect(b.body.error).toContain('the command ran, but this org already has 8 large replies');
  }
  expect(decidedMs).toBeLessThan(10000);
  open();
  for (const s of started.filter((x) => x.status === 200)) expect(await s.drained).toEqual({ n: CHECKED_20.length + 11, sha: SHA_20, error: null });
  expect(replyBudget.execReplyBudgetStats()).toMatchObject({ activeStreams: 0, orgs: 0 });
  expect(enqueued).toBe(0);
  expect(seen).toHaveLength(30); // each sent once, never again
  expect(await until(() => abandoned.length === 22)).toBe(true); // the host stopped sending every refused one
}, 60000);

test('two orgs bursting at once each get their own 8', async () => {
  __setConfigValueForTest('limits.org_overrides', { [ORG]: { execOutputMaxMiB: 192 }, [ORG2]: { execOutputMaxMiB: 192 } });
  guestReply = () => CHECKED_20;
  const open = holdReplies();
  const started = await Promise.all([...Array.from({ length: 12 }, () => startLarge(ORG)), ...Array.from({ length: 12 }, () => startLarge(ORG2))]);
  expect(replyBudget.execReplyOrgStreams(ORG)).toBe(8);
  expect(replyBudget.execReplyOrgStreams(ORG2)).toBe(8);
  expect(replyBudget.execReplyBudgetStats()).toMatchObject({ activeStreams: 16, refusedOrg: 8, refusedProcess: 0 });
  for (const half of [started.slice(0, 12), started.slice(12)]) {
    expect(half.filter((s) => s.status === 200)).toHaveLength(8);
    for (const b of half.filter((s) => s.status !== 200)) expect([b.status, b.body]).toMatchObject([500, BUSY_ORG]);
  }
  open();
  for (const s of started.filter((x) => x.status === 200)) expect((await s.drained)!.sha).toBe(SHA_20);
  expect(replyBudget.execReplyBudgetStats()).toMatchObject({ activeStreams: 0, orgs: 0 });
}, 60000);

test('with the org at its 8, its small calls all run and take no slot; a large one is refused at once, never queued', async () => {
  setOrgMiB(192);
  const held = Array.from({ length: 8 }, () => replyBudget.takeLargeStream(ORG));
  guestReply = (cmd) => (cmd.startsWith('base64') ? CHECKED_64 : json({ ok: true, stdout: 'v22\n', exit_code: 0 }));
  const small = await Promise.all(Array.from({ length: 100 }, () => exec('node -v', 30000, ORG, SBX_BURST)));
  expect(small.map((s) => s.res.status)).toEqual(Array(100).fill(200));
  expect(replyBudget.execReplyBudgetStats()).toMatchObject({ started: 8, refused: 0 });
  const t0 = Date.now();
  const { res, body } = await exec('base64 < /tmp/f', 30000);
  expect(res.status).toBe(500);
  expect(body).toMatchObject(BUSY_ORG);
  expect(Date.now() - t0).toBeLessThan(3000);
  expect(enqueued).toBe(0);
  expect(await until(() => abandoned.length === 1)).toBe(true); // the host stopped sending it
  for (const r of held) r();
}, 60000);

test('a host with no stream slot says so before its 200: the same 500, from the host', async () => {
  setOrgMiB(192);
  hostMode = (res) => {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('vsock-rpc: large reply streams busy: 24 of 24 streaming on this host; the command ran, its reply of 67108900 bytes was not kept\n');
  };
  const { res, body } = await exec('base64 < /tmp/f');
  expect(res.status).toBe(500);
  expect(body).toMatchObject({ code: 'exec_output_busy', command_ran: true, retryable: false, limit_scope: 'host', limit: 24 });
  expect(body.error).toContain("the sandbox's host already has 24 large replies");
  expect(enqueued).toBe(0);
  expect(seen).toHaveLength(1);
});

test('a large reply that starts while the drain is ending streams is refused before its 200, saying the command ran', async () => {
  setOrgMiB(192);
  guestReply = () => CHECKED_64;
  finishStreams();
  try {
    const { res, body } = await exec('base64 < /tmp/f');
    expect(res.status).toBe(500);
    expect(body).toMatchObject({ code: 'exec_output_busy', command_ran: true, retryable: false, limit_scope: 'restarting' });
    expect(streamHolds()).toBe(0);
    expect(await until(() => replyBudget.execReplyBudgetStats().activeStreams === 0)).toBe(true);
    expect(await until(() => abandoned.length === 1)).toBe(true);
  } finally {
    _resetStreamHoldsForTests();
  }
});

// ── many at once, small among large, one org beside another ────────────────
const CHECKED_64 = stdoutReply(64 * MiB);
const SHA_64 = answerSha(CHECKED_64);
const CHECKED_20 = stdoutReply(20 * MiB);
const SHA_20 = answerSha(CHECKED_20);

/** The longest the event loop was held while `f` ran: a 1 ms timer's worst lateness. */
async function lagDuring<T>(f: () => Promise<T>): Promise<{ out: T; lagMs: number }> {
  let worst = 0;
  let last = performance.now();
  const t = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last - 1); last = now; }, 1);
  try { return { out: await f(), lagMs: worst }; } finally { clearInterval(t); }
}

for (const [n, orgs] of [[8, [ORG]], [16, [ORG, ORG2]]] as const) {
  test(`${n} parallel 64 MiB reads from ${orgs.length} org(s), 8 each, all pass whole, none refused`, async () => {
    __setConfigValueForTest('limits.org_overrides', Object.fromEntries(orgs.map((o) => [o, { execOutputMaxMiB: 192 }])));
    guestReply = () => CHECKED_64;
    const t0 = performance.now();
    const { out: results, lagMs } = await lagDuring(() => Promise.all(Array.from({ length: n }, async (_, i) => {
      const res = await request('base64 < /tmp/f', 30000, orgs[i % orgs.length]);
      return { status: res.status, ...(res.status === 200 ? await drain(res) : { n: 0, sha: '', error: await res.text() }) };
    })));
    const ms = performance.now() - t0;
    console.log(`[exec-large] ${n} parallel 64 MiB reads: ${ms.toFixed(0)} ms, peak streams ${replyBudget.execReplyBudgetStats().peakActive}, worst event-loop lag ${lagMs.toFixed(1)} ms`);
    expect(results.map((r) => r.status)).toEqual(Array(n).fill(200));
    expect(results.filter((r) => r.error !== null || r.sha !== SHA_64)).toHaveLength(0);
    expect(enqueued).toBe(0);
    expect(replyBudget.execReplyBudgetStats().activeStreams).toBe(0);
  }, 120000);
}

test('100 parallel small execs of the org during two of its large downloads all pass', async () => {
  setOrgMiB(192);
  guestReply = (cmd) => (cmd.startsWith('base64') ? CHECKED_64 : json({ ok: true, stdout: 'v22\n', exit_code: 0 }));
  // Two large downloads, read slowly but above the floor, still going while the small ones run.
  const large = [request('base64 < /tmp/f').then((r) => drain(r, 5)), request('base64 < /tmp/f').then((r) => drain(r, 5))];
  expect(await until(() => replyBudget.execReplyBudgetStats().activeStreams === 2)).toBe(true);
  const during: number[] = [];
  const small = await Promise.all(Array.from({ length: 100 }, () => exec('node -v', 30000, ORG, SBX_BURST).then((s) => { during.push(replyBudget.execReplyBudgetStats().activeStreams); return s; })));
  expect(small.map((s) => s.res.status)).toEqual(Array(100).fill(200));
  expect(small.every((s) => s.body.result.stdout === 'v22\n')).toBe(true);
  expect(Math.min(...during)).toBe(2); // the downloads were going the whole time
  for (const l of await Promise.all(large)) expect([l.error, l.sha]).toEqual([null, SHA_64]);
}, 60000);

test('one org\'s stalled downloads do not hold up another org\'s large read', async () => {
  __setConfigValueForTest('limits.org_overrides', { [ORG]: { execOutputMaxMiB: 192 }, [ORG2]: { execOutputMaxMiB: 192 } });
  guestReply = () => CHECKED_64;
  const stalled = [await request('base64 < /tmp/f'), await request('base64 < /tmp/f')];
  for (const s of stalled) await s.body!.getReader().read(); // a first piece, then nothing
  const t0 = performance.now();
  const other = await request('base64 < /tmp/f', 30000, ORG2);
  expect(other.status).toBe(200);
  expect((await drain(other)).sha).toBe(SHA_64);
  expect(performance.now() - t0).toBeLessThan(5000);
  // The stalled ones are cut by the read floor, and the host stops sending them.
  expect(await until(() => replyBudget.execReplyBudgetStats().activeStreams === 0, 8000)).toBe(true);
  expect(await until(() => abandoned.length === 2, 8000)).toBe(true);
}, 30000);

// ── a reply that is cut or turns invalid ──────────────────────────────────
function tinyMembers(bytes: number): Uint8Array {
  const unit = new TextEncoder().encode(',"a":1');
  const b = new Uint8Array(bytes);
  b.set(new TextEncoder().encode('{"ok":true'));
  let o = 10;
  for (; o + unit.length + 1 <= bytes; o += unit.length) b.set(unit, o);
  b[o] = 0x7d;
  return b.subarray(0, o + 1);
}

// Invalid in its first chunk: refused before any 200, never parsed or passed on.
const invalidAtStart: Array<[string, () => Uint8Array]> = [
  ['a nested member first', () => { const r = stdoutReply(20 * MiB); r.set(new TextEncoder().encode('{"x":[1],'), 0); return r; }],
  ['a raw newline in its first bytes', () => { const r = stdoutReply(20 * MiB); r[30] = 0x0a; return r; }],
  ['an invalid UTF-8 byte in its first bytes', () => { const r = stdoutReply(20 * MiB); r[30] = 0xff; return r; }],
  ['30 MiB of tiny members', () => tinyMembers(30 * MiB)],
];
for (const [label, reply] of invalidAtStart) {
  test(`a large reply with ${label} is a 500, never passed on`, async () => {
    setOrgMiB(192);
    guestReply = reply;
    const { res, body } = await exec('base64 < /tmp/f');
    expect([res.status, body.code]).toEqual([500, 'exec_reply_invalid']);
    expect(body).toMatchObject({ command_ran: true, retryable: false });
    expect(body.error).toContain('the command ran');
    expect(enqueued).toBe(0);
    expect(replyBudget.execReplyBudgetStats().activeStreams).toBe(0);
    expect(await until(() => abandoned.length === 1)).toBe(true); // the host stopped sending it
  }, 30000);
}

test('a large reply that turns invalid partway aborts the response: the client never reads JSON that looks whole', async () => {
  setOrgMiB(192);
  guestReply = () => { const r = stdoutReply(40 * MiB); r[30 * MiB] = 0x0a; return r; };
  const res = await request('base64 < /tmp/f');
  expect(res.status).toBe(200);
  const got = await drain(res);
  expect(got.error).not.toBeNull();
  expect(got.n).toBeLessThan(40 * MiB);
  expect(enqueued).toBe(0);
  expect(await until(() => replyBudget.execReplyBudgetStats().activeStreams === 0)).toBe(true);
}, 30000);

test('a large reply cut off by the host is never sent again: 500 before any byte, an aborted response after', async () => {
  setOrgMiB(192);
  guestReply = () => CHECKED_64;
  // Cut before the reply's first chunk: the 200 has not gone out.
  cutAfter = 0;
  const early = await exec('base64 < /tmp/f');
  expect([early.res.status, early.body.code]).toEqual([500, 'exec_reply_cut']);
  expect(early.body).toMatchObject({ command_ran: true, retryable: false });
  expect(early.body.error).toContain('Sending the call again runs the command again');
  // Cut 8 MiB in: the 200 is out, the response is aborted.
  cutAfter = 8 * MiB;
  const late = await request('base64 < /tmp/f');
  expect(late.status).toBe(200);
  const got = await drain(late);
  expect(got.error).not.toBeNull();
  expect(got.n).toBeLessThan(64 * MiB);
  expect(enqueued).toBe(0);    // the command was never queued to run again
  expect(seen).toHaveLength(2); // nor sent to the host again
}, 30000);

// ── clients that stop reading ─────────────────────────────────────────────
test('a client that stops reading a large reply is cut after the read-rate window (1 s here), and the host stops sending', async () => {
  setOrgMiB(192);
  guestReply = () => CHECKED_64;
  const res = await request('base64 < /tmp/f');
  expect(res.status).toBe(200);
  const r = res.body!.getReader();
  await r.read(); // one piece, then nothing
  expect(replyBudget.execReplyBudgetStats().activeStreams).toBe(1);
  expect(await until(() => replyBudget.execReplyBudgetStats().activeStreams === 0, 6000)).toBe(true);
  expect(await until(() => abandoned.length === 1, 6000)).toBe(true);
  await expect((async () => { for (;;) { const { done } = await r.read(); if (done) return 'done'; } })()).rejects.toThrow();
}, 15000);

// ── the streamed path (an org with execLongStream too, timeout_ms over 85 s) ──
// The 200 goes out before the command ends, then keepalive spaces, then the
// JSON body. A large reply is that body, passed through after the spaces, with
// no keepalive inside it (a space between two pieces of stdout would change it).
const setStreamedOrg = (mib: number) => setOrgMiB(mib, { execLongStream: true });
const execStreamed = (cmd: string) => request(cmd, 120000);

test('streamed: a 64 MiB reply follows the keepalive spaces whole, as the synchronous answer would be', async () => {
  setStreamedOrg(192);
  beforeAnswer = () => Bun.sleep(200); // a command that runs long enough for keepalives
  guestReply = () => CHECKED_64;
  const res = await execStreamed('sleep 100; base64 < /tmp/f');
  expect(res.status).toBe(200);
  expect(res.headers.get('x-pt-exec-streamed')).toBe('1');
  const text = await res.text();
  const lead = text.length - text.trimStart().length;
  expect(lead).toBeGreaterThan(1); // the first space and at least one keepalive
  const body = JSON.parse(text);
  expect(Object.keys(body)).toEqual(['result']);
  expect(body.result.stdout.length).toBe(64 * MiB);
  expect(body.result.stdout.includes(' ')).toBe(false);
  expect(seen[0].cap).toBe(String(192 * MiB));
  expect(replyBudget.execReplyBudgetStats().activeStreams).toBe(0);
});

test('streamed: a client gone before the reply arrives stops it at the host', async () => {
  setStreamedOrg(192);
  beforeAnswer = () => Bun.sleep(300);
  guestReply = () => CHECKED_64;
  const res = await execStreamed('sleep 100; base64 < /tmp/f');
  expect(res.status).toBe(200);
  await res.body!.cancel(); // the client goes away while the command still runs
  expect(await until(() => replyBudget.execReplyBudgetStats().started >= 1)).toBe(true);
  expect(await until(() => replyBudget.execReplyBudgetStats().activeStreams === 0)).toBe(true);
  expect(await until(() => abandoned.length === 1)).toBe(true);
}, 15000);

test('streamed: a large reply invalid from its start is exec_reply_invalid in the 200 body', async () => {
  setStreamedOrg(192);
  guestReply = () => { const r = stdoutReply(20 * MiB); r.set(new TextEncoder().encode('{"x":{"y":1},'), 0); return r; };
  const res = await execStreamed('sleep 100; base64 < /tmp/f');
  expect(res.status).toBe(200);
  const body = JSON.parse(await res.text());
  expect(body.code).toBe('exec_reply_invalid');
  expect(body.result).toBeUndefined();
});

test('streamed: with the org at its 8, a large reply is exec_output_busy in the 200 body, saying the command ran', async () => {
  setStreamedOrg(192);
  const held = Array.from({ length: 8 }, () => replyBudget.takeLargeStream(ORG));
  guestReply = () => CHECKED_64;
  const res = await execStreamed('sleep 100; base64 < /tmp/f');
  expect(res.status).toBe(200);
  const body = JSON.parse(await res.text());
  expect(body).toMatchObject(BUSY_ORG);
  expect(body.result).toBeUndefined();
  expect(await until(() => abandoned.length === 1)).toBe(true);
  for (const r of held) r();
}, 30000);

test('streamed: over the org\'s cap is output_too_large with that cap, in the 200 body', async () => {
  setStreamedOrg(20);
  guestReply = () => stdoutReply(25_000_000);
  const res = await execStreamed('sleep 100; base64 < /tmp/f');
  expect(res.status).toBe(200);
  const body = JSON.parse(await res.text());
  expect(body.code).toBe('output_too_large');
  expect(body.max_bytes).toBe(20 * MiB);
});

test('streamed: a client that stops reading the large reply is cut too, and the host stops', async () => {
  setStreamedOrg(192);
  guestReply = () => CHECKED_64;
  const res = await execStreamed('sleep 100; base64 < /tmp/f');
  const r = res.body!.getReader();
  // Read past the keepalive spaces into the reply, then stop.
  for (;;) { const { value } = await r.read(); if (value && value.some((b: number) => b !== 0x20)) break; }
  expect(await until(() => replyBudget.execReplyBudgetStats().activeStreams === 0, 6000)).toBe(true);
  expect(await until(() => abandoned.length === 1, 6000)).toBe(true);
  await expect((async () => { for (;;) { const { done } = await r.read(); if (done) return 'done'; } })()).rejects.toThrow();
}, 15000);

test('streamed: the drain cuts a large reply that is still going out, so a deploy never waits on it', async () => {
  setStreamedOrg(192);
  guestReply = () => CHECKED_64;
  const res = await execStreamed('sleep 100; base64 < /tmp/f');
  const r = res.body!.getReader();
  let body = 0;
  let called = false;
  try {
    let cut: unknown = null;
    try {
      for (;;) {
        const { value, done } = await r.read();
        if (done) break;
        if (value && value.some((b: number) => b !== 0x20)) body += value.length;
        if (body >= 2 * MiB && !called) { called = true; finishStreams(); }
        await Bun.sleep(5);
      }
    } catch (e) { cut = e; }
    expect(cut).not.toBeNull();
    expect(body).toBeLessThan(64 * MiB);
    expect(streamHolds()).toBe(0);
    expect(await until(() => replyBudget.execReplyBudgetStats().activeStreams === 0, 2000)).toBe(true);
    expect(await until(() => abandoned.length === 1, 2000)).toBe(true);
  } finally {
    _resetStreamHoldsForTests();
  }
}, 15000);

test('a synchronous large reply is a stream the drain waits for, and cuts when it asks', async () => {
  setOrgMiB(192);
  guestReply = () => CHECKED_64;
  const res = await request('base64 < /tmp/f');
  expect(res.status).toBe(200);
  const r = res.body!.getReader();
  await r.read();
  try {
    expect(streamHolds()).toBe(1);   // the drain sees it (it returned at once with this open before)
    finishStreams();
    let cut: unknown = null;
    try { for (;;) { const { done } = await r.read(); if (done) break; } } catch (e) { cut = e; }
    expect(cut).not.toBeNull();
    expect(streamHolds()).toBe(0);
    expect(await until(() => replyBudget.execReplyBudgetStats().activeStreams === 0, 2000)).toBe(true);
    expect(await until(() => abandoned.length === 1, 2000)).toBe(true);
  } finally {
    _resetStreamHoldsForTests();
  }
}, 15000);
