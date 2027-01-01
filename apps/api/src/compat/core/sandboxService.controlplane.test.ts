// The vendor-neutral service half of the control-plane wiring: forkSandbox,
// archiveSandbox, getMetrics, and the create body's GPU passthrough.
//
// Drives the REAL sandboxService with only its two I/O edges stubbed —
// ./dispatch (the in-process hop into the native sandboxes route) and the DB
// handle resolveFullId uses. So the native paths, the unwrap→CompatError
// mapping and the neutral row mapping are all exercised for real.
//
// mock.module is process-global in bun; CI runs this file on its own.

import { describe, it, expect, mock, beforeEach } from 'bun:test';

// resolveFullId's org-scoped lookup. Each entry is one call's answer; `null`
// means "no row" (a foreign or deleted sandbox), which must 404. An object is
// the whole row, for the confined lookup that also reads parent_id.
type Resolved = string | null | { id: string; parentId: string | null; deletedAt: null };
let resolveIds: Resolved[] = [];
mock.module('../../db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => {
      const id = resolveIds.length ? resolveIds.shift() : 'sbx_ABC123';
      return id === null ? [] : [typeof id === 'string' ? { id } : id];
    } }) }) }),
  },
}));

type Call = { method: string; path: string; body?: unknown; query?: unknown };
let calls: Call[] = [];
let responses: Array<{ status: number; body: any }> = [];
mock.module('./dispatch', () => ({
  internalRequest: async (_a: any, method: string, path: string, body?: unknown, query?: unknown) => {
    calls.push({ method, path, body, query });
    return responses.length ? responses.shift()! : { status: 200, body: {} };
  },
  internalRequestRaw: async () => ({ status: 200, bytes: new Uint8Array(), contentType: 'application/octet-stream' }),
}));

const svc = await import('./sandboxService');
const { CompatError } = svc;

const auth: any = { role: 'org', orgId: 'org_test', apiKeyId: 'key_t', userId: 'usr_t' };

// What native answers a GET /:id with.
const row = (over: Record<string, unknown> = {}) => ({
  id: 'sbx_NEW', name: null, templateName: 'pt-base', state: 'running',
  cpu: 4, ramMb: 8192, diskGb: 20, gpus: 2, metadata: {}, envVars: {},
  createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z',
  ...over,
});

const FORK_RECEIPT = {
  id: 'sbx_NEW', forked_from: 'sbx_ABC123', snapshot_id: 'snap_1',
  state: 'resuming', snapshot_size_bytes: 8_589_934_592, snapshot_took_ms: 74_000,
};

beforeEach(() => { resolveIds = []; calls = []; responses = []; });

describe('rowToNeutral', () => {
  it('carries the GPU count through instead of dropping the column', () => {
    expect(svc.rowToNeutral(row()).gpus).toBe(2);
    expect(svc.rowToNeutral(row({ gpus: 0 })).gpus).toBe(0);
    expect(svc.rowToNeutral({ id: 'sbx_X' }).gpus).toBeNull();
  });
});

describe('forkSandbox', () => {
  it('posts the native fork and answers with the NEW sandbox, not the receipt', async () => {
    resolveIds = ['sbx_ABC123', 'sbx_NEW'];
    responses = [{ status: 201, body: FORK_RECEIPT }, { status: 200, body: row() }];
    const out = await svc.forkSandbox(auth, 'abc123');
    expect(calls).toEqual([
      { method: 'POST', path: '/sbx_ABC123/fork', body: {}, query: undefined },
      { method: 'GET', path: '/sbx_NEW', body: undefined, query: undefined },
    ]);
    expect(out.id).toBe('new');            // DNS-safe short id
    expect(out.fullId).toBe('sbx_NEW');
    expect(out.state).toBe('running');     // the fetched row, not the receipt's `resuming`
    expect(out.cpu).toBe(4);
    expect(out.gpus).toBe(2);
  });

  it('falls back to the receipt only when the follow-up read 404s', async () => {
    resolveIds = ['sbx_ABC123', null];     // the new row is not visible yet
    responses = [{ status: 201, body: FORK_RECEIPT }];
    const out = await svc.forkSandbox(auth, 'abc123');
    expect(out.fullId).toBe('sbx_NEW');
    expect(out.state).toBe('starting');    // native `resuming` → neutral starting
  });

  // A `sandbox:<id>` key's fork is a child of its scope root (native
  // confinedCopyParent), so it gets the real row back like anyone else. This
  // case used to assert a receipt fallback: native left the copy unparented,
  // the key 403'd on it, and the 403 was swallowed so the id was not lost.
  it('answers a sandbox-scoped key with the NEW sandbox, which is its child', async () => {
    const scopedAuth = { ...auth, scopes: ['sandbox:sbx_ABC123'] };
    resolveIds = [
      { id: 'sbx_ABC123', parentId: null, deletedAt: null },
      { id: 'sbx_NEW', parentId: 'sbx_ABC123', deletedAt: null },
    ];
    responses = [{ status: 201, body: FORK_RECEIPT }, { status: 200, body: row() }];
    const out = await svc.forkSandbox(scopedAuth, 'abc123');
    expect(out.fullId).toBe('sbx_NEW');
    expect(out.state).toBe('running');     // the fetched row, not the receipt
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /sbx_ABC123/fork', 'GET /sbx_NEW']);
  });

  // With nothing left to explain it, a scope refusal on the read-back is a real
  // fault and is reported as one — the same rule as every other non-404.
  it('does NOT turn an out-of-scope read-back into a receipt', async () => {
    const scopedAuth = { ...auth, scopes: ['sandbox:sbx_ABC123'] };
    resolveIds = [
      { id: 'sbx_ABC123', parentId: null, deletedAt: null },
      { id: 'sbx_NEW', parentId: null, deletedAt: null },
    ];
    responses = [{ status: 201, body: FORK_RECEIPT }];
    await expect(svc.forkSandbox(scopedAuth, 'abc123')).rejects.toMatchObject({
      status: 403, code: 'sandbox_out_of_scope',
    });
  });

  it('does NOT mask a non-404 on the follow-up read behind a zeroed sandbox', async () => {
    resolveIds = ['sbx_ABC123', 'sbx_NEW'];
    responses = [{ status: 201, body: FORK_RECEIPT }, { status: 402, body: { error: 'usage limit reached' } }];
    await expect(svc.forkSandbox(auth, 'abc123')).rejects.toMatchObject({ status: 402 });
  });

  it('surfaces the native precondition with its own status and message', async () => {
    resolveIds = ['sbx_ABC123'];
    responses = [{ status: 409, body: { error: 'sandbox not running', code: 'sandbox_not_running', state: 'stopped' } }];
    await expect(svc.forkSandbox(auth, 'abc123')).rejects.toMatchObject({
      status: 409, message: 'sandbox not running', code: 'sandbox_not_running',
    });
    expect(calls.length).toBe(1);          // no follow-up read after a refusal
  });

  it('502s a 2xx that names no sandbox rather than inventing one', async () => {
    resolveIds = ['sbx_ABC123'];
    responses = [{ status: 201, body: { forked_from: 'sbx_ABC123' } }];
    await expect(svc.forkSandbox(auth, 'abc123')).rejects.toMatchObject({ status: 502 });
  });

  it('404s a sandbox this org does not own before dispatching anything', async () => {
    resolveIds = [null];
    await expect(svc.forkSandbox(auth, 'someone-elses')).rejects.toMatchObject({ status: 404 });
    expect(calls).toEqual([]);
  });
});

describe('archiveSandbox', () => {
  it('posts the native archive and re-reads the row', async () => {
    resolveIds = ['sbx_ABC123', 'sbx_ABC123'];
    responses = [{ status: 200, body: { id: 'sbx_ABC123', state: 'archiving' } },
                 { status: 200, body: row({ id: 'sbx_ABC123', state: 'archiving' }) }];
    const out = await svc.archiveSandbox(auth, 'abc123');
    expect(calls[0]).toEqual({ method: 'POST', path: '/sbx_ABC123/archive', body: {}, query: undefined });
    expect(out.state).toBe('archiving');
  });

  it('propagates the stopped-first precondition instead of stopping the sandbox', async () => {
    resolveIds = ['sbx_ABC123'];
    responses = [{ status: 409, body: { error: 'sandbox must be stopped to archive', state: 'running' } }];
    await expect(svc.archiveSandbox(auth, 'abc123')).rejects.toMatchObject({
      status: 409, message: 'sandbox must be stopped to archive',
    });
    // Exactly one call: nothing tried to stop the box on the caller's behalf.
    expect(calls.length).toBe(1);
  });
});

describe('getMetrics', () => {
  it('reads the native metrics for the resolved id and returns them verbatim', async () => {
    resolveIds = ['sbx_ABC123'];
    const body = { ts: 't', state: 'running', cpu_count: 4, cpu_pct: null, mem_used_mb: null, disk_used_mb: null };
    responses = [{ status: 200, body }];
    expect(await svc.getMetrics(auth, 'abc123')).toEqual(body);
    expect(calls).toEqual([{ method: 'GET', path: '/sbx_ABC123/metrics', body: undefined, query: undefined }]);
  });

  it('propagates a 404 rather than answering with an empty sample', async () => {
    resolveIds = ['sbx_ABC123'];
    responses = [{ status: 404, body: { error: 'sandbox not found' } }];
    await expect(svc.getMetrics(auth, 'abc123')).rejects.toMatchObject({ status: 404 });
  });
});

describe('createSandbox passthrough', () => {
  it('forwards egress into native create', async () => {
    resolveIds = ['sbx_NEW'];
    responses = [{ status: 201, body: { id: 'sbx_NEW' } }, { status: 200, body: row() }];
    await svc.createSandbox(auth, {
      template: 'pt-base',
      network: { allow_out: ['api.example.com'], deny_out: ['0.0.0.0/0'] },
      allowInternetAccess: false,
    });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].path).toBe('/');
    expect(calls[0].body).toMatchObject({
      template: 'pt-base',
      allow_internet_access: false,
      network: { allow_out: ['api.example.com'], deny_out: ['0.0.0.0/0'] },
    });
  });

  it('sends no volume or network fields when none were requested', async () => {
    resolveIds = ['sbx_NEW'];
    responses = [{ status: 201, body: { id: 'sbx_NEW' } }, { status: 200, body: row() }];
    await svc.createSandbox(auth, { template: 'pt-base' });
    expect(calls[0].body).not.toHaveProperty('volume_ids');
    expect(calls[0].body).not.toHaveProperty('network');
  });
});
