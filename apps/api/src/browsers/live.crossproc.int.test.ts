// The handoff lock across control-plane processes. A handoff is known at once only on the process
// that starts it; every other one reads it from region_state on its next poll and acks the read
// (liveRelay.ts). Here the agent's CDP connection is on a second process (live.crossproc.fixture.ts,
// polling this database) and the person's control link on this one, which starts the handoff with
// the real writes (live.ts insertHandoff, openHandoffInput). The person types the moment the link
// is attached: the input waits until the other process's ack shows a read that began after the
// write (or input_at), and by then that process holds the agent. No frame captured after the input
// went through, and no console message of the typing, reaches the agent: with a healthy database,
// with region_state locked for 3.5 s after the write (no fence: the other process acks late), with
// every poll statement's answer 2.5 s late, and on a process that starts cold during a stall. The
// ack verdict itself is checked on real rows, and a process that went idle, or was shut down with
// SIGTERM (its relay retired), holds no input.
// PT_LIVE_XP_RUNS repeats the healthy run; the healthy runs' input latency is summed up at the end.
// Needs DATABASE_URL (region_state) and a Chromium (PT_TEST_CHROME, or Playwright's cache).

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS } from './image';
import { forwardSandboxProxyMessage } from '../sandboxProxy';
import { prepareGuestWebSocket } from '../../../edge/src/guestWebSocket';
import { _test, cdpMessage, tagCdpSocket } from './liveRelay';
import { _test as fitExec } from './fitWindow';
import { DB_TIME, expireHandoffs, HANDOFF_POLL_MS, handoffKey, insertHandoff, openHandoffInput, pollHandoffs, type HandoffRecord, type LiveClaims } from './live';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  for (const cache of [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), '.cache/ms-playwright'), '/opt/pt/ms-playwright']) {
    if (!cache || !existsSync(cache)) continue;
    for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
      const p = join(cache, d, 'chrome-linux64/chrome');
      if (existsSync(p)) return p;
    }
  }
  return null;
}
const chrome = findChrome();
const hasDb = !!process.env.DATABASE_URL;
const run = !!chrome && hasDb;
const { db } = hasDb ? await import('../db/client') : { db: null as never };
const RUNS = Math.max(1, Number(process.env.PT_LIVE_XP_RUNS ?? 1));
const rowsOf = (r: unknown) => (Array.isArray(r) ? r : ((r as { rows?: unknown[] })?.rows ?? [])) as any[];
const ACK = 'browser.live.ack.';
/** Every healthy run: from the person's input to the guest, and from the handoff's write to the guest. */
const latencies: { sent: number; written: number }[] = [];

// A page whose typing it logs to the console, and that keeps repainting (screencast frames).
const TYPED = `<title>typed</title><input id=pw autofocus><script>onload=()=>pw.focus();pw.oninput=()=>console.log('typed:'+pw.value);`
  + `let n=0;setInterval(()=>{document.body.style.background=(n++%2)?'#123':'#321'},100)</script>`;
const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(TYPED, { headers: { 'content-type': 'text/html' } }) });

const procs: import('bun').Subprocess[] = [];
const dirs: string[] = [];
let guestPort = 0;
/** When this process's relay sent the person's first input on to the guest. */
let firstInputAt = 0;

// This process, as far as the person's socket goes (live.e2e.test.ts has the same gateway).
const cp = Bun.serve<any>({
  port: 0, hostname: '127.0.0.1',
  async fetch(req, srv) {
    const q = new URL(req.url).searchParams;
    const sbx = q.get('sbx')!;
    const data: any = { kind: 'sandbox-proxy', sbxId: sbx, previewPort: 3000, pendingFromClient: [], pendingBytes: 0 };
    const link: LiveClaims = { s: sbx, b: 'brw_XP', o: 'org_xp', m: 'control', k: 'lvl_XP', g: 0, x: Math.floor(Date.now() / 1000) + 600, h: q.get('h')! };
    await tagCdpSocket(data, link);
    data.prepared = await prepareGuestWebSocket({ hostname: '127.0.0.1', port: guestPort, pathAndQs: '/', headers: {} },
      { maxMessageBytes: 64 << 20, pendingBufferBytes: 16 << 20 }, { log: () => {} });
    return srv.upgrade(req, { data }) ? undefined : new Response('no upgrade', { status: 400 });
  },
  websocket: {
    open(ws) {
      ws.data.prepared.attach(ws.data.wrapClient?.(ws) ?? ws);
      const up = ws.data.upstream;
      const send = up.send.bind(up);
      up.send = (m: string) => { if (!firstInputAt && String(m).includes('"Input.')) firstInputAt = Date.now(); return send(m); };
    },
    message(ws, m) { if (!cdpMessage(ws as any, m as string)) forwardSandboxProxyMessage(ws as any, m as string); },
    drain(ws) { ws.data.prepared?.drain(); },
    close(ws) { try { ws.data.prepared?.close(1000, 'client closed'); } catch { /* gone */ } },
  },
});

beforeAll(async () => {
  // This process polls and acks as every control plane does. Its own ack is never waited for: it
  // knows the handoffs it starts at once.
  _test.setPolling(true);
  if (!run) return;
  const port = 21000 + Math.floor(Math.random() * 5000) * 2;
  const profile = mkdtempSync(join(tmpdir(), 'pt-live-xp-'));
  dirs.push(profile);
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port + 1}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  procs.push(Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS} about:blank`], { stdout: 'ignore', stderr: 'ignore' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'guest/cdp-proxy.cjs')], {
    env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(port + 1), PT_PROXY_HOST: '127.0.0.1',
      PT_CDP_FILTER_FILE: join(profile, 'no-filter-here.cjs'), PT_CDP_DOWNLOAD_DIR: join(profile, 'downloads') } as Record<string, string>,
    stdout: 'ignore', stderr: 'ignore',
  }));
  for (let i = 0; i < 100; i++) {
    await Bun.sleep(100);
    if (await fetch(`http://127.0.0.1:${port + 1}/json/version`).then((r) => r.ok, () => false)) break;
  }
  guestPort = port;
});
afterAll(async () => {
  if (latencies.length) {
    const q = (xs: number[], p: number) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))]!;
    const sent = latencies.map((l) => l.sent).sort((x, y) => x - y);
    const written = latencies.map((l) => l.written).sort((x, y) => x - y);
    console.log(`[live xp] healthy runs ${latencies.length}: the person's input reached the guest (ms after it was sent) min ${sent[0]} p50 ${q(sent, 0.5)} `
      + `p90 ${q(sent, 0.9)} max ${sent.at(-1)}; (ms after the write) min ${written[0]} p50 ${q(written, 0.5)} p90 ${q(written, 0.9)} max ${written.at(-1)}`);
    console.log(`[live xp] healthy latencies, ms after the input was sent: ${JSON.stringify(sent)}`);
  }
  // Chromium writes its profile until it is gone: the directory goes after it.
  for (const p of procs) p.kill(9);
  await Promise.all(procs.map((p) => p.exited));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  site.stop(true); cp.stop(true); _test.reset();
  if (hasDb) await db.execute(sql`DELETE FROM region_state WHERE key LIKE ${`${ACK}%`}`).catch(() => null);
});

type Msg = { id?: number; method?: string; params?: any; result?: any; error?: any; sessionId?: string };
/** Why an agent's command was refused: a CDP error, or for its script (Runtime.evaluate, callFunctionOn)
 *  the exception it is answered as throwing (liveScope.ts thrownAnswer, #4029). */
const refusal = (r: Msg): string | undefined => r.error?.message ?? r.result?.exceptionDetails?.text;
async function cdp(url: string, onEvent: (m: Msg) => void = () => {}) {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = () => j(new Error('no connection')); });
  let id = 0;
  const pend = new Map<number, (m: Msg) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)) as Msg; if (x.id) pend.get(x.id)?.(x); else onEvent(x); };
  const call = (method: string, params: object = {}, sessionId?: string) => new Promise<Msg>((r) => {
    const i = ++id; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return { call, close: () => w.close() };
}

/** The second process: its port, its ack row, and every line it printed with this process's clock at arrival. */
async function otherProcess(env: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, 'run', join(import.meta.dir, 'live.crossproc.fixture.ts')], {
    env: { ...process.env, GUEST_PORT: String(guestPort), ...env }, stdout: 'pipe', stderr: 'inherit',
  });
  procs.push(proc);
  const lines: string[] = [];
  let ready: (port: number) => void = () => {};
  const port = new Promise<number>((r) => { ready = r; });
  void (async () => {
    let buf = '';
    for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
      buf += new TextDecoder().decode(chunk);
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        lines.push(line);
        if (line.startsWith('READY ')) ready(Number(line.slice(6)));
      }
    }
  })();
  const at = (prefix: string) => { const l = lines.find((x) => x.startsWith(prefix)); return l ? Number(l.split(' ').at(-1)) : NaN; };
  const p = await Promise.race([port, Bun.sleep(15_000).then(() => { throw new Error('the second process did not start'); })]);
  const ackKey = lines.find((l) => l.startsWith('ACKKEY '))!.slice('ACKKEY '.length);
  /** Gone, and its ack row with it. A killed process's fresh row would hold the next run's input
   *  until the row goes stale (STALE_ACK_MS), as a crashed control plane's would. */
  const stop = async () => { try { proc.kill(); } catch { /* gone */ } await proc.exited; await db.execute(sql`DELETE FROM region_state WHERE key = ${ackKey}`); };
  return { port: p, lines, proc, at, ackKey, stop };
}

/** region_state locked against every read and write for `ms`, on a connection of its own. */
async function lockRegionState(ms: number) {
  const c = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
  let locked: (t: number) => void = () => {};
  const lockedAt = new Promise<number>((r) => { locked = r; });
  const released = c.begin(async (tx) => {
    await tx`LOCK TABLE region_state IN ACCESS EXCLUSIVE MODE`;
    locked(Date.now());
    await Bun.sleep(ms);
  }).then(async () => { const t = Date.now(); await c.end(); return t; });
  return { lockedAt: await lockedAt, released };
}

const newSandbox = () => `sbx_01KXP${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 8).toUpperCase()}`;

/** The agent on the other process: a page on the test site, its own screencast acked as each frame
 *  arrives, Runtime on. Every frame (Chromium's capture time, arrival) and console message kept. */
async function agentAt(port: number, sbx: string) {
  const frames: { ts: number; at: number }[] = [];
  const logs: { text: string; at: number }[] = [];
  let ack: (sid: number) => void = () => {};
  const agent = await cdp(`ws://127.0.0.1:${port}/?sbx=${sbx}`, (e) => {
    if (e.method === 'Page.screencastFrame') { frames.push({ ts: e.params.metadata.timestamp * 1000, at: Date.now() }); ack(e.params.sessionId); }
    if (e.method === 'Runtime.consoleAPICalled') logs.push({ text: JSON.stringify(e.params.args), at: Date.now() });
  });
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: `http://127.0.0.1:${site.port}/` });
  const a = (await agent.call('Target.attachToTarget', { targetId, flatten: true })).result.sessionId as string;
  ack = (sid) => { void agent.call('Page.screencastFrameAck', { sessionId: sid }, a); };
  await agent.call('Runtime.enable', {}, a);
  await Bun.sleep(400);
  expect((await agent.call('Page.startScreencast', { format: 'jpeg', quality: 40, maxWidth: 400, maxHeight: 300 }, a)).error).toBeUndefined();
  return { agent, targetId, a, frames, logs };
}

/** A handoff on `sbx`, block "all", written as startHandoff writes it, and this process told at once. */
async function startHere(sbx: string, hid: string): Promise<HandoffRecord> {
  const now = Date.now();
  const rec: HandoffRecord = {
    id: hid, browser_id: 'brw_XP', org_id: 'org_xp', sandbox_id: sbx, status: 'active', block: 'all', instructions: null,
    link_id: 'lvl_XP', started_at: new Date(now).toISOString(), expires_at: new Date(now + 60_000).toISOString(), ended_at: null, note: null,
  };
  expect(await insertHandoff(rec)).toBe(true);
  const opened = await openHandoffInput(sbx, hid);
  expect(opened?.input_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  expect(opened?.written_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
  const started: HandoffRecord = { ...rec, ...opened! };
  _test.started(started);
  return started;
}

const cleanUp = async (sbx: string, rec?: HandoffRecord) => {
  await db.execute(sql`DELETE FROM region_state WHERE key = ${handoffKey(sbx)}`);
  if (rec) _test.ended({ ...rec, status: 'done' });
};

/**
 * One run: the other process (env), the agent on it, the handoff written here at a random point of
 * the other process's poll cycle, then `during` (a stall, say), and the person typing the moment
 * the link is attached. What reached the agent after the input went through.
 */
type During = (c: { rec: HandoffRecord; port: number; targetId: string; secret: string }) => Promise<unknown>;
async function personTypes(name: string, env: Record<string, string>, during: During = async () => {}, beforeWrite: (port: number) => Promise<unknown> = async () => {}) {
  const sbx = newSandbox(), hid = `hnd_XP${Date.now()}`, secret = `otp-xp-${Math.floor(Math.random() * 1e6)}`;
  const b = await otherProcess(env);
  const { agent, targetId, frames, logs } = await agentAt(b.port, sbx);
  await Bun.sleep(1000 + Math.random() * HANDOFF_POLL_MS);
  const before = frames.length;
  firstInputAt = 0;
  let rec: HandoffRecord | undefined;
  try {
    await beforeWrite(b.port);
    rec = await startHere(sbx, hid);
    const writtenAt = Date.now();
    const stall = during({ rec, port: b.port, targetId, secret });
    const person = await cdp(`ws://127.0.0.1:${cp.port}/?sbx=${sbx}&h=${hid}`);
    const s = (await person.call('Target.attachToTarget', { targetId, flatten: true })).result.sessionId as string;
    const sentAt = Date.now();
    const typed = await person.call('Input.insertText', { text: secret }, s);
    await Bun.sleep(1500);
    const extra = await stall;
    const doneAt = Date.now();
    const late = frames.filter((f) => f.ts >= firstInputAt && f.at <= doneAt);
    const leaked = logs.filter((l) => l.at <= doneAt && l.text.includes('typed:'));
    const rel = (t: number) => (Number.isFinite(t) && t ? `${t - writtenAt} ms` : 'never');
    const gatedAt = b.at(`GATE ${sbx} ${hid} `);
    // The other process's fence around the input: from its last FENCED before it to the UNFENCED after.
    const fenceLines = b.lines.filter((l) => /^(UN)?FENCED /.test(l)).map((l) => [l.startsWith('FENCED'), Number(l.split(' ')[1])] as const);
    const lastBefore = fenceLines.filter(([, t]) => t <= firstInputAt).at(-1);
    const fencedThen = lastBefore?.[0] ?? false;
    const fenceUp = fencedThen ? `fenced from ${rel(lastBefore![1])} to ${rel(fenceLines.find(([f, t]) => !f && t > firstInputAt)?.[1] ?? NaN)}` : 'not fenced at the input';
    // Fenced at any time after its first read landed (it starts fenced: it has not read yet).
    const everFenced = fenceLines.slice(1).some(([f]) => f);
    console.log(`[live xp] ${name}: written at 0; other process: held the agent for the handoff at ${rel(gatedAt)}, ${fenceUp}${everFenced ? '' : ', never fenced after its first read'}; `
      + `person sent input at ${rel(sentAt)}, it went through at ${rel(firstInputAt)} (${firstInputAt - sentAt} ms after it was sent; input_at ${rel(Date.parse(rec.input_at!))}); `
      + `agent frames before ${before}, captured after the input ${late.length}; typing logged to the agent ${leaked.length}`);
    expect(typed.error).toBeUndefined();
    expect(before).toBeGreaterThan(0);
    // Open at input_at at the latest (a timer: late by at most a loaded event loop).
    expect(firstInputAt).toBeLessThan(Date.parse(rec.input_at!) + 1000);
    // When the input went through, the other process held the agent: for the handoff, or fenced.
    expect(gatedAt < firstInputAt || fencedThen).toBe(true);
    expect(late).toEqual([]);
    expect(leaked).toEqual([]);
    person.close();
    return { b, sbx, hid, secret, frames, logs, extra, targetId, writtenAt, sentAt, everFenced, gatedAt };
  } finally {
    await cleanUp(sbx, rec);
    agent.close();
    await b.stop();
  }
}

test.skipIf(!hasDb)('the ack verdict on real rows: a read that began at or after the write, idle, or no write for STALE_ACK_MS lets input open, and so does the database\'s clock past input_at; anything else holds it', async () => {
  await db.execute(sql`DELETE FROM region_state WHERE key LIKE ${`${ACK}%`}`);
  const sbx = newSandbox(), hid = `hnd_XPV${Date.now()}`;
  const [t] = rowsOf(await db.execute(sql`SELECT ${DB_TIME('now()')} AS w, ${DB_TIME("now() - interval '1 microsecond'")} AS before,
                                                 ${DB_TIME("now() - interval '60 seconds'")} AS old, ${DB_TIME("now() + interval '1 hour'")} AS later,
                                                 ${DB_TIME("now() - interval '1 second'")} AS past`));
  const put = (key: string, value: object, agoMs = 0) => db.execute(sql`
    INSERT INTO region_state (key, value, updated_by, updated_at)
    VALUES (${key}, ${JSON.stringify(value)}::jsonb, 'test', now() - ${sql.raw(`interval '${agoMs} milliseconds'`)})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`);
  // The handoff's own row: written at t.w, its input_at an hour away.
  const handoffRow = (o: { input_at?: string; written_at?: string; status?: string; id?: string } = {}) =>
    put(handoffKey(sbx), { id: hid, status: 'active', sandbox_id: sbx, written_at: t.w, input_at: t.later, ...o });
  const allow = async () => (await _test.acksAllow(sbx, hid)).allow;
  try {
    await handoffRow();
    // This process's own row is not waited for: it knows the handoffs it holds input for.
    await put(_test.ackKey, { read_at: t.old, idle: false });
    expect(await allow()).toBe(true);
    // The row's own times come back with the verdict.
    expect(await _test.acksAllow(sbx, hid)).toEqual({ allow: true, writtenAt: t.w, inputAt: t.later, due: false, waitingOn: [] });
    // Another process whose last read began a microsecond before the write: held; at the write: open.
    await put(`${ACK}xp.a`, { read_at: t.before, idle: false });
    expect(await allow()).toBe(false);
    // The rows the check waits on are named, with their read and their age, for the hold's log line.
    const named = (await _test.acksAllow(sbx, hid)).waitingOn ?? [];
    expect(named).toHaveLength(1);
    expect(named[0]).toMatch(new RegExp(`^xp\\.a read ${t.before.replace(/[.+]/g, '\\$&')}, written \\d+ ms ago$`));
    await put(`${ACK}xp.a`, { read_at: t.w, idle: false });
    expect(await allow()).toBe(true);
    // A row written just now whose read is a minute old (written before a read, after a pause): held.
    await put(`${ACK}xp.b`, { read_at: t.old, idle: false });
    expect(await allow()).toBe(false);
    // Not written for a second less than STALE_ACK_MS: held; for STALE_ACK_MS: fenced or idle there.
    await put(`${ACK}xp.b`, { read_at: t.old, idle: false }, _test.STALE_ACK_MS - 1000);
    expect(await allow()).toBe(false);
    await put(`${ACK}xp.b`, { read_at: t.old, idle: false }, _test.STALE_ACK_MS + 50);
    expect(await allow()).toBe(true);
    // Idle (no CDP connection, lastReadAt cleared): open, however fresh.
    await put(`${ACK}xp.c`, { read_at: t.old, idle: true });
    expect(await allow()).toBe(true);
    // A process's first write, before its first read: held.
    await put(`${ACK}xp.d`, { idle: false });
    expect(await allow()).toBe(false);
    // The database's clock past input_at: open, whatever the acks say.
    await handoffRow({ input_at: t.past });
    expect(await allow()).toBe(true);
    // A row read before openHandoffInput wrote its times (input_at is the expiry): held.
    await handoffRow({ written_at: undefined as never, input_at: t.later });
    await put(`${ACK}xp.d`, { read_at: t.w, idle: false });
    expect(await allow()).toBe(false);
    // Another handoff on the row, or this one ended: never, and the check says it is gone.
    await handoffRow({ input_at: t.past, id: 'hnd_OTHER' });
    expect(await _test.acksAllow(sbx, hid)).toEqual({ allow: false, gone: true });
    await handoffRow({ input_at: t.past, status: 'done' });
    expect(await _test.acksAllow(sbx, hid)).toEqual({ allow: false, gone: true });
  } finally {
    await db.execute(sql`DELETE FROM region_state WHERE key LIKE ${`${ACK}%`} OR key = ${handoffKey(sbx)}`);
  }
});

test.skipIf(!hasDb)('a read counts on the database\'s clock: it must begin within ACK_GAP_MS of the ack time it is given; and the answer comes from the primary', async () => {
  const [t] = rowsOf(await db.execute(sql`SELECT ${DB_TIME(`now() - interval '${_test.ACK_GAP_MS - 600} milliseconds'`)} AS near,
                                                 ${DB_TIME(`now() - interval '${_test.ACK_GAP_MS + 100} milliseconds'`)} AS far`));
  const near = await pollHandoffs(db, { after: t.near, gapMs: _test.ACK_GAP_MS });
  expect(near.counts).toBe(true);
  expect(near.standby).toBe(false);
  expect((await pollHandoffs(db, { after: t.far, gapMs: _test.ACK_GAP_MS })).counts).toBe(false);
  expect((await pollHandoffs(db, { after: null, gapMs: _test.ACK_GAP_MS })).counts).toBe(false);
});

test.skipIf(!hasDb)('expiry is two statements for any number of handoffs (the fitted ones read, then one UPDATE), puts a fitted window back between them, and ends only the ones past their timeout', async () => {
  const at = Date.now();
  // The first past its timeout had a person's window fitted (live.ts markHandoffFitted); so had the last, not past it.
  const recs = Array.from({ length: 4 }, (_, i) => ({
    id: `hnd_XPEXP${at}${i}`, browser_id: 'brw_XP', org_id: 'org_xp', sandbox_id: `sbx_01KXPEXP${at}${i}`, status: 'active', block: 'all',
    instructions: null, link_id: 'lvl_XP', started_at: new Date(at - 120_000).toISOString(), ended_at: null, note: null,
    expires_at: new Date(i < 3 ? at - 1000 : at + 60_000).toISOString(), ...(i === 0 || i === 3 ? { fitted: true } : {}),
  })) as HandoffRecord[];
  const statements: string[] = [];
  const counted = { execute: (q: any) => { statements.push('x'); return db.execute(q); } };
  // The guest stood in for at its exec (fitWindow.ts): each restore it is asked for, in order with the statements.
  fitExec.setExec(async (_sbx, cmd) => {
    const [nonce, request] = cmd.slice(-2) as [string, string];
    const r = JSON.parse(request);
    statements.push(`${r.op} ${r.handoff}`);
    return { exit_code: 0, stdout: `fit ${nonce}: restored 1 window(s) of ${r.handoff} (pt-window-fit/v1)\n` };
  });
  try {
    for (const r of recs) await db.execute(sql`INSERT INTO region_state (key, value, updated_by) VALUES (${handoffKey(r.sandbox_id)}, ${JSON.stringify(r)}::jsonb, 'test')`);
    const ended = await expireHandoffs(recs.map((r) => r.sandbox_id), counted);
    // Read, the window back, then the UPDATE that lets the agent act; the fitted one not past its end untouched.
    expect(statements).toEqual(['x', `restore ${recs[0]!.id}`, 'x']);
    expect(ended.map((r) => r.id).sort()).toEqual(recs.slice(0, 3).map((r) => r.id).sort());
    expect(ended.every((r) => r.status === 'timeout')).toBe(true);
    const rows = rowsOf(await db.execute(sql`SELECT value->>'status' AS status FROM region_state WHERE key = ${handoffKey(recs[3]!.sandbox_id)}`));
    expect(rows[0].status).toBe('active');
  } finally {
    fitExec.setExec(null);
    for (const r of recs) await db.execute(sql`DELETE FROM region_state WHERE key = ${handoffKey(r.sandbox_id)}`);
  }
});

test.skipIf(!hasDb)('a new handoff keeps how the one before it ended on its row (previous), for a process that never read that end', async () => {
  const sbx = newSandbox(), now = Date.now();
  const rec = (id: string): HandoffRecord => ({
    id, browser_id: 'brw_XP', org_id: 'org_xp', sandbox_id: sbx, status: 'active', block: 'all', instructions: null, link_id: 'lvl_XP',
    started_at: new Date(now).toISOString(), expires_at: new Date(now + 60_000).toISOString(), ended_at: null, note: null,
  });
  try {
    expect(await insertHandoff(rec('hnd_XPPREV1'))).toBe(true);
    await db.execute(sql`UPDATE region_state SET value = value || ${JSON.stringify({ status: 'failed', note: 'no code', ended_at: '2026-12-04T10:00:00.000Z' })}::jsonb
                         WHERE key = ${handoffKey(sbx)}`);
    expect(await insertHandoff(rec('hnd_XPPREV2'))).toBe(true);
    const [row] = rowsOf(await db.execute(sql`SELECT value FROM region_state WHERE key = ${handoffKey(sbx)}`));
    const v = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
    expect(v.id).toBe('hnd_XPPREV2');
    expect(v.previous).toEqual({ id: 'hnd_XPPREV1', status: 'failed', note: 'no code', ended_at: '2026-12-04T10:00:00.000Z' });
  } finally {
    await db.execute(sql`DELETE FROM region_state WHERE key = ${handoffKey(sbx)}`);
  }
});

test.skipIf(!hasDb)('a request pool full of slow statements and an expired handoff: the poll never waits on either, and this process is never fenced', async () => {
  const dbc = await import('../db/client');
  const sid = newSandbox();
  const past = new Date(Date.now() - 60_000).toISOString();
  const rec = { id: `hnd_XPPOOL${Date.now()}`, browser_id: 'brw_XP', org_id: 'org_xp', sandbox_id: sid, status: 'active', block: 'all',
    instructions: null, link_id: 'lvl_XP', started_at: past, expires_at: past, ended_at: null, note: null, input_at: past };
  await db.execute(sql`INSERT INTO region_state (key, value, updated_by) VALUES (${handoffKey(sid)}, ${JSON.stringify(rec)}::jsonb, 'test')`);
  // The request pool, full: every connection in a 10 s statement (one round: the pool's size, as
  // PT_DB_POOL_MAX sets it, 8 by default), so anything on it waits past FENCE_AFTER_MS.
  const raw = dbc.sql as any;
  const sleepers = Array.from({ length: Number(process.env.PT_DB_POOL_MAX ?? 8) }, () => raw`select pg_sleep(10)`.catch(() => null));
  try {
    await Bun.sleep(300);
    const t0 = Date.now();
    const slowest: number[] = [];
    // A poll a second, as the timer runs them, past FENCE_AFTER_MS.
    while (Date.now() - t0 < _test.FENCE_AFTER_MS + 1000) {
      const before = _test.lastReadAt(), p0 = Date.now();
      await Promise.race([_test.pollOnce(), Bun.sleep(1500)]);
      slowest.push(Date.now() - p0);
      expect(_test.lastReadAt()).toBeGreaterThan(before);
      expect(_test.fenced()).toBe(false);
      await Bun.sleep(1000 - (Date.now() - p0) % 1000);
    }
    console.log(`[live xp] request pool full for ${Date.now() - t0} ms with an expired handoff: ${slowest.length} polls, the slowest ${Math.max(...slowest)} ms; never fenced`);
    expect(Math.max(...slowest)).toBeLessThan(1000);
  } finally {
    await Promise.all(sleepers);
    await Promise.race([_test.tidied(), Bun.sleep(5000)]);
    await db.execute(sql`DELETE FROM region_state WHERE key = ${handoffKey(sid)}`);
  }
}, 45_000);

test.skipIf(!run)('a healthy database: the other process reads and acks the handoff before the person\'s input goes through, about a second after the write', async () => {
  for (let i = 0; i < RUNS; i++) {
    const r = await personTypes(`healthy ${i + 1}/${RUNS}`, {});
    latencies.push({ sent: firstInputAt - r.sentAt, written: firstInputAt - r.writtenAt });
    expect(r.everFenced).toBe(false);
  }
}, 30_000 * RUNS);

test.skipIf(!run)('region_state locked from just after the write for 3.5 s: the input waits for the other process\'s ack, which lands after the lock; nothing is fenced', async () => {
  // The lock is taken just after the write; the other process polls at a random point of its cycle. When
  // its poll lands in between (CI 12-04: read at 13 ms, lock at 29 ms), it reads and acks before the lock,
  // and the input rightly opens then: personTypes has checked that every attempt held the agent first and
  // leaked nothing. That attempt does not test the lock, so the case runs again, at most 4 times.
  for (let attempt = 1; ; attempt++) {
    const r = await personTypes('locked 3.5 s', {}, async () => {
      const lock = await lockRegionState(3500);
      return { lockedAt: lock.lockedAt, releasedAt: await lock.released };
    });
    const x = r.extra as { lockedAt: number; releasedAt: number };
    // A stall well under FENCE_AFTER_MS holds no agent: the other process was never fenced.
    expect(r.everFenced).toBe(false);
    if (r.gatedAt < x.lockedAt && attempt < 4) {
      console.log(`[live xp] locked 3.5 s, attempt ${attempt}: the other process read the handoff at ${r.gatedAt - r.writtenAt} ms, before the lock at ${x.lockedAt - r.writtenAt} ms; again`);
      continue;
    }
    console.log(`[live xp] locked 3.5 s: lock from ${x.lockedAt - r.writtenAt} to ${x.releasedAt - r.writtenAt} ms; the input went through ${firstInputAt - x.releasedAt} ms after it`);
    expect(r.gatedAt).toBeGreaterThanOrEqual(x.lockedAt);
    expect(x.releasedAt - x.lockedAt).toBeGreaterThanOrEqual(3400);
    expect(firstInputAt).toBeGreaterThan(x.releasedAt);
    break;
  }
}, 160_000);

test.skipIf(!run)('the poll\'s answers landing 2.5 s late from just before the write: the other process holds the agent before the input goes through', async () => {
  await personTypes('slow poll', {}, async () => {}, async (port) => { await fetch(`http://127.0.0.1:${port}/slow?ms=2500`); });
}, 40_000);

test.skipIf(!run)('a process that went idle (its last CDP connection closed) holds no handoff\'s input, and reads before its next agent goes unheld', async () => {
  const b = await otherProcess();
  const sbx = newSandbox(), hid = `hnd_XPIDLE${Date.now()}`;
  let rec: HandoffRecord | undefined;
  try {
    const { agent, targetId } = await agentAt(b.port, sbx);
    agent.close();
    // Its timer sees no connection on its next tick, clears lastReadAt and writes `idle`.
    let idle = false;
    for (let i = 0; i < 40 && !idle; i++) {
      await Bun.sleep(100);
      const [row] = rowsOf(await db.execute(sql`SELECT value->>'idle' AS idle FROM region_state WHERE key = ${b.ackKey}`));
      idle = row?.idle === 'true';
    }
    expect(idle).toBe(true);
    rec = await startHere(sbx, hid);
    const writtenAt = Date.now();
    firstInputAt = 0;
    const person = await cdp(`ws://127.0.0.1:${cp.port}/?sbx=${sbx}&h=${hid}`);
    const s = (await person.call('Target.attachToTarget', { targetId, flatten: true })).result.sessionId as string;
    const sentAt = Date.now();
    expect((await person.call('Input.insertText', { text: 'idle' }, s)).error).toBeUndefined();
    console.log(`[live xp] idle process: the person's input went through ${firstInputAt - sentAt} ms after it was sent (${firstInputAt - writtenAt} ms after the write)`);
    expect(firstInputAt - sentAt).toBeLessThan(1000);
    // Its next agent connection waits for a read (its row written first), as at a cold start: held for the handoff.
    const again = await cdp(`ws://127.0.0.1:${b.port}/?sbx=${sbx}`);
    const a2 = (await again.call('Target.attachToTarget', { targetId, flatten: true })).result.sessionId as string;
    expect(refusal(await again.call('Runtime.evaluate', { expression: '1', returnByValue: true }, a2))).toContain(`a person has control of this browser (handoff ${hid})`);
    again.close(); person.close();
  } finally {
    await cleanUp(sbx, rec);
    await b.stop();
  }
}, 30_000);

test.skipIf(!run)('a process shut down by SIGTERM (its relay retired, as gracefulShutdown does) says idle: a handoff started after holds no input for it', async () => {
  const b = await otherProcess();
  const sbx = newSandbox(), hid = `hnd_XPTERM${Date.now()}`;
  let rec: HandoffRecord | undefined;
  const { agent, targetId } = await agentAt(b.port, sbx);
  try {
    // SIGTERM with its agent still connected.
    b.proc.kill('SIGTERM');
    await b.proc.exited;
    const [row] = rowsOf(await db.execute(sql`SELECT value->>'idle' AS idle FROM region_state WHERE key = ${b.ackKey}`));
    expect(b.lines.some((l) => l.startsWith('RETIRED true '))).toBe(true);
    expect(row?.idle).toBe('true');
    rec = await startHere(sbx, hid);
    firstInputAt = 0;
    const person = await cdp(`ws://127.0.0.1:${cp.port}/?sbx=${sbx}&h=${hid}`);
    const s = (await person.call('Target.attachToTarget', { targetId, flatten: true })).result.sessionId as string;
    const sentAt = Date.now();
    expect((await person.call('Input.insertText', { text: 'term' }, s)).error).toBeUndefined();
    console.log(`[live xp] SIGTERM: the process wrote idle (${b.lines.find((l) => l.startsWith('RETIRED '))}); the person's input went through ${firstInputAt - sentAt} ms after it was sent`);
    expect(firstInputAt - sentAt).toBeLessThan(1000);
    person.close();
  } finally {
    agent.close();
    await cleanUp(sbx, rec);
    await b.stop();
  }
}, 30_000);

test.skipIf(!run)('a process that starts cold during a stall opens the agent held: no read of the page the person typed into, no screenshot', async () => {
  const sbx = newSandbox(), hid = `hnd_XPCOLD${Date.now()}`, secret = `otp-cold-${Math.floor(Math.random() * 1e6)}`;
  // The page, and the handoff with the person's code typed in, before the stall.
  const opener = await otherProcess();
  const setup = await cdp(`ws://127.0.0.1:${opener.port}/?sbx=${sbx}`);
  const { result: { targetId } } = await setup.call('Target.createTarget', { url: `http://127.0.0.1:${site.port}/` });
  setup.close();
  await opener.stop();
  let rec: HandoffRecord | undefined;
  try {
    rec = await startHere(sbx, hid);
    const person = await cdp(`ws://127.0.0.1:${cp.port}/?sbx=${sbx}&h=${hid}`);
    const s = (await person.call('Target.attachToTarget', { targetId, flatten: true })).result.sessionId as string;
    expect((await person.call('Input.insertText', { text: secret }, s)).error).toBeUndefined();
    // The stall, and a process that has never read starting in it. Its agent's commands wait 300 ms
    // each for a first read (liveRelay AGENT_WAIT_MS is 5 s), so all of them meet the stall itself
    // and are refused as fenced, not held by a read that landed after it.
    const lock = await lockRegionState(6000);
    const b = await otherProcess({ AGENT_WAIT_MS: '300' });
    const t0 = Date.now();
    const agent = await cdp(`ws://127.0.0.1:${b.port}/?sbx=${sbx}`);
    const openedMs = Date.now() - t0;
    const a = (await agent.call('Target.attachToTarget', { targetId, flatten: true })).result?.sessionId as string;
    const tries = async () => [
      await agent.call('Runtime.evaluate', { expression: 'document.getElementById("pw").value', returnByValue: true }, a),
      await agent.call('Page.captureScreenshot', { format: 'png' }, a),
      await agent.call('DOM.getDocument', { depth: -1 }, a),
    ];
    const stalled = await tries();
    const releasedAt = await lock.released;
    // Its first read lands once the lock goes: from then on the handoff holds the agent as itself.
    for (let i = 0; i < 50 && !b.lines.some((l) => l.startsWith(`GATE ${sbx} ${hid} `)); i++) await Bun.sleep(100);
    const after = await tries();
    console.log(`[live xp] cold during a stall: agent connected in ${openedMs} ms (fenced at ${b.at('FENCED ') - t0} ms), attach ${a ? 'kept' : 'refused'}; `
      + `during the stall ${stalled.filter((r) => refusal(r)).length}/3 refused (${String(refusal(stalled[0])).slice(0, 120)}...); `
      + `read the handoff ${b.at(`GATE ${sbx} ${hid} `) - releasedAt} ms after the lock went; then ${after.filter((r) => refusal(r)).length}/3 refused`);
    expect(a).toBeDefined();
    expect(stalled.every((r) => refusal(r)?.includes('cannot rule out that a person has control of this browser'))).toBe(true);
    expect(after.every((r) => refusal(r)?.includes(`a person has control of this browser (handoff ${hid})`))).toBe(true);
    expect(JSON.stringify([...stalled, ...after])).not.toContain(secret);
    agent.close(); person.close(); await b.stop();
  } finally {
    await cleanUp(sbx, rec);
  }
}, 40_000);
