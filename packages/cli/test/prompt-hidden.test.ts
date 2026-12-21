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
const asked = promptHidden('Secret? ');
if (how === 'error') setTimeout(() => process.stdin.emit('error', new Error('gone')), 100);
const end = await asked.then((v) => (v === ${JSON.stringify(SECRET)} ? 'right' : 'wrong'), (e) => e.message);
write('[end ' + end + ']');
Bun.sleepSync(500);`;
/** Runs argv on a terminal: types stdin's first line before the question appears and the rest after it, then reports what showed and whether the echo is back. */
const TERMINAL = `import json,os,pty,select,sys,termios
early,late=sys.stdin.buffer.read().split(b'\\n',1); pid,fd=pty.fork()
if pid==0: os.execvp(sys.argv[1],sys.argv[1:])
out=b''; echo=None
while select.select([fd],[],[],20)[0]:
    try: b=os.read(fd,4096)
    except OSError: break
    if not b: break
    out+=b
    if early and b'[soon]' in out: os.write(fd,early); early=b''
    if late and b'Secret? ' in out: os.write(fd,late); late=b''
    if echo is None and b'[end ' in out: echo=bool(termios.tcgetattr(fd)[3]&termios.ECHO)
print(json.dumps({'shown':out.decode(),'echo':echo}))`;

test('what is typed before the question appears is not shown but is read, and every way out gives the echo back', async () => {
  const ways = [['enter', '\r', 'right'], ['ctrl-c', '\x03', 'cancelled'], ['error', '', 'gone'], ['write', '', 'gone']] as const;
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
