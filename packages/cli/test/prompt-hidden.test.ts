// The hidden prompt on a real terminal: what is typed never shows, however early, and the terminal is left as it was.
import { expect, test } from 'bun:test';
import { join } from 'node:path';

const SECRET = 'typed-too-early';
/** Asks, and holds the question back a moment so that there is a time before it appears. */
const ASKS = `import { promptHidden } from ${JSON.stringify(join(import.meta.dir, '..', 'src', 'util.ts'))};
const how = process.env.HOW, write = process.stderr.write.bind(process.stderr);
process.stderr.write = (s, ...rest) => {
  if (s === 'Secret? ') { write('[soon]'); Bun.sleepSync(500); if (how === 'write') throw new Error('gone'); }
  return write(s, ...rest);
};
if (how === 'cannot hide') process.stdin.setRawMode = () => process.stdin;
const asked = promptHidden('Secret? ');
if (how === 'error') setTimeout(() => process.stdin.emit('error', new Error('gone')), 100);
const end = await asked.then((v) => (v === ${JSON.stringify(SECRET)} ? 'right' : 'wrong'), (e) => e.message);
write('[end ' + end + ']');
Bun.sleepSync(500);`;
/** Runs argv on a terminal: types stdin's first line before the question appears and the rest after it, then reports what showed and whether the echo is back. */
const TERMINAL = `import json,os,pty,select,sys,termios
early,late=sys.stdin.buffer.read().split(b'\\n',1); asks=os.environ.get('ASKS','Secret? ').encode(); pid,fd=pty.fork()
if pid==0: os.execvp(sys.argv[1],sys.argv[1:])
out=b''; echo=None
while select.select([fd],[],[],20)[0]:
    try: b=os.read(fd,4096)
    except OSError: break
    if not b: break
    out+=b
    if early and b'[soon]' in out: os.write(fd,early); early=b''
    if late and asks in out: os.write(fd,late); late=b''
    if echo is None and b'[end ' in out: echo=bool(termios.tcgetattr(fd)[3]&termios.ECHO)
print(json.dumps({'shown':out.decode(),'echo':echo}))`;

test('what is typed before the question appears is not shown but is read, and every way out gives the echo back', async () => {
  const ways = [['enter', '\r', 'right'], ['ctrl-c', '\x03', 'cancelled'], ['error', '', 'gone'], ['write', '', 'gone'],
    ['two lines', '\rtyped-second-line\r', 'that is more than one line, so none of it was used']] as const;
  const seen = await Promise.all(ways.map(async ([how, key]) => {
    const p = Bun.spawn(['python3', '-c', TERMINAL, process.execPath, '-e', ASKS], {
      stdin: new TextEncoder().encode(`${SECRET}\n${key}`), stdout: 'pipe', stderr: 'pipe', env: { ...process.env, HOW: how },
    });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    const { shown, echo } = JSON.parse(out || JSON.stringify({ shown: err, echo: null }));
    return [how, /\[end (.*?)\]/.exec(shown)?.[1] ?? shown, shown.includes('typed'), echo];
  }));
  expect(seen).toEqual(ways.map(([how, , end]) => [how, end, false, true]));
}, 30_000);

test('a terminal that cannot hide what is typed is not asked', async () => {
  const p = Bun.spawn(['python3', '-c', TERMINAL, process.execPath, '-e', ASKS], { stdin: new TextEncoder().encode('\n'), stdout: 'pipe', env: { ...process.env, HOW: 'cannot hide' } });
  const { shown } = JSON.parse(await new Response(p.stdout).text());
  expect(shown).toContain('[end this terminal cannot hide what is typed');
  expect(shown).not.toContain('Secret? ');
}, 30_000);

test('pt app env --secret KEY asks on a terminal, shows nothing of the answer, and sends nothing when there is none', async () => {
  const sent: unknown[] = [];
  const server = Bun.serve({ port: 0, async fetch(req) { if (req.method === 'PATCH') sent.push(await req.json()); return Response.json({ id: 'app_1' }); } });
  const run = async (typed: string, ...more: string[]) => {
    const main = join(import.meta.dir, '..', 'src', 'main.ts');
    const p = Bun.spawn(['python3', '-c', TERMINAL, process.execPath, main, 'app', 'env', 'app_1', '--secret', 'KEY', '--api-url', `http://127.0.0.1:${server.port}`, ...more], {
      stdin: new TextEncoder().encode(`\n${typed}`), stdout: 'pipe', env: { ...process.env, ASKS: '(not echoed): ', PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1' },
    });
    return JSON.parse(await new Response(p.stdout).text()).shown as string;
  };
  try {
    const [ok, cancelled, empty, noInput] = await Promise.all([run('DUMMY,a=b\r'), run('DUMMY\x03'), run('\r'), run('', '--no-input')]);
    expect(ok + cancelled).not.toContain('DUMMY');
    expect([cancelled, empty]).toEqual([expect.stringContaining('cancelled'), expect.stringContaining('the value is empty')]);
    expect(noInput).toContain('pt app env APP_ID --secret KEY');
    expect(noInput).not.toContain('(not echoed)');
    expect(sent).toEqual([{ env_mode: 'merge', runtime_env: { KEY: { value: 'DUMMY,a=b', secret: true } } }]);
  } finally { server.stop(true); }
}, 30_000);
