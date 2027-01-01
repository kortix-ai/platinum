// Drive the real @actions/cache (Node, as in a workflow step) against a stack.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { join, relative } from 'node:path';

const SCRIPT = join(import.meta.dir, 'conformance', 'toolkit.mjs');

export type ToolkitResult = {
  code: number; json: Record<string, unknown>; stdout: string; stderr: string; ms: number; continued: boolean;
};

export async function toolkit(o: {
  url: string; token: string; ref?: string; cwd: string; tmp: string; args: string[]; env?: Record<string, string>;
  onSpawn?: (p: ReturnType<typeof Bun.spawn>) => void; timeoutMs?: number;
}): Promise<ToolkitResult> {
  const t0 = performance.now();
  const p = Bun.spawn(['node', SCRIPT, ...o.args], {
    cwd: o.cwd,
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '',
      ACTIONS_RESULTS_URL: `${o.url}/`,
      ACTIONS_RUNTIME_TOKEN: o.token,
      ACTIONS_CACHE_SERVICE_V2: 'true',
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_REF: o.ref ?? 'refs/heads/main',
      GITHUB_WORKSPACE: o.cwd,
      RUNNER_TEMP: o.tmp,
      RUNNER_OS: process.platform === 'darwin' ? 'macOS' : 'Linux',
      ...o.env,
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  o.onSpawn?.(p);
  const killer = setTimeout(() => p.kill(9), o.timeoutMs ?? 300_000);
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(killer);
  const line = stdout.split('\n').find(l => l.startsWith('{')) ?? '{}';
  return { code, json: JSON.parse(line), stdout, stderr, ms: performance.now() - t0, continued: stdout.includes('JOB CONTINUES') };
}

/** sha256 over (relative path, mode bits, content) of every file under dir, sorted. */
export function treeHash(dir: string): string {
  const h = createHash('sha256');
  const files: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p); else files.push(p);
    }
  };
  walk(dir);
  for (const f of files.sort()) h.update(relative(dir, f)).update('\0').update(readFileSync(f)).update('\0');
  return h.digest('hex');
}

/** A pnpm-store-shaped tree: many small files across nested dirs. */
export function makeSmallFiles(dir: string, totalBytes: number, avg = 6_000): number {
  let n = 0, written = 0;
  while (written < totalBytes) {
    const sub = join(dir, 'files', (n % 256).toString(16).padStart(2, '0'));
    if (n < 256) mkdirSync(sub, { recursive: true });
    const size = Math.max(64, Math.floor(avg * (0.2 + Math.random() * 1.6)));
    // Half text-like (compressible, as JS sources are), half random.
    const body = n % 2 ? randomBytes(size) : Buffer.from(`module.exports = ${JSON.stringify(randomBytes(size / 4).toString('hex'))};\n`.repeat(2).slice(0, size));
    writeFileSync(join(sub, `${n.toString(36)}-index.js`), body);
    written += size; n++;
  }
  return n;
}

export function makeLargeFile(dir: string, bytes: number): void {
  mkdirSync(dir, { recursive: true });
  const fd = openSync(join(dir, 'blob.bin'), 'w');
  const chunk = 8 << 20;
  for (let w = 0; w < bytes; w += chunk) writeSync(fd, randomBytes(Math.min(chunk, bytes - w)));
  closeSync(fd);
}
