// Offline runs of the real CLI against a stub API:
//   - `sandbox cp` into a directory (trailing slash, or an existing directory the
//     API refuses with not_a_file) writes the file under its own name, both ways,
//   - `sandbox list` / `children` in json show forked_from_id and parent_id, and
//     none of the placement internals.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const SBX = 'sbx_01JQXY7Z8Q0000000000000000';
const FORK = 'sbx_01JQXY7Z8Q0000000000000001';
const DIRS = new Set(['/tmp', '/workspace']);

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
let puts: string[] = [];
let tmp = '';

const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id, name: null, state: 'running', templateName: 'python', region: 'eu', createdAt: '2026-10-01T00:00:00Z',
  hostId: 'host_01SECRET', internalIp: '10.0.0.7', vsockCid: 42, parentId: null, forkedFromId: null, ...extra,
});

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'pt-cp-'));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const p = u.pathname;
      if (p === `/v1/sandboxes/${SBX}/files` && req.method === 'PUT') {
        const path = u.searchParams.get('path') ?? '';
        puts.push(path);
        if (DIRS.has(path.replace(/\/$/, ''))) {
          return Response.json({ error: `cannot write ${path}: it is a directory`, code: 'not_a_file' }, { status: 409 });
        }
        return Response.json({ ok: true });
      }
      if (p === `/v1/sandboxes/${SBX}/files` && req.method === 'GET') return new Response('remote bytes');
      if (p === '/v1/sandboxes' && req.method === 'GET') {
        return Response.json({ rows: [row(FORK, { forkedFromId: SBX }), row(SBX)], total: 2 });
      }
      if (p === `/v1/sandboxes/${SBX}/children`) return Response.json([row(FORK, { parentId: SBX })]);
      return Response.json({ error: 'no route', path: p }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => { server?.stop(true); rmSync(tmp, { recursive: true, force: true }); });

async function pt(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

describe('pt sandbox cp', () => {
  test('a trailing slash on the remote side appends the file name', async () => {
    puts = [];
    const src = join(tmp, 'app.py');
    writeFileSync(src, 'print(1)\n');
    const r = await pt(['sandbox', 'cp', src, `${SBX}:/workspace/`]);
    expect(r.code).toBe(0);
    expect(puts).toEqual(['/workspace/app.py']);
  });

  test('a remote directory named without a slash gets the file name on retry', async () => {
    puts = [];
    const src = join(tmp, 'app.py');
    writeFileSync(src, 'print(1)\n');
    const r = await pt(['sandbox', 'cp', src, `${SBX}:/tmp`]);
    expect(r.code).toBe(0);
    expect(puts).toEqual(['/tmp', '/tmp/app.py']);
    expect(r.err).toContain('/tmp/app.py');
  });

  test('an explicit file target is written as given', async () => {
    puts = [];
    const src = join(tmp, 'app.py');
    writeFileSync(src, 'print(1)\n');
    expect((await pt(['sandbox', 'cp', src, `${SBX}:/tmp/main.py`])).code).toBe(0);
    expect(puts).toEqual(['/tmp/main.py']);
  });

  test('downloading into a local directory keeps the remote name', async () => {
    const r = await pt(['sandbox', 'cp', `${SBX}:/srv/out.txt`, tmp + '/']);
    expect(r.code).toBe(0);
    expect(readFileSync(join(tmp, 'out.txt'), 'utf8')).toBe('remote bytes');
  });
});

describe('pt sandbox list / children', () => {
  test('json shows forked_from_id for a fork and hides placement internals', async () => {
    const r = await pt(['sandbox', 'list', '-o', 'json']);
    expect(r.code).toBe(0);
    const rows = JSON.parse(r.out);
    expect(rows.find((s: any) => s.id === FORK).forked_from_id).toBe(SBX);
    expect(rows.find((s: any) => s.id === SBX).forked_from_id).toBeNull();
    for (const s of ['host_01SECRET', '10.0.0.7']) expect(r.out).not.toContain(s);
  });

  test('children json shows parent_id; the table still renders', async () => {
    const j = await pt(['sandbox', 'children', SBX, '-o', 'json']);
    expect(JSON.parse(j.out)[0]).toMatchObject({ id: FORK, parent_id: SBX });
    const t = await pt(['sandbox', 'children', SBX]);
    expect(t.out).toContain(FORK);
    expect(t.out).toContain('python');
  });
});
