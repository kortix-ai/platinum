// defaultSandbox.ts — tag-based rediscovery + single-flight create for the
// optional-sandbox_id default box. The frozen contract: creation is NEVER
// retried and concurrent first-calls must not double-spawn (double-billing).

import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { GPU_TEMPLATE_NAME as API_GPU_TEMPLATE_NAME } from '../../../apps/api/src/gpuTemplate';
import { DefaultSandboxManager, DEFAULT_TAG, GPU_TEMPLATE_NAME } from '../src/defaultSandbox.js';
import { routeMock, type Route } from './helpers.js';

const LIST = '/v1/sandboxes';
const CREATE = '/v1/sandboxes';
const TEMPLATES = '/v1/templates';

function client(mockFetch: typeof fetch): Platinum {
  return new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: mockFetch });
}

/** SandboxState-ish row for the list route. */
function row(id: string, state: string, tagged: boolean, createdAt: string) {
  return { id, state, metadata: tagged ? { [DEFAULT_TAG]: true } : {}, createdAt };
}

/** templates.list() responder returning a ready pt-base (512 MB default). */
const readyPtBase: Route = {
  method: 'GET', path: TEMPLATES,
  respond: () => ({ json: [{ id: 'tpl_base', name: 'pt-base', version: '1', state: 'ready', defaultCpu: 1, defaultRamMb: 512 }] }),
};

describe('DefaultSandboxManager.find', () => {
  it('returns only tagged rows in reusable states, preferring running over stopped', async () => {
    const rows = [
      // newest is a stopped tagged box; a running tagged box is older.
      row('running', 'running', true, '2026-07-01T00:00:00Z'),
      row('stopped', 'stopped', true, '2026-07-05T00:00:00Z'),
      row('untagged-running', 'running', false, '2026-07-10T00:00:00Z'), // no tag → excluded
      row('deleted-tagged', 'deleted', true, '2026-07-09T00:00:00Z'), // tagged but not reusable → excluded
    ];
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows, total: rows.length, has_more: false } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));
    const found = await mgr.find();
    expect(found?.id).toBe('running'); // running wins even though stopped is newer
  });

  it('reuses a default box in a state this build does not know, and never one that is dead', async () => {
    const rows = [
      row('future', 'hibernating', true, '2026-07-01T00:00:00Z'), // a state the API may add later
      row('lost', 'lost', true, '2026-07-05T00:00:00Z'),
      row('failed', 'failed-provision', true, '2026-07-06T00:00:00Z'),
      row('failed-start', 'failed-start', true, '2026-07-07T00:00:00Z'),
    ];
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows, total: rows.length, has_more: false } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));
    expect((await mgr.find())?.id).toBe('future');
  });

  it('falls back to a stopped tagged box when no running one exists', async () => {
    const rows = [row('stopped', 'stopped', true, '2026-07-05T00:00:00Z')];
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows, total: 1, has_more: false } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));
    expect((await mgr.find())?.id).toBe('stopped');
  });

  it('returns undefined when no tagged reusable box exists', async () => {
    const rows = [row('untagged', 'running', false, '2026-07-05T00:00:00Z')];
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows, total: 1, has_more: false } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));
    expect(await mgr.find()).toBeUndefined();
  });
});

describe('DefaultSandboxManager.resolve', () => {
  it('reuses an existing tagged box — no create call', async () => {
    const rows = [row('reuse-me', 'running', true, '2026-07-05T00:00:00Z')];
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows, total: 1, has_more: false } }) },
      { method: 'POST', path: CREATE, respond: () => ({ json: { id: 'SHOULD_NOT_HAPPEN', state: 'running' } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));
    const r = await mgr.resolve();
    expect(r).toEqual({ id: 'reuse-me', created: false });
    expect(m.count('POST', CREATE)).toBe(0); // NO create
  });

  it('creates ONE cpu1/ram512/disk2 box tagged mcp_default when none exists', async () => {
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows: [], total: 0, has_more: false } }) },
      readyPtBase,
      { method: 'POST', path: CREATE, respond: () => ({ json: { id: 'sbx_new', state: 'running', host_id: 'h1' } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));
    const r = await mgr.resolve();
    expect(r).toEqual({ id: 'sbx_new', created: true });

    const create = m.calls.find((c) => c.method === 'POST' && c.path === CREATE);
    const body = create!.body as any;
    expect(body.cpu).toBe(1);
    // 512 = the resolved pt-base template's defaultRamMb.
    expect(body.ram_mb).toBe(512);
    expect(body.template).toBe('pt-base'); // resolved from templates.list(), not hardcoded
    expect(body.disk_gb).toBe(2);
    expect(body.metadata?.[DEFAULT_TAG]).toBe(true);
    expect(m.count('POST', CREATE)).toBe(1);
  });

  it('single-flights concurrent first calls into exactly ONE create', async () => {
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows: [], total: 0, has_more: false } }) },
      readyPtBase,
      { method: 'POST', path: CREATE, respond: () => ({ json: { id: 'sbx_single', state: 'running' } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));

    const [a, b] = await Promise.all([mgr.resolve(), mgr.resolve()]);
    expect(a.id).toBe('sbx_single');
    expect(b.id).toBe('sbx_single');
    expect(a.created).toBe(true);
    expect(m.count('POST', CREATE)).toBe(1); // two resolves, ONE spawn
  });

  it('propagates a create failure without auto-retrying within one resolve', async () => {
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows: [], total: 0, has_more: false } }) },
      readyPtBase,
      { method: 'POST', path: CREATE, respond: () => ({ status: 500, json: { error: 'boom' } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));

    await expect(mgr.resolve()).rejects.toThrow();
    // The failing create was NOT retried inside the resolve — exactly one POST.
    expect(m.count('POST', CREATE)).toBe(1);

    // A fresh sequential resolve() makes a NEW attempt (single-flight lock cleared),
    // proving the manager doesn't cache the failure but also doesn't auto-retry it.
    await expect(mgr.resolve()).rejects.toThrow();
    expect(m.count('POST', CREATE)).toBe(2);
  });
});

describe('DefaultSandboxManager template resolution (FIX 2)', () => {
  it('falls back to the first ready template when pt-base is absent', async () => {
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows: [], total: 0, has_more: false } }) },
      { method: 'GET', path: TEMPLATES, respond: () => ({ json: [
        { id: 't_build', name: 'building-one', state: 'building', defaultRamMb: 256 }, // not ready → skipped
        { id: 't_ready', name: 'custom-node', state: 'ready', defaultRamMb: 1024 },
      ] }) },
      { method: 'POST', path: CREATE, respond: () => ({ json: { id: 'sbx_fb', state: 'running' } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));
    const r = await mgr.resolve();
    expect(r).toEqual({ id: 'sbx_fb', created: true });

    const body = m.calls.find((c) => c.method === 'POST' && c.path === CREATE)!.body as any;
    expect(body.template).toBe('custom-node');   // not the missing pt-base, not the building one
    expect(body.ram_mb).toBe(1024);              // honors the template's defaultRamMb
  });

  it("prefers a ready pt-base over other ready templates", async () => {
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows: [], total: 0, has_more: false } }) },
      { method: 'GET', path: TEMPLATES, respond: () => ({ json: [
        { id: 't_other', name: 'other', state: 'ready', defaultRamMb: 2048 },
        { id: 't_base', name: 'pt-base', state: 'ready', defaultRamMb: 512 },
      ] }) },
      { method: 'POST', path: CREATE, respond: () => ({ json: { id: 'sbx_pref', state: 'running' } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));
    await mgr.resolve();
    const body = m.calls.find((c) => c.method === 'POST' && c.path === CREATE)!.body as any;
    expect(body.template).toBe('pt-base');
    expect(body.ram_mb).toBe(512);
  });

  it('throws a prescriptive error when NO ready template exists', async () => {
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows: [], total: 0, has_more: false } }) },
      { method: 'GET', path: TEMPLATES, respond: () => ({ json: [
        { id: 't1', name: 'still-building', state: 'building', defaultRamMb: 512 },
      ] }) },
      { method: 'POST', path: CREATE, respond: () => ({ json: { id: 'NOPE', state: 'running' } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));
    await expect(mgr.resolve()).rejects.toThrow(/No ready template/);
    expect(m.count('POST', CREATE)).toBe(0); // never POSTs an unresolvable create
  });

  it('never picks a GPU template by itself; a pinned one it keeps', async () => {
    const gpu = ['cuda-pytorch-2.16.0-9d7b363f', 'CUDA', 'own-cuda-pytorch-2.16.0-9d7b363f', 'cuda-pytorch'];
    const picks = async (names: string[], opts = {}) => {
      const m = routeMock([
        { method: 'GET', path: TEMPLATES, respond: () => ({ json: names.map((name, i) => ({ id: `tpl_${i}`, name, version: '1', state: 'ready', defaultCpu: 4, defaultRamMb: 16384 })) }) },
        { method: 'GET', path: LIST, respond: () => ({ json: { rows: [], total: 0, has_more: false } }) },
        { method: 'POST', path: CREATE, respond: () => ({ json: { id: 'made', state: 'running' } }) },
      ]);
      const error = await new DefaultSandboxManager(client(m.fetch), opts).resolve().then(() => null, (e) => String(e.message));
      return error ?? m.calls.filter((c) => c.method === 'POST').map((c) => (c.body as any).template);
    };
    expect(await picks([...gpu, 'custom-node'])).toEqual(['custom-node']);
    expect(await picks([gpu[0]!, 'cuda-tools'])).toEqual(['cuda-tools']); // not a GPU template's name
    expect(await picks(gpu)).toMatch(/^No ready template without a GPU driver/);
    expect(await picks([...gpu, 'custom-node'], { template: gpu[0] })).toEqual([gpu[0]]);
  });

  it('knows the GPU templates the API knows', () => {
    expect(String(GPU_TEMPLATE_NAME)).toBe(String(API_GPU_TEMPLATE_NAME));
  });

  it('honors an explicitly pinned template (no templates.list call)', async () => {
    const m = routeMock([
      { method: 'GET', path: LIST, respond: () => ({ json: { rows: [], total: 0, has_more: false } }) },
      { method: 'POST', path: CREATE, respond: () => ({ json: { id: 'sbx_pin', state: 'running' } }) },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch), { template: 'my-pinned' });
    await mgr.resolve();
    const body = m.calls.find((c) => c.method === 'POST' && c.path === CREATE)!.body as any;
    expect(body.template).toBe('my-pinned');
    expect(body.ram_mb).toBe(512);              // pinned path keeps the 512 floor
    expect(m.count('GET', TEMPLATES)).toBe(0);  // no template listing when pinned
  });
});

describe('DefaultSandboxManager.scan pagination (FIX 6)', () => {
  it('finds a tagged default sitting PAST the first 200-row page', async () => {
    const page0 = Array.from({ length: 200 }, (_, i) => row(`x${i}`, 'running', false, '2026-07-01T00:00:00Z'));
    const m = routeMock([
      { method: 'GET', path: LIST, respond: ({ query }) => {
        const offset = Number(query.offset ?? 0);
        return offset === 0
          ? { json: { rows: page0, total: 201, has_more: true } }
          : { json: { rows: [row('deep', 'running', true, '2026-07-02T00:00:00Z')], total: 201, has_more: false } };
      } },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));
    expect((await mgr.find())?.id).toBe('deep');  // found on page 2, not missed
    expect(m.count('GET', LIST)).toBe(2);          // paged twice
  });

  it('stops paging early once a live (running) default is in hand', async () => {
    const m = routeMock([
      { method: 'GET', path: LIST, respond: ({ query }) => {
        const offset = Number(query.offset ?? 0);
        // page 1 already has a running tagged box → no need to page further.
        return offset === 0
          ? { json: { rows: [row('live', 'running', true, '2026-07-01T00:00:00Z')], total: 400, has_more: true } }
          : { json: { rows: [], total: 400, has_more: false } };
      } },
    ]);
    const mgr = new DefaultSandboxManager(client(m.fetch));
    expect((await mgr.find())?.id).toBe('live');
    expect(m.count('GET', LIST)).toBe(1); // early exit: one page only
  });
});
