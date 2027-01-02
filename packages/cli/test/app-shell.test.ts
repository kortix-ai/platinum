// pt app shell: what it says it opened, whose bytes go where, how it ends, and what it says when there is none.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const OPENED = { type: 'opened', vm: 'sbx_a', other_vms: 0, deployment: 'dpl_a', release: 12 };
let server: ReturnType<typeof Bun.serve>, asked: string[] = [], typed = '', busy = false;

beforeAll(() => {
  server = Bun.serve<{ app: string }, never>({
    port: 0,
    fetch(req, srv) {
      const { pathname } = new URL(req.url), app = pathname.split('/')[3]!;
      asked.push(`${pathname} ${req.headers.get('authorization')}`);
      const no = (status: number, body: object) => Response.json(body, { status });
      if (app === 'app_asleep') return no(409, { error: 'the app is sleeping', code: 'not_running', state: 'sleeping' });
      if (app === 'app_reader') return no(403, { error: 'insufficient scope', code: 'insufficient_scope', required: 'apps:write' });
      if (app === 'app_old') return no(404, { error: 'no such route', code: 'not_found' });
      if (pathname.includes('/vms/sbx_z/')) return no(404, { error: 'no such VM', code: 'vm_not_found', vms: ['sbx_a', 'sbx_b'] });
      return srv.upgrade(req, { data: { app } }) ? undefined : no(426, { error: 'use websocket upgrade', code: 'upgrade_required' });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify(ws.data.app === 'app_several' ? { ...OPENED, other_vms: 2 } : OPENED));
        ws.send(new TextEncoder().encode('$ '));
        if (ws.data.app === 'app_replaced') { ws.send(JSON.stringify({ type: 'ended', reason: 'replaced', release: 13 })); ws.close(1000); }
        if (ws.data.app === 'app_revoked') { ws.send(JSON.stringify({ type: 'ended', reason: 'access' })); ws.close(1000); }
        if (/^app_(idle|too_long|unchecked)$/.test(ws.data.app)) { ws.send(JSON.stringify({ type: 'ended', reason: ws.data.app.slice(4) })); ws.close(1000); }
        if (ws.data.app === 'app_failed') ws.close(1011, 'no host');
        if (ws.data.app === 'app_restarts') ws.close(1012, 'server restarting');
        if (ws.data.app === 'app_lost') setTimeout(() => ws.terminate(), 300);
        if (ws.data.app === 'app_later') { ws.send(JSON.stringify({ type: 'ended', reason: 'something new' })); ws.close(1000); }
      },
      message(ws, m) {
        const text = typeof m === 'string' ? m : new TextDecoder().decode(m);
        typed += text;
        // As a terminal does: a Ctrl-D that comes while a command runs does not end the shell, nor does one in a line that holds something.
        if (text.includes('sleep')) { busy = true; setTimeout(() => { busy = false; ws.send(new TextEncoder().encode('finished\n$ ')); }, 3_500); }
        else if (text === '\x15\x04' && !busy && typed.includes('sleep')) ws.close(1000);
        if (typed.includes('exit')) { ws.send(new TextEncoder().encode('bye')); ws.close(1000); }
      },
    },
  });
});
afterAll(() => { server?.stop(true); });

async function pt(args: string[], stdin = ''): Promise<{ code: number; out: string; err: string }> {
  asked = []; typed = '';
  const p = Bun.spawn([process.execPath, MAIN, 'app', 'shell', ...args], {
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test_key', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, NO_COLOR: '1' },
  });
  p.stdin.write(stdin); p.stdin.end();
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

test('it says which release and VM it is in, on stderr, and the shell has stdin and stdout', async () => {
  const r = await pt(['app_a'], 'exit\n');
  expect([r.code, r.out, asked, typed.startsWith('exit\n')]).toEqual([0, '$ bye', Array(2).fill('/v1/apps/app_a/shell Bearer pt_live_test_key'), true]);
  expect(r.err).toContain('in release 12, VM sbx_a ');
  expect((await pt(['app_several', '--vm', 'sbx_a'], 'exit\n')).err).toContain('VM sbx_a, one of 3; --vm picks another');
  expect(asked).toEqual(Array(2).fill('/v1/apps/app_several/vms/sbx_a/shell Bearer pt_live_test_key'));
}, 30_000);

test('when the app ends it, it says why and does not exit as if the shell had', async () => {
  const r = await pt(['app_replaced']);
  expect([r.code, r.out]).toEqual([1, '$ ']);
  expect(r.err).toContain('the shell has ended: release 13 is live now, and this was a shell in release 12   (pt app shell app_replaced)');
  const revoked = await pt(['app_revoked']);
  expect([revoked.code, revoked.err.trimEnd().endsWith('the shell has ended: the key or account it was opened with may not open one any more')]).toEqual([1, true]);
  for (const [reason, why] of [['idle', 'nothing was typed or shown in it for an hour'], ['too_long', 'it was open for 12 hours, the longest a shell stays open'], ['unchecked', 'the API could not check for a while whether it may stay open']]) {
    const r = await pt([`app_${reason}`]);
    expect([r.code, r.err.trimEnd().split('\n').at(-1)]).toEqual([1, `• the shell has ended: ${why}   (pt app shell app_${reason})`]);
  }
  // A reason that a newer API gives.
  const later = await pt(['app_later']);
  expect([later.code, later.err.includes('the shell has ended: the app no longer uses the VM')]).toEqual([1, true]);
}, 30_000);

test('what is piped into it is waited for to its end, also when a command takes its time', async () => {
  const at = Date.now(), r = await pt(['app_a'], 'sleep 3; echo finished');
  expect([r.code, r.out, Date.now() - at >= 3_500]).toEqual([0, '$ finished\n$ ', true]);
  // The last line had no newline.
  expect(typed.startsWith('sleep 3; echo finished\n\x15\x04')).toBe(true);
}, 30_000);

test('a shell that did not end by itself is an error, and it says what happened', async () => {
  const of = async (app: string) => { const r = await pt([app]); return [r.code, r.err.trimEnd().split('\n').at(-1)]; };
  expect(await of('app_lost')).toEqual([1, '✗ the connection was lost, and what ran in the shell may have been cut off']);
  expect(await of('app_restarts')).toEqual([1, '✗ the API restarted, and the shell ended with it']);
  expect(await of('app_failed')).toEqual([1, '✗ the shell was cut off: no host']);
}, 30_000);

test('a terminal has its settings back when the shell is over, after an error too', async () => {
  for (const [app, code] of [['app_a', 0], ['app_failed', 1], ['app_lost', 1], ['app_replaced', 1]] as const) {
    let raw = false, sent = false;
    const flags = (t: Bun.Terminal) => [t.inputFlags, t.outputFlags, t.localFlags, t.controlFlags];
    const p = Bun.spawn([process.execPath, MAIN, 'app', 'shell', app], {
      env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test_key', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, NO_COLOR: '1' },
      terminal: { data(t) { raw ||= String(flags(t)) !== String(before); if (raw && !sent && app === 'app_a') { sent = true; t.write('exit\r'); } } },
    });
    const before = flags(p.terminal!);
    expect([app, await p.exited, raw || (app !== 'app_a' && app !== 'app_lost'), flags(p.terminal!)]).toEqual([app, code, true, before]);
    p.terminal!.close();
  }
}, 40_000);

test('no shell, and why', async () => {
  for (const [args, says] of [
    [['app_asleep'], 'the app is asleep, so there is nothing to open a shell in'], [['app_reader'], 'insufficient scope'],
    [['app_old'], 'this API has no shells in apps yet'], [['app_a', '--vm', 'sbx_z'], 'it has sbx_a, sbx_b'], [['app_a', 'ls'], ''],
  ] as const) {
    const r = await pt([...args]);
    expect([args, r.code === 0, r.out]).toEqual([args, false, '']);
    expect(r.err).toContain(says);
  }
}, 40_000);
