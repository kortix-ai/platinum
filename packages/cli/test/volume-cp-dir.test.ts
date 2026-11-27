// Offline tests for where `pt vol cp -r ./dir NAME:/path` puts a tree. The docs pair
// `pt vol cp -r --overwrite ./dataset data:/dataset` with the SDK's
// `up.dir("./dataset", "/dataset")`, and say a re-upload after small changes is fast
// (docs/volumes.md). The CLI applied cp(1)'s rule instead, so the second run into an
// existing /dataset wrote /dataset/dataset (docs e2e run, 2026-11-27).
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const VOL = { id: 'vol_01J0000000000000000000000A', name: 'data', temporary: false, head_commit_id: 'vc_1' };

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
let dirs = new Set<string>();      // directories that exist on the volume
let planned: string[] = [];        // file paths the last upload plan named

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const p = u.pathname;
      if (p === '/v1/volumes/data' && (req.method === 'PUT' || req.method === 'GET')) return Response.json(VOL);
      if (p === `/v1/volumes/${VOL.id}/files/stat`) {
        const path = u.searchParams.get('path')!;
        return dirs.has(path)
          ? Response.json({ path, type: 'dir', size: 0, mode: 0o755, mtime: 0, commit_id: 'vc_1' })
          : Response.json({ error: 'not found', code: 'not_found' }, { status: 404 });
      }
      if (p === `/v1/volumes/${VOL.id}/files/upload` && req.method === 'POST') {
        const plan = await req.json() as { files: Array<{ path: string; blocks: string[] }> };
        planned = plan.files.map((f) => f.path).sort();
        return Response.json({ upload_id: 'vu_1', missing: [...new Set(plan.files.flatMap((f) => f.blocks))] });
      }
      if (p.includes('/files/upload/vu_1/blocks/')) return new Response(null, { status: 204 });
      if (p === `/v1/volumes/${VOL.id}/files/upload/vu_1/commit`) {
        return Response.json({ commit_id: 'vc_2', head_commit_id: 'vc_2', outcome: 'fast', overwritten: [], skipped: [], files: planned.length });
      }
      return Response.json({ error: 'no route', path: p }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server?.stop(true));

function dataset(): string {
  const root = mkdtempSync(join(tmpdir(), 'pt-cp-'));
  const src = join(root, 'dataset');
  mkdirSync(join(src, 'sub'), { recursive: true });
  writeFileSync(join(src, 'a.txt'), 'a');
  writeFileSync(join(src, 'sub', 'b.txt'), 'b');
  return src;
}

async function pt(args: string[]): Promise<string> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`pt exited ${code}\n--- stderr ---\n${err}\n--- stdout ---\n${out}`);
  return err + out;
}

describe('pt vol cp -r <dir> NAME:/path', () => {
  test('a re-upload into an existing directory updates it in place', async () => {
    dirs = new Set(['/', '/dataset']); planned = [];
    await pt(['vol', 'cp', '-r', '--overwrite', dataset(), 'data:/dataset']);
    expect(planned).toEqual(['/dataset/a.txt', '/dataset/sub/b.txt']);
  });

  test('a new path receives the tree', async () => {
    dirs = new Set(['/']); planned = [];
    await pt(['vol', 'cp', '-r', dataset(), 'data:/dataset']);
    expect(planned).toEqual(['/dataset/a.txt', '/dataset/sub/b.txt']);
  });

  test('a trailing slash, or the root, puts the tree inside under its own name', async () => {
    dirs = new Set(['/', '/backups']); planned = [];
    await pt(['vol', 'cp', '-r', dataset(), 'data:/backups/']);
    expect(planned).toEqual(['/backups/dataset/a.txt', '/backups/dataset/sub/b.txt']);
    planned = [];
    await pt(['vol', 'cp', '-r', dataset(), 'data:/']);
    expect(planned).toEqual(['/dataset/a.txt', '/dataset/sub/b.txt']);
  });
});
