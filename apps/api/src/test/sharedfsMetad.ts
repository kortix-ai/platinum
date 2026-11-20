// A real `sharedfs metad` (memory store) with its file API, for tests at
// the Go + TypeScript seam. Built from hosts/sharedfs with the local Go
// toolchain; `hasGo` is false (and tests should skip) without one.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { __setSharedfsFilesForTests } from '../vol/sharedfsFiles';
import { __setSharedfsAccessSecretForTests } from '../vol/sharedfsAccess';

const SFS_DIR = resolve(import.meta.dir, '../../../../hosts/sharedfs');
export const hasGo = spawnSync('go', ['version']).status === 0;

async function freePort(): Promise<number> {
  return new Promise((ok) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => ok(p)); });
  });
}

export type TestMetad = { url: string; token: string; stop(): void };

/**
 * Build and start metad with `-files`, and point the control plane's file
 * client at it. requireCred: metad and its file API require a credential
 * ("cred" in -allow), and this control plane signs with the token.
 */
export async function startTestMetad(o: { requireCred?: boolean } = {}): Promise<TestMetad> {
  const dir = mkdtempSync(join(tmpdir(), 'sfs-metad-'));
  const bin = join(dir, 'sharedfs');
  const b = spawnSync('go', ['build', '-o', bin, './cmd/sharedfs'], { cwd: SFS_DIR, encoding: 'utf8' });
  if (b.status !== 0) throw new Error(`go build: ${b.stderr}`);
  const token = `test-${crypto.randomUUID()}`;
  const [ops, http, files] = [await freePort(), await freePort(), await freePort()];
  const p: ChildProcess = spawn(bin, ['metad', '-kv', 'mem', '-listen', `127.0.0.1:${ops}`, '-http', `127.0.0.1:${http}`,
    '-files', `127.0.0.1:${files}`, '-chunks', join(dir, 'chunks'), '-fsync=false',
    ...(o.requireCred ? ['-allow', 'cred,127.0.0.1/32,::1/128'] : [])], {
    env: { ...process.env, SFS_FILES_TOKEN: token }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = '';
  p.stderr!.on('data', (d) => { log += String(d); });
  const url = `http://127.0.0.1:${files}`;
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${url}/healthz`)).ok) break; } catch { /* not up yet */ }
    if (i > 100) { p.kill('SIGKILL'); throw new Error(`metad did not start: ${log}`); }
    await Bun.sleep(100);
  }
  __setSharedfsFilesForTests({ url, token });
  if (o.requireCred) __setSharedfsAccessSecretForTests(token);
  return {
    url, token,
    stop() {
      __setSharedfsFilesForTests(null);
      if (o.requireCred) __setSharedfsAccessSecretForTests(undefined);
      p.kill('SIGTERM');
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
