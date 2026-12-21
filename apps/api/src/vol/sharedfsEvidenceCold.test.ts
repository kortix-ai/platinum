import { expect, test } from 'bun:test';
import { createServer } from 'node:net';

test('standalone default-off file client never imports or waits on the database', async () => {
  let connects = 0;
  const sockets = new Set<import('node:net').Socket>();
  const db = createServer((socket) => { connects++; sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise<void>((resolve) => db.listen(0, '127.0.0.1', resolve));
  const address = db.address();
  if (!address || typeof address === 'string') throw new Error('test DB listener missing');
  const api = Bun.serve({ port: 0, fetch: () => Response.json({ code: 'volume_busy', retry_after: 7 }, { status: 503 }) });
  try {
    const child = Bun.spawn([process.execPath, '--no-env-file', '-e', `
      const { call, __setSharedfsFilesForTests } = await import('./src/vol/sharedfsFiles.ts');
      __setSharedfsFilesForTests({ url: process.env.TEST_FILE_API, token: 'synthetic' });
      const started = Date.now();
      try { await call('GET', 'synthetic', 'stat', {}, { timeoutMs: 20 }); process.exit(1); }
      catch (e) { console.log(JSON.stringify({ ms: Date.now()-started, status: e.status, retry: e.extra.retry_after })); }
    `], { cwd: import.meta.dir + '/../..', env: { ...process.env, PT_SENTRY_DSN: '', DATABASE_URL: `postgres://synthetic:synthetic@127.0.0.1:${address.port}/none`, TEST_FILE_API: `http://127.0.0.1:${api.port}` }, stdout: 'pipe', stderr: 'pipe' });
    const [exit, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(exit).toBe(0);
    expect(connects).toBe(0);
    const result = JSON.parse(stdout.trim());
    expect(result).toMatchObject({ status: 503, retry: 7 });
    expect(result.ms).toBeLessThan(1000);
  } finally { api.stop(true); for (const socket of sockets) socket.destroy(); db.close(); }
});
