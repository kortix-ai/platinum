// Offline unit tests — every request goes through an injected fetch, so
// `bun test` passes with no control plane, no network, no credentials.
import { describe, test, expect } from 'bun:test';
import {
  Platinum, Sandbox, Template, ExecResult,
  PlatinumError, ValidationError, AuthenticationError, ForbiddenError,
  NotFoundError, ConflictError, RateLimitError, ServerError,
  PlatinumTimeoutError, PlatinumConnectionError, JuicefsManualRecoveryRequiredError,
  AtomicReplaceUnsupportedError,
  serializeVolumeCreateSpec, volumeGiBToBytes, volumeSizeGiB,
  MAX_EXEC_TIMEOUT_MS,
} from '../src/index.js';

type Call = { method: string; url: URL; body?: unknown; headers?: Headers };

/** fetch stub that records calls and answers from a route table. */
function mockFetch(routes: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    const call: Call = { method: init?.method ?? 'GET', url: new URL(String(url)), body: init?.body, headers: new Headers(init?.headers) };
    calls.push(call);
    return routes(call);
  }) as typeof fetch;
  return { calls, fetch: f };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const json = (status: number, body: unknown, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function client(routes: (call: Call) => Response | Promise<Response>) {
  const m = mockFetch(routes);
  return { dn: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: m.fetch }), calls: m.calls };
}

describe('resource ids stay inside one URL segment', () => {
  const invalid = ['.', '..', '../volumes/vol_victim', '%2e%2e', '%252e%252e', 'a/b', 'a\\b', 'a?b', 'a#b', 'a\n', 'a\0'];

  for (const id of invalid) {
    test(`rejects ${JSON.stringify(id)} before fetch`, async () => {
      const { dn, calls } = client(() => json(200, {}));
      await expect(dn.sandboxes.delete(id)).rejects.toMatchObject({
        name: 'ValidationError', code: 'invalid_resource_id', status: 0,
      });
      expect(calls).toHaveLength(0);
    });
  }

  test('covers nested ids while preserving valid routes and low-level request', async () => {
    const { dn, calls } = client(() => json(200, {}));
    await expect(dn.webhooks.retryDelivery('wh_1', '../sandboxes/sbx_victim'))
      .rejects.toMatchObject({ code: 'invalid_resource_id' });
    await expect(dn.volumes.snapshots.delete('vol_1', '..'))
      .rejects.toMatchObject({ code: 'invalid_resource_id' });
    await expect(dn.volumes.git.projects.delete('../volumes/vol_victim'))
      .rejects.toMatchObject({ code: 'invalid_resource_id' });
    await expect(dn.secrets.get('..'))
      .rejects.toMatchObject({ code: 'invalid_resource_id' });
    await expect(new Sandbox(dn, 'sbx_1').secrets.detach('..'))
      .rejects.toMatchObject({ code: 'invalid_resource_id' });
    await expect(new Sandbox(dn, 'sbx_1').unexpose('..' as unknown as number))
      .rejects.toMatchObject({ code: 'invalid_port' });
    expect(calls).toHaveLength(0);

    await dn.sandboxes.delete('sbx_valid-1');
    expect(calls[0].url.pathname).toBe('/v1/sandboxes/sbx_valid-1');

    // The expert escape hatch still accepts a complete caller-owned path.
    await dn.request('GET', '/v1/volumes/by-name', undefined, { query: { name: 'x' } });
    expect(calls[1].url.pathname).toBe('/v1/volumes/by-name');
  });
});

/** A fetch that answers 200 with a body stream that never closes — but errors
 *  the moment its AbortSignal fires, so a consumer's arrayBuffer()/reader.read()
 *  rejects. Reproduces a server that sends headers then stalls the body. */
function stalledFetch(): typeof fetch {
  return ((_url: any, init: any) => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const sig: AbortSignal | undefined = init?.signal;
        const onAbort = () => { try { controller.error(new DOMException('aborted', 'AbortError')); } catch { /* already closed */ } };
        if (sig) { if (sig.aborted) onAbort(); else sig.addEventListener('abort', onAbort); }
      },
    });
    return Promise.resolve(new Response(stream, { status: 200 }));
  }) as typeof fetch;
}

describe('constructor', () => {
  test('PT_TOKEN env fallback + typed missing-token error', () => {
    const prev = process.env.PT_TOKEN;
    try {
      delete process.env.PT_TOKEN;
      let err: unknown;
      try { new Platinum({ apiUrl: 'http://t' }); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(PlatinumError);
      expect((err as PlatinumError).code).toBe('missing_token');
      process.env.PT_TOKEN = 'env-tok';
      expect(new Platinum({ apiUrl: 'http://t' }).token).toBe('env-tok');
    } finally {
      if (prev === undefined) delete process.env.PT_TOKEN; else process.env.PT_TOKEN = prev;
    }
  });

  test('url alias + trailing-slash strip + empty env not treated as a url', () => {
    const prev = process.env.PT_API_URL;
    try {
      expect(new Platinum({ token: 't', url: 'http://a//' }).apiUrl).toBe('http://a');
      process.env.PT_API_URL = '';
      expect(new Platinum({ token: 't' }).apiUrl).toBe('http://127.0.0.1:3000');
    } finally {
      if (prev === undefined) delete process.env.PT_API_URL; else process.env.PT_API_URL = prev;
    }
  });
});

describe('Volume capacity', () => {
  test('reads the server policy instead of assuming a maximum', async () => {
    const { dn, calls } = client(() => json(200, {
      capacity: { default_gib: 5, max_gib: 64, unit: 'GiB', default_bytes: 5368709120, max_bytes: 68719476736 },
      permitted: { local: true, shared: true, juicefs: false },
    }));
    const policy = await dn.volumes.limits();
    expect(calls[0].url.pathname).toBe('/v1/volumes/limits');
    expect(policy.capacity.max_gib).toBe(64);
    // A GiB is 2^30 bytes. A single place where 10^9 crept in would
    // under-provision every volume by 7% and nothing would report it.
    expect(policy.capacity.default_bytes).toBe(volumeGiBToBytes(policy.capacity.default_gib));
    expect(volumeGiBToBytes(5)).toBe(5_368_709_120);
  });

  test('sizeGiB serializes to the frozen size_gb wire field', async () => {
    const { dn, calls } = client(() => json(201, { id: 'vol_1', name: 'data', type: 'local', size_gb: 5, state: 'available' }));
    await dn.volumes.create({ name: 'data', type: 'local', sizeGiB: 5 });
    expect(JSON.parse(String(calls[0].body))).toEqual({ name: 'data', type: 'local', size_gb: 5 });
    // Both spellings, disagreeing, is a volume of the wrong size. Refuse it
    // rather than silently picking a winner.
    expect(() => serializeVolumeCreateSpec({ size_gb: 4, sizeGiB: 5 })).toThrow(ValidationError);
    expect(serializeVolumeCreateSpec({ size_gb: 5, sizeGiB: 5 })).toEqual({ size_gb: 5 });
  });

  test('capacity is readable under a name that states its unit', () => {
    expect(volumeSizeGiB({ size_gb: 20, capacity: { gib: 20 } })).toBe(20);
    // An older control plane sends only the frozen field; it means the same.
    expect(volumeSizeGiB({ size_gb: 20 })).toBe(20);
  });

  test('a refusal above the maximum arrives with the numbers on the body', async () => {
    const { dn } = client(() => json(413, {
      error: 'volume capacity of 64 GiB exceeds the 5 GiB maximum for this organization',
      code: 'volume_capacity_above_max', requested_gib: 64, max_gib: 5, unit: 'GiB',
    }));
    try {
      await dn.volumes.create({ name: 'too-big', type: 'local', sizeGiB: 64 });
      throw new Error('expected a refusal');
    } catch (error: any) {
      expect(error).toBeInstanceOf(PlatinumError);
      expect(error.code).toBe('volume_capacity_above_max');
      expect(error.body.max_gib).toBe(5);
      expect(error.body.unit).toBe('GiB');
    }
  });
});

describe('Shared Volumes', () => {
  test('serializes named create, explicit create-time attachment, and direct file APIs without dropping subpath/mode', async () => {
    const { dn, calls } = client((call) => {
      if (call.url.pathname === '/v1/volumes/vol_1/files/download') return new Response('dataset', { status: 200 });
      return json(200, { id: 'vol_1', name: 'project-data', type: 'shared', size_gb: 20, state: 'available' });
    });
    await dn.volumes.create({ name: 'project-data', type: 'shared', size_gb: 20 });
    await dn.volumes.resize('vol_1', 25);
    await dn.sandboxes.create({ template: 'pt-base', volumes: [{ volume_id: 'vol_1', mount_path: '/mnt/project', subpath: 'users/alice', mode: 'ro' }] });
    await dn.volumes.attach('vol_1', 'sbx_1', { mountPath: '/mnt/project', subpath: 'users/alice', mode: 'ro' });
    await dn.volumes.files.mkdir('vol_1', 'datasets');
    const response = await dn.volumes.files.download('vol_1', 'datasets/a.txt');
    expect(await response.text()).toBe('dataset');

    expect(JSON.parse(String(calls[0].body))).toEqual({ name: 'project-data', type: 'shared', size_gb: 20 });
    expect(JSON.parse(String(calls[1].body))).toEqual({ size_gb: 25 });
    expect(JSON.parse(String(calls[2].body)).volumes).toEqual([
      { volume_id: 'vol_1', mount_path: '/mnt/project', subpath: 'users/alice', mode: 'ro' },
    ]);
    expect(JSON.parse(String(calls[3].body))).toEqual({ sandbox_id: 'sbx_1', mount_path: '/mnt/project', subpath: 'users/alice', mode: 'ro' });
    // Every lifecycle mutation carries a key; the server ignores it for
    // Local/object-FUSE volumes. Each logical call gets its own.
    const keys = [calls[0], calls[1], calls[3]].map((c) => c.headers?.get('idempotency-key'));
    for (const k of keys) expect(k).toMatch(UUID);
    expect(new Set(keys).size).toBe(3);
    expect(calls[5].url.searchParams.get('path')).toBe('datasets/a.txt');
  });

  test('streaming download preserves typed errors instead of returning a failed Response', async () => {
    const { dn } = client(() => json(404, { error: 'file not found', code: 'not_found' }));
    await expect(dn.volumes.files.download('vol_1', 'gone')).rejects.toBeInstanceOf(NotFoundError);
  });

  test('adds the known length without buffering byte-like uploads and rejects unbounded streams', async () => {
    const { dn, calls } = client(() => json(200, { path: 'datasets/a.bin', size_bytes: 3 }));
    const body = new Uint8Array([1, 2, 3]);
    await dn.volumes.files.upload('vol_1', 'datasets/a.bin', body);
    expect(calls[0].headers?.get('content-length')).toBe('3');
    expect(calls[0].body).toBe(body);

    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(body); controller.close(); } });
    await expect(dn.volumes.files.upload('vol_1', 'datasets/b.bin', stream))
      .rejects.toMatchObject({ code: 'content_length_required' });
    await dn.volumes.files.upload('vol_1', 'datasets/b.bin', stream, { contentLength: 3 });
    expect(calls[1].headers?.get('content-length')).toBe('3');
    expect(calls[1].body).toBe(stream);
  });

  test('serializes explicit volume snapshot create, restore, list, and delete', async () => {
    const { dn, calls } = client(() => json(200, { id: 'vsnap_1', volume_id: 'vol_1', state: 'ready' }));
    await dn.volumes.snapshots.create('vol_1');
    await dn.volumes.snapshots.list('vol_1');
    await dn.volumes.snapshots.restore('vol_1', 'vsnap_1');
    await dn.volumes.snapshots.delete('vol_1', 'vsnap_1');
    expect(calls.map((call) => [call.method, call.url.pathname])).toEqual([
      ['POST', '/v1/volumes/vol_1/snapshots'],
      ['GET', '/v1/volumes/vol_1/snapshots'],
      ['POST', '/v1/volumes/vol_1/snapshots/vsnap_1/restore'],
      ['DELETE', '/v1/volumes/vol_1/snapshots/vsnap_1'],
    ]);
  });

  test('surfaces asynchronous deletion and can request only in-progress tombstones', async () => {
    const { dn, calls } = client((call) => call.method === 'DELETE'
      ? json(202, { id: 'vol_1', state: 'deleting' })
      : json(200, [{ id: 'vol_1', name: 'project', type: 'shared', state: 'deleting', deletion_started_at: '2026-08-24T00:00:00Z' }]));
    await dn.volumes.list({ includeDeleting: true });
    const deletion = await dn.volumes.delete('vol_1');
    expect(calls[0].url.searchParams.get('include_deleting')).toBe('true');
    expect(calls[0].url.searchParams.has('include_deleted')).toBe(false);
    expect(deletion).toEqual({ id: 'vol_1', state: 'deleting' });
  });

  test('models JuiceFS create/reconcile/restore-fork operations with one stable caller recovery key', async () => {
    const { dn, calls } = client((call) => {
      if (call.url.pathname === '/v1/volume-operations/op_1') {
        return json(200, { id: 'op_1', operation_id: 'op_1', kind: 'usage', state: 'succeeded', volume_id: 'vol_j', created_at: '2026-08-28T00:00:00Z', completed_at: '2026-08-28T00:00:01Z', poll_after_ms: null });
      }
      if (call.url.pathname.endsWith('/usage/reconcile')) {
        return json(202, { id: 'op_1', operation_id: 'op_1', kind: 'usage', state: 'dispatched', volume_id: 'vol_j', created_at: '2026-08-28T00:00:00Z', poll_after_ms: 1 });
      }
      if (call.url.pathname.endsWith('/restore')) {
        return json(202, { operation: { id: 'op_restore', operation_id: 'op_restore', kind: 'restore', state: 'dispatched', created_at: '2026-08-28T00:00:00Z' }, target_volume_id: 'vol_fork', source_volume_id: 'vol_j', snapshot_id: 'vsnap_1' });
      }
      return json(202, { id: 'vol_j', name: 'j', type: 'shared', driver: 'juicefs', size_gb: 4, inode_quota: 1000, state: 'pending', operation_id: 'op_create' });
    });
    const created = await dn.volumes.create({ name: 'j', type: 'shared', driver: 'juicefs', size_gb: 4, inode_quota: 1000 }, { idempotencyKey: 'recover-create-1' });
    expect(created).toMatchObject({ driver: 'juicefs', inode_quota: 1000, operation_id: 'op_create' });
    const reconcile = await dn.volumes.usage.reconcile('vol_j', { idempotencyKey: 'recover-usage-1' });
    expect(reconcile.operation_id).toBe('op_1');
    const finished = await dn.volumes.operations.wait('op_1', { timeoutMs: 100 });
    expect(finished.state).toBe('succeeded');
    const restored = await dn.volumes.snapshots.restore('vol_j', 'vsnap_1', { name: 'j-fork', idempotencyKey: 'recover-restore-1' });
    expect(restored).toMatchObject({ target_volume_id: 'vol_fork', source_volume_id: 'vol_j' });
    expect(JSON.parse(String(calls[0].body))).toEqual({ name: 'j', type: 'shared', driver: 'juicefs', size_gb: 4, inode_quota: 1000 });
    expect(calls[0].headers?.get('idempotency-key')).toBe('recover-create-1');
    expect(calls[1].headers?.get('idempotency-key')).toBe('recover-usage-1');
    expect(calls[3].headers?.get('idempotency-key')).toBe('recover-restore-1');
  });

  test('a JuiceFS create without a key sends a minted UUID; each logical call gets its own', async () => {
    const { dn, calls } = client(() => json(202, { id: 'vol_j', name: 'j', type: 'shared', driver: 'juicefs', size_gb: 4, inode_quota: 1000, state: 'pending', operation_id: 'op_create' }));
    await dn.volumes.create({ name: 'j', type: 'shared', driver: 'juicefs', sizeGiB: 4, inode_quota: 1000 });
    await dn.volumes.attach('vol_j', 'sbx_1', { mountPath: '/mnt/j' });
    await dn.volumes.detach('vol_j', { sandboxId: 'sbx_1', mountPath: '/mnt/j' });
    await dn.volumes.resize('vol_j', 8);
    await dn.volumes.snapshots.create('vol_j');
    await dn.volumes.snapshots.restore('vol_j', 'vsnap_1');
    await dn.volumes.snapshots.delete('vol_j', 'vsnap_1');
    await dn.volumes.usage.reconcile('vol_j');
    await dn.volumes.delete('vol_j');
    // No hidden retry: exactly one request per call, each with one key.
    expect(calls).toHaveLength(9);
    const keys = calls.map((c) => c.headers?.get('idempotency-key'));
    for (const k of keys) expect(k).toMatch(UUID);
    expect(new Set(keys).size).toBe(9);
  });

  test('mints a v4 UUID from getRandomValues where randomUUID is missing, and omits the header with no Web Crypto', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
    const real = globalThis.crypto;
    const { dn, calls } = client(() => json(200, { id: 'vol_1' }));
    try {
      Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues: (a: Uint8Array) => real.getRandomValues(a) } });
      await dn.volumes.resize('vol_1', 2);
      Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined });
      await dn.volumes.resize('vol_1', 3);
    } finally {
      Object.defineProperty(globalThis, 'crypto', original);
    }
    expect(calls[0]!.headers?.get('idempotency-key')).toMatch(UUID);
    expect(calls[1]!.headers?.get('idempotency-key')).toBeNull();
  });

  test('a caller-supplied key is sent verbatim instead of a minted one', async () => {
    const { dn, calls } = client(() => json(202, { id: 'vol_j', operation_id: 'op_create' }));
    await dn.volumes.create({ name: 'j', type: 'shared', driver: 'juicefs', sizeGiB: 4, inode_quota: 1000 }, { idempotencyKey: 'order-42:create-volume' });
    expect(calls[0]!.headers?.get('idempotency-key')).toBe('order-42:create-volume');
  });

  test('a failed create carries its minted key; resending it recovers the same operation', async () => {
    let n = 0;
    const { dn, calls } = client(() => (n++ === 0
      ? json(503, { error: 'upstream reset', code: 'unavailable' })
      : json(202, { id: 'vol_j', operation_id: 'op_create' })));
    const spec = { name: 'j', type: 'shared' as const, driver: 'juicefs' as const, sizeGiB: 4, inode_quota: 1000 };
    const err = await dn.volumes.create(spec).catch((e) => e);
    expect(err).toBeInstanceOf(ServerError);
    expect(err.idempotencyKey).toMatch(UUID);
    // The SDK did not retry on its own: one request so far.
    expect(calls).toHaveLength(1);
    await dn.volumes.create(spec, { idempotencyKey: err.idempotencyKey });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.headers?.get('idempotency-key')).toBe(calls[0]!.headers?.get('idempotency-key')!);
  });

  test('a request without an idempotency key leaves the error field unset', async () => {
    const { dn } = client(() => json(404, { error: 'nope', code: 'not_found' }));
    const err = await dn.volumes.get('vol_x').catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.idempotencyKey).toBeUndefined();
  });

  test('stops polling on a manual-required JuiceFS receipt without treating it as a completed mutation', async () => {
    const { dn } = client(() => json(200, {
      id: 'op_manual', operation_id: 'op_manual', kind: 'attach', state: 'uncertain',
      manual_required: true, manual_resolution: 'attachment_transport', poll_after_ms: null,
      created_at: '2026-08-28T00:00:00Z',
    }));
    await expect(dn.volumes.operations.wait('op_manual', { timeoutMs: 100 }))
      .rejects.toMatchObject({ name: 'JuicefsManualRecoveryRequiredError', code: 'juicefs_manual_recovery_required', operation: { id: 'op_manual', manual_required: true } });
  });

  test('models the complete public JuiceFS Git workspace lifecycle without a path or remote', async () => {
    const { dn, calls } = client((call) => {
      if (call.url.pathname === '/v1/git-projects') return json(200, [{ id: 'proj_1', default_branch: 'main', quota_bytes: 1, inode_quota: 1, logical_bytes: 4, logical_inodes: 1, usage_reconciled_at: null, state: 'ready', created_at: 't', updated_at: 't' }]);
      if (call.url.pathname === '/v1/git-projects/proj_1/usage/reconcile') return json(202, { project_id: 'proj_1', operation: { id: 'op_git_usage', kind: 'git_project_usage', state: 'dispatched', created_at: 't', updated_at: 't' } });
      if (call.url.pathname.endsWith('/workspaces') && call.method === 'GET') return json(200, [{ id: 'jfgw_1', state: 'ready' }]);
      if (call.url.pathname.endsWith('/merges') && call.method === 'GET') return json(200, [{ id: 'jfgm_1', state: 'conflicted', conflict_code: 'git_conflict' }]);
      if (call.url.pathname === '/v1/volumes/vol_j/git/workspaces') return json(202, { workspace_id: 'jfgw_1', operation: { id: 'op_git_create', kind: 'git_workspace_create', state: 'dispatched', created_at: 't', updated_at: 't' } });
      if (call.url.pathname === '/v1/git-workspaces/jfgw_1' && call.method === 'GET') return json(200, { id: 'jfgw_1', project_id: 'proj_1', volume_id: 'vol_j', sandbox_id: 'sbx_1', attachment_id: 'vatt_1', branch: 'feature', base_commit: null, head_commit: null, head_tree: null, state: 'ready', generation: 1, retention_until: null, last_checkpoint_at: null, created_at: 't', updated_at: 't' });
      if (call.url.pathname.endsWith('/status')) return json(503, { error: 'Git workspace read did not complete within the bounded host wait', code: 'git_read_unavailable' });
      if (/\/v1\/git-workspaces\/jfgw_1\/(diff|log|branches)$/.test(call.url.pathname)) return json(200, { [call.url.pathname.split('/').at(-1)!]: 'safe-output' });
      if (call.url.pathname.endsWith('/checkpoints') && call.method === 'GET') return json(200, [{ id: 'jfgcp_1', state: 'ready' }]);
      if (call.url.pathname.endsWith('/checkpoints')) return json(202, { checkpoint_id: 'jfgcp_1', operation: { id: 'op_git_checkpoint', kind: 'git_checkpoint', state: 'dispatched', created_at: 't', updated_at: 't' } });
      if (call.url.pathname.endsWith('/restore')) return json(202, { checkpoint_id: 'jfgcp_1', operation: { id: 'op_git_restore', kind: 'git_restore', state: 'dispatched', created_at: 't', updated_at: 't' } });
      if (call.url.pathname === '/v1/git-workspaces/jfgw_1' && call.method === 'DELETE') return json(202, { operation: { id: 'op_git_delete', kind: 'git_workspace_delete', state: 'dispatched', created_at: 't', updated_at: 't' } });
      if (call.url.pathname.endsWith('/merge')) return json(202, { merge_id: 'jfgm_1', operation: { id: 'op_git_merge', kind: 'git_merge', state: 'dispatched', created_at: 't', updated_at: 't' } });
      throw new Error(`unexpected ${call.method} ${call.url.pathname}`);
    });
    expect((await dn.volumes.git.projects.list())[0].logical_bytes).toBe(4);
    const usage = await dn.volumes.git.projects.usage.reconcile('proj_1', { idempotencyKey: 'git-usage' });
    expect(usage).toMatchObject({ project_id: 'proj_1', operation: { kind: 'git_project_usage' } });
    expect((await dn.volumes.git.projects.workspaces('proj_1'))[0].id).toBe('jfgw_1');
    expect((await dn.volumes.git.projects.merges('proj_1'))[0].conflict_code).toBe('git_conflict');
    expect((await dn.volumes.git.workspaces.create('vol_j', { projectId: 'proj_1', sandboxId: 'sbx_1', branch: 'feature', mountPath: '/mnt/git' }, { idempotencyKey: 'git-create' })).workspace_id).toBe('jfgw_1');
    await dn.volumes.git.workspaces.get('jfgw_1');
    await expect(dn.volumes.git.workspaces.status('jfgw_1')).rejects.toMatchObject({ status: 503, code: 'git_read_unavailable' });
    await dn.volumes.git.workspaces.diff('jfgw_1'); await dn.volumes.git.workspaces.log('jfgw_1'); await dn.volumes.git.workspaces.branches('jfgw_1');
    await dn.volumes.git.workspaces.checkpoints.list('jfgw_1');
    await dn.volumes.git.workspaces.checkpoints.create('jfgw_1', { message: 'checkpoint' }, { idempotencyKey: 'git-checkpoint' });
    await dn.volumes.git.workspaces.restore('jfgw_1', 'jfgcp_1', { idempotencyKey: 'git-restore' });
    await dn.volumes.git.workspaces.delete('jfgw_1', { retentionDays: 0, idempotencyKey: 'git-delete' });
    await dn.volumes.git.projects.merge('proj_1', { sourceBranch: 'feature', targetBranch: 'main' }, { idempotencyKey: 'git-merge' });
    expect(calls.filter((c) => c.method !== 'GET').map((c) => c.headers?.get('idempotency-key'))).toEqual(['git-usage', 'git-create', 'git-checkpoint', 'git-restore', 'git-delete', 'git-merge']);
    expect(JSON.stringify(calls)).not.toContain('remote');
    expect(JSON.stringify(calls)).not.toContain('gitdir');
    expect(JSON.stringify(calls)).not.toContain('command_id');
  });
});

describe('error mapping', () => {
  const table: Array<[number, unknown, unknown]> = [
    [400, { error: 'bad', code: 'bad_request' }, ValidationError],
    [401, { error: 'nope', code: 'unauthorized' }, AuthenticationError],
    [403, { error: 'scope', code: 'scope_forbidden' }, ForbiddenError],
    [404, { error: 'gone', code: 'sandbox_not_found' }, NotFoundError],
    [409, { error: 'busy', code: 'sandbox_not_running' }, ConflictError],
    [429, { error: 'slow', code: 'rate_limited' }, RateLimitError],
    [500, { error: 'boom', code: 'internal' }, ServerError],
  ];
  for (const [status, body, cls] of table) {
    test(`${status} → ${(cls as { name: string }).name}`, async () => {
      const { dn } = client(() => json(status, body));
      let err: unknown;
      try { await dn.sandboxes.get('sbx_x'); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(cls as never);
      expect(err).toBeInstanceOf(PlatinumError);
      expect((err as PlatinumError).code).toBe((body as { code: string }).code);
      // message carries code + human detail — actionable from a bare log line
      expect(String(err)).toContain((body as { code: string }).code);
      expect(String(err)).toContain((body as { error: string }).error);
    });
  }

  test('429 carries retry-after seconds', async () => {
    const { dn } = client(() => json(429, { error: 'slow', code: 'rate_limited' }, { 'retry-after': '17' }));
    let err: unknown;
    try { await dn.me(); } catch (e) { err = e; }
    expect((err as RateLimitError).retryAfterSeconds).toBe(17);
  });

  test('connection failure → PlatinumConnectionError (not a raw TypeError)', async () => {
    const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch });
    let err: unknown;
    try { await dn.me(); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumConnectionError);
  });

  test('client-side timeout → PlatinumTimeoutError', async () => {
    const dn = new Platinum({
      token: 't', apiUrl: 'http://t', timeoutMs: 20,
      fetch: ((url: any, init: any) => new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })) as typeof fetch,
    });
    let err: unknown;
    try { await dn.me(); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumTimeoutError);
  });
});

describe('cancellation (external AbortSignal)', () => {
  // A fetch that never resolves on its own: it settles ONLY when the signal it
  // was handed aborts (whether that abort came from the SDK's timeout timer or
  // the caller's own signal, unioned via AbortSignal.any). Also handles a
  // signal that was ALREADY aborted before the call — so a pre-aborted signal
  // rejects at once instead of hanging.
  const hangUntilAbort = ((_url: any, init: any) => new Promise((_res, reject) => {
    const fail = () => reject(new DOMException('aborted', 'AbortError'));
    if (init.signal.aborted) return fail();
    init.signal.addEventListener('abort', fail);
  })) as typeof fetch;

  const canceler = (timeoutMs = 60_000) =>
    new Platinum({ token: 't', apiUrl: 'http://t', timeoutMs, fetch: hangUntilAbort });

  test('an external signal aborting mid-flight → PlatinumConnectionError (NOT a timeout)', async () => {
    const ac = new AbortController();
    const dn = canceler();                                  // timer would take 60s — never fires
    const p = dn.request('GET', '/v1/me', undefined, { signal: ac.signal });
    setTimeout(() => ac.abort(), 5);                        // abort while the request is in flight
    let err: unknown;
    try { await p; } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumConnectionError);
    expect(err).toBeInstanceOf(PlatinumError);              // still in the typed family
    expect(err).not.toBeInstanceOf(PlatinumTimeoutError);   // the key distinction
    expect((err as Error).message).toContain('aborted by caller');
  });

  test('a pre-aborted signal rejects immediately with PlatinumConnectionError (no hang)', async () => {
    const ac = new AbortController();
    ac.abort();
    const dn = canceler();
    await expect(dn.request('GET', '/v1/me', undefined, { signal: ac.signal }))
      .rejects.toBeInstanceOf(PlatinumConnectionError);
  });

  test('the timer still wins when the signal never aborts → PlatinumTimeoutError', async () => {
    const ac = new AbortController();                       // handed in but never aborted
    const dn = canceler(15);                                // short timeout → timer fires
    let err: unknown;
    try { await dn.request('GET', '/v1/me', undefined, { signal: ac.signal }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumTimeoutError);
    expect(err).not.toBeInstanceOf(PlatinumConnectionError);
  });

  test('no signal → behavior is unchanged (a normal request resolves)', async () => {
    const { dn } = client(() => json(200, { orgId: 'o', role: 'org' }));
    expect((await dn.me()).orgId).toBe('o');
  });

  test('signal threads through sh / runCode / sandboxes.create → each cancels', async () => {
    const dn = canceler();
    const sbx = new Sandbox(dn, 'sbx_1');
    const calls: Array<(s: AbortSignal) => Promise<unknown>> = [
      (s) => sbx.sh('sleep 100', { signal: s }),
      (s) => sbx.runCode('while True: pass', { signal: s }),
      (s) => dn.sandboxes.create({ template: 't' }, { waitForRunning: true, signal: s }),
    ];
    for (const call of calls) {
      const ac = new AbortController();
      const p = call(ac.signal);
      setTimeout(() => ac.abort(), 5);
      await expect(p).rejects.toBeInstanceOf(PlatinumConnectionError);
    }
  });

  test('cancellation is not turned into a retry (fetch is called exactly once)', async () => {
    let hits = 0;
    const ac = new AbortController();
    const dn = new Platinum({
      token: 't', apiUrl: 'http://t', timeoutMs: 60_000,
      fetch: ((_url: any, init: any) => new Promise((_res, reject) => {
        hits++;
        init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })) as typeof fetch,
    });
    const p = dn.request('GET', '/v1/me', undefined, { signal: ac.signal });
    setTimeout(() => ac.abort(), 5);
    await expect(p).rejects.toBeInstanceOf(PlatinumConnectionError);
    expect(hits).toBe(1);
  });
});

// A hosted exec is cut by the edge long before the SDK's own ceiling: measured
// against the hosted API, `sleep 30` returned in 30.2s while `sleep 110` died at
// 90.2s with an HTML 504 — no JSON, no `code`. The SDK does NOT refuse an
// over-budget `timeoutMs`: everything up to ~90s works today, and a generous
// deadline on a command that finishes in seconds must keep working. It sends
// what the caller asked for and reports what the API says actually applied.
describe('an over-budget exec deadline is sent, not refused, and the clamp is readable', () => {
  const over = MAX_EXEC_TIMEOUT_MS + 1;

  test('the budget is the edge cut minus dispatch headroom', () => {
    expect(MAX_EXEC_TIMEOUT_MS).toBe(85_000);
    expect(MAX_EXEC_TIMEOUT_MS).toBeLessThan(90_000);   // measured cut
  });

  for (const [name, call] of [
    ['exec',    (sbx: Sandbox) => sbx.exec(['sleep', '110'], { timeoutMs: over })],
    ['sh',      (sbx: Sandbox) => sbx.sh('sleep 110', { timeoutMs: over })],
  ] as const) {
    test(`${name} sends the requested timeout and surfaces the clamp`, async () => {
      const { dn, calls } = client(() => json(200, {
        result: { exit_code: -1, error: 'timeout' },
        timeout_ms: MAX_EXEC_TIMEOUT_MS, timeout_ms_clamped: true,
      }));
      const r = await call(new Sandbox(dn, 'sbx_1'));
      expect(JSON.parse(calls[0]!.body as string).timeout_ms).toBe(over);
      expect(r.timeout_ms).toBe(MAX_EXEC_TIMEOUT_MS);
      expect(r.timeout_ms_clamped).toBe(true);
      // And it is a normal ExecResult, not a thrown ValidationError.
      expect(r.exit_code).toBe(-1);
      expect(r.error).toBe('timeout');
    });
  }

  test('runCode reports the clamp too', async () => {
    const { dn, calls } = client(() => json(200, {
      stdout: '', exit_code: -1, lang: 'python',
      timeout_ms: MAX_EXEC_TIMEOUT_MS, timeout_ms_clamped: true,
    }));
    const r = await new Sandbox(dn, 'sbx_1').runCode('time.sleep(110)', { timeoutMs: 300_000 });
    expect(JSON.parse(calls[0]!.body as string).timeout_ms).toBe(300_000);
    expect(r.timeout_ms).toBe(MAX_EXEC_TIMEOUT_MS);
    expect(r.timeout_ms_clamped).toBe(true);
  });

  test('an in-budget call is unchanged: timeout sent verbatim, no clamp reported', async () => {
    const { dn, calls } = client(() => json(200, { result: { stdout: 'ok', exit_code: 0 } }));
    const r = await new Sandbox(dn, 'sbx_1').exec(['sleep', '60'], { timeoutMs: MAX_EXEC_TIMEOUT_MS });
    expect(r.stdout).toBe('ok');
    expect(JSON.parse(calls[0]!.body as string).timeout_ms).toBe(MAX_EXEC_TIMEOUT_MS);
    expect(r.timeout_ms).toBeUndefined();
    expect(r.timeout_ms_clamped).toBeUndefined();
  });

  test('the default is untouched', async () => {
    const { dn, calls } = client(() => json(200, { result: { exit_code: 0 } }));
    await new Sandbox(dn, 'sbx_1').exec('true');
    expect(JSON.parse(calls[0]!.body as string).timeout_ms).toBe(30_000);
  });
});

describe('exec / runCode', () => {
  test('normalizes missing stdout/stderr and exposes check()', async () => {
    const { dn } = client(() => json(200, { result: { ok: true, exit_code: 0 } }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const r = await sbx.exec('true');
    expect(r).toBeInstanceOf(ExecResult);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
    expect(r.check()).toBe(r);
  });

  test('check() throws typed error on non-zero exit', async () => {
    const { dn } = client(() => json(200, { result: { stderr: 'ka-boom', exit_code: 3 } }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const r = await sbx.exec(['false']);
    let err: unknown;
    try { r.check(); } catch (e) { err = e; }
    expect((err as PlatinumError).code).toBe('exec_nonzero_exit');
    expect(String(err)).toContain('ka-boom');
  });

  test('string command passes through unchanged (API wraps in sh -c)', async () => {
    const { dn, calls } = client(() => json(200, { result: { exit_code: 0 } }));
    await new Sandbox(dn, 'sbx_1').exec('echo hi && ls');
    expect(JSON.parse(calls[0].body!).cmd).toBe('echo hi && ls');
  });

  test('runCode omits lang when unset, sends it when set, surfaces duration', async () => {
    const { dn, calls } = client(() => json(200, { stdout: '42', exit_code: 0, duration_ms: 7, lang: 'python' }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const r = await sbx.runCode('print(42)');
    expect('lang' in JSON.parse(calls[0].body!)).toBe(false);
    expect(r.duration_ms).toBe(7);
    await sbx.runCode('console.log(1)', { lang: 'node' });
    expect(JSON.parse(calls[1].body!).lang).toBe('node');
  });
});

describe('waits', () => {
  test('waitRunning polls at least once even with timeoutMs <= 0', async () => {
    const { dn } = client(() => json(200, { id: 'sbx_1', state: 'running', name: null, hostId: 'h' }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const s = await sbx.waitRunning({ timeoutMs: 0 });
    expect(s.state).toBe('running');
  });

  test('waitState timeout → PlatinumTimeoutError; terminal state → PlatinumError', async () => {
    const { dn } = client(() => json(200, { id: 'sbx_1', state: 'stopping', name: null, hostId: 'h' }));
    const sbx = new Sandbox(dn, 'sbx_1');
    let err: unknown;
    try { await sbx.waitState('stopped', { timeoutMs: 60, intervalMs: 20 }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumTimeoutError);

    const failed = client(() => json(200, { id: 'sbx_1', state: 'failed-start', name: null, hostId: 'h' }));
    let err2: unknown;
    try { await new Sandbox(failed.dn, 'sbx_1').waitRunning({ timeoutMs: 100 }); } catch (e) { err2 = e; }
    expect((err2 as PlatinumError).code).toBe('terminal_state');
  });
});

describe('create / list / connect', () => {
  test('waitTimeoutMs alone implies wait_for_state=running', async () => {
    const { dn, calls } = client(() => json(200, { id: 'sbx_1', state: 'running', host_id: 'h' }));
    await dn.sandboxes.create({ template: 't' }, { waitTimeoutMs: 5000 });
    expect(calls[0].url.searchParams.get('wait_for_state')).toBe('running');
    expect(calls[0].url.searchParams.get('wait_timeout_ms')).toBe('5000');
  });

  test('Template instance in spec.image serializes via toImageSpec (no nulls)', async () => {
    const { dn, calls } = client(() => json(200, { id: 'sbx_1', state: 'provisioning', host_id: 'h' }));
    await dn.sandboxes.create({ image: Template.fromAlpineImage('3.20').runCmd('true') });
    const img = JSON.parse(calls[0].body!).image;
    expect(img.base_image).toBe('alpine:3.20');
    expect('entrypoint' in img).toBe(false);
    expect('default_cpu' in img).toBe(false);
  });

  test('connect hydrates name/hostId and 404s on missing sandbox', async () => {
    const { dn } = client((c) => c.url.pathname.endsWith('sbx_ok')
      ? json(200, { id: 'sbx_ok', state: 'running', name: 'web', hostId: 'h9' })
      : json(404, { error: 'gone', code: 'sandbox_not_found' }));
    const sbx = await dn.sandboxes.connect('sbx_ok');
    expect(sbx.name).toBe('web');
    expect(sbx.hostId).toBe('h9');
    expect(dn.sandboxes.connect('sbx_missing')).rejects.toBeInstanceOf(NotFoundError);
  });

  test('iterate walks every page', async () => {
    const pages: Record<string, unknown> = {
      '0': { rows: [{ id: 'a' }, { id: 'b' }], total: 3, has_more: true },
      '2': { rows: [{ id: 'c' }], total: 3, has_more: false },
    };
    const { dn } = client((c) => json(200, pages[c.url.searchParams.get('offset')!]));
    const got: string[] = [];
    for await (const s of dn.sandboxes.iterate({ pageSize: 2 })) got.push(s.id);
    expect(got).toEqual(['a', 'b', 'c']);
  });
});

describe('files / networking params', () => {
  test('files.delete passes recurse only when asked', async () => {
    const { dn, calls } = client(() => json(200, { ok: true }));
    const sbx = new Sandbox(dn, 'sbx_1');
    await sbx.files.delete('/tmp/dir', { recurse: true });
    expect(calls[0].url.searchParams.get('recurse')).toBe('true');
    await sbx.files.delete('/tmp/f');
    expect(calls[1].url.searchParams.has('recurse')).toBe(false);
  });

  test('files.readRange sends offset/limit query + parses X-Total-Bytes and eof header', async () => {
    const { dn, calls } = client(() => new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 206,
      headers: { 'x-total-bytes': '1000', 'x-pt-eof': 'false' },
    }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const r = await sbx.files.readRange('/big.bin', { offset: 512, length: 4 });
    expect(calls[0].url.searchParams.get('path')).toBe('/big.bin');
    expect(calls[0].url.searchParams.get('offset')).toBe('512');
    expect(calls[0].url.searchParams.get('limit')).toBe('4');
    expect(Array.from(r.data)).toEqual([1, 2, 3, 4]);
    expect(r.totalBytes).toBe(1000);
    expect(r.eof).toBe(false);
  });

  test('files.readRange sends offset=0 and derives eof when x-pt-eof header absent', async () => {
    const { dn, calls } = client(() => new Response(new Uint8Array([9, 9]), {
      status: 206,
      headers: { 'x-total-bytes': '2' },
    }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const r = await sbx.files.readRange('/f', { offset: 0, length: 100 });
    expect(calls[0].url.searchParams.get('offset')).toBe('0');   // offset 0 must still be sent
    expect(r.totalBytes).toBe(2);
    expect(r.eof).toBe(true);                                     // 0 + 2 >= 2
  });

  test('files.read (whole file) still sends no offset/limit — ranged path is additive', async () => {
    const { dn, calls } = client(() => new Response(new Uint8Array([7]), { status: 200 }));
    const sbx = new Sandbox(dn, 'sbx_1');
    await sbx.files.read('/x');
    expect(calls[0].url.searchParams.has('offset')).toBe(false);
    expect(calls[0].url.searchParams.has('limit')).toBe(false);
  });

  test('an atomic write goes to its own route, and replaceFile is that write', async () => {
    const { dn, calls } = client(() => json(200, { ok: true, size: 1, mode: '644' }));
    const sbx = new Sandbox(dn, 'sbx_1');
    await sbx.files.write('/x', 'hi');
    await sbx.files.write('/x', 'hi', { atomic: false });
    await sbx.files.write('/x', 'hi', { atomic: true });
    await sbx.files.replaceFile('/x', 'hi');
    // A DIFFERENT path, not a query flag: an old control plane would ignore the
    // flag and answer a plain in-place write with 200.
    expect(calls[0].url.pathname).toBe('/v1/sandboxes/sbx_1/files');
    expect(calls[1].url.pathname).toBe('/v1/sandboxes/sbx_1/files');
    expect(calls[2].url.pathname).toBe('/v1/sandboxes/sbx_1/files/atomic');
    // And the old path never grows a new query key.
    expect(calls[0].url.searchParams.has('atomic')).toBe(false);
    expect(calls[2].url.searchParams.has('atomic')).toBe(false);
    // replaceFile IS write(atomic:true) — same method, same URL, same body.
    expect(calls[3].url.toString()).toBe(calls[2].url.toString());
    expect(calls[3].method).toBe(calls[2].method);
    expect(calls[3].body).toBe(calls[2].body);
  });

  test('an older control plane without the atomic route raises instead of succeeding', async () => {
    // Exactly what a CP that predates atomic replace does: the /files route is
    // there and answers 200, the /files/atomic route does not exist at all.
    const { dn, calls } = client((c) => c.url.pathname.endsWith('/files/atomic')
      ? json(404, { error: 'no such route', code: 'not_found' })
      : json(200, { ok: true, size: 2, mode: '644' }));
    const sbx = new Sandbox(dn, 'sbx_1');
    await expect(sbx.files.replaceFile('/x', 'hi')).rejects.toMatchObject({
      name: 'AtomicReplaceUnsupportedError', status: 404, code: 'atomic_replace_unsupported',
    });
    await expect(sbx.files.write('/x', 'hi', { atomic: true })).rejects.toBeInstanceOf(AtomicReplaceUnsupportedError);
    // The point of the whole design: nothing was written in place behind the
    // caller's back, because the request could not be mistaken for a plain one.
    expect(calls.every((c) => c.url.pathname.endsWith('/files/atomic'))).toBe(true);
    // The plain write still works against that same old control plane.
    await sbx.files.write('/x', 'hi');
    expect(calls[2].url.pathname).toBe('/v1/sandboxes/sbx_1/files');
  });

  test('a missing sandbox stays a NotFoundError on the atomic route', async () => {
    const { dn } = client(() => json(404, { error: 'sandbox not found', code: 'sandbox_not_found' }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const e = await sbx.files.replaceFile('/x', 'hi').catch((x) => x);
    expect(e).toBeInstanceOf(NotFoundError);
    expect(e).not.toBeInstanceOf(AtomicReplaceUnsupportedError);
  });

  test('a sandbox whose agent predates atomic replace surfaces the 409 code', async () => {
    const { dn } = client(() => json(409, {
      error: "this sandbox's in-VM agent predates atomic replace, so atomic=true is not available on it",
      code: 'atomic_write_unsupported',
      agent_error: 'unknown op: replace_file',
    }));
    const sbx = new Sandbox(dn, 'sbx_1');
    await expect(sbx.files.replaceFile('/x', 'hi')).rejects.toMatchObject({
      name: 'ConflictError', status: 409, code: 'atomic_write_unsupported',
    });
  });

  test('files.exists maps 404 → false and real errors rethrow', async () => {
    const { dn } = client((c) => c.url.searchParams.get('path') === '/there'
      ? json(200, { ok: true, size: 1, mode: 420 })
      : json(404, { error: 'no such file', code: 'not_found' }));
    const sbx = new Sandbox(dn, 'sbx_1');
    expect(await sbx.files.exists('/there')).toBe(true);
    expect(await sbx.files.exists('/nope')).toBe(false);
    const err = client(() => json(500, { error: 'boom', code: 'internal' }));
    expect(new Sandbox(err.dn, 'sbx_1').files.exists('/x')).rejects.toBeInstanceOf(ServerError);
  });

  test('expose sends public/ttl only when set', async () => {
    const { dn, calls } = client(() => json(200, { url: 'u', port: 80, sandbox_id: 'sbx_1', public: true }));
    const sbx = new Sandbox(dn, 'sbx_1');
    await sbx.expose(8080, { public: true, ttlSeconds: 60 });
    expect(JSON.parse(calls[0].body!)).toEqual({ port: 8080, public: true, ttl_seconds: 60 });
    await sbx.expose(8080);
    expect(JSON.parse(calls[1].body!)).toEqual({ port: 8080 });
  });

  test('files.watch parses the SSE stream into typed events', async () => {
    const sse = [
      'event: ready\nid: 1\ndata: ok\n\n',
      'event: change\nid: 2\ndata: {"ts":1,"type":"file","path":"/w/a.txt"}\n\n',
      'event: heartbeat\nid: 3\ndata: ok\n\n',
    ].join('');
    const { dn } = client(() => new Response(new Blob([sse]).stream(), { status: 200 }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const events: string[] = [];
    let changed = '';
    for await (const ev of sbx.files.watch('/w', { maxSeconds: 5 })) {
      events.push(ev.event);
      if (ev.event === 'change') changed = ev.data.path;
    }
    expect(events).toEqual(['ready', 'change', 'heartbeat']);
    expect(changed).toBe('/w/a.txt');
  });
});

describe('Template builder', () => {
  test('toSpec/toImageSpec never emit null/undefined values', () => {
    const t = Template.fromPythonImage('3.12-slim').pipInstall(['fastapi']);
    for (const spec of [t.toSpec({ name: 'x' }), t.toImageSpec()]) {
      for (const [k, v] of Object.entries(spec)) {
        expect(v === null || v === undefined).toBe(false);
      }
    }
    const withEp = Template.fromAlpineImage('3.20').entrypoint('sleep inf');
    expect(withEp.toImageSpec().entrypoint).toBe('sleep inf');
    expect('ready_cmd' in withEp.toImageSpec()).toBe(false);
  });

  test('containerRuntime emits the explicit guest kernel module capability', () => {
    const spec = Template.fromNodeImage('22-bookworm')
      .containerRuntime()
      .toSpec({ name: 'ci-worker' });
    expect(spec.steps).toContainEqual({ op: 'kernel_modules', profile: 'container' });
  });

  test('build() works with a real Platinum instance (routes through request)', async () => {
    const { dn, calls } = client((c) =>
      c.method === 'POST'
        ? json(200, { id: 'tpl_9' })
        : json(200, { id: 'tpl_9', state: 'ready', contentHash: 'abc123' }));
    const r = await Template.fromAlpineImage('3.20').build(dn, { name: 'sdk-unit', wait_ms: 60_000 });
    expect(r.state).toBe('ready');
    // buildLogs/contentHash come straight off the by-id row — no detail re-fetch.
    expect(r.content_hash).toBe('abc123');
    // the POST used the client's apiUrl (the old code fetched 'undefined/…')
    expect(calls[0].url.origin).toBe('http://t');
    // polls the by-id row directly, never the full list
    expect(calls.some((c) => c.method === 'GET' && c.url.pathname === '/v1/templates/tpl_9')).toBe(true);
    expect(calls.some((c) => c.url.pathname === '/v1/templates')).toBe(false);
  });

  test('build() deadline: polls by-id (never the list), throws PlatinumTimeoutError fast', async () => {
    const { dn, calls } = client((c) => c.method === 'POST'
      ? json(200, { id: 'tpl_9' })
      : json(200, { id: 'tpl_9', state: 'building' }));   // perpetually building
    const started = Date.now();
    let err: unknown;
    try { await Template.fromAlpineImage('3.20').build(dn, { name: 'sdk-unit', wait_ms: 250 }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumTimeoutError);
    expect(Date.now() - started).toBeLessThan(1500);
    const gets = calls.filter((c) => c.method === 'GET');
    expect(gets.length).toBeGreaterThan(0);
    expect(gets.every((c) => c.url.pathname === '/v1/templates/tpl_9')).toBe(true);
    expect(calls.some((c) => c.url.pathname === '/v1/templates')).toBe(false);
  });
});

describe('signal / timeout ownership (C3)', () => {
  test('files.read: a stalled body times out (own timer spans arrayBuffer())', async () => {
    // Pre-fix this hung forever: request()'s timer was cleared the moment the
    // Response was handed back, before the body was ever read.
    const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: stalledFetch() });
    const sbx = new Sandbox(dn, 'sbx_1');
    const started = Date.now();
    let err: unknown;
    try { await sbx.files.read('/big', { timeoutMs: 100 }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumTimeoutError);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test('files.read: a caller AbortSignal rejects promptly and is NOT a timeout', async () => {
    const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: stalledFetch() });
    const sbx = new Sandbox(dn, 'sbx_1');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const started = Date.now();
    let err: unknown;
    try { await sbx.files.read('/big', { timeoutMs: 60_000, signal: ac.signal }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumError);              // typed, not a raw AbortError
    expect(err).not.toBeInstanceOf(PlatinumTimeoutError);   // user cancel ≠ timeout
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test('files.watch: a stalled stream times out (own timer spans the reader loop)', async () => {
    const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: stalledFetch() });
    const sbx = new Sandbox(dn, 'sbx_1');
    const started = Date.now();
    let err: unknown;
    try {
      // (maxSeconds + 30) * 1000 → ~100 ms watch deadline for the test.
      const seen: unknown[] = [];
      for await (const ev of sbx.files.watch('/w', { maxSeconds: -29.9 })) seen.push(ev);
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumTimeoutError);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('secrets', () => {
  const SECRET = {
    id: 'sec_01J', name: 'stripe', description: 'live key', current_gen: 3,
    allow: ['api.stripe.com'], headers: ['authorization'], on_echo: 'block',
    created_at: '2026-07-29T00:00:00.000Z', created_by: 'usr_1', last_used_at: null,
  };
  const BINDING = {
    id: 'sb_01J', sandbox_id: 'sbx_1', secret_id: 'sec_01J', env_name: 'STRIPE',
    created_at: '2026-07-29T00:00:00.000Z', revoked_at: null,
  };

  test('create posts name/value/allow/headers and returns metadata', async () => {
    const { dn, calls } = client(() => json(201, SECRET));
    const s = await dn.secrets.create({
      name: 'stripe', value: 'sk_live_x', allow: ['api.stripe.com'], headers: ['authorization'],
    });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url.pathname).toBe('/v1/secrets');
    expect(JSON.parse(calls[0].body!)).toEqual({
      name: 'stripe', value: 'sk_live_x', allow: ['api.stripe.com'], headers: ['authorization'],
    });
    expect(s.name).toBe('stripe');
    expect(s.current_gen).toBe(3);
  });

  test('optional create fields are omitted when unset', async () => {
    const { dn, calls } = client(() => json(201, SECRET));
    await dn.secrets.create({ name: 'a', value: 'v', allow: ['h.example.com'], headers: ['x-key'] });
    const body = JSON.parse(calls[0].body!);
    expect('description' in body).toBe(false);
    expect('on_echo' in body).toBe(false);
  });

  test('a wildcard allow entry is refused before the request goes out', async () => {
    const { dn, calls } = client(() => json(201, SECRET));
    for (const bad of ['*.s3.amazonaws.com', '*', 'api.*.com']) {
      let err: unknown;
      try { await dn.secrets.create({ name: 'a', value: 'v', allow: [bad], headers: ['x'] }); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(PlatinumError);
      expect((err as PlatinumError).code).toBe('wildcard_allow_forbidden');
    }
    // update() guards the same field for the same reason
    let err: unknown;
    try { await dn.secrets.update('sec_01J', { allow: ['*.r2.dev'] }); } catch (e) { err = e; }
    expect((err as PlatinumError).code).toBe('wildcard_allow_forbidden');
    expect(calls.length).toBe(0);                       // nothing ever hit the wire
  });

  test('an empty allow list is refused (a secret with no destination is unspendable)', async () => {
    const { dn, calls } = client(() => json(201, SECRET));
    let err: unknown;
    try { await dn.secrets.create({ name: 'a', value: 'v', allow: [], headers: ['x'] }); } catch (e) { err = e; }
    expect((err as PlatinumError).code).toBe('invalid_allow');
    expect(calls.length).toBe(0);
  });

  test('list normalizes both page shapes to { items, total, cursor }', async () => {
    const wire = client(() => json(200, { rows: [SECRET], next_cursor: 'sec_01H', limit: 50 }));
    const a = await wire.dn.secrets.list({ limit: 2, cursor: 'sec_01K' });
    expect(wire.calls[0].url.searchParams.get('limit')).toBe('2');
    expect(wire.calls[0].url.searchParams.get('cursor')).toBe('sec_01K');
    expect(a.items.map((s) => s.id)).toEqual(['sec_01J']);
    expect(a.cursor).toBe('sec_01H');

    const contract = client(() => json(200, { items: [SECRET], total: 1, cursor: null }));
    const b = await contract.dn.secrets.list();
    expect(b.items.length).toBe(1);
    expect(b.total).toBe(1);
    expect(b.cursor).toBeNull();
  });

  test('get returns metadata plus bindings; rotate/update/delete/bind/unbind hit the right routes', async () => {
    const { dn, calls } = client((c) => {
      if (c.url.pathname === '/v1/secrets/sec_01J' && c.method === 'GET') return json(200, { ...SECRET, bindings: [BINDING] });
      if (c.url.pathname === '/v1/secrets/sec_01J' && c.method === 'DELETE') return json(200, { id: 'sec_01J', name: 'stripe', deleted: true, value_erased: true });
      if (c.url.pathname === '/v1/secrets/bindings') return json(201, BINDING);
      if (c.url.pathname === '/v1/secrets/bindings/sb_01J') return json(200, { ...BINDING, revoked_at: '2026-07-29T01:00:00.000Z' });
      return json(200, SECRET);
    });

    const detail = await dn.secrets.get('sec_01J');
    expect(detail.bindings.map((b) => b.env_name)).toEqual(['STRIPE']);

    await dn.secrets.rotate('sec_01J', 'sk_live_new');
    expect(calls[1].method).toBe('POST');
    expect(calls[1].url.pathname).toBe('/v1/secrets/sec_01J/versions');
    expect(JSON.parse(calls[1].body!)).toEqual({ value: 'sk_live_new' });

    await dn.secrets.update('sec_01J', { description: 'd', headers: ['x-api-key'] });
    expect(calls[2].method).toBe('PATCH');
    expect(JSON.parse(calls[2].body!)).toEqual({ description: 'd', headers: ['x-api-key'] });

    const del = await dn.secrets.delete('sec_01J');
    expect(del.value_erased).toBe(true);

    // The pre-`alias` spelling still works, and both go on the wire, equal.
    const b = await dn.secrets.bind({ sandbox_id: 'sbx_1', secret: 'stripe', env_name: 'STRIPE' });
    expect(JSON.parse(calls[4].body!)).toEqual({ sandbox_id: 'sbx_1', secret: 'stripe', alias: 'STRIPE', env_name: 'STRIPE' });
    expect(b.id).toBe('sb_01J');
    expect(b.alias).toBe('STRIPE');

    const u = await dn.secrets.unbind('sb_01J');
    expect(calls[5].method).toBe('DELETE');
    expect(u.revoked_at).toBe('2026-07-29T01:00:00.000Z');
  });

  test('update sends name — a rename is reachable through the SDK', async () => {
    const { dn, calls } = client(() => json(200, { ...SECRET, name: 'stripe-live' }));
    const s = await dn.secrets.update('sec_01J', { name: 'stripe-live', description: 'd' });
    expect(calls[0].method).toBe('PATCH');
    expect(JSON.parse(calls[0].body!)).toEqual({ name: 'stripe-live', description: 'd' });
    expect(s.name).toBe('stripe-live');
  });

  // The unbind `warning` is the ONLY signal that the revoke left the sandbox's
  // datapath failing closed. A projection that drops it turns a broken egress
  // policy into a silent success.
  test('unbind carries `warning` through, and omits the key when there is none', async () => {
    const WARNING = 'the credential is revoked, but the host did not accept the updated egress policy — '
      + 'requests from this sandbox to that hostname will fail closed until the policy is re-applied';
    const warned = client(() => json(200, { ...BINDING, revoked_at: '2026-07-29T01:00:00.000Z', warning: WARNING }));
    const u = await warned.dn.secrets.unbind('sb_01J');
    expect(u.warning).toBe(WARNING);

    const clean = client(() => json(200, { ...BINDING, revoked_at: '2026-07-29T01:00:00.000Z' }));
    const c = await clean.dn.secrets.unbind('sb_01J');
    expect(c.warning).toBeUndefined();
    expect('warning' in c).toBe(false);

    // An empty string is not a warning — it must not read as truthy-adjacent.
    const blank = client(() => json(200, { ...BINDING, warning: '' }));
    expect('warning' in (await blank.dn.secrets.unbind('sb_01J'))).toBe(false);

    // bind() shares the projection and simply never sees the field.
    const bound = client(() => json(201, BINDING));
    expect('warning' in (await bound.dn.secrets.bind({ sandbox_id: 'sbx_1', secret: 'a', env_name: 'A' }))).toBe(false);
  });

  // ── attach at create, and the per-sandbox set ───────────────────────────

  test('create serializes `secrets` entry by entry — a stray key never rides along', async () => {
    const { dn, calls } = client(() => json(201, { id: 'sbx_1', state: 'provisioning', host_id: 'h1' }));
    await dn.sandboxes.create({
      template: 'pt-base',
      secrets: ['stripe-live', { secret: 'openai', alias: 'oa', header: 'authorization' },
        { secret: 'anthropic', extra: 'ignored' } as never],
    });
    expect(JSON.parse(calls[0].body!).secrets).toEqual([
      'stripe-live',
      { secret: 'openai', alias: 'oa', header: 'authorization' },
      { secret: 'anthropic' },
    ]);
  });

  test('create omits `secrets` entirely when none are asked for', async () => {
    const { dn, calls } = client(() => json(201, { id: 'sbx_1', state: 'provisioning', host_id: 'h1' }));
    await dn.sandboxes.create({ template: 'pt-base' });
    expect('secrets' in JSON.parse(calls[0].body!)).toBe(false);
  });

  test('sbx.secrets list/set/detach hit the three routes and project the read model', async () => {
    const STATE = {
      sandbox_id: 'sbx_1', epoch: 4, leased_epoch: 3, state: 'arming',
      implied_egress: { domains: ['api.stripe.com'], rules: { 'api.stripe.com': ['authorization'] }, proxy: true },
      secrets: [{
        binding_id: 'sb_01J', secret_id: 'sec_01J', secret_name: 'stripe', alias: 'stripe',
        env_name: 'stripe', hosts: ['api.stripe.com'], header: 'authorization',
        on_echo: 'block', gen: 3, state: 'arming',
      }],
    };
    const { dn, calls } = client(() => json(200, STATE));
    const sbx = new Sandbox(dn, 'sbx_1');

    const got = await sbx.secrets.list();
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url.pathname).toBe('/v1/sandboxes/sbx_1/secrets');
    expect(got.state).toBe('arming');
    expect(got.epoch).toBe(4);
    expect(got.leased_epoch).toBe(3);
    expect(got.implied_egress.domains).toEqual(['api.stripe.com']);
    expect(got.secrets[0].alias).toBe('stripe');
    expect(got.secrets[0].env_name).toBe('stripe');      // one field, both spellings
    expect(got.secrets[0].header).toBe('authorization');

    await sbx.secrets.set(['stripe-live', { secret: 'openai', header: 'authorization' }]);
    expect(calls[1].method).toBe('PUT');
    expect(calls[1].url.pathname).toBe('/v1/sandboxes/sbx_1/secrets');
    expect(JSON.parse(calls[1].body!)).toEqual({
      secrets: ['stripe-live', { secret: 'openai', header: 'authorization' }],
    });

    // The empty set is a real instruction (detach everything), not a no-op that
    // gets dropped for being falsy.
    await sbx.secrets.set([]);
    expect(JSON.parse(calls[2].body!)).toEqual({ secrets: [] });

    await sbx.secrets.detach('stripe');
    expect(calls[3].method).toBe('DELETE');
    expect(calls[3].url.pathname).toBe('/v1/sandboxes/sbx_1/secrets/stripe');
  });

  test('detach encodes the alias into ONE path segment, and carries `warning`', async () => {
    const WARNING = 'the credential is revoked, but the host did not accept the updated egress policy';
    const { dn, calls } = client(() => json(200, {
      sandbox_id: 'sbx_1', epoch: 5, leased_epoch: 4, state: 'armed',
      implied_egress: { domains: [], rules: {}, proxy: false }, secrets: [], warning: WARNING,
    }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const r = await sbx.secrets.detach('a/../../secrets');
    expect(calls[0].url.pathname).toBe('/v1/sandboxes/sbx_1/secrets/a%2F..%2F..%2Fsecrets');
    expect(r.warning).toBe(WARNING);

    const clean = client(() => json(200, {
      sandbox_id: 'sbx_1', epoch: 5, leased_epoch: 5, state: 'armed',
      implied_egress: { domains: [], rules: {}, proxy: false }, secrets: [],
    }));
    expect('warning' in (await new Sandbox(clean.dn, 'sbx_1').secrets.detach('a'))).toBe(false);
  });

  test('an unknown `state` degrades to unavailable, never to armed', async () => {
    // Fail closed on a value this client does not understand: reading a
    // future/garbled state as "spend it" is the one wrong direction.
    const { dn } = client(() => json(200, {
      sandbox_id: 'sbx_1', epoch: 1, leased_epoch: 1, state: 'who-knows',
      implied_egress: {}, secrets: [{ binding_id: 'b', secret_id: 's', alias: 'a', state: 'nonsense' }],
    }));
    const r = await new Sandbox(dn, 'sbx_1').secrets.list();
    expect(r.state).toBe('unavailable');
    expect(r.secrets[0].state).toBe('unavailable');
    expect(r.implied_egress.proxy).toBe(false);
  });

  test('bind takes `alias`, still takes `env_name`, and refuses a disagreement or neither', async () => {
    const { dn, calls } = client(() => json(201, { ...BINDING, alias: 'stripe', env_name: 'stripe', header: 'authorization' }));
    const b = await dn.secrets.bind({ sandbox_id: 'sbx_1', secret: 'stripe', alias: 'stripe' });
    expect(JSON.parse(calls[0].body!)).toEqual({ sandbox_id: 'sbx_1', secret: 'stripe', alias: 'stripe', env_name: 'stripe' });
    expect(b.alias).toBe('stripe');
    expect(b.header).toBe('authorization');

    let clash: unknown;
    try { await dn.secrets.bind({ sandbox_id: 'sbx_1', secret: 'stripe', alias: 'a', env_name: 'b' }); } catch (e) { clash = e; }
    expect((clash as PlatinumError).code).toBe('alias_conflict');

    let missing: unknown;
    try { await dn.secrets.bind({ sandbox_id: 'sbx_1', secret: 'stripe' }); } catch (e) { missing = e; }
    expect((missing as PlatinumError).code).toBe('alias_required');
    expect(calls.length).toBe(1);        // neither refusal reached the wire
  });

  test('ids are encoded into ONE path segment', async () => {
    const { dn, calls } = client(() => json(200, SECRET));
    await dn.secrets.get('sec_x/../sandboxes');
    expect(calls[0].url.pathname).toBe('/v1/secrets/sec_x%2F..%2Fsandboxes');
  });

  // The product guarantee, pinned at the client boundary: no method on this
  // SDK can hand a caller a secret value, even when the response body carries
  // one. Any new secrets method must appear here.
  test('NO method returns a value, a placeholder, or a ciphertext — even if the API sends one', async () => {
    const POISON = {
      value: 'sk_live_LEAKED', secret_value: 'sk_live_LEAKED', plaintext: 'sk_live_LEAKED',
      placeholder: 'pt_secret_0123456789ABCDEFGHJKMNPQRS', value_enc: { v: 2, c: 'sk_live_LEAKED' },
    };
    const { dn } = client((c) => {
      if (c.url.pathname === '/v1/secrets' && c.method === 'GET') return json(200, { rows: [{ ...SECRET, ...POISON }], next_cursor: null });
      if (c.url.pathname.startsWith('/v1/secrets/bindings')) return json(200, { ...BINDING, ...POISON });
      if (c.method === 'GET') return json(200, { ...SECRET, ...POISON, bindings: [{ ...BINDING, ...POISON }] });
      return json(200, { ...SECRET, ...POISON });
    });

    const results: unknown[] = [
      await dn.secrets.create({ name: 'a', value: 'sk_live_LEAKED', allow: ['h.example.com'], headers: ['x'] }),
      await dn.secrets.list(),
      await dn.secrets.get('sec_01J'),
      await dn.secrets.update('sec_01J', { description: 'd' }),
      await dn.secrets.rotate('sec_01J', 'sk_live_LEAKED'),
      await dn.secrets.delete('sec_01J'),
      await dn.secrets.bind({ sandbox_id: 'sbx_1', secret: 'stripe', env_name: 'STRIPE' }),
      await dn.secrets.unbind('sb_01J'),
    ];
    // The per-sandbox surface answers with its own shape, from its own routes —
    // it inherits nothing from the projections above, so it is poisoned
    // separately rather than assumed clean.
    const sbxPoison = client((c) => {
      if (c.url.pathname === '/v1/sandboxes/sbx_1/secrets' || c.url.pathname.startsWith('/v1/sandboxes/sbx_1/secrets/')) {
        return json(200, {
          sandbox_id: 'sbx_1', epoch: 2, leased_epoch: 2, state: 'armed', ...POISON,
          implied_egress: { domains: ['api.stripe.com'], rules: { 'api.stripe.com': ['authorization'] }, proxy: true },
          secrets: [{ binding_id: 'sb_01J', secret_id: 'sec_01J', secret_name: 'stripe', alias: 'stripe',
            env_name: 'stripe', hosts: ['api.stripe.com'], header: 'authorization', on_echo: 'block',
            gen: 3, state: 'armed', ...POISON }],
        });
      }
      return json(200, {});
    });
    const sbxHandle = new Sandbox(sbxPoison.dn, 'sbx_1');
    for (const r of [await sbxHandle.secrets.list(), await sbxHandle.secrets.set(['stripe']), await sbxHandle.secrets.detach('stripe')]) {
      const dump = JSON.stringify(r);
      expect(dump).not.toContain('sk_live_LEAKED');
      expect(dump).not.toContain('pt_secret_');
      expect(Object.keys(r)).not.toContain('value');
      expect(Object.keys(r.secrets[0])).not.toContain('value');
      expect(Object.keys(r.secrets[0])).not.toContain('placeholder');
    }
    for (const r of results) {
      const dump = JSON.stringify(r);
      expect(dump).not.toContain('sk_live_LEAKED');
      expect(dump).not.toContain('pt_secret_');
      for (const k of ['value', 'secret_value', 'plaintext', 'placeholder', 'value_enc']) {
        expect(Object.keys(r as object)).not.toContain(k);
      }
    }
  });
});


// list({ runtime }) reaches the wire as ?runtime=, next to state. The dashboard
// filter and this option are the only callers, so if the query key drifts the
// server silently returns every runtime and nothing notices.
test('sandboxes.list({ runtime }) sends ?runtime= and omits it when unset', async () => {
  const { dn, calls } = client(() => json(200, { rows: [], total: 0, has_more: false }));
  await dn.sandboxes.list({ runtime: 'cell' });
  expect(calls[0].url.searchParams.get('runtime')).toBe('cell');
  await dn.sandboxes.list({ state: 'running' });
  expect(calls[1].url.searchParams.has('runtime')).toBe(false);
});

test('sandboxes.create({ runtime }) sends runtime in the body, and omits it when unset', async () => {
  const { dn, calls } = client(() => json(201, { id: 'sbx_1', state: 'provisioning' }));
  await dn.sandboxes.create({ template: 'pt-base', runtime: 'cell' });
  expect(JSON.parse(String(calls[0].body)).runtime).toBe('cell');
  await dn.sandboxes.create({ template: 'pt-base' });
  expect('runtime' in JSON.parse(String(calls[1].body))).toBe(false);
});

describe('durability barriers', () => {
  const receipt = {
    barrier_id: 'vbar_1', volume_id: 'vol_1', generation: 1, state: 'settled',
    covers: { writes: 'closed-or-fsynced-before-accepted-at', accepted_at: '2026-09-19T00:00:00.000Z' },
    attachments_at_barrier: [], reason: null, created_at: '2026-09-19T00:00:00.000Z',
    settled_at: '2026-09-19T00:00:00.000Z',
  };

  test('a blank caller key is rejected before any I/O', async () => {
    const { dn, calls } = client(() => json(201, receipt));
    await expect(dn.volumes.sync.barrier('vol_1', { idempotencyKey: '  ' }))
      .rejects.toMatchObject({ name: 'ValidationError' });
    expect(calls).toHaveLength(0);
  });

  test('a barrier sends the key as a header and returns the receipt with it', async () => {
    const { dn, calls } = client(() => json(201, receipt));
    const got = await dn.volumes.sync.barrier('vol_1', { idempotencyKey: 'keep-this-key-01' });
    expect(got.barrier_id).toBe('vbar_1');
    expect(got.idempotency_key).toBe('keep-this-key-01');
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url.pathname).toBe('/v1/volumes/vol_1/barriers');
    expect(calls[0]!.headers?.get('idempotency-key')).toBe('keep-this-key-01');
  });

  test('a barrier without a key mints one and returns it for recovery', async () => {
    const { dn, calls } = client(() => json(201, receipt));
    const got = await dn.volumes.sync.barrier('vol_1');
    const sent = calls[0]!.headers?.get('idempotency-key');
    expect(sent).toMatch(UUID);
    expect(got.idempotency_key).toBe(sent!);
    // Resending the returned key is how a caller recovers the same receipt.
    await dn.volumes.sync.barrier('vol_1', { idempotencyKey: got.idempotency_key });
    expect(calls[1]!.headers?.get('idempotency-key')).toBe(sent!);
  });

  test('a barrier whose response is lost exposes the minted key on the error', async () => {
    let n = 0;
    const { dn, calls } = client(() => {
      if (n++ === 0) throw new TypeError('socket hang up');
      return json(200, receipt);
    });
    const err = await dn.volumes.sync.barrier('vol_1').catch((e) => e);
    expect(err).toBeInstanceOf(PlatinumConnectionError);
    expect(err.idempotencyKey).toMatch(UUID);
    expect(err.idempotencyKey).toBe(calls[0]!.headers?.get('idempotency-key'));
    const recovered = await dn.volumes.sync.barrier('vol_1', { idempotencyKey: err.idempotencyKey });
    expect(recovered.barrier_id).toBe('vbar_1');
    expect(calls[1]!.headers?.get('idempotency-key')).toBe(err.idempotencyKey);
  });

  test('a receipt poll is capped at the server long-poll limit', async () => {
    const { dn, calls } = client(() => json(200, { ...receipt, state: 'pending', settled_at: null }));
    await expect(dn.volumes.sync.barrierStatus('vol_1', 'vbar_1', { waitMs: 9_000 }))
      .rejects.toMatchObject({ code: 'invalid_wait_ms' });
    const pending = await dn.volumes.sync.barrierStatus('vol_1', 'vbar_1', { waitMs: 2_000 });
    // `pending` is not a failure and must not be thrown: the caller polls.
    expect(pending.state).toBe('pending');
    expect(calls[0]!.url.pathname).toBe('/v1/volumes/vol_1/barriers/vbar_1');
    expect(calls[0]!.url.searchParams.get('wait_ms')).toBe('2000');
  });

  test('sync status is a plain read', async () => {
    const { dn, calls } = client(() => json(200, { volume_id: 'vol_1', generation: 1, state: 'unverified', attachments: [], durability: {} }));
    const status = await dn.volumes.sync.status('vol_1');
    expect(status.state).toBe('unverified');
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.url.pathname).toBe('/v1/volumes/vol_1/sync');
  });
});

describe('volumes.getOrCreate', () => {
  const vol = { id: 'vol_j', name: 'data', type: 'shared', driver: 'juicefs', size_gb: 4, inode_quota: 1000, state: 'available' };
  const spec = { type: 'shared' as const, driver: 'juicefs' as const, sizeGiB: 4, inode_quota: 1000 };

  test('returns the existing volume without creating', async () => {
    const { dn, calls } = client(() => json(200, vol));
    const got = await dn.volumes.getOrCreate('data', spec);
    expect(got.id).toBe('vol_j');
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual(['GET /v1/volumes/by-name']);
    expect(calls[0]!.url.searchParams.get('name')).toBe('data');
  });

  test('creates when absent, waits on the durable operation, and returns the volume', async () => {
    const { dn, calls } = client((call) => {
      if (call.url.pathname === '/v1/volumes/by-name') return json(404, { error: 'volume not found' });
      if (call.method === 'POST') return json(202, { ...vol, state: 'pending', operation_id: 'op_c' });
      if (call.url.pathname === '/v1/volume-operations/op_c') return json(200, { id: 'op_c', operation_id: 'op_c', kind: 'create', state: 'succeeded', volume_id: 'vol_j', poll_after_ms: null });
      return json(200, vol);
    });
    const got = await dn.volumes.getOrCreate('data', spec);
    expect(got).toMatchObject({ id: 'vol_j', state: 'available' });
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      'GET /v1/volumes/by-name', 'POST /v1/volumes', 'GET /v1/volume-operations/op_c', 'GET /v1/volumes/vol_j',
    ]);
    expect(JSON.parse(String(calls[1]!.body))).toEqual({ name: 'data', type: 'shared', driver: 'juicefs', size_gb: 4, inode_quota: 1000 });
    expect(calls[1]!.headers?.get('idempotency-key')).toMatch(UUID);
  });

  test('a concurrent creator winning the race (409 duplicate_name) resolves to its volume', async () => {
    let lookups = 0;
    const { dn, calls } = client((call) => {
      if (call.url.pathname === '/v1/volumes/by-name') return lookups++ === 0 ? json(404, { error: 'volume not found' }) : json(200, vol);
      return json(409, { error: 'a volume with this name already exists', code: 'duplicate_name' });
    });
    const got = await dn.volumes.getOrCreate('data', spec);
    expect(got.id).toBe('vol_j');
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual(['GET /v1/volumes/by-name', 'POST /v1/volumes', 'GET /v1/volumes/by-name']);
  });

  test('a failed create operation throws instead of returning a broken volume', async () => {
    const { dn } = client((call) => {
      if (call.url.pathname === '/v1/volumes/by-name') return json(404, { error: 'volume not found' });
      if (call.method === 'POST') return json(202, { ...vol, state: 'pending', operation_id: 'op_c' });
      return json(200, { id: 'op_c', operation_id: 'op_c', kind: 'create', state: 'failed', error: 'format failed', poll_after_ms: null });
    });
    await expect(dn.volumes.getOrCreate('data', spec)).rejects.toMatchObject({ code: 'volume_create_failed' });
  });

  test('other create errors propagate', async () => {
    const { dn } = client((call) => (call.url.pathname === '/v1/volumes/by-name'
      ? json(404, { error: 'volume not found' })
      : json(409, { error: 'busy', code: 'something_else' })));
    await expect(dn.volumes.getOrCreate('data', spec)).rejects.toMatchObject({ code: 'something_else' });
  });
});

test('volume archive: names are NFC, long names get a PAX record, and tarLength is the byte count written', async () => {
  const { tarLength, tarStream } = await import('../src/volumeBatch.js');
  const longName = `deep/${'n'.repeat(140)}.bin`;
  const entries = [
    { name: 'deep', type: 'directory' as const, size: 0, mtimeMs: 0 },
    { name: 'café.txt', type: 'file' as const, size: 5, source: new TextEncoder().encode('hello'), mtimeMs: 0 },
    { name: longName, type: 'file' as const, size: 1000, source: new Blob([new Uint8Array(1000).fill(7)]), mtimeMs: 0 },
  ];
  const bytes = new Uint8Array(await new Response(tarStream(entries)).arrayBuffer());
  expect(bytes.byteLength).toBe(tarLength(entries));

  const text = (b: Uint8Array) => new TextDecoder().decode(b).replace(/\0.*$/s, '');
  const names: string[] = [];
  let paxPath: string | undefined;
  for (let off = 0; off < bytes.byteLength;) {
    const h = bytes.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const size = parseInt(text(h.subarray(124, 136)), 8);
    const data = bytes.subarray(off + 512, off + 512 + size);
    off += 512 + size + ((512 - (size % 512)) % 512);
    if (String.fromCharCode(h[156]!) === 'x') { paxPath = /^\d+ path=(.*)\n$/s.exec(new TextDecoder().decode(data))![1]; continue; }
    names.push(paxPath ?? text(h.subarray(0, 100)));
    paxPath = undefined;
  }
  expect(names).toEqual(['deep/', 'café.txt', longName]);
});
