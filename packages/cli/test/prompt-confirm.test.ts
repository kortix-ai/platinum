// A question that gets no answer is a "no", and a failure: nothing is done, the exit code says so, the terminal is as it was.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts'), UTIL = JSON.stringify(join(import.meta.dir, '..', 'src', 'util.ts'));
/** Runs argv on a terminal and types each of the given [text to wait for, keys], in order. Reports what showed, how it ended and
 *  whether the terminal still echoes. */
const TERMINAL = `import json,os,pty,select,subprocess,sys,termios
steps=json.load(sys.stdin); fd,tty=pty.openpty(); out=b''; seen=0
p=subprocess.Popen(sys.argv[1:],stdin=tty,stdout=tty,stderr=tty,start_new_session=True)
while True:
    ended=p.poll() is not None
    if select.select([fd],[],[],0 if ended else 0.1)[0]: out+=os.read(fd,4096)
    elif ended: break
    if steps and steps[0][0].encode() in out[seen:]: seen=len(out); os.write(fd,steps.pop(0)[1].encode())
print(json.dumps({'shown':out.decode(),'code':p.returncode,'echo':bool(termios.tcgetattr(tty)[3]&termios.ECHO)}))`;
let server: ReturnType<typeof Bun.serve>, writes: string[] = [];
beforeAll(() => {
  const box = { id: 'sbx_1', name: 'work', state: 'running', metadata: { 'pt.experience': 'box', 'pt.box': 'work' }, labels: {}, tags: {} };
  server = Bun.serve({ port: 0, fetch(req) {
    const p = new URL(req.url).pathname;
    if (req.method !== 'GET') writes.push(`${req.method} ${p}`);
    if (p === '/v1/auth/me') return Response.json({ orgId: 'org_1', features: { ptxpEnabled: true } });
    return Response.json(p === '/v1/sandboxes' ? [box] : box);
  } });
});
afterAll(() => server?.stop(true));
beforeEach(() => { writes = []; });
const env = () => ({ ...process.env, NO_COLOR: '1', PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: `http://127.0.0.1:${server.port}` });
async function typed(keys: string | [string, string][], argv: string[], program = process.execPath) {
  const steps = typeof keys === 'string' ? [['/', keys]] : keys;   // the / of [y/N]
  const p = Bun.spawn(['python3', '-c', TERMINAL, program, ...argv], { stdin: new TextEncoder().encode(JSON.stringify(steps)), stdout: 'pipe', env: env() });
  return JSON.parse(await new Response(p.stdout).text()) as { shown: string; code: number; echo: boolean };
}
const asks = (def: boolean) => ['-e', `const { confirm, fail } = await import(${UTIL});
  try { console.log('[answer ' + await confirm('Sure?', ${def}) + ']'); } catch (e) { fail(e); } console.log('[went on]');`];

test('Ctrl-C, Ctrl-D and a closed pipe fail, whatever the default, and an answer is read as before', async () => {
  const cases = [['\x03', 130], ['\x04', 1], ['half\x03', 130]] as const;
  for (const def of [false, true]) {
    const seen = await Promise.all(cases.map(([keys]) => typed(keys, asks(def))));
    expect(seen.map((r) => [r.code, r.echo, r.shown.includes('cancelled: there was no answer'), /answer (true|false)|went on/.test(r.shown)])).toEqual(cases.map(([, code]) => [code, true, true, false]));
  }
  const answers = await Promise.all([typed('y\r', asks(false)), typed('n\r', asks(true)), typed('\r', asks(true)), typed('\r', asks(false))]);
  expect(answers.map((r) => [r.code, r.echo, /answer (\w+)/.exec(r.shown)?.[1], r.shown.includes('cancelled')])).toEqual([[0, true, 'true', false], [0, true, 'false', false], [0, true, 'true', false], [0, true, 'false', false]]);
}, 30_000);

test('a line from a pipe is an answer, and a pipe that ends before a whole line is not', async () => {
  const seen = await Promise.all(['y\n', 'y', ''].map(async (input) => {
    const p = Bun.spawn([process.execPath, ...asks(false)], { stdin: new TextEncoder().encode(input), stdout: 'pipe', stderr: 'pipe', env: env() });
    const out = await new Response(p.stdout).text();
    return [await p.exited, out.includes('[answer true]')];
  }));
  expect(seen).toEqual([[0, true], [1, false], [1, false]]);
}, 30_000);

test('pt box rm: no answer deletes nothing and fails, a typed no deletes nothing, a yes deletes', async () => {
  for (const [keys, code, sent] of [['\x03', 130, []], ['\x04', 1, []], ['n\r', 0, []], ['y\r', 0, ['DELETE /v1/sandboxes/sbx_1']]] as const) {
    writes = [];
    const r = await typed(keys, [MAIN, 'box', 'rm', 'work']);
    expect([r.shown.includes('delete work'), r.code, r.echo, writes]).toEqual([true, code, true, [...sent]]);
  }
}, 30_000);

test('an answered question leaves nothing behind that reads or echoes keys, on Node and on Bun', async () => {
  const at = mkdtempSync(join(tmpdir(), 'pt-ask-'));
  try {
    // Two questions, and then the terminal goes to something that turns the echo off, as an attached box does for a password.
    await Bun.write(join(at, 'two.ts'), `import { ask } from ${UTIL};
      const first = await ask('One? '), second = await ask('Two? '), left = process.stdin.listenerCount('keypress');
      process.stdin.setRawMode(true); process.stdin.resume();
      process.stdin.once('data', (d) => { process.stdin.setRawMode(false); console.log('[' + [first.length, second.length, left, d.toString().trim().length].join(' ') + ']'); process.exit(0); });
      process.stderr.write('Password: ');`);
    const built = await Bun.build({ entrypoints: [join(at, 'two.ts')], target: 'node', outdir: at, naming: 'two.mjs' });
    expect(built.success).toBe(true);
    const seen = await Promise.all([Bun.which('node')!, process.execPath].map(async (program) => {
      const r = await typed([['One? ', 'abc\r'], ['Two? ', 'defgh\r'], ['Password: ', 'hunter2\r']], [join(at, 'two.mjs')], program);
      // Each key shows once: a listener that stayed would double those of the second answer, and show the password.
      const said = r.shown.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
      return { code: r.code, second: /Two\? ([a-z]*)/.exec(said.slice(said.lastIndexOf('Two? ')))?.[1], password: /Password: ([a-z0-9]*)/.exec(said)?.[1], left: /\[3 5 (\d+) 7\]/.exec(said)?.[1] };
    }));
    const clean = { code: 0, second: 'defgh', password: '', left: '0' };
    expect(seen).toEqual([clean, clean]);
  } finally { rmSync(at, { recursive: true, force: true }); }
}, 60_000);
