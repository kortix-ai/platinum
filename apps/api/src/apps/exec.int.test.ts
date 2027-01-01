// POST /v1/apps/:id/exec against a real Postgres. The guest is stood in for by
// running the argv the route sends on this machine, so what a cwd or env does
// to a command is proven by a real sh and env(1): with busybox's too where the
// machine has one, the userland of small images.
// Run: bun test src/apps/exec.int.test.ts
import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { createServer } from 'net';
import { mkdtempSync, mkdirSync, existsSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';

process.env.PT_SECRETS_KEY ||= '0'.repeat(64);

type Exec = (id: string, cmd: string[], timeoutMs?: number) => Promise<any>;
const realInvm = { ...(await import('../invmAgent')) };
let guest: Exec | null = null;
const sent: string[][] = [];
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: (id: string, cmd: string[], t?: number) => (guest ? guest(id, cmd, t) : realInvm.execInvm(id, cmd, t)),
}));

const { appsRoute } = await import('../api/apps');
const { apiOnError } = await import('../apiOnError');
const { K, patchOrgOverride, resetConfig, setConfig } = await import('../config');
const { flushAudit } = await import('../audit');
const { MAX_EXEC_TIMEOUT_MS } = await import('../api/sandboxes');
const { enforceIdleStop } = await import('../reconciler');

const ACTOR = 'apps-exec-int-test';
const pg = intPg(2);
let org = '', other = '', off = '', tpl = '', host = '';
let auth: Record<string, unknown> = {};
const api = new Hono<{ Variables: { auth: any } }>();
api.use('*', async (c, next) => { c.set('auth', auth); await next(); });
api.route('/', appsRoute);
api.onError(apiOnError);
const as = (orgId: string, extra: Record<string, unknown> = {}) => { auth = { orgId, role: 'org', userId: null, apiKeyId: null, ...extra }; };
const call = async (method: string, path: string, body?: unknown) => {
  const r = await api.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() as any };
};

// The guest: run the argv here, in `root`, with PATH as `bin` puts it, and
// /bin/sh as that directory's sh, which is what it is in an image of that userland.
const root = mkdtempSync(join(tmpdir(), 'pt-app-exec-'));
let bin = '', ownFirst = false;
function runHere(): Exec {
  return async (_id, cmd) => {
    sent.push(cmd);
    try {
      const PATH = [...(ownFirst ? [own] : []), ...(bin ? [bin] : []), process.env.PATH].join(':');
      if (bin) cmd = cmd.map((w) => (w === '/bin/sh' ? join(bin, 'sh') : w));
      const file = cmd[0]!.startsWith('/') ? cmd[0]! : cmd[0]!.includes('/') ? join(root, cmd[0]!) : Bun.which(cmd[0]!, { PATH });
      if (!file) return { ok: false, exit_code: 127, error: `exec: "${cmd[0]}": executable file not found in $PATH` };
      const p = Bun.spawn([file, ...cmd.slice(1)], { cwd: root, stdout: 'pipe', stderr: 'pipe', env: { PATH } });
      const [stdout, stderr, exit_code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { ok: true, exit_code, stdout, stderr };
    } catch (e: any) {
      return { ok: false, exit_code: 127, error: String(e?.message ?? e) };
    }
  };
}
// Programs that share a name with a shell builtin, or look like an option, first on PATH.
const own = join(root, '.own');
mkdirSync(own);
const NAMES = ['test', 'printf', 'echo', '-c'];
for (const name of NAMES) writeFileSync(join(own, name), `#!/bin/sh\nfor a in ${name} "$@"; do printf '<%s>' "$a"; done\nexit 7\n`, { mode: 0o755 });
// busybox's sh and env ahead of the system's, when the machine has busybox.
const busybox = Bun.which('busybox');
const bbBin = join(root, '.bb');
if (busybox) { mkdirSync(bbBin); for (const a of ['sh', 'env']) symlinkSync(busybox, join(bbBin, a)); }
// Some builds (Ubuntu's) run their own applet for a plain name before they look at PATH, from env(1) too: no argv reaches ours.
const appletsFirst = !!busybox && Bun.spawnSync([join(bbBin, 'env'), '--', 'test'], { env: { PATH: `${own}:${process.env.PATH}` } }).exitCode !== 7;

async function liveApp(): Promise<string> {
  as(org);
  const a = await call('POST', '/', { slug: `exec-${process.pid}-${Math.random().toString(36).slice(2, 8)}`, port: 80 });
  expect(a.status).toBe(201);
  const sbx = await makeSandbox(pg, { orgId: org, templateId: tpl });
  const d = `dpl_x${a.body.id}`;
  await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, sandbox_id) VALUES (${d}, ${a.body.id}, ${org}, 1, '{"kind": "image", "image": "web:1"}', 'live', ${sbx})`;
  await pg`UPDATE apps SET current_sandbox_id = ${sbx}, current_deployment_id = ${d}, current_seq = 1 WHERE id = ${a.body.id}`;
  return a.body.id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  [org, other, off] = [await makeOrg(pg), await makeOrg(pg), await makeOrg(pg)];
  tpl = await makeTemplate(pg);
  await setConfig(K.APPS_ENABLED, true, ACTOR);
  await patchOrgOverride(org, { set: { apps: 20 } }, ACTOR);
  await patchOrgOverride(other, { set: { apps: 20 } }, ACTOR);
});
afterAll(async () => {
  guest = null;
  rmSync(root, { recursive: true, force: true });
  if (DB_READY) {
    await resetConfig(K.APPS_ENABLED, ACTOR).catch(() => {});
    for (const o of [org, other]) await patchOrgOverride(o, { unset: ['apps'] }, ACTOR).catch(() => {});
    await flushAudit();
    for (const o of [org, other, off]) {
      await pg`DELETE FROM app_deployments WHERE org_id = ${o}`;
      await pg`DELETE FROM apps WHERE org_id = ${o}`;
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${o})`;
      await pg`DELETE FROM sandboxes WHERE org_id = ${o}`;
      await cleanupOrg(pg, o);
    }
    await pg`DELETE FROM templates WHERE id = ${tpl}`;
    if (host) { await pg`DELETE FROM host_commands WHERE host_id = ${host}`; await pg`DELETE FROM hosts WHERE id = ${host}`; }
  }
  await pg.end();
});

dbTest('only an org that has apps, owns the app and may write apps reaches the VM', async () => {
  const id = await liveApp();
  guest = runHere();
  sent.length = 0;
  as(off);
  expect((await call('POST', `/${id}/exec`, { cmd: ['true'] })).status).toBe(404);
  as(other);
  expect((await call('POST', `/${id}/exec`, { cmd: ['true'] })).status).toBe(404);
  as(org, { scopes: ['apps:read'] });
  const ro = await call('POST', `/${id}/exec`, { cmd: ['true'] });
  expect([ro.status, ro.body.code, ro.body.required]).toEqual([403, 'insufficient_scope', 'apps:write']);
  // Its own app, its own key, and Apps taken away again.
  as(org);
  await patchOrgOverride(org, { unset: ['apps'] }, ACTOR);
  const revoked = await call('POST', `/${id}/exec`, { cmd: ['true'] });
  await patchOrgOverride(org, { set: { apps: 20 } }, ACTOR);
  expect([revoked.status, revoked.body.code]).toEqual([404, 'not_found']);
  expect(sent).toEqual([]);
  as(org, { scopes: ['apps:write'] });
  expect((await call('POST', `/${id}/exec`, { cmd: ['true'] })).body.exit_code).toBe(0);
  // What the live release mounts is not known: nor is what this key may do in its VM. A session may do all of it.
  sent.length = 0;
  await pg`UPDATE apps SET current_deployment_id = 'dpl_not_there' WHERE id = ${id}`;
  const unknown = await call('POST', `/${id}/exec`, { cmd: ['true'] });
  expect([unknown.status, unknown.body.code, sent]).toEqual([409, 'not_running', []]);
  as(org);
  expect((await call('POST', `/${id}/exec`, { cmd: ['true'] })).body.exit_code).toBe(0);
});

dbTest('an app with no live VM answers 409 not_running and runs nothing', async () => {
  const id = await liveApp();
  guest = runHere();
  sent.length = 0;
  as(org);
  const [{ current_sandbox_id: sbx }] = await pg`SELECT current_sandbox_id FROM apps WHERE id = ${id}`;
  // Stopped by its owner, whether or not its VM is down yet.
  await pg`UPDATE apps SET stopped_at = now() WHERE id = ${id}`;
  for (const vm of ['running', 'stopped']) {
    await pg`UPDATE sandboxes SET state = ${vm} WHERE id = ${sbx}`;
    const stopped = await call('POST', `/${id}/exec`, { cmd: ['true'] });
    expect([vm, stopped.status, stopped.body.code, stopped.body.state, stopped.body.error]).toEqual([vm, 409, 'not_running', 'stopped', 'the app is stopped']);
  }
  await pg`UPDATE apps SET stopped_at = NULL WHERE id = ${id}`;
  const down = await call('POST', `/${id}/exec`, { cmd: ['true'] });
  expect([down.status, down.body.code, down.body.state]).toEqual([409, 'not_running', 'stopped']);
  await pg`UPDATE apps SET current_sandbox_id = NULL WHERE id = ${id}`;
  const none = await call('POST', `/${id}/exec`, { cmd: ['true'] });
  expect([none.status, none.body.code]).toEqual([409, 'not_running']);
  expect(sent).toEqual([]);
});

dbTest('the command goes to the live VM, for as long as asked', async () => {
  const id = await liveApp();
  const [{ current_sandbox_id: sbx }] = await pg`SELECT current_sandbox_id FROM apps WHERE id = ${id}`;
  as(org);
  const got: unknown[][] = [];
  guest = async (...a) => { got.push(a); return { ok: true, exit_code: 0, stdout: '', stderr: '' }; };
  await call('POST', `/${id}/exec`, { cmd: ['true'], timeout_ms: 1_234 });
  await call('POST', `/${id}/exec`, { cmd: ['true'] });
  expect(got).toEqual([[sbx, ['true'], 1_234], [sbx, ['true'], 30_000]]);
});

dbTest('a bad body is a 400 and never reaches the VM', async () => {
  const id = await liveApp();
  guest = runHere();
  sent.length = 0;
  as(org);
  for (const body of [
    { cmd: [] },
    { cmd: ['true'], env: { '1BAD': 'x' } },
    { cmd: ['true'], env: { 'A-B': 'x' } },
    { cmd: ['true'], timeout_ms: MAX_EXEC_TIMEOUT_MS + 1 },
    { cmd: ['true'], cwd: 'a\0b' },
    { cmd: 'true' },
    { cmd: [''] },
    { cmd: ['', 'true'] },
    { cmd: ['tr\0ue'] },
    { cmd: ['echo', 'a\0b'] },
    { cmd: ['true'], env: { V: 'a\0b' } },
    { cmd: ['true'], env: { V: 'x'.repeat(8193) } },
    { cmd: ['true'], env: { ['K'.repeat(257)]: 'x' } },
    { cmd: ['true'], env: { ['K'.repeat(140_000)]: 'x' } },
  ]) expect([JSON.stringify(body).slice(0, 80), (await call('POST', `/${id}/exec`, body)).status]).toEqual([JSON.stringify(body).slice(0, 80), 400]);
  expect(sent).toEqual([]);
  // At the bounds, and an empty word that is not the program, it runs.
  const ok = await call('POST', `/${id}/exec`, { cmd: ['true', ''], env: { ['K'.repeat(256)]: 'x'.repeat(8192) } });
  expect([ok.status, ok.body.exit_code]).toEqual([200, 0]);
});

// Every string below is data. Were any spliced into shell text, a file would appear in root.
const NASTY = `we ird'"; touch HIT1; $(touch HIT2) \`touch HIT3\` & touch HIT4 #`;
for (const userland of busybox ? ['system', 'busybox'] : ['system']) {
  dbTest(`cwd, env and argv reach the command as given, never as shell text (${userland} sh and env)`, async () => {
    const id = await liveApp();
    bin = userland === 'busybox' ? bbBin : '';
    guest = runHere();
    as(org);
    mkdirSync(join(root, NASTY), { recursive: true });
    mkdirSync(join(root, '-n'), { recursive: true });
    const env = { V: `two words 'q' "dq" $(touch HIT5) ; touch HIT6`, DASH: '-i', SEP: '--' };
    const run = async (body: Record<string, unknown>) => {
      const r = await call('POST', `/${id}/exec`, body);
      expect(r.status).toBe(200);
      return r.body;
    };

    // The sh that runs a cwd's `cd` is the one named. (`; :` keeps it from exec'ing readlink.)
    const shell = (await run({ cmd: ['sh', '-c', 'readlink /proc/$$/exe; :'] })).stdout;
    expect([shell, shell.includes('busybox')]).toEqual([shell, userland === 'busybox']);
    const pwd = await run({ cmd: ['pwd'], cwd: NASTY });
    expect([pwd.exit_code, pwd.stdout]).toEqual([0, `${join(root, NASTY)}\n`]);
    expect((await run({ cmd: ['pwd'], cwd: join(root, NASTY) })).stdout).toBe(`${join(root, NASTY)}\n`);
    // A cwd starting with `-` is a directory, not an option of cd.
    expect((await run({ cmd: ['pwd'], cwd: '-n' })).stdout).toBe(`${join(root, '-n')}\n`);

    for (const cwd of [undefined, NASTY]) {
      const pe = await run({ cmd: ['printenv', 'V', 'DASH', 'SEP'], env, ...(cwd ? { cwd } : {}) });
      expect([pe.exit_code, pe.stdout]).toEqual([0, `${env.V}\n-i\n--\n`]);
      // Arguments are words, a leading `-` included: printf prints them one per line.
      const args = ['-x', '--', NASTY, '$V', ''];
      const pf = await run({ cmd: ['printf', '[%s]\\n', ...args], env, ...(cwd ? { cwd } : {}) });
      expect(pf.stdout).toBe(args.map((a) => `[${a}]\n`).join(''));
    }
    // A first word starting with `-` is a program name, under cd too: not found, nothing else.
    const dash = await run({ cmd: ['-x'], cwd: NASTY });
    expect(dash.exit_code).toBe(127);
    // Nor is a first word holding `=` a variable: it is the program, there or not.
    writeFileSync(join(root, 'FOO=bar'), '#!/bin/sh\nprintf "[%s]" "$V" "$@"\n', { mode: 0o755 });
    for (const cwd of [undefined, root]) for (const e of [undefined, env]) {
      const at = { ...(cwd ? { cwd } : {}), ...(e ? { env: e } : {}) };
      for (const cmd of [['FOO=bar', 'printf', 'SECOND'], ['FOO=bar']]) {
        const r = await run({ cmd, ...at });
        expect([cmd, at, r.exit_code, r.stdout]).toEqual([cmd, at, 127, '']);
      }
      const there = await run({ cmd: ['./FOO=bar', NASTY, ''], ...at });
      expect([at, there.exit_code, there.stdout]).toEqual([at, 0, `[${e?.V ?? ''}][${NASTY}][]`]);
    }
    // Whatever its name, it is the program on PATH, the same one with a cwd, an env, both or neither.
    ownFirst = true;
    for (const cwd of [undefined, NASTY]) for (const e of [undefined, env]) for (const name of userland === 'busybox' && appletsFirst ? ['-c'] : NAMES) {
      const at = { ...(cwd ? { cwd } : {}), ...(e ? { env: e } : {}) };
      const r = await run({ cmd: [name, '%q', 'two words', '-n'], ...at });
      expect([name, at, r.exit_code, r.stdout]).toEqual([name, at, 7, `<${name}><%q><two words><-n>`]);
    }
    ownFirst = false;
    // The command's PATH is where the command is looked for, not what starts it: it may hold no sh.
    for (const cwd of [undefined, root]) {
      const at = cwd ? { cwd } : {};
      const abs = await run({ cmd: [join(root, 'FOO=bar'), 'x'], env: { PATH: '/nowhere', V: 'v' }, ...at });
      expect([at, abs.exit_code, abs.stdout, abs.stderr]).toEqual([at, 0, '[v][x]', '']);
      const found = await run({ cmd: ['FOO=bar', 'x'], env: { PATH: root }, ...at });
      expect([at, found.exit_code, found.stdout]).toEqual([at, 0, '[][x]']);
    }
    // A cwd that is not there ends the command with cd's failure, before it runs.
    const gone = await run({ cmd: ['touch', 'HIT7'], cwd: 'no such dir' });
    expect(gone.exit_code).not.toBe(0);

    for (const f of ['HIT1', 'HIT2', 'HIT3', 'HIT4', 'HIT5', 'HIT6', 'HIT7']) {
      expect([f, existsSync(join(root, f)) || existsSync(join(root, NASTY, f))]).toEqual([f, false]);
    }
    // The audit row names the app and nothing the caller sent.
    await flushAudit();
    const rows = await pg`SELECT * FROM audit_events WHERE org_id = ${org} AND action = 'app.exec' AND resource_id = ${id}`;
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toContain('two words');
    expect(JSON.stringify(rows)).not.toContain('printenv');
    bin = '';
  });
}

dbTest('each stream is held to 1 MiB without cutting a character, and says so', async () => {
  const id = await liveApp();
  const big = '€'.repeat(400_000); // 3 bytes each: 1.2 MB
  guest = async () => ({ ok: true, exit_code: 3, stdout: big, stderr: 'small' });
  as(org);
  const r = await call('POST', `/${id}/exec`, { cmd: ['x'] });
  expect([r.status, r.body.exit_code, r.body.truncated, r.body.stderr]).toEqual([200, 3, true, 'small']);
  // 1 MiB is not a multiple of 3: the last whole euro sign ends a byte short of it.
  expect(Buffer.byteLength(r.body.stdout)).toBe(1024 * 1024 - 1);
  expect(r.body.stdout).toBe('€'.repeat(349_525));
  expect(typeof r.body.duration_ms).toBe('number');
  // stderr on its own, and both at once.
  guest = async () => ({ ok: true, exit_code: 0, stdout: 'small', stderr: big });
  const e = await call('POST', `/${id}/exec`, { cmd: ['x'] });
  expect([e.body.truncated, e.body.stdout, e.body.stderr === '€'.repeat(349_525)]).toEqual([true, 'small', true]);
  guest = async () => ({ ok: true, exit_code: 0, stdout: big, stderr: big });
  const both = await call('POST', `/${id}/exec`, { cmd: ['x'] });
  expect([both.body.truncated, Buffer.byteLength(both.body.stdout), Buffer.byteLength(both.body.stderr)]).toEqual([true, 1024 * 1024 - 1, 1024 * 1024 - 1]);

  guest = async () => ({ ok: false, exit_code: -1, stdout: 'part', stderr: '', error: 'timeout', timed_out: true });
  const t = await call('POST', `/${id}/exec`, { cmd: ['sleep', '99'], timeout_ms: 100 });
  expect([t.body.exit_code, t.body.timed_out, t.body.truncated, t.body.stdout]).toEqual([-1, true, false, 'part']);

  guest = async () => { throw new Error('vsock dial: connection refused'); };
  const down = await call('POST', `/${id}/exec`, { cmd: ['true'], env: { TOKEN: 'sekret' } });
  expect([down.status, down.body.code]).toEqual([502, 'guest_unreachable']);
  expect(JSON.stringify(down.body)).not.toContain('sekret');
});

dbTest('output over the reply cap is a 413 that says the command ran, not an unreachable VM', async () => {
  const id = await liveApp();
  as(org);
  for (const e of [new realInvm.RpcReplyTooLarge('oversized framed reply', 17_000_000), new Error('vsock rpc 502: oversized framed reply 17000000'),
    new realInvm.RpcReplyTooLarge('guest: output 40000000 bytes over the 16777216 byte cap', 40_000_000, 16 * 1024 * 1024)]) {
    guest = async () => { throw e; };
    const r = await call('POST', `/${id}/exec`, { cmd: ['cat', '/dev/zero'] });
    expect([r.status, r.body.code, r.body.max_bytes]).toEqual([413, 'output_too_large', 16 * 1024 * 1024]);
    expect(r.body.error).toContain('the command ran');
  }
});

/** This app sleeps after a minute; its VM, on a host, was last used `ago` minutes ago. */
async function sleeper(): Promise<{ id: string; vm: string; used: (ago: number) => Promise<unknown>; state: () => Promise<string> }> {
  const id = await liveApp();
  await pg`UPDATE apps SET sleep_after_minutes = 1 WHERE id = ${id}`;
  const vm = (await pg`SELECT current_sandbox_id AS vm FROM apps WHERE id = ${id}`)[0]!.vm as string;
  host ||= await makeHost(pg);
  await pg`UPDATE sandboxes SET host_id = ${host}, auto_stop_minutes = 1 WHERE id = ${vm}`;
  const used = (ago: number) => pg`UPDATE sandboxes SET created_at = now() - interval '1 day', started_at = now() - interval '1 day',
    last_activity_at = now() - ${ago} * interval '1 minute' WHERE id = ${vm}`;
  const state = async () => (await pg`SELECT state FROM sandboxes WHERE id = ${vm}`)[0]!.state as string;
  return { id, vm, used, state };
}

dbTest('a sleeping app says so, runs nothing and is not woken', async () => {
  const a = await sleeper();
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${a.vm}`;
  guest = runHere();
  sent.length = 0;
  as(org);
  const r = await call('POST', `/${a.id}/exec`, { cmd: ['true'] });
  expect([r.status, r.body]).toEqual([409, { error: 'the app is sleeping', code: 'not_running', state: 'sleeping' }]);
  expect([sent.length, await a.state()]).toEqual([0, 'stopped']);
  // An app that never sleeps has a VM that is down, not one that is asleep.
  await pg`UPDATE apps SET sleep_after_minutes = NULL WHERE id = ${a.id}`;
  expect((await call('POST', `/${a.id}/exec`, { cmd: ['true'] })).body.state).toBe('stopped');
});

dbTest('a command keeps its app awake from before it starts until it ends, however long it runs', async () => {
  const a = await sleeper();
  // The real execInvm, to a guest on the VM's own socket that answers when it is told to.
  const data = mkdtempSync(join(tmpdir(), 'pt-exec-awake-'));
  mkdirSync(join(data, a.vm));
  let asked = () => {}, finish = () => {};
  const started = new Promise<void>((r) => { asked = r; });
  const server = createServer((sock) => sock.once('data', () => {
    sock.write('OK 18047\n');
    sock.once('data', () => {
      finish = () => {
        const reply = Buffer.from(JSON.stringify({ ok: true, exit_code: 0, stdout: 'done', stderr: '' }));
        const len = Buffer.alloc(4);
        len.writeUInt32BE(reply.length);
        sock.write(Buffer.concat([len, reply]));
      };
      asked();
    });
  }));
  await new Promise<void>((r) => server.listen(join(data, a.vm, 'vsock.sock'), r));
  const root0 = process.env.PT_VM_DATA_ROOT, every = globalThis.setInterval;
  process.env.PT_VM_DATA_ROOT = data;
  // Time 300 times as fast for what the call repeats: the 30 s write every 100 ms, a minute in 200 ms.
  globalThis.setInterval = ((f: () => void, ms: number) => every(f, ms / 300)) as typeof setInterval;
  guest = null;
  try {
    await a.used(60);
    as(org);
    const answer = call('POST', `/${a.id}/exec`, { cmd: ['sleep', '80'], timeout_ms: 80_000 });
    await started;
    // An hour idle until this command, whose first repeat is 30 s away.
    await enforceIdleStop();
    expect(await a.state()).toBe('running');
    // It runs longer than the idle time, twice: each time the VM reads as used again within the minute.
    for (let i = 0; i < 2; i++) {
      await a.used(60);
      await Bun.sleep(200);
      await enforceIdleStop();
      expect(await a.state()).toBe('running');
    }
    finish();
    expect((await answer).body).toMatchObject({ exit_code: 0, stdout: 'done' });
    // Over: nothing holds it awake any more.
    await a.used(60);
    await Bun.sleep(200);
    await enforceIdleStop();
    expect(await a.state()).toBe('stopping');
  } finally {
    globalThis.setInterval = every;
    if (root0 === undefined) delete process.env.PT_VM_DATA_ROOT; else process.env.PT_VM_DATA_ROOT = root0;
    server.close();
    rmSync(data, { recursive: true, force: true });
  }
});
