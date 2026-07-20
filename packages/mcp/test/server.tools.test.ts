// server.ts tools driven END-TO-END through the real MCP protocol (in-memory
// Client↔Server pair) against a route-table mock of the Platinum API. Covers the
// frozen recovery contract: auto-create, resume-once-then-advise, 404-recreate
// for auto ids only, partial-on-timeout, signposted truncation, and the
// do-not-retry error surfaces.

import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

const LIST = '/v1/sandboxes';
const CREATE = '/v1/sandboxes';
const TEMPLATES = '/v1/templates';
const EXEC = /^\/v1\/sandboxes\/[^/]+\/exec$/;
const START = /^\/v1\/sandboxes\/[^/]+\/start$/;
const GET_ONE = /^\/v1\/sandboxes\/[^/]+$/;
const DELETE_ONE = /^\/v1\/sandboxes\/[^/]+$/;
const FILES = /^\/v1\/sandboxes\/[^/]+\/files$/;
const FIND = /^\/v1\/sandboxes\/[^/]+\/files\/find$/;

function pt(fetchImpl: typeof fetch): Platinum {
  return new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: fetchImpl });
}

const emptyList: Route = {
  method: 'GET',
  path: LIST,
  respond: () => ({ json: { rows: [], total: 0, has_more: false } }),
};

/** Auto-create resolves a template via templates.list() → a ready pt-base. */
const readyTemplates: Route = {
  method: 'GET',
  path: TEMPLATES,
  respond: () => ({ json: [{ id: 'tpl_base', name: 'pt-base', version: '1', state: 'ready', defaultCpu: 1, defaultRamMb: 512 }] }),
};

const taggedRow = (id: string, state = 'running') => ({
  id, state, metadata: { mcp_default: true }, createdAt: '2026-07-01T00:00:00Z',
});

describe('run_command', () => {
  it('(a) happy path: auto-creates the default box and runs the command', async () => {
    const m = routeMock([
      emptyList,
      readyTemplates,
      { method: 'POST', path: CREATE, respond: () => ({ json: { id: 'sbx_auto', state: 'running', host_id: 'h1' } }) },
      { method: 'POST', path: EXEC, respond: () => ({ json: { result: { stdout: 'hi', stderr: '', exit_code: 0 } } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'run_command', { command: 'echo hi' });

    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.exit_code).toBe(0);
    expect(res.structuredContent!.sandbox_id).toBe('sbx_auto');
    expect(res.text).toContain('hi');
    expect(res.text).toContain('auto-created'); // sandbox note surfaced
    await close();
  });

  it('(b) 409 sandbox_not_running + STOPPED → start() once and retry', async () => {
    const m = routeMock([
      { method: 'POST', path: EXEC, respond: ({ hit }) =>
        hit === 0
          ? { status: 409, json: { error: 'sandbox not running', code: 'sandbox_not_running' } }
          : { json: { result: { stdout: 'ok', stderr: '', exit_code: 0 } } } },
      { method: 'POST', path: START, respond: () => ({ json: { id: 'sbx1', state: 'running' } }) },
      // refresh() sees a genuinely-down box → the code calls start().
      { method: 'GET', path: GET_ONE, respond: () => ({ json: { state: 'stopped' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'run_command', { sandbox_id: 'sbx1', command: 'x' });

    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.exit_code).toBe(0);
    expect(res.text).toContain('brought it up');
    expect(m.countPath('POST', '/exec')).toBe(2); // failed then succeeded
    expect(m.countPath('POST', '/start')).toBe(1); // started exactly once
    await close();
  });

  it('(b2) 409 + TRANSITIONAL (starting) → waits, never calls start()', async () => {
    let gets = 0;
    const m = routeMock([
      { method: 'POST', path: EXEC, respond: ({ hit }) =>
        hit === 0
          ? { status: 409, json: { error: 'sandbox not running', code: 'sandbox_not_running' } }
          : { json: { result: { stdout: 'ok', stderr: '', exit_code: 0 } } } },
      { method: 'POST', path: START, respond: () => ({ json: { id: 'sbx1', state: 'running' } }) },
      // a slow boot: 'starting' on the first refresh, 'running' once waitRunning polls.
      { method: 'GET', path: GET_ONE, respond: () => ({ json: { state: gets++ === 0 ? 'starting' : 'running' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'run_command', { sandbox_id: 'sbx1', command: 'x' });

    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.exit_code).toBe(0);
    expect(m.countPath('POST', '/exec')).toBe(2);
    expect(m.countPath('POST', '/start')).toBe(0); // starting box is waited on, not start()ed
    await close();
  });

  it('(c) resume failure → advises sandbox_create, no retry loop', async () => {
    const m = routeMock([
      { method: 'POST', path: EXEC, respond: () => ({ status: 409, json: { error: 'sandbox not running', code: 'sandbox_not_running' } }) },
      { method: 'POST', path: START, respond: () => ({ status: 500, json: { error: 'boom' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'run_command', { sandbox_id: 'sbx1', command: 'x' });

    expect(res.isError).toBe(true);
    expect(res.text).toContain('sandbox_create');
    expect(m.countPath('POST', '/exec')).toBe(1); // did NOT loop
    await close();
  });

  it('(d) 404 on an AUTO id → recreates and retries once, noting the replacement', async () => {
    const m = routeMock([
      { method: 'GET', path: LIST, respond: ({ hit }) =>
        hit === 0
          ? { json: { rows: [taggedRow('sbx_old')], total: 1, has_more: false } }
          : { json: { rows: [], total: 0, has_more: false } } },
      { method: 'POST', path: EXEC, respond: ({ path }) =>
        path.includes('sbx_old')
          ? { status: 404, json: { error: 'gone', code: 'sandbox_not_found' } }
          : { json: { result: { stdout: 'ok', stderr: '', exit_code: 0 } } } },
      readyTemplates,
      { method: 'POST', path: CREATE, respond: () => ({ json: { id: 'sbx_new', state: 'running' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'run_command', { command: 'x' }); // AUTO

    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.sandbox_id).toBe('sbx_new');
    expect(res.text).toMatch(/replacement|deleted/);
    expect(m.count('POST', CREATE)).toBe(1);
    await close();
  });

  it('(d) 404 on an EXPLICIT id → isError with prescriptive text, NO create', async () => {
    const m = routeMock([
      { method: 'POST', path: EXEC, respond: () => ({ status: 404, json: { error: 'gone', code: 'sandbox_not_found' } }) },
      { method: 'POST', path: CREATE, respond: () => ({ json: { id: 'NOPE', state: 'running' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'run_command', { sandbox_id: 'sbx_explicit', command: 'x' });

    expect(res.isError).toBe(true);
    expect(res.text).toContain('sandbox_list');
    expect(res.text).toContain('sandbox_create');
    expect(m.count('POST', CREATE)).toBe(0); // never silently recreate an explicit target
    await close();
  });

  it('(e) guest timeout → partial output, timed_out=true, not an error', async () => {
    const m = routeMock([
      { method: 'POST', path: EXEC, respond: () => ({ json: { result: { stdout: 'partial', stderr: '' }, error: 'timeout after 30000ms' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'run_command', { sandbox_id: 'sbx1', command: 'x' });

    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.timed_out).toBe(true);
    expect(res.structuredContent!.stdout).toBe('partial');
    expect(res.text).toContain('PARTIAL');
    await close();
  });

  it('(f) oversized stdout → capped to 50 KB with a truncation signpost', async () => {
    const m = routeMock([
      { method: 'POST', path: EXEC, respond: () => ({ json: { result: { stdout: 'A'.repeat(100_000), stderr: '', exit_code: 0 } } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'run_command', { sandbox_id: 'sbx1', command: 'x' });

    expect(res.text).toContain('[truncated');
    expect(res.structuredContent!.stdout_truncated).toBe(true);
    expect(new TextEncoder().encode(res.structuredContent!.stdout).length).toBeLessThanOrEqual(50_000);
    await close();
  });

  it('(h) 429 on create → isError, do-not-retry text', async () => {
    const m = routeMock([
      emptyList,
      readyTemplates,
      { method: 'POST', path: CREATE, respond: () => ({ status: 429, json: { error: 'rate limited' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'run_command', { command: 'x' });

    expect(res.isError).toBe(true);
    expect(res.text).toContain('Do NOT retry');
    await close();
  });
});

describe('sandbox_delete', () => {
  it('(g) batch partial success: deleted / already-gone / failed — not a tool error', async () => {
    const m = routeMock([
      { method: 'DELETE', path: DELETE_ONE, respond: ({ path }) => {
        if (path.endsWith('/id1')) return { status: 200 };
        if (path.endsWith('/id2')) return { status: 404, json: { error: 'gone' } };
        return { status: 500, json: { error: 'boom' } };
      } },
    ]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const res = await callTool(client, 'sandbox_delete', { ids: ['id1', 'id2', 'id3'] });

    const results = res.structuredContent!.results as Array<{ id: string; deleted: boolean; note?: string }>;
    const byId = Object.fromEntries(results.map((r) => [r.id, r]));
    expect(byId.id1.deleted).toBe(true);
    expect(byId.id2.deleted).toBe(true);
    expect(byId.id2.note).toBe('already gone');
    expect(byId.id3.deleted).toBe(false);
    expect(res.structuredContent!.all_deleted).toBe(false);
    expect(res.isError).toBeFalsy(); // partial success is success
    await close();
  });

  it('(g) all-fail batch → isError', async () => {
    const m = routeMock([
      { method: 'DELETE', path: DELETE_ONE, respond: () => ({ status: 500, json: { error: 'boom' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const res = await callTool(client, 'sandbox_delete', { ids: ['id1', 'id2', 'id3'] });

    expect(res.isError).toBe(true);
    expect(res.structuredContent!.all_deleted).toBe(false);
    await close();
  });

  it('FIX 5: rejects a batch larger than 100 ids', async () => {
    const m = routeMock([
      { method: 'DELETE', path: DELETE_ONE, respond: () => ({ status: 200 }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const ids = Array.from({ length: 101 }, (_, i) => `id${i}`);
    // Zod .max(100) rejects at the schema layer → an isError result, and no
    // delete fires.
    const res = await callTool(client, 'sandbox_delete', { ids });
    expect(res.isError).toBe(true);
    expect(m.countPath('DELETE', '/v1/sandboxes/')).toBe(0);
    await close();
  });

  it('FIX 5: dedupes ids before deleting (a repeated id is one delete)', async () => {
    const m = routeMock([
      { method: 'DELETE', path: DELETE_ONE, respond: () => ({ status: 200 }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const res = await callTool(client, 'sandbox_delete', { ids: ['dup', 'dup', 'dup', 'other'] });

    const results = res.structuredContent!.results as Array<{ id: string }>;
    expect(results.map((r) => r.id).sort()).toEqual(['dup', 'other']); // deduped
    expect(m.count('DELETE', '/v1/sandboxes/dup')).toBe(1);            // one call, not three
    expect(res.structuredContent!.all_deleted).toBe(true);
    await close();
  });
});

describe('fs_read', () => {
  it('(i) pages a large file: default read truncates with a next-offset hint', async () => {
    const buf = new Uint8Array(120_000);
    buf.fill(0x41); // 'A'
    const m = routeMock([
      { method: 'GET', path: FILES, respond: () => ({ raw: buf }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch));

    const first = await callTool(client, 'fs_read', { sandbox_id: 'sbx1', path: '/big' });
    expect(first.structuredContent!.total_bytes).toBe(120_000);
    expect(first.structuredContent!.shown_bytes).toBe(50_000);
    expect(first.structuredContent!.truncated).toBe(true);
    expect(first.structuredContent!.next_offset).toBe(50_000);
    expect(first.text).toContain('offset=50000');

    const slice = await callTool(client, 'fs_read', { sandbox_id: 'sbx1', path: '/big', offset: 1000, limit: 2000 });
    expect(slice.structuredContent!.offset).toBe(1000);
    expect(slice.structuredContent!.shown_bytes).toBe(2000);
    expect(slice.structuredContent!.total_bytes).toBe(120_000);
    expect(new TextEncoder().encode(slice.structuredContent!.content).length).toBe(2000);
    await close();
  });

  it('(j) reuse-only: no default box + no sandbox_id → isError, no create', async () => {
    const m = routeMock([
      emptyList,
      { method: 'POST', path: CREATE, respond: () => ({ json: { id: 'NOPE', state: 'running' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'fs_read', { path: '/x' });

    expect(res.isError).toBe(true);
    expect(res.text).toContain('sandbox_id');
    expect(res.text).toContain('run_command');
    expect(m.count('POST', CREATE)).toBe(0); // a read never spawns a billable VM
    await close();
  });

  it('(k) FIX 1: a read on a STOPPED box does NOT start it (read-only)', async () => {
    const m = routeMock([
      // files.read 409s: the box is not running.
      { method: 'GET', path: FILES, respond: () => ({ status: 409, json: { error: 'sandbox not running', code: 'sandbox_not_running' } }) },
      // refresh() sees a genuinely-down box.
      { method: 'GET', path: GET_ONE, respond: () => ({ json: { state: 'stopped' } }) },
      // start() must NEVER be called for a read tool.
      { method: 'POST', path: START, respond: () => ({ json: { id: 'sbx1', state: 'running' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'fs_read', { sandbox_id: 'sbx1', path: '/f' });

    expect(res.isError).toBe(true);
    expect(res.text).toContain('Read tools do not start sandboxes');
    expect(res.text).toMatch(/run_command|run_code/);
    expect(m.countPath('POST', '/start')).toBe(0); // never resumed → no billing
    await close();
  });

  it('(k2) FIX 1: a read on a TRANSITIONAL box waits (does not start), then retries', async () => {
    let gets = 0;
    const buf = new Uint8Array(3); buf.fill(0x41);
    const m = routeMock([
      { method: 'GET', path: FILES, respond: ({ hit }) =>
        hit === 0
          ? { status: 409, json: { error: 'sandbox not running', code: 'sandbox_not_running' } }
          : { raw: buf } },
      // slow boot: 'starting' first, 'running' once waitRunning polls.
      { method: 'GET', path: GET_ONE, respond: () => ({ json: { state: gets++ === 0 ? 'starting' : 'running' } }) },
      { method: 'POST', path: START, respond: () => ({ json: { id: 'sbx1', state: 'running' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'fs_read', { sandbox_id: 'sbx1', path: '/f' });

    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.total_bytes).toBe(3);
    expect(m.countPath('POST', '/start')).toBe(0); // waited on a starting box, never start()ed
    await close();
  });
});

describe('fs_search', () => {
  it('FIX 3a: structuredContent matches are BYTE-capped, not just count-capped', async () => {
    // One 120 KB match: count-only capping would smuggle all 120 KB into
    // structuredContent. The byte cap must hold it to ~MAX_TEXT_BYTES.
    const huge = 'x'.repeat(120_000);
    const m = routeMock([
      { method: 'GET', path: FIND, respond: () => ({ json: { ok: true, matches: [huge] } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'fs_search', { sandbox_id: 'sbx1', path: '/', pattern: '*', mode: 'name' });

    const sc = res.structuredContent!;
    const bytes = (sc.matches as string[]).reduce((n, s) => n + new TextEncoder().encode(s).length, 0);
    expect(bytes).toBeLessThanOrEqual(50_000); // never materially past MAX_TEXT_BYTES
    expect(sc.capped).toBe(true);
    await close();
  });

  it('FIX 3a: drops whole overflow matches past the byte budget, keeps early ones', async () => {
    const many = Array.from({ length: 50 }, (_, i) => `line${i}:` + 'y'.repeat(2_000));
    const m = routeMock([
      { method: 'GET', path: FIND, respond: () => ({ json: { ok: true, matches: many } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'fs_search', { sandbox_id: 'sbx1', path: '/', pattern: '*', mode: 'name', max: 500 });

    const sc = res.structuredContent!;
    const kept = sc.matches as string[];
    const bytes = kept.reduce((n, s) => n + new TextEncoder().encode(s).length, 0);
    expect(bytes).toBeLessThanOrEqual(50_000);
    expect(kept.length).toBeLessThan(50);   // some overflow dropped
    expect(kept.length).toBeGreaterThan(0);  // early matches kept whole
    expect(kept[0]).toBe(many[0]);           // whole entries, not split
    expect(sc.capped).toBe(true);
    await close();
  });
});
