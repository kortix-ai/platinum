// The telemetry process as a program of its own, a real store, and real reads over VMs' sockets: what an app printed is
// found in the store after its VM is gone, once, also when the process was killed or the store away in between.
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DAY, KiB, SPOOL } from './limits';
import { LOG_TARGETS, LOG_TARGET_SECRETS, type TargetAnswer, type TargetList, type TargetSecrets } from './logExport';
import type { FeedVm } from './logReader';
import { progressOf } from './logStore';
import { LAST_LINES, LOG_FEED, type LastLines, type LogFeed, type LogFeedAnswer } from './logs';
import { type TestStore, haveStore, storeTest, testStore } from './testStore';

setDefaultTimeout(55_000);
const root = mkdtempSync(join(tmpdir(), 'logs-'));
const SECRET = 'swordfish-of-the-app';
let store: TestStore, away: boolean | 'silent' = false, door: ReturnType<typeof Bun.serve>;
beforeAll(async () => {
  if (!haveStore) return;
  store = await testStore();
  // The way to the store, which can be shut.
  const to = new URL(store.writeUrl);
  door = Bun.serve({ port: 0, idleTimeout: 60, fetch: async (req) => {
    const u = new URL(req.url);
    // It takes nothing. What it is asked it never answers, and nor does it anything while silent.
    if (away) { if (away === 'silent' || !u.searchParams.has('query')) await Bun.sleep(30_000); return new Response('no', { status: 503 }); }
    u.protocol = to.protocol; u.host = to.host;
    const r = await fetch(u, { method: req.method, headers: req.headers, body: await req.arrayBuffer() });
    const headers = new Headers(r.headers);
    // It was unpacked on the way in.
    headers.delete('content-encoding'); headers.delete('content-length');
    return new Response(await r.arrayBuffer(), { status: r.status, headers });
  } });
});
afterEach(async () => { away = false; for (const p of running.splice(0)) { p.child.kill('SIGKILL'); await p.child.exited; } });
afterAll(async () => { door?.stop(true); await store?.stop(); rmSync(root, { recursive: true, force: true }); });

/** A VM's guest agent on its socket, with the log file and the boot it is in. */
class Vm {
  file = Buffer.alloc(0); boot: string = crypto.randomUUID();
  readonly f: FeedVm;
  private sock: { stop(force?: boolean): void };
  constructor(sandbox: string, org: string, app: string, release = 1) {
    this.f = { sandbox, host: null, org, app, release, deployment: `dpl_${sandbox}`, started: '1' };
    mkdirSync(join(root, 'vms', sandbox), { recursive: true });
    const self = this;
    const send = (s: Bun.Socket<{ open: boolean; rest: Buffer | null }>) => { const b = s.data.rest; if (!b) return; const n = s.write(b); if (n < b.length) { s.data.rest = b.subarray(n); return; } s.data.rest = null; s.end(); };
    this.sock = Bun.listen<{ open: boolean; rest: Buffer | null }>({ unix: join(root, 'vms', sandbox, 'vsock.sock'), socket: {
      open(s) { s.data = { open: false, rest: null }; },
      data(s, d) {
        if (!s.data.open) { s.data.open = true; s.write('OK 1\n'); d = d.subarray(d.indexOf(10) + 1); if (!d.length) return; }
        const q = JSON.parse(d.toString('utf8', 4)), boot = q.path.endsWith('boot_id');
        const bytes = boot ? Buffer.from(`${self.boot}\n`) : self.file.subarray(q.offset ?? 0, (q.offset ?? 0) + q.limit);
        const a = Buffer.from(JSON.stringify(boot ? { ok: true } : { ok: true, size: self.file.length, returned: bytes.length, eof: true })), h = Buffer.alloc(4);
        h.writeUInt32BE(a.length);
        s.data.rest = Buffer.concat([h, a, bytes]);
        send(s);
      },
      drain: send,
    } });
  }
  print(...lines: string[]): void { this.file = Buffer.concat([this.file, Buffer.from(lines.map((l) => `${l}\n`).join(''))]); }
  gone(): void { this.sock.stop(true); }
}

let boxes = 0;
class Box {
  child!: Bun.Subprocess<'ignore', 'pipe', 'inherit'>;
  readonly socket = join(root, `box${++boxes}.sock`);
  constructor(readonly dir = mkdtempSync(join(root, 'box-'))) {}
  /** `real`: with the waits it has in production, not the short ones of a test. */
  async up(real = false): Promise<this> {
    const to = new URL(store.writeUrl); to.host = `127.0.0.1:${door.port}`;
    this.child = Bun.spawn(['bun', join(import.meta.dir, 'logs.fixture.ts'), this.dir, this.socket, ...(real ? ['real'] : [])], { stdout: 'pipe', stderr: 'inherit', stdin: 'ignore', env: { ...process.env, PT_TELEMETRY_WRITE_URL: to.href, PT_VM_DATA_ROOT: join(root, 'vms') } });
    running.push(this);
    await until('the process', async () => existsSync(this.socket));
    return this;
  }
  async call<T>(name: string, body: unknown): Promise<T> { return await (await fetch(`http://telemetry/v1/call/${name}`, { unix: this.socket, method: 'POST', body: JSON.stringify(body) })).json() as T; }
  /** As the control plane's leader does it every few seconds. */
  async feed(...vms: Vm[]): Promise<void> {
    const list = vms.map((v) => v.f), { need } = await this.call<LogFeedAnswer>(LOG_FEED, { vms: list } satisfies LogFeed);
    if (need.length) await this.call(LOG_FEED, { vms: list, secrets: Object.fromEntries(need.map((d) => [d, [SECRET]])) } satisfies LogFeed);
  }
  /** Without a last word. */
  async kill(): Promise<void> { this.child.kill('SIGKILL'); await this.child.exited; running.splice(running.indexOf(this), 1); }
  async stop(): Promise<void> { this.child.kill('SIGTERM'); await this.child.exited; running.splice(running.indexOf(this), 1); }
  waiting(): number { return readdirSync(join(this.dir, 'spool', 'logs')).length; }
}
const running: Box[] = [];
const until = async (what: string, ok: () => Promise<boolean>) => { for (const t = Date.now(); !await ok(); await Bun.sleep(100)) if (Date.now() - t > 15_000) throw new Error(`waited in vain for ${what}`); };
/** As a page reads them: each line once, by its place. */
const lines = async (app: string): Promise<string[]> =>
  (await store.rows(`SELECT any(line) AS line FROM app_logs WHERE app_id = '${app}' AND source = 'app' GROUP BY sandbox_id, boot, pos, event_key ORDER BY sandbox_id, boot, pos`)).map((r) => r.line);
const everyFile = (dir: string): string => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => { const b = readFileSync(join(f.parentPath, f.name)); const at = b.indexOf(Buffer.from([0x1f, 0x8b])); return b.toString('latin1') + (at < 0 ? '' : Buffer.from(Bun.gunzipSync(new Uint8Array(b.subarray(at)))).toString()); }).join('\n');

storeTest('what an app printed is in the store after its VM is gone, masked, under its own org, and once', async () => {
  const p = await new Box().up(), a = new Vm('sbx_a', 'org_a', 'app_a', 7), b = new Vm('sbx_b', 'org_b', 'app_b');
  // The old part of its log was given back to the disk, up to the middle of a line.
  b.file = Buffer.concat([Buffer.alloc(8192), Buffer.from('st of it\n')]);
  a.print('first', `key ${SECRET}`, '{"level":"error","msg":"tëxt ✓"}');
  b.print('of another org');
  await p.feed(a, b);
  await until('the lines', async () => (await lines('app_a')).length === 3 && (await lines('app_b')).length === 1);
  a.gone(); b.gone();
  const got = await lines('app_a');
  expect(got[0]).toBe('first');
  expect(got[1]).not.toContain('swordfish');
  expect(got[2]).toBe('{"level":"error","msg":"tëxt ✓"}');
  const rows = await store.rows(`SELECT org_id, release, sandbox_id, boot, toUInt32(pos) AS pos, level, source, cut_bytes FROM app_logs WHERE app_id = 'app_a' ORDER BY pos`);
  expect(rows).toHaveLength(3);
  expect(rows[2]).toEqual({ org_id: 'org_a', release: 7, sandbox_id: 'sbx_a', boot: a.boot, pos: 6 + 5 + SECRET.length, level: 'error', source: 'app', cut_bytes: 0 });
  // That they are stored is told once their file is gone, by the next process if this one ends before that.
  await until('an empty disk', async () => !p.waiting());
  await p.stop();
  // How far it is was written down for the next reader, and to no other org.
  expect(await progressOf(a.f, a.boot)).toEqual({ boot: a.boot, to: a.file.length, was: 0 });
  expect(await progressOf({ ...a.f, org: 'org_b' }, a.boot)).toEqual({ boot: a.boot, to: 0, was: 0 });
  const [used] = await store.rows(`SELECT sum(rows) AS n FROM app_usage FINAL WHERE app_id = 'app_a' AND signal = 'logs' AND reason = 'stored'`);
  expect(Number(used.n)).toBe(3);
  const [not] = await store.rows(`SELECT sum(bytes) AS n FROM app_usage FINAL WHERE org_id = 'org_b' AND app_id = 'app_b' AND signal = 'logs' AND reason = 'trimmed'`);
  expect(Number(not.n)).toBe(8192 + 9);
});

storeTest('a process that is killed, a store that is away and another box in its place lose no line and show none twice', async () => {
  const vm = new Vm('sbx_c', 'org_c', 'app_c'), one = await new Box().up(), all: string[] = [];
  const print = (k: number) => { const more = Array.from({ length: k }, (_, i) => `line ${all.length + i} ${SECRET}`); all.push(...more.map((l) => l.replace(SECRET, '••••••'))); vm.print(...more); };
  print(200);
  await one.feed(vm);
  await until('the first lines', async () => (await lines('app_c')).length === 200);
  // The store goes away: batches stay on this machine, and the reader goes on. Then the process is killed.
  away = true;
  print(200);
  await until('the next batch', async () => everyFile(one.dir).includes('line 399'));
  await one.kill();
  expect(everyFile(one.dir)).not.toContain('swordfish');
  const again = await new Box(one.dir).up();
  print(200);
  await again.feed(vm);
  await until('one more', async () => everyFile(one.dir).includes('line 599'));
  await again.kill();
  // Another box, with nothing of the first but what the store was told of it.
  away = false;
  const other = await new Box().up();
  await other.feed(vm);
  await until('all lines', async () => (await lines('app_c')).length === 600);
  const masked = await lines('app_c');
  expect(masked.map((l) => l.replace(/ \S+$/, ''))).toEqual(all.map((l) => l.replace(/ \S+$/, '')));
  expect(masked.join()).not.toContain('swordfish');
  // The first box comes back, and its batches with it.
  await new Box(one.dir).up();
  await until('the late batches', async () => one.waiting() === 0);
  expect(await lines('app_c')).toEqual(masked);
  expect(Number((await store.rows(`SELECT count() AS n FROM app_logs WHERE app_id = 'app_c'`))[0].n)).toBeGreaterThan(600);
  vm.gone();
});

// Also when it has been away for so long that a spool of its real size is more than half full of files.
for (const before of [0, SPOOL.logs.files / 2]) storeTest(`the last lines of a VM are on this machine's disk within three seconds, with the waits of production, a store that is away and ${before} files that wait for it`, async () => {
  let p = await new Box().up(true);
  const n = before ? 'l' : 'd', known = new Vm(`sbx_${n}`, `org_${n}`, `app_${n}`), fresh = new Vm(`sbx_${n}2`, `org_${n}`, `app_${n}2`), old: string[] = [];
  const { feed_age_ms: _, ...none } = (await p.call<any>('test-status', {})).logs;
  expect(none.vms).toBe(0);
  known.print('before');
  await until('the process to know what was used today', async () => (await p.call<any>('test-status', {})).process.accepting);
  await p.feed(known);
  await until('the first line', async () => (await lines(known.f.app)).length === 1);
  away = true;
  known.print('while it is away');
  await until('a batch that was refused', async () => (await p.call<any>('test-status', {})).process.lanes.logs.failing_since);
  if (before) {
    await p.stop();
    const dir = join(p.dir, 'spool', 'logs'), one = join(dir, readdirSync(dir)[0]!);
    for (let i = 0; i < before; i++) linkSync(one, old[i] = join(dir, `${String(1_000 + i).padStart(14, '0')}-old.seg`));
    p = await new Box(p.dir).up(true);
    await until('the process to know what was used today', async () => (await p.call<any>('test-status', {})).process.accepting);
    await until('a batch that was refused again', async () => (await p.call<any>('test-status', {})).process.lanes.logs.failing_since);
    await p.feed(known);
  }
  expect((await p.call<any>('test-status', {})).process.lanes.logs.files).toBeGreaterThan(before);
  // Its last read has to wait for a batch that lingers.
  known.print('waits in a batch');
  await until('a line that is read and not on the disk', async () => (await p.call<any>('test-status', {})).logs.unread_bytes > 0);
  known.print('Error: the last of it'); fresh.print('Error: it never came up');
  const took = await Promise.all([known, fresh].map(async (v) => {
    const at = Date.now(), { read } = await p.call<{ read: boolean }>(LAST_LINES, { vm: v.f, secrets: [SECRET], runs: true } satisfies LastLines);
    v.gone();
    return { read, ms: Date.now() - at };
  }));
  console.log(`last lines while the store is away and ${before} files wait: ${took.map((x) => `${x.ms} ms`).join(', ')}`);
  expect(took.map((x) => x.read)).toEqual([true, true]);
  expect(Math.max(...took.map((x) => x.ms))).toBeLessThan(3_000);
  // It is killed at once, and the store is back.
  await p.kill();
  for (const f of old) rmSync(f);
  const files = everyFile(p.dir);
  expect([files.includes('Error: the last of it'), files.includes('Error: it never came up')]).toEqual([true, true]);
  away = false;
  await new Box(p.dir).up();
  await until('the last lines', async () => (await lines(known.f.app)).length === 4 && (await lines(fresh.f.app)).length === 1);
});

storeTest('what an app printed is also sent to the place its owner named, masked, and each line of it through a kill, a stop and a receiver that is down', async () => {
  let status = 200;
  const got: string[] = [], to = Bun.serve({ port: 0, fetch: async (req) => {
    if (status === 200) got.push(...Buffer.from(Bun.gunzipSync(new Uint8Array(await req.arrayBuffer()))).toString().trimEnd().split('\n').map((l) => { const x = JSON.parse(l); return `${x.app} ${x.id}: ${x.message}`; }));
    return new Response('', { status });
  } });
  try {
    const vm = new Vm('sbx_x1', 'org_x', 'app_x'), other = new Vm('sbx_x2', 'org_y', 'app_y');
    const list: TargetList = { read: [1, 0], targets: [{ id: 'alt_x', org: 'org_x', app: null, format: 'jsonl', rev: 1, version: 'v1', change: '1', off: null }], names: { app_x: 'shop' }, ours: [] };
    let p = await new Box().up();
    const feed = async () => { const a = await p.call<TargetAnswer>(LOG_TARGETS, list); if (a.need.length) await p.call(LOG_TARGET_SECRETS, { ticket: a.ticket, targets: { alt_x: { version: 'v1', change: '1', off: null, to: { url: `http://127.0.0.1:${to.port}/`, headers: {} } } } } satisfies TargetSecrets); await p.feed(vm, other); return a.states[0]!; };
    await feed();
    vm.print('ready', `password ${SECRET} here`); other.print('not of this org');
    await until('the first lines there', async () => { await feed(); return got.length === 2; });
    expect(got[0]).toBe(`shop sbx_x1/${vm.boot}/0: ready`);
    expect(got[1]).toContain(': password ');
    expect(got.join()).not.toContain('swordfish');
    status = 503;
    vm.print('while it was down');
    await until('it waits on the disk', async () => { const s = await feed(); return s.status === 'failing' && s.waiting_bytes > 0; });
    await p.kill();
    status = 200;
    p = await new Box(p.dir).up();
    vm.print('after the kill');
    await until('both there', async () => { await feed(); return got.length >= 4; });
    vm.print('before the stop');
    await until('it was read', async () => { await feed(); return (await lines('app_x')).length === 5; });
    await p.stop();
    p = await new Box(p.dir).up();
    await until('the last one there', async () => { await feed(); return got.some((l) => l.endsWith('before the stop')); });
    // One can come twice, with the same id; none is missing.
    expect([...new Set(got)].map((l) => l.split(': ')[1])).toEqual(['ready', expect.stringMatching(/^password .* here$/), 'while it was down', 'after the kill', 'before the stop']);
  } finally { to.stop(true); }
});

storeTest('a log that was emptied, with an app that writes on at its old place after another box took over: each line is there', async () => {
  const vm = new Vm('sbx_h', 'org_h', 'app_h'), one = await new Box().up(), old = Array.from({ length: 1000 }, (_, i) => `line ${i}`);
  vm.print(...old);
  await one.feed(vm);
  await until('the first lines', async () => (await lines('app_h')).length === 1000);
  const at = vm.file.length;
  vm.file = Buffer.alloc(0);
  await until('the new file', async () => { await one.feed(vm); return (await progressOf(vm.f, vm.boot)).boot === `${vm.boot}.1`; });
  const told = await progressOf(vm.f, vm.boot);
  await one.kill();
  const two = await new Box().up();
  await two.feed(vm);
  await Bun.sleep(1_500);
  // Its length is back, and before the new line is nothing.
  vm.file = Buffer.alloc(at);
  vm.print('after one', 'after two');
  await until('the lines after', async () => { await two.feed(vm); return (await lines('app_h')).length === 1002; });
  expect((await lines('app_h')).slice(-2)).toEqual(['after one', 'after two']);
  expect(told).toEqual({ boot: `${vm.boot}.1`, to: 0, was: at });
  await two.stop();
  expect(await progressOf(vm.f, vm.boot)).toEqual({ boot: `${vm.boot}.1`, to: vm.file.length, was: 0 });
  vm.gone();
});

storeTest('lines that a day has no room for are counted, and the next day\'s are stored and are where the next reader goes on after', async () => {
  // Another box stored nearly all that this app may have today.
  await store.owner(`INSERT INTO app_usage (org_id, app_id, minute, writer, rows, bytes) VALUES ('org_i', 'app_i', '${new Date().toISOString().slice(0, 16)}:00', 'another.box', 1, ${DAY.logs.app.bytes - 800 * KiB})`);
  const p = await new Box().up(), vm = new Vm('sbx_i', 'org_i', 'app_i');
  // Their rows are longer than the reader reckons, because of the quotes: it hands on all of them, and not all fit.
  vm.print(...Array.from({ length: 1000 }, (_, i) => `${i} ${'"'.repeat(400)}`));
  await until('today\'s use', async () => (await p.call<any>('test-status', {})).process.accepting);
  await p.feed(vm);
  const out = async () => Number((await store.rows(`SELECT sum(rows) AS n FROM app_usage FINAL WHERE app_id = 'app_i' AND reason = 'app_day'`))[0].n);
  await until('what was left out', async () => await out() > 0);
  const kept = (await lines('app_i')).length;
  expect(kept).toBeGreaterThan(300);
  expect(kept + await out()).toBe(1000);
  await p.call('test-ahead', 86_400_000);
  vm.print('the next day');
  await until('the next day', async () => { await p.feed(vm); return (await lines('app_i')).length === kept + 1; });
  expect((await store.rows(`SELECT line FROM app_logs WHERE app_id = 'app_i' AND event_key = 'left_out:app_day'`)).map((x) => x.line)).toEqual([expect.stringMatching(/^platinum: [\d.]+ [KM]iB of lines are left out here: today's stored logs of this app are used up$/)]);
  await p.stop();
  expect(await progressOf(vm.f, vm.boot, undefined, Date.now() + 86_400_000)).toEqual({ boot: vm.boot, to: vm.file.length, was: 0 });
  vm.gone();
});

storeTest('a store that does not answer does not hold up a stop, and the next process goes on where this one was', async () => {
  const vm = new Vm('sbx_f', 'org_f', 'app_f'), one = await new Box().up();
  vm.print('one', 'two');
  await one.feed(vm);
  await until('the lines', async () => (await lines('app_f')).length === 2);
  away = 'silent';
  vm.print('three');
  await until('the next line', async () => everyFile(one.dir).includes('three'));
  const at = Date.now();
  await one.stop();
  // The unit gives it 15 s, and reporting errors has 2 of them.
  expect(Date.now() - at).toBeLessThan(8_000);
  away = false;
  vm.print('four');
  await (await new Box(one.dir).up()).feed(vm);
  await until('all lines', async () => (await lines('app_f')).length === 4);
  expect(Number((await store.rows(`SELECT count() AS n FROM app_logs WHERE app_id = 'app_f'`))[0].n)).toBe(4);
  vm.gone();
});

storeTest('the write login reads how far logs are, and no line', async () => {
  const { statement } = await import('./http');
  expect(await progressOf({ org: 'org_none', app: 'a', sandbox: 's' }, 'b')).toEqual({ boot: 'b', to: 0, was: 0 });
  await expect(statement(store.writeUrl, 'SELECT count() FROM app_logs', { timeoutMs: 5_000 })).rejects.toThrow('refused');
});
