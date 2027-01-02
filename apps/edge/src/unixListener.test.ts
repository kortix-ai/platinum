// The file of a unix listener (unixListener.ts): one that a process left behind is replaced, no other is ever touched.
// Linux only where a second process has the path, as the edge's hosts are: who has a socket open is read from /proc.
import { test, expect, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { listenUnix } from './unixListener';

const onLinux = test.skipIf(process.platform !== 'linux');
const newPath = () => join(mkdtempSync('/tmp/edu-'), 'c.sock');   // short: a unix socket path is at most ~108 bytes
const files = (path: string) => readdirSync(dirname(path)).sort();
const serve = (answer: string) => (unix: string) => Bun.serve({ unix, fetch: () => new Response(answer) });
const ask = (unix: string) => fetch('http://x.invalid/', { unix, headers: { connection: 'close' } } as any).then((r) => r.text(), () => 'nobody');

const others: ReturnType<typeof Bun.spawn>[] = [];
afterAll(() => { for (const p of others) p.kill('SIGKILL'); });
/** Another process, listening at `path`. */
async function otherAt(path: string) {
  const p = Bun.spawn([process.execPath, '-e', `Bun.serve({ unix: ${JSON.stringify(path)}, fetch: () => new Response('other') }); console.log('up'); setInterval(() => {}, 1e6);`], { stdout: 'pipe' });
  others.push(p);
  await p.stdout.getReader().read();
  return p;
}
/** A path with the file of a process that was killed. */
async function leftover() {
  const path = newPath(), p = await otherAt(path);
  p.kill('SIGKILL');
  await p.exited;
  return path;
}

onLinux('its process is gone: the file is replaced, and removed when the new listener stops', async () => {
  const path = await leftover();
  expect(() => serve('me')(path)).toThrow();   // Bun alone: the path is taken, for good
  const listener = await listenUnix(path, serve('me'));
  expect(await ask(path)).toBe('me');
  expect(files(path)).toEqual(['c.sock']);
  listener.stop(true);
  expect(files(path)).toEqual([]);
});

onLinux('a process answers there: its file stays, whatever way it spelled the path', async () => {
  const path = newPath();
  await otherAt(`${dirname(path)}/./c.sock`);   // which is how the kernel lists it
  await expect(listenUnix(path, serve('me'))).rejects.toThrow();
  expect(await ask(path)).toBe('other');
});

onLinux('a process hangs there and refuses every connection, as if it were gone: its file stays', async () => {
  const path = newPath(), other = await otherAt(path);
  other.kill('SIGSTOP');
  let refused = false;   // from the moment its queue is full
  for (let i = 0; i < 5_000 && !refused; i++) refused = await Bun.connect({ unix: path, socket: { data() {} } }).then(() => false, () => true);
  expect(refused).toBe(true);
  await expect(listenUnix(path, serve('me'))).rejects.toThrow();
  other.kill('SIGCONT');
  for (let i = 0; i < 200 && await ask(path) !== 'other'; i++) await Bun.sleep(20);
  expect(await ask(path)).toBe('other');
});

onLinux('another one is about to take the leftover\'s place: this one gives up and touches nothing', async () => {
  const path = await leftover();
  await otherAt(`${path}.1a2b3c4d`);   // where the other one listens until then
  await expect(listenUnix(path, serve('me'))).rejects.toThrow();
  expect(files(path)).toEqual(['c.sock', 'c.sock.1a2b3c4d']);
});

onLinux('two replace the leftover at once and each sees the other: one of them listens in the end', async () => {
  const path = await leftover(), meet = mkdtempSync('/tmp/edu-');
  // Each waits for the other after it has bound its own name, and again before it steps back, so both have looked
  // while the other was there. Only the first time.
  const contender = (me: string) => Bun.spawn([process.execPath, '-e', `
    import { existsSync, writeFileSync } from 'node:fs';
    import { listenUnix } from ${JSON.stringify(join(import.meta.dir, 'unixListener.ts'))};
    const [path, meet, me, other] = ${JSON.stringify([path, meet, me, me === 'a' ? 'b' : 'a'])};
    const wait = (what) => {
      if (existsSync(meet + '/' + what + me)) return;
      writeFileSync(meet + '/' + what + me, '');
      for (let i = 0; i < 2_000 && !existsSync(meet + '/' + what + other); i++) Bun.sleepSync(5);
    };
    const bind = (unix) => {
      const server = Bun.serve({ unix, fetch: () => new Response(me) });
      if (unix === path) return server;
      wait('bound-');
      return { stop(force) { wait('saw-'); return server.stop(force); } };
    };
    console.log(await listenUnix(path, bind).then(() => 'listens', (e) => e.code));
    setInterval(() => {}, 1e6);`], { stdout: 'pipe', stderr: 'inherit' });
  const said = await Promise.all(['a', 'b'].map(async (me) => {
    const p = contender(me);
    others.push(p);
    const out = p.stdout.getReader();
    for (let text = ''; ;) {
      const { value, done } = await out.read();
      text += new TextDecoder().decode(value);
      if (done || /^(listens|E[A-Z]+|undefined)$/m.test(text)) return text.includes('listens') ? 'listens' : text.trim();
    }
  }));
  expect(readdirSync(meet).sort()).toEqual(['bound-a', 'bound-b', 'saw-a', 'saw-b']);   // both did step back
  expect(said.sort()).toEqual(['EADDRINUSE', 'listens']);
  expect(['a', 'b']).toContain(await ask(path));
  expect(files(path)).toEqual(['c.sock']);
}, 20_000);

test('the one that listened there stops just as this one starts: its path is taken over at once', async () => {
  const path = newPath(), old = serve('old')(path);
  let binds = 0;
  const listener = await listenUnix(path, (unix) => {
    binds++;
    try { return serve('me')(unix); } catch (e) { old.stop(true); throw e; }   // gone before anybody can look
  });
  expect([binds, await ask(path), files(path)]).toEqual([2, 'me', ['c.sock']]);
  listener.stop(true);
});

onLinux('a socket whose name only begins like this one is somebody else\'s: the leftover is replaced', async () => {
  const path = await leftover();
  await otherAt(`${path}-metrics`);
  const listener = await listenUnix(path, serve('me'));
  expect(await ask(path)).toBe('me');
  listener.stop(true);
});

onLinux('the leftover\'s place cannot be taken: nothing of this one stays behind', async () => {
  const path = await leftover();
  await expect(listenUnix(path, (unix) => {
    const server = serve('me')(unix);
    unlinkSync(path);
    mkdirSync(path);   // which no file can be moved onto
    return server;
  })).rejects.toThrow();
  expect(files(path)).toEqual(['c.sock']);
});

test('a file that is no socket stays', async () => {
  const path = newPath();
  writeFileSync(path, 'keep');
  await expect(listenUnix(path, serve('me'))).rejects.toThrow();
  expect(readFileSync(path, 'utf8')).toBe('keep');
});

test('stopped, it leaves the file of a listener that somebody has put in its place', async () => {
  const path = newPath();
  const first = await listenUnix(path, serve('first'));
  unlinkSync(path);
  const second = await listenUnix(path, serve('second'));
  first.stop(true);
  expect(await ask(path)).toBe('second');
  second.stop(true);
  expect(files(path)).toEqual([]);
});
