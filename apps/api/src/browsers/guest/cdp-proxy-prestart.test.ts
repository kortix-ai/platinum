// Prestart (cdp-proxy.cjs, image.ts PROXY_PRESTART): a proxy started before the template's image is
// taken waits at its first statement until the create's hold releases it, then runs as a cold start.
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { execFileSync } from 'node:child_process';

const PROXY = join(import.meta.dir, 'cdp-proxy.cjs');
const dirs: string[] = [];
const procs: { kill: () => void }[] = [];
afterEach(() => { for (const p of procs.splice(0)) p.kill(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const listening = (port: number) => new Promise<boolean>((resolve) => {
  const s = createConnection({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(true); });
  s.on('error', () => resolve(false));
});
const freePort = () => 20000 + Math.floor(Math.random() * 10000);

test('a prestarted proxy listens only once its hold releases it', async () => {
  const d = mkdtempSync(join(tmpdir(), 'prestart-')); dirs.push(d);
  const fifo = join(d, 'go'), env = join(d, 'release.env'), port = freePort();
  execFileSync('mkfifo', [fifo]);
  const p = Bun.spawn(['node', PROXY], {
    env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(port + 1), PT_RUN_DIR: d,
      PT_PROXY_PRESTART_FIFO: fifo, PT_PROXY_RELEASE_ENV: env },
    stdout: 'ignore', stderr: 'pipe',
  });
  procs.push(p);
  await Bun.sleep(700);
  expect(await listening(port)).toBe(false);
  writeFileSync(env, 'PT_BROWSER_START=2\nPT_BROWSER_CAMO=4\nNOT_OURS=1\n');
  writeFileSync(fifo, 'go\n');
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { await Bun.sleep(20); up = await listening(port); }
  expect(up).toBe(true);
});

test('nothing above the prestart block reads the env or draws a random value', () => {
  const src = readFileSync(PROXY, 'utf8');
  const block = src.indexOf('if (process.env.PT_PROXY_PRESTART_FIFO) {');
  expect(block).toBeGreaterThan(0);
  const before = src.slice(0, block).split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*') && !l.trim().startsWith('/*'));
  expect(before.join('\n')).not.toMatch(/process\.env|Math\.random|randomBytes|getRandomValues|randomUUID|require\(/);
  // The class name comes from the kernel's pool, reseeded on each restore, not node's generator.
  expect(src).not.toMatch(/CLASS_NAME = .*randomBytes/);
  expect(src).toContain("fs.openSync('/dev/urandom', 'r')");
});
