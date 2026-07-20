// C7 — Daytona list handler: DB narrowing + fast path.
//
// Drives the REAL GET /sandbox handler with sandboxService's two list functions
// spied (the rest of the module — CompatError, rowToNeutral, adapters, etc. —
// stays REAL so instanceof and mapping still work). Asserts:
//   • a resolved single native state is forwarded to the service,
//   • the unfiltered createdAt-desc default takes the fast (single-page) path,
//   • a Daytona-only filter falls back to the fetch-all path.
//
// mock.module is process-global in bun; CI runs this file on its own.

import { describe, it, expect, mock, beforeEach } from 'bun:test';

// Spy the two list functions; preserve everything else (CompatError is shared
// with pagination.ts, so it must remain the same class object).
const actualSvc = await import('../core/sandboxService');
let listCalls: Array<any> = [];
let pageCalls: Array<{ state?: string; limit: number; offset: number }> = [];
mock.module('../core/sandboxService', () => ({
  ...actualSvc,
  listSandboxes: async (_auth: any, opts?: any) => { listCalls.push(opts ?? null); return []; },
  listSandboxesPage: async (_auth: any, opts: any) => { pageCalls.push(opts); return { rows: [], total: 0, hasMore: false }; },
}));

mock.module('../core/auth', () => ({
  authenticateCompat: async () => ({ role: 'org', orgId: 'org_test', apiKeyId: 'key_t', userId: 'usr_t' }),
  extractCompatToken: () => 'pt_live_test',
}));

const { daytonaCompatRoute } = await import('./router');

function list(query: string) {
  return daytonaCompatRoute.request('/' + query);
}

describe('daytona list — DB narrowing + fast path', () => {
  beforeEach(() => { listCalls = []; pageCalls = []; });

  it('bare request takes the fast path: listSandboxesPage once, no fetch-all', async () => {
    const res = await list('');
    expect(res.status).toBe(200);
    expect(pageCalls.length).toBe(1);
    expect(listCalls.length).toBe(0);
    expect(pageCalls[0]).toEqual({ state: undefined, limit: 20, offset: 0 });
  });

  it('fast path forwards the resolved native state (started → running)', async () => {
    const res = await list('?states=started');
    expect(res.status).toBe(200);
    expect(pageCalls.length).toBe(1);
    expect(listCalls.length).toBe(0);
    expect(pageCalls[0].state).toBe('running');
  });

  it('a Daytona-only filter (name) uses the fetch-all path, state still forwarded', async () => {
    const res = await list('?name=foo&states=started');
    expect(res.status).toBe(200);
    expect(pageCalls.length).toBe(0);            // NOT the fast path
    expect(listCalls.length).toBe(1);
    expect(listCalls[0]).toEqual({ state: 'running' });
  });

  it('a Daytona-only filter (minCpu) uses fetch-all with no state forwarded', async () => {
    const res = await list('?minCpu=2');
    expect(res.status).toBe(200);
    expect(pageCalls.length).toBe(0);
    expect(listCalls.length).toBe(1);
    expect(listCalls[0]).toBeNull();             // opts undefined → pushed as null
  });

  it('two distinct native states cannot narrow → fetch-all, no state forwarded', async () => {
    const res = await list('?states=started&states=stopped');
    expect(res.status).toBe(200);
    expect(pageCalls.length).toBe(0);            // ≥2 native states → not fast path
    expect(listCalls.length).toBe(1);
    expect(listCalls[0]).toBeNull();
  });

  it('non-default sort order falls back to fetch-all', async () => {
    const res = await list('?sort=name');
    expect(res.status).toBe(200);
    expect(pageCalls.length).toBe(0);
    expect(listCalls.length).toBe(1);
  });
});
