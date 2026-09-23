import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lifecycleOperationId, renderVolumeLifecycle, volumeCommand } from '../src/commands/volume';

function operationCtx(calls: string[]) {
  return {
    output: 'json',
    client: {
      get: async (path: string) => {
        calls.push(path);
        return { id: 'jop_1', operation_id: 'jop_1', kind: 'checkpoint', state: 'succeeded', poll_after_ms: null };
      },
    },
  };
}

test('JuiceFS initial create and checkpoint receipts poll by operation_id, not resource id', async () => {
  const calls: string[] = [];
  const original = process.stdout.write;
  let output = '';
  (process.stdout as any).write = (chunk: unknown) => { output += String(chunk); return true; };
  try {
    await renderVolumeLifecycle(operationCtx(calls), {
      id: 'vol_j', type: 'shared', driver: 'juicefs', state: 'pending', operation_id: 'jop_create',
    }, true, '100');
    await renderVolumeLifecycle(operationCtx(calls), {
      id: 'vsnap_j', volume_id: 'vol_j', driver: 'juicefs', state: 'creating', operation_id: 'jop_checkpoint',
    }, true, '100');
    // A Local resource receipt has no operation id or operation kind, so
    // --wait must not turn vol_local into /v1/volume-operations/vol_local.
    await renderVolumeLifecycle(operationCtx(calls), { id: 'vol_local', type: 'local', state: 'available' }, true, '100');
  } finally {
    (process.stdout as any).write = original;
  }
  expect(calls).toEqual(['/v1/volume-operations/jop_create', '/v1/volume-operations/jop_checkpoint']);
  expect(output).toContain('jop_1');
});

test('restore-fork uses its nested operation and preserves the new target id after --wait', async () => {
  const calls: string[] = [];
  const original = process.stdout.write;
  let output = '';
  (process.stdout as any).write = (chunk: unknown) => { output += String(chunk); return true; };
  try {
    const restore = {
      operation: { id: 'jop_restore', operation_id: 'jop_restore', kind: 'restore', state: 'dispatched' },
      target_volume_id: 'vol_fork', source_volume_id: 'vol_j', snapshot_id: 'vsnap_j',
    };
    expect(lifecycleOperationId(restore)).toBe('jop_restore');
    await renderVolumeLifecycle(operationCtx(calls), restore, true, '100');
  } finally {
    (process.stdout as any).write = original;
  }
  expect(calls).toEqual(['/v1/volume-operations/jop_restore']);
  expect(output).toContain('vol_fork');
});

test('Git project usage reconcile waits on its nested durable operation', async () => {
  const calls: string[] = [];
  const original = process.stdout.write;
  try {
    (process.stdout as any).write = () => true;
    const result = {
      project_id: 'jfgp_1',
      operation: { id: 'jop_git_usage', kind: 'git_project_usage', state: 'dispatched' },
    };
    expect(lifecycleOperationId(result)).toBe('jop_git_usage');
    await renderVolumeLifecycle(operationCtx(calls), result, true, '100');
  } finally {
    (process.stdout as any).write = original;
  }
  expect(calls).toEqual(['/v1/volume-operations/jop_git_usage']);
});

test('volume command exposes the public Git workspace lifecycle without repository internals', () => {
  const command = volumeCommand as any;
  expect(command.subCommands.snapshots.subCommands.restore.args['idempotency-key']).toBeDefined();
  expect(command.subCommands.snapshots.subCommands.restore.args['timeout-ms']).toBeDefined();
  expect(command.subCommands.checkpoints).toBe(command.subCommands.snapshots);
  expect(command.subCommands.attach).toBe(command.subCommands.mount);
  expect(command.subCommands.detach).toBe(command.subCommands.unmount);
  expect(command.subCommands.git.subCommands.projects.subCommands.merge.args['idempotency-key']).toBeDefined();
  expect(command.subCommands.git.subCommands.projects.subCommands.usage.subCommands.reconcile.args.wait).toBeDefined();
  expect(command.subCommands.git.subCommands.workspaces.subCommands.create.args['base-commit']).toBeDefined();
  expect(command.subCommands.git.subCommands.workspaces.subCommands.create.args.remote).toBeUndefined();
  expect(command.subCommands.git.subCommands.workspaces.subCommands.create.args.gitdir).toBeUndefined();
});

// End-to-end through the real `pt` entrypoint against a throwaway server that
// speaks the volumes API, so what is asserted is what goes over the wire.
const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MIB = 1024 * 1024;
const VOLUME = { id: 'vol_j', name: 'data', status: 'ready', size_gib: 4, used_bytes: null, created_at: '2026-09-19T00:00:00.000Z' };
const RECEIPT = {
  barrier_id: 'vbar_1', volume_id: 'vol_j', generation: 1, state: 'settled', covers: {},
  attachments_at_barrier: [], reason: null, created_at: '2026-09-19T00:00:00.000Z', settled_at: '2026-09-19T00:00:00.000Z',
};

/** Regular-file names in a ustar stream (PAX `path` records included). */
function tarNames(buf: Buffer): string[] {
  const names: string[] = [];
  let pax: string | undefined;
  for (let off = 0; off + 512 <= buf.length;) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const size = parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim() || '0', 8);
    const type = String.fromCharCode(header[156]!);
    const body = buf.subarray(off + 512, off + 512 + size);
    if (type === 'x') pax = /\d+ path=(.*)\n/.exec(body.toString('utf8'))?.[1];
    else { names.push(pax ?? header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')); pax = undefined; }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

describe('volume commands over the wire', () => {
  let server: ReturnType<typeof Bun.serve>;
  let apiUrl = '';
  let seen: Array<{ method: string; path: string; query: string; key: string | null; body: unknown }> = [];
  let mounted = false;
  let entries: string[] = [];
  let parts: Array<{ path: string; n: number; ok: boolean }> = [];
  let scratch = '';
  let failNextMutation = false;

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), 'pt-volume-test-'));
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const p = url.pathname;
        const raw = Buffer.from(await req.arrayBuffer());
        const json = req.headers.get('content-type')?.includes('json') && raw.length ? JSON.parse(raw.toString()) : undefined;
        seen.push({ method: req.method, path: p, query: url.search, key: req.headers.get('idempotency-key'), body: json });
        if (req.method !== 'GET' && failNextMutation) {
          failNextMutation = false;
          return Response.json({ error: 'upstream reset', code: 'unavailable' }, { status: 503 });
        }
        if (p === '/v1/volumes/limits') return Response.json({ capacity: { default_gib: 4, max_gib: 1000, unit: 'GiB' } });
        if (p === '/v1/volumes' && req.method === 'POST') return Response.json({ ...VOLUME, name: json.name, size_gib: json.size_gib ?? 4 }, { status: 201 });
        if (p === '/v1/volumes' && req.method === 'GET') return Response.json({ volumes: [VOLUME] });
        if (/^\/v1\/volumes\/(vol_j|data)$/.test(p) && req.method === 'GET') return Response.json(VOLUME);
        if (p === '/v1/volumes/vol_j' && req.method === 'DELETE') {
          return mounted ? Response.json({ error: 'the volume is mounted', code: 'in_use' }, { status: 409 }) : new Response(null, { status: 204 });
        }
        if (p === '/v1/volumes/vol_j/mounts') {
          return Response.json({ mounts: mounted ? [{ volume_id: 'vol_j', sandbox_id: 'sbx_1', mount_path: '/mnt/data', read_only: false, sub_path: '', status: 'attached' }] : [] });
        }
        if (p === '/v1/volumes/vol_j/mounts/sbx_1' && req.method === 'DELETE') { mounted = false; return new Response(null, { status: 204 }); }
        if (p === '/v1/volumes/vol_j/uploads') return Response.json({ id: 'vbu_1', state: 'open', force: false, expires_at: null }, { status: 201 });
        if (p === '/v1/volumes/vol_j/uploads/vbu_1/entries') {
          entries.push(...tarNames(raw));
          return Response.json({ written: 0, directories: 0, bytes: raw.length });
        }
        if (p === '/v1/volumes/vol_j/uploads/vbu_1/parts') {
          const sha = createHash('sha256').update(raw).digest('hex');
          parts.push({ path: url.searchParams.get('path')!, n: Number(url.searchParams.get('n')), ok: sha === req.headers.get('x-pt-sha256') });
          return Response.json({ sha256: sha });
        }
        if (p === '/v1/volumes/vol_j/uploads/vbu_1/close') return Response.json({ id: 'vbu_1', state: 'closed', force: false, expires_at: null, completed: [...new Set(parts.map((x) => x.path))] });
        if (p.endsWith('/barriers')) return Response.json(RECEIPT, { status: 201 });
        return Response.json({ operation: { id: 'jop_1', kind: 'restore', state: 'dispatched' }, target_volume_id: 'vol_fork' }, { status: 202 });
      },
    });
    apiUrl = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => { server?.stop(true); rmSync(scratch, { recursive: true, force: true }); });
  beforeEach(() => { seen = []; mounted = false; entries = []; parts = []; failNextMutation = false; });

  async function pt(args: string[]): Promise<{ code: number; out: string; err: string }> {
    const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
      stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'json' },
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, out, err };
  }
  const mutations = () => seen.filter((c) => c.method !== 'GET');

  test('create sends the name and size in GiB', async () => {
    const r = await pt(['volume', 'create', 'data', '--size', '8']);
    expect(r.code).toBe(0);
    expect(mutations()).toEqual([expect.objectContaining({ method: 'POST', path: '/v1/volumes', body: { name: 'data', size_gib: 8, if_exists: 'error' } })]);
    expect(JSON.parse(r.out).size_gib).toBe(8);
  });

  test('rm of a mounted volume names the unmount, and --force unmounts first', async () => {
    mounted = true;
    const refused = await pt(['volume', 'rm', 'data']);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain('pt volume unmount data --sandbox sbx_1 --mount-path /mnt/data');
    const forced = await pt(['volume', 'rm', 'data', '--force']);
    expect(forced.code).toBe(0);
    expect(mutations().slice(-2).map((m) => `${m.method} ${m.path}`)).toEqual(['DELETE /v1/volumes/vol_j/mounts/sbx_1', 'DELETE /v1/volumes/vol_j']);
  });

  test('a directory upload is one batch session: entries under the destination, large files as verified parts', async () => {
    const tree = join(scratch, 'tree');
    mkdirSync(join(tree, 'sub'), { recursive: true });
    writeFileSync(join(tree, 'a.txt'), 'hello');
    writeFileSync(join(tree, 'sub', 'b.txt'), 'world');
    writeFileSync(join(tree, 'big.bin'), Buffer.alloc(64 * MIB + 1, 7));
    const r = await pt(['volume', 'files', 'upload', 'data', tree, '--path', 'in/here']);
    expect(r.code).toBe(0);
    expect(entries.sort()).toEqual(['in', 'in/here', 'in/here/a.txt', 'in/here/sub', 'in/here/sub/b.txt'].map((n) => n.endsWith('.txt') ? n : `${n}/`).sort());
    expect(parts.sort((a, b) => a.n - b.n)).toEqual([0, 1, 2].map((n) => ({ path: 'in/here/big.bin', n, ok: true })));
    expect(mutations().at(-1)!.path).toBe('/v1/volumes/vol_j/uploads/vbu_1/close');
  }, 30_000);

  test('barrier by name resolves the id and prints the generated key with the receipt', async () => {
    const r = await pt(['volume', 'sync', 'barrier', 'data']);
    expect(r.code).toBe(0);
    const key = mutations()[0]!.key!;
    expect(key).toMatch(UUID);
    expect(mutations()[0]!.path).toBe('/v1/volumes/vol_j/barriers');
    expect(JSON.parse(r.out).idempotency_key).toBe(key);
  });

  test('a supplied --idempotency-key is sent verbatim', async () => {
    const r = await pt(['volume', 'snapshots', 'restore', 'vol_j', 'vsnap_1', '--idempotency-key', 'order-42:restore']);
    expect(r.code).toBe(0);
    expect(mutations()[0]!.key).toBe('order-42:restore');
  });

  test('a failed restore prints the generated key so a rerun can recover it', async () => {
    failNextMutation = true;
    const r = await pt(['volume', 'snapshots', 'restore', 'vol_j', 'vsnap_1']);
    expect(r.code).not.toBe(0);
    const key = mutations()[0]!.key!;
    expect(key).toMatch(UUID);
    expect(mutations()).toHaveLength(1); // no automatic retry
    expect(r.err).toContain(`--idempotency-key ${key}`);
  });
});
