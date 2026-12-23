// A question that gets no answer is a "no", and a failure: nothing is done, the exit code says so, the terminal is as it was.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts'), UTIL = JSON.stringify(join(import.meta.dir, '..', 'src', 'util.ts'));
/** Runs argv on a terminal, types stdin when a question is there, and reports what showed, how it ended and whether the terminal still echoes. */
const TERMINAL = `import json,os,pty,select,sys,termios
keys=sys.stdin.buffer.read(); pid,fd=pty.fork()
if pid==0: os.execvp(sys.argv[1],sys.argv[1:])
slave=os.open(os.ptsname(fd),os.O_RDWR|os.O_NOCTTY); out=b''; status=None
while status is None:
    if select.select([fd],[],[],0.1)[0]:
        try: out+=os.read(fd,4096)
        except OSError: pass
    if keys and (b'[y/N]' in out or b'[Y/n]' in out): os.write(fd,keys); keys=b''
    p,s=os.waitpid(pid,os.WNOHANG)
    if p: status=os.waitstatus_to_exitcode(s)
print(json.dumps({'shown':out.decode(),'code':status,'echo':bool(termios.tcgetattr(slave)[3]&termios.ECHO)}))`;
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
async function typed(keys: string, argv: string[]) {
  const p = Bun.spawn(['python3', '-c', TERMINAL, process.execPath, ...argv], { stdin: new TextEncoder().encode(keys), stdout: 'pipe', env: env() });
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
