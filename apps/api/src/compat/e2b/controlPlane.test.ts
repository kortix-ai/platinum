// The e2b control plane's create and connect, driven through the REAL router
// with sandboxService spied. Found by the giga eval (C1, C9, 2026-10-16):
//   • with no PT_COMPAT_TOKEN_SECRET a create booted the sandbox and THEN 500'd
//     on the envd token, so the caller got no id and the box kept running
//     (one Dev run left 10). It must refuse before creating anything.
//   • anything that fails after the create must destroy what was created.
//   • the current Python SDK creates and connects through /v2/…, which 501'd.
//   • connect on a paused sandbox is the SDK's documented way back: it resumes.
//
// mock.module is process-global in bun; CI runs this file on its own.

import { describe, it, expect, mock, beforeEach, afterAll } from 'bun:test';
import type { NeutralCreateSpec, NeutralSandbox } from '../core/types';

const actualSvc = await import('../core/sandboxService');
// Copied before mocking: once './map' is mocked, the namespace is the mock itself.
const actualMap = { ...(await import('./map')) };
const realCreateResponse = actualMap.toE2bCreateResponse;

function neutral(over: Partial<NeutralSandbox> = {}): NeutralSandbox {
  return {
    id: 'abc123', fullId: 'sbx_ABC123', name: null, template: 'pt-base', state: 'running',
    cpu: 2, ramMb: 2048, diskGb: 10, gpus: 0, metadata: {}, envVars: {},
    autoStopMinutes: null, autoArchiveDays: null, autoDeleteDays: null, region: null,
    createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z', exposed: [],
    ...over,
  };
}

let createSpecs: NeutralCreateSpec[] = [];
let deleted: string[] = [];
let current: NeutralSandbox = neutral();
let resumeCalls: Array<{ id: string; opts: unknown }> = [];
let timerCalls: Array<{ id: string; timers: unknown }> = [];
let responseThrows = false;
let createdState: NeutralSandbox['state'] = 'running';

mock.module('../core/sandboxService', () => ({
  ...actualSvc,
  createSandbox: async (_a: any, spec: NeutralCreateSpec) => { createSpecs.push(spec); return neutral({ id: 'new1', state: createdState }); },
  deleteSandbox: async (_a: any, id: string) => { deleted.push(id); },
  getSandbox: async (_a: any, id: string) => ({ ...current, id }),
  resumeSandbox: async (_a: any, id: string, opts?: unknown) => {
    resumeCalls.push({ id, opts });
    return neutral({ id, state: 'running' });
  },
  setLifecycleTimers: async (_a: any, id: string, timers: unknown) => { timerCalls.push({ id, timers }); return neutral({ id }); },
}));

mock.module('./map', () => ({
  ...actualMap,
  toE2bCreateResponse: (...args: Parameters<typeof realCreateResponse>) => {
    if (responseThrows) throw new Error('boom after create');
    return realCreateResponse(...args);
  },
}));

mock.module('../core/auth', () => ({
  authenticateCompat: async () => ({ role: 'org', orgId: 'org_test', apiKeyId: 'key_t', userId: 'usr_t' }),
  extractCompatToken: () => 'pt_live_test',
}));

mock.module('../../orgTombstone', () => ({ isOrgTombstoned: async () => false }));
let suspended: { reason: string; expiresAt: Date } | null = null;
mock.module('../../orgSuspension', () => ({ getOrgSuspension: async () => suspended }));

const { e2bControlPlane } = await import('./controlPlane');

const savedSecret = process.env.PT_COMPAT_TOKEN_SECRET;
const post = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
  e2bControlPlane.request(path, {
    method: 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: 'Bearer pt_live_test', ...headers },
  });

beforeEach(() => {
  process.env.PT_COMPAT_TOKEN_SECRET = 'test-compat-secret';
  createSpecs = []; deleted = []; resumeCalls = []; timerCalls = [];
  current = neutral(); responseThrows = false; createdState = 'running';
});

afterAll(() => {
  if (savedSecret === undefined) delete process.env.PT_COMPAT_TOKEN_SECRET;
  else process.env.PT_COMPAT_TOKEN_SECRET = savedSecret;
});

describe('create without a token secret', () => {
  for (const path of ['/sandboxes', '/v2/sandboxes']) {
    it(`POST ${path} answers a typed 503 and creates NOTHING`, async () => {
      delete process.env.PT_COMPAT_TOKEN_SECRET;
      const res = await post(path, { templateID: 'pt-base' });
      expect(res.status).toBe(503);
      const b: any = await res.json();
      expect(b.code).toBe(503);
      expect(b.reason).toBe('e2b_compat_not_configured');
      expect(createSpecs.length).toBe(0);
    });
  }

  it('a blank secret is no secret', async () => {
    process.env.PT_COMPAT_TOKEN_SECRET = '   ';
    const res = await post('/sandboxes', { templateID: 'pt-base' });
    expect(res.status).toBe(503);
    expect(createSpecs.length).toBe(0);
  });
});

describe('create', () => {
  it('v1 path: 201 with a minted envd token', async () => {
    const res = await post('/sandboxes', { templateID: 'base', metadata: { team: 'giga' } });
    expect(res.status).toBe(201);
    const b: any = await res.json();
    expect(b.sandboxID).toBe('new1');
    expect(typeof b.envdAccessToken).toBe('string');
    expect(b.envdAccessToken.length).toBeGreaterThan(10);
    expect(createSpecs[0].template).toBe('pt-base');
  });

  it('v2 path (Python e2b 2.x): same create, same answer — not a 501', async () => {
    const res = await post('/v2/sandboxes', {
      templateID: 'pt-base', timeout: 300, envVars: { A: '1' }, metadata: { k: 'v' }, autoPause: false,
    });
    expect(res.status).toBe(201);
    const b: any = await res.json();
    expect(b.sandboxID).toBe('new1');
    expect(createSpecs[0].envVars).toEqual({ A: '1' });
    expect(createSpecs[0].metadata).toEqual({ k: 'v' });
    expect(createSpecs[0].autoStopMinutes).toBe(5);
  });

  it('a failure after the create destroys the sandbox it made', async () => {
    responseThrows = true;
    const res = await post('/sandboxes', { templateID: 'pt-base' });
    expect(res.status).toBe(500);
    expect(createSpecs.length).toBe(1);
    expect(deleted).toEqual(['new1']);
  });
});

describe('create whose wait ran out', () => {
  // The native create answers 202 + wait_timed_out when its wait runs out before the
  // box runs (a host agent restarting mid-roll, giga prod pulse 2026-10-17). e2b's
  // Sandbox.create() hands back a sandbox to use at once, and every non-running state
  // maps to "paused": a ready-looking 201 here is a lie the caller acts on.
  for (const state of ['provisioning', 'starting'] as const) {
    it(`a create still ${state} is a retryable 503 and the box is destroyed`, async () => {
      createdState = state;
      const res = await post('/v2/sandboxes', { templateID: 'pt-base' });
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
      expect(((await res.json()) as any).message).toContain('not ready');
      expect(deleted).toEqual(['new1']);
    });
  }
});

describe('connect', () => {
  for (const path of ['/sandboxes/abc123/connect', '/v2/sandboxes/abc123/connect']) {
    it(`${path} on a paused sandbox resumes it, waiting for running, and answers 201`, async () => {
      current = neutral({ state: 'stopped' });
      const res = await post(path, { timeout: 600 });
      expect(res.status).toBe(201);
      expect(resumeCalls).toEqual([{ id: 'abc123', opts: { waitForRunning: true } }]);
      expect(timerCalls).toEqual([{ id: 'abc123', timers: { autoStopMinutes: 10 } }]);
      const b: any = await res.json();
      expect(b.sandboxID).toBe('abc123');
      expect(typeof b.envdAccessToken).toBe('string');
    });
  }

  it('an archived sandbox is paused too (E2B has no third state)', async () => {
    current = neutral({ state: 'archived' });
    const res = await post('/sandboxes/abc123/connect', {});
    expect(res.status).toBe(201);
    expect(resumeCalls.length).toBe(1);
  });

  it('a running sandbox only gets fresh credentials: 200, no resume', async () => {
    const res = await post('/v2/sandboxes/abc123/connect', {});
    expect(res.status).toBe(200);
    expect(resumeCalls.length).toBe(0);
    expect(timerCalls.length).toBe(0);
  });

  it('without a token secret: typed 503, nothing resumed', async () => {
    delete process.env.PT_COMPAT_TOKEN_SECRET;
    current = neutral({ state: 'stopped' });
    const res = await post('/sandboxes/abc123/connect', {});
    expect(res.status).toBe(503);
    expect(resumeCalls.length).toBe(0);
  });
});

describe('resume', () => {
  it('waits for running before answering', async () => {
    current = neutral({ state: 'stopped' });
    const res = await post('/sandboxes/abc123/resume', {});
    expect(res.status).toBe(200);
    expect(resumeCalls).toEqual([{ id: 'abc123', opts: { waitForRunning: true } }]);
  });
});

// The vendor host (e2bControlPlane.fetch straight from Bun's fetch handler)
// never passed server.ts's compatTombstoneGate, so a suspended org still
// created and drove sandboxes through it (review 2026-11-16).
describe('a suspended org on the vendor host', () => {
  it('is refused a write; a read still answers', async () => {
    suspended = { reason: 'abuse review', expiresAt: new Date(Date.now() + 3600_000) };
    try {
      const r = await e2bControlPlane.request('/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'pt_live_test' }, body: '{}' });
      expect(r.status).toBe(403);
      expect(((await r.json()) as any).message).toContain('suspended');
    } finally { suspended = null; }
  });
});

describe('regional canary excludes unfenced adapter creates', () => {
  for (const path of ['/sandboxes', '/v2/sandboxes']) {
    it(`${path} refuses before native create, token mint and cleanup`, async () => {
      const config = await import('../../config');
      config.__setConfigValueForTest('flags.regional_create_idempotency', true);
      try {
        const res = await post(path, { templateID: 'pt-base' }, { 'idempotency-key': 'e2b-fenced-canary' });
        expect(res.status).toBe(409);
        expect(createSpecs).toHaveLength(0);
        expect(deleted).toHaveLength(0);
      } finally { config.__setConfigValueForTest('flags.regional_create_idempotency', undefined); }
    });
  }
});
