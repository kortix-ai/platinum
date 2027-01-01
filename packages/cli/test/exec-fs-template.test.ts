// Offline end-to-end runs of the real CLI against a stub API, pinning the
// behaviours a user only notices when they break:
//   - an exec that hits its deadline says so and exits 124 (not a silent 255),
//     and --timeout actually reaches the request,
//   - `fs write ID PATH 'text'` uploads the text instead of an empty stdin,
//   - names resolve to ids, and `sandbox get` / `template get` / `snapshots` never print
//     storage internals (paths, buckets, keys, signatures).
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const SBX = 'sbx_01JQXY7Z8Q0000000000000000';
const TPL = 'tpl_01JQXY7Z8Q0000000000000000';
const INTERNAL = ['/var/platinum/data', 'host_01SECRET', 'platinum-bucket', 'templates/abc/manifest.json', 'sig-AAAA', 'snapshots/sbx/manifest'];

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
let execBodies: any[] = [];
let written: { path: string | null; body: string }[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const p = u.pathname;
      if (p === '/v1/sandboxes' && req.method === 'GET') {
        return Response.json({ rows: [{ id: SBX, name: 'box-a', state: 'running' }, { id: 'sbx_02OTHER', name: 'box-b', state: 'running' }], total: 2, has_more: false });
      }
      if (p === `/v1/sandboxes/${SBX}/exec`) {
        const body = await req.json();
        execBodies.push(body);
        const cmd = String(body.cmd?.[2] ?? '');
        if (cmd.startsWith('sleep')) {
          return Response.json({ result: { ok: false, stdout: 'partial\n', stderr: '', exit_code: -1, error: 'timeout', timed_out: true }, error: 'timeout' });
        }
        if (cmd === 'false') return Response.json({ result: { ok: true, stdout: '', stderr: 'nope\n', exit_code: 3 } });
        return Response.json({ result: { ok: true, stdout: 'hi\n', stderr: '', exit_code: 0 } });
      }
      if (p === `/v1/sandboxes/${SBX}/files` && req.method === 'PUT') {
        written.push({ path: u.searchParams.get('path'), body: await req.text() });
        return Response.json({ ok: true });
      }
      if (p === `/v1/sandboxes/${SBX}` && req.method === 'GET') {
        return Response.json({
          id: SBX, name: 'box-a', state: 'running', templateName: 'python', templateId: TPL, region: 'eu', cpu: 2, ramMb: 1024, diskGb: 10,
          hostId: 'host_01SECRET', internalIp: '10.0.0.7', vsockCid: 42, envVars: { TOKEN: 'sig-AAAA' },
          backupS3Bucket: 'platinum-bucket', backupS3Key: 'templates/abc/manifest.json', snapRefsMemKey: 'snapshots/sbx/manifest',
        });
      }
      if (p === `/v1/sandboxes/${SBX}/snapshots`) {
        return Response.json([{ id: 'snap_1', sandboxId: SBX, manifestKey: 'snapshots/sbx/manifest', manifestSignature: 'sig-AAAA', sizeBytes: 1048576, uniqueBytes: 10, volumeAttachmentManifest: { k: '/var/platinum/data' }, createdAt: '2026-10-01T00:00:00Z' }]);
      }
      if (p === '/v1/templates' && u.searchParams.get('name') === 'my-tpl') {
        return Response.json([{ id: TPL, name: 'my-tpl', orgId: 'org_1', state: 'ready' }]);
      }
      if (p === '/v1/templates/tpl_failed') {
        return Response.json({ id: 'tpl_failed', name: 'broken', state: 'failed', buildLogs: 'STEP 1/2\nERROR: exit 125' });
      }
      if (p === `/v1/templates/${TPL}`) {
        if (req.method === 'DELETE') return Response.json({ ok: true });
        return Response.json({
          id: TPL, name: 'my-tpl', version: '1.0.0', state: 'ready', image: 'python:3.12-slim', defaultCpu: 1, defaultRamMb: 512, defaultDiskGb: 2,
          rootfsPath: '/var/platinum/data/templates/x/rootfs.ext4', kernelPath: '/var/platinum/data/templates/_kernel/vmlinux',
          hostId: 'host_01SECRET', manifestS3Bucket: 'platinum-bucket', manifestS3Key: 'templates/abc/manifest.json', buildSpec: { token: 'sig-AAAA' },
        });
      }
      return Response.json({ error: 'no route', path: p }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server?.stop(true));

async function pt(args: string[], stdin = ''): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(stdin),
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

describe('pt sandbox exec', () => {
  test('a timed-out command prints its output, says it timed out, and exits 124', async () => {
    execBodies = [];
    const r = await pt(['sandbox', 'exec', SBX, 'sleep 33', '--timeout', '45']);
    expect(r.code).toBe(124);
    expect(r.out).toBe('partial\n');
    expect(r.err).toContain('timed out');
    expect(execBodies[0].timeout_ms).toBe(45_000);
  });

  test('no --timeout sends no timeout_ms; the command exit status passes through', async () => {
    execBodies = [];
    const r = await pt(['sandbox', 'exec', SBX, 'false']);
    expect(r.code).toBe(3);
    expect('timeout_ms' in execBodies[0]).toBe(false);
  });

  test('a sandbox name resolves to its id, and -o json emits the outcome', async () => {
    const r = await pt(['sandbox', 'exec', 'box-a', 'echo hi', '-o', 'json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ stdout: 'hi\n', exit_code: 0, timed_out: false });
  });
});

describe('pt sandbox fs write', () => {
  test('the content argument is what gets written', async () => {
    written = [];
    const r = await pt(['sandbox', 'fs', 'write', SBX, '/tmp/a.txt', 'hello world']);
    expect(r.code).toBe(0);
    expect(written).toEqual([{ path: '/tmp/a.txt', body: 'hello world' }]);
  });

  test('without content, stdin is written', async () => {
    written = [];
    const r = await pt(['sandbox', 'fs', 'write', SBX, '/tmp/b.txt'], 'from stdin');
    expect(r.code).toBe(0);
    expect(written).toEqual([{ path: '/tmp/b.txt', body: 'from stdin' }]);
  });
});

describe('internals stay out of CLI output', () => {
  test('template get by name shows user fields only, in table and json', async () => {
    for (const o of ['table', 'json']) {
      const r = await pt(['template', 'get', 'my-tpl', '-o', o]);
      expect(r.code).toBe(0);
      expect(r.out).toContain('python:3.12-slim');
      for (const s of INTERNAL) expect(r.out).not.toContain(s);
    }
  });

  test('template get prints the build logs from the API', async () => {
    const table = await pt(['template', 'get', 'tpl_failed']);
    expect(table.out).toContain('build logs');
    expect(table.out).toContain('ERROR: exit 125');
    const json = JSON.parse((await pt(['template', 'get', 'tpl_failed', '-o', 'json'])).out);
    expect(json.build_logs).toBe('STEP 1/2\nERROR: exit 125');
  });

  test('template rm accepts a name', async () => {
    const r = await pt(['template', 'rm', 'my-tpl']);
    expect(r.code).toBe(0);
    expect(r.err).toContain(TPL);
  });

  test('sandbox get by name shows user fields only, in table and json', async () => {
    for (const o of ['table', 'json']) {
      const r = await pt(['sandbox', 'get', 'box-a', '-o', o]);
      expect(r.code).toBe(0);
      expect(r.out).toContain('python');
      for (const s of [...INTERNAL, '10.0.0.7']) expect(r.out).not.toContain(s);
    }
  });

  test('snapshots never print keys, signatures or host paths', async () => {
    for (const o of ['table', 'json']) {
      const r = await pt(['sandbox', 'snapshots', SBX, '-o', o]);
      expect(r.code).toBe(0);
      expect(r.out).toContain('snap_1');
      for (const s of INTERNAL) expect(r.out).not.toContain(s);
    }
  });
});
