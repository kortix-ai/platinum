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

export type TestMetad = {
  url: string; token: string; stop(): void;
  /** SIGKILL, as a crash: only a pg store is still there after. */
  crash(): void;
  /** The same metad again, on the same store. */
  restart(): Promise<void>;
};

/**
 * Build and start metad with `-files`, and point the control plane's file
 * client at it. requireCred: metad and its file API require a credential
 * ("cred" in -allow), and this control plane signs with the token.
 * pg: keep its metadata in this Postgres (a migrated one) instead of memory.
 */
export async function startTestMetad(o: { requireCred?: boolean; pg?: string } = {}): Promise<TestMetad> {
  const dir = mkdtempSync(join(tmpdir(), 'sfs-metad-'));
  const bin = join(dir, 'sharedfs');
  const b = spawnSync('go', ['build', '-o', bin, './cmd/sharedfs'], { cwd: SFS_DIR, encoding: 'utf8' });
  if (b.status !== 0) throw new Error(`go build: ${b.stderr}`);
  const token = `test-${crypto.randomUUID()}`;
  // A port freePort found is free only when asked: another test process on
  // the runner can bind it before metad does, and metad then exits on
  // "address already in use". Start it again on new ports. Ready means this
  // process logged both its file API and its ops/http listeners on the ports
  // it was given, and the file API answers: a healthz alone could reach
  // another process's metad on a port this one failed to bind.
  let p: ChildProcess;
  let url = '';
  const prefix = `sfs-test-${crypto.randomUUID().slice(0, 8)}`;
  if (o.pg) { // a new store refuses to serve until it is initialized
    const r = spawnSync(bin, ['metad-init', '-kv', 'pg', '-cluster', o.pg, '-prefix', prefix], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`metad-init: ${r.stderr}`);
  }
  const start = async () => { for (let attempt = 1; ; attempt++) {
    const [ops, http, files] = [await freePort(), await freePort(), await freePort()];
    p = spawn(bin, ['metad', ...(o.pg ? ['-kv', 'pg', '-cluster', o.pg, '-prefix', prefix] : ['-kv', 'mem']), '-listen', `127.0.0.1:${ops}`, '-http', `127.0.0.1:${http}`,
      '-files', `127.0.0.1:${files}`, '-chunks', join(dir, 'chunks'), '-fsync=false',
      ...(o.requireCred ? ['-allow', 'cred,127.0.0.1/32,::1/128'] : [])], {
      env: { ...process.env, SFS_FILES_TOKEN: token }, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let log = '';
    let exited = false;
    p.stderr!.on('data', (d) => { log += String(d); });
    p.on('exit', () => { exited = true; });
    url = `http://127.0.0.1:${files}`;
    const listening = () => log.includes(`file API listening on 127.0.0.1:${files}`) && log.includes(`metad listening ops=127.0.0.1:${ops} http=127.0.0.1:${http}`);
    let up = false;
    for (let i = 0; i <= 100 && !exited; i++) {
      if (listening()) {
        try { if ((await fetch(`${url}/healthz`)).ok) { up = !exited; break; } } catch { /* not up yet */ }
      }
      await Bun.sleep(100);
    }
    if (up) break;
    p.kill('SIGKILL');
    if (attempt < 5 && log.includes('address already in use')) continue;
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`metad did not start: ${log}`);
  }
  __setSharedfsFilesForTests({ url, token });
  };
  await start();
  if (o.requireCred) __setSharedfsAccessSecretForTests(token);
  return {
    url, token,
    crash() { p.kill('SIGKILL'); },
    restart: start,
    stop() {
      __setSharedfsFilesForTests(null);
      if (o.requireCred) __setSharedfsAccessSecretForTests(undefined);
      p.kill('SIGTERM');
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
