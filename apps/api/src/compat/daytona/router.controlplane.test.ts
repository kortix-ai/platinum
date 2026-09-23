// Daytona control-plane routes that were previously falling through to the
// 501 catch-all: fork, archive, network-settings, telemetry/metrics, plus the
// relaxed create gate.
//
// Drives the REAL router with sandboxService's new functions spied (everything
// else — CompatError, rowToNeutral, the adapters, and api/network's real
// projection — stays real). Asserts:
//   • fork answers with the NEW sandbox, and an optional name renames it,
//   • archive surfaces native's stopped-first 409 instead of masking it,
//   • the network write path replaces from the tenant's `owned` half so the
//     derived org-secret rules cannot be frozen into the tenant's policy,
//   • REPLACE semantics survive an empty body and a non-object body still 400s,
//   • metrics survives the pre-first-heartbeat nulls,
//   • create rejects only buildInfo, and the egress + volume inputs it stopped
//     rejecting actually REACH the create spec.
//
// mock.module is process-global in bun; CI runs this file on its own.

import { describe, it, expect, mock, beforeEach } from 'bun:test';
import type { NeutralCreateSpec, NeutralSandbox } from '../core/types';
import { toPublicView } from '../../api/network';

const actualSvc = await import('../core/sandboxService');
const actualConfig = await import('../../config');

const { CompatError } = actualSvc;

function neutral(over: Partial<NeutralSandbox> = {}): NeutralSandbox {
  return {
    id: 'abc123', fullId: 'sbx_ABC123', name: null, template: 'pt-base', state: 'running',
    cpu: 2, ramMb: 2048, diskGb: 10, gpus: 0, metadata: {}, envVars: {},
    autoStopMinutes: null, autoArchiveDays: null, autoDeleteDays: null, region: null,
    createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z', exposed: [],
    ...over,
  };
}

// ── stubs ──────────────────────────────────────────────────────────────────
let volumesOn = false;
let volumeMountPaths: Record<string, string> = {};
let forkResult: NeutralSandbox;
let forkCalls: Array<{ id: string; volumePolicy?: string }> = [];
let forkThrow: unknown = null;
let renameCalls: Array<{ id: string; name: string | null }> = [];
let renameThrow: unknown = null;
let archiveCalls: string[] = [];
let archiveThrow: unknown = null;
let timerCalls: unknown[] = [];
let networkGetBody: any;
let networkPostBodies: unknown[] = [];
let metricsBody: any;
let createSpecs: NeutralCreateSpec[] = [];

mock.module('../../config', () => ({
  ...actualConfig,
  volumesEnabled: () => volumesOn,
}));

mock.module('../core/sandboxService', () => ({
  ...actualSvc,
  createSandbox: async (_a: any, spec: NeutralCreateSpec) => { createSpecs.push(spec); return neutral(); },
  forkSandbox: async (_a: any, id: string, volumePolicy?: string) => {
    forkCalls.push({ id, volumePolicy });
    if (forkThrow) throw forkThrow;
    return forkResult;
  },
  renameSandbox: async (_a: any, id: string, name: string | null) => {
    renameCalls.push({ id, name });
    if (renameThrow) throw renameThrow;
    return neutral({ id, name });
  },
  archiveSandbox: async (_a: any, id: string) => {
    archiveCalls.push(id);
    if (archiveThrow) throw archiveThrow;
    return neutral({ state: 'archiving' });
  },
  setLifecycleTimers: async (_a: any, id: string, timers: unknown) => {
    timerCalls.push({ id, timers });
    return neutral();
  },
  getNetwork: async () => networkGetBody,
  updateNetwork: async (_a: any, _id: string, body: unknown) => { networkPostBodies.push(body); return { ok: true }; },
  getMetrics: async () => metricsBody,
  // network-settings answers with the Sandbox the client re-hydrates from
  // (processSandboxDto), not the policy, so the handler re-reads the row.
  getSandbox: async (_a: any, id: string) => neutral({ id }),
  // Stands in for the org-scoped volumes-table read. Returning null models a
  // volume this caller cannot see.
  volumeMountPath: async (_a: any, volumeId: string) => volumeMountPaths[volumeId] ?? null,
}));

mock.module('../core/auth', () => ({
  authenticateCompat: async () => ({ role: 'org', orgId: 'org_test', apiKeyId: 'key_t', userId: 'usr_t' }),
  extractCompatToken: () => 'pt_live_test',
}));

const { daytonaCompatRoute } = await import('./router');

const post = (path: string, body?: unknown) =>
  daytonaCompatRoute.request(path, {
    method: 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });

beforeEach(() => {
  volumesOn = false;
  volumeMountPaths = {};
  forkResult = neutral({ id: 'fork1', state: 'starting' });
  forkCalls = []; forkThrow = null; renameCalls = []; renameThrow = null;
  archiveCalls = []; archiveThrow = null; timerCalls = [];
  networkGetBody = undefined; networkPostBodies = []; metricsBody = undefined;
  createSpecs = [];
});

// ── fork ───────────────────────────────────────────────────────────────────
describe('POST /:id/fork', () => {
  it('answers with the NEW sandbox as a Sandbox object', async () => {
    const res = await post('/abc123/fork');
    expect(res.status).toBe(200);
    const b: any = await res.json();
    expect(forkCalls).toEqual([{ id: 'abc123', volumePolicy: undefined }]);
    expect(b.id).toBe('fork1');
    expect(b.state).toBe('starting');
    expect(b.organizationId).toBe('org_test');
    // The Sandbox model's own fields, filled from the fetched row rather than
    // native's `{id, forked_from, snapshot_id, …}` fork receipt.
    expect(b.snapshot).toBe('pt-base');
    expect(b.cpu).toBe(2);
    expect(b.memory).toBe(2);
    expect(renameCalls.length).toBe(0);
  });

  it('a name in the body renames the fork and returns the renamed sandbox', async () => {
    const res = await post('/abc123/fork', { name: '  my-fork  ' });
    expect(res.status).toBe(200);
    expect(renameCalls).toEqual([{ id: 'fork1', name: 'my-fork' }]);
    expect((await res.json() as any).name).toBe('my-fork');
  });

  it('maps the explicit Platinum volumePolicy extension instead of discarding it', async () => {
    const res = await post('/abc123/fork', { volumePolicy: 'omit' });
    expect(res.status).toBe(200);
    expect(forkCalls).toEqual([{ id: 'abc123', volumePolicy: 'omit' }]);
  });

  it('rejects an invalid volumePolicy before invoking the native fork', async () => {
    const res = await post('/abc123/fork', { volumePolicy: 'copy-everything' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ statusCode: 400, message: 'volumePolicy must be one of omit, reattach, or clone', code: 'invalid_volume_policy' });
    expect(forkCalls).toEqual([]);
  });

  it('a rejected NAME does not fail the fork (the sandbox already exists)', async () => {
    for (const status of [400, 409]) {
      renameCalls = [];
      renameThrow = new CompatError(status, 'name already in use', 'name_taken');
      const res = await post('/abc123/fork', { name: 'taken' });
      expect(res.status).toBe(200);
      expect((await res.json() as any).id).toBe('fork1');
    }
  });

  it('a rename failure that is NOT about the name propagates', async () => {
    // A 402/410 says something about the CALLER, and reporting it as a
    // successful fork would hide it.
    renameThrow = new CompatError(402, 'usage limit reached', 'usage_limit_exceeded');
    const res = await post('/abc123/fork', { name: 'x' });
    expect(res.status).toBe(402);
  });

  it('surfaces native preconditions verbatim (not running → 409)', async () => {
    forkThrow = new CompatError(409, 'sandbox not running', 'sandbox_not_running');
    const res = await post('/abc123/fork');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ statusCode: 409, message: 'sandbox not running', code: 'sandbox_not_running' });
    expect(renameCalls.length).toBe(0);
  });

  it('propagates the credit gate rather than retrying without it (402)', async () => {
    forkThrow = new CompatError(402, 'insufficient credits — add credits to fork sandboxes', 'insufficient_credits');
    const res = await post('/abc123/fork', { name: 'x' });
    expect(res.status).toBe(402);
    expect(renameCalls.length).toBe(0);
  });
});

// ── archive ────────────────────────────────────────────────────────────────
describe('POST /:id/archive', () => {
  it('archives a stopped sandbox and returns the Sandbox in the archiving state', async () => {
    const res = await post('/abc123/archive');
    expect(res.status).toBe(200);
    expect(archiveCalls).toEqual(['abc123']);
    expect((await res.json() as any).state).toBe('archiving');
  });

  it('surfaces the stopped-first precondition failure rather than masking it', async () => {
    archiveThrow = new CompatError(409, 'sandbox must be stopped to archive', 'sandbox_not_stopped');
    const res = await post('/abc123/archive');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      statusCode: 409, message: 'sandbox must be stopped to archive', code: 'sandbox_not_stopped',
    });
  });

  it('is not the autoarchive timer setter — the two routes stay distinct', async () => {
    const res = await post('/abc123/autoarchive/2880');
    expect(res.status).toBe(200);
    expect(timerCalls).toEqual([{ id: 'abc123', timers: { autoArchiveDays: 2 } }]);
    expect(archiveCalls).toEqual([]);   // setting a timer must not archive anything
  });
});

// ── network-settings ───────────────────────────────────────────────────────
// A realistic read-back, built with the REAL projection: the tenant locked the
// box down and allowed api.example.com; an org-secret binding then added
// secretsvc.example.com plus a placeholder-carrying transform rule.
const TENANT_POLICY: any = {
  v: 2, allow: [], deny: ['0.0.0.0/0'], domains: ['api.example.com'],
  allowDns: [], rules: [], proxy: true,
};
const IN_FORCE: any = {
  ...TENANT_POLICY,
  domains: ['api.example.com', 'secretsvc.example.com'],
  rules: [{ host: 'secretsvc.example.com', headers: { Authorization: '<org-secret:tok>' } }],
};
const READ_BACK: any = toPublicView(IN_FORCE, '2026-08-01T00:00:00.000Z', TENANT_POLICY);

describe('/:id/network-settings', () => {
  it('GET reflects what native returns, including the read-only managed block', async () => {
    networkGetBody = READ_BACK;
    const res = await daytonaCompatRoute.request('/abc123/network-settings');
    expect(res.status).toBe(200);
    const b: any = await res.json();
    expect(b).toEqual(READ_BACK);
    expect(b.managed).toBeDefined();
    expect(b.allow_out).toContain('secretsvc.example.com');   // derived half is in force
  });

  it('POST replaces from the tenant `owned` half, never from the in-force top level', async () => {
    // The whole GET response, POSTed straight back. The derived domain and the
    // placeholder-carrying rule must not become tenant-authored policy.
    const res = await post('/abc123/network-settings', READ_BACK);
    expect(res.status).toBe(200);
    expect(networkPostBodies.length).toBe(1);
    const sent: any = networkPostBodies[0];
    expect(sent.managed).toBeUndefined();
    expect(sent.owned).toBeUndefined();
    expect(sent.applied_at).toBeUndefined();
    const allowOut: string[] = sent.network?.allow_out ?? [];
    expect(allowOut).toContain('api.example.com');
    expect(allowOut).not.toContain('secretsvc.example.com');
    expect(JSON.stringify(sent)).not.toContain('org-secret');
    expect(sent.allow_internet_access).toBe(false);   // the lockdown is preserved
  });

  it('POST forwards a hand-authored body and drops the read-only projections', async () => {
    const res = await post('/abc123/network-settings', {
      network: { deny_out: ['0.0.0.0/0'], allow_out: ['api.example.com'] },
      applied_at: 'x', ok: true, warning: 'w',
      managed: { allow_out: ['secretsvc.example.com'] },
    });
    expect(res.status).toBe(200);
    expect(networkPostBodies).toEqual([{ network: { deny_out: ['0.0.0.0/0'], allow_out: ['api.example.com'] } }]);
  });

  it('POST strips the read-only projections nested under `network` too', async () => {
    await post('/abc123/network-settings', { network: { deny_out: ['8.8.8.8/32'], managed: { allow_out: ['x'] } } });
    expect(networkPostBodies).toEqual([{ network: { deny_out: ['8.8.8.8/32'] } }]);
  });

  it('POST keeps REPLACE semantics: an empty body forwards the empty policy', async () => {
    await post('/abc123/network-settings', {});
    await daytonaCompatRoute.request('/abc123/network-settings', { method: 'POST' });   // no body at all
    expect(networkPostBodies).toEqual([{}, {}]);
  });

  it('POST re-wraps a flat body so its lists are not silently dropped', async () => {
    // Native reads "flag present" as wrapped and then looks for the lists under
    // `network`; left flat they would be replaced with nothing — i.e. a
    // lockdown request that quietly opens the box.
    await post('/abc123/network-settings', {
      allow_internet_access: false,
      allow_out: ['api.example.com'], deny_out: ['0.0.0.0/0'], rules: {},
    });
    expect(networkPostBodies).toEqual([{
      allow_internet_access: false,
      network: { allow_out: ['api.example.com'], deny_out: ['0.0.0.0/0'], rules: {} },
    }]);
  });

  // The regression this route existed to cause. The client sends three flat
  // vendor fields; native knows none of them, normalizeNetwork returns null for
  // "nothing to apply", and the native handler's `?? policyFromLegacy('allow',
  // [])` then REPLACED the policy with an unrestricted one. A lockdown call
  // opened the sandbox and answered 200.
  it('POST translates networkBlockAll into a real deny-all, never an empty body', async () => {
    const res = await post('/abc123/network-settings', { networkBlockAll: true });
    expect(res.status).toBe(200);
    expect(networkPostBodies).toEqual([{ network: { deny_out: ['0.0.0.0/0'] } }]);
    // The precise failure mode: nothing that normalizes to "no policy".
    expect(networkPostBodies[0]).not.toEqual({});
    expect((networkPostBodies[0] as any).network).not.toEqual({});
  });

  it('POST translates the vendor allow lists, with the deny-all they imply', async () => {
    await post('/abc123/network-settings', {
      networkAllowList: '10.0.0.0/8', domainAllowList: 'api.example.com',
    });
    expect(networkPostBodies).toEqual([{
      network: { allow_out: ['10.0.0.0/8', 'api.example.com'], deny_out: ['0.0.0.0/0'] },
    }]);
  });

  it('POST answers with a Sandbox, which is what the client re-hydrates from', async () => {
    const res = await post('/abc123/network-settings', { networkBlockAll: true });
    const b: any = await res.json();
    // processSandboxDto() reads an id off the response; a policy object has none.
    expect(b.id).toBe('abc123');
    expect(b.state).toBeDefined();
    expect(b.allow_out).toBeUndefined();
  });

  it('POST leaves an already-wrapped body alone', async () => {
    await post('/abc123/network-settings', { allow_internet_access: false, network: { allow_out: ['a.example.com'] } });
    expect(networkPostBodies).toEqual([{ allow_internet_access: false, network: { allow_out: ['a.example.com'] } }]);
  });

  it('a non-object body is forwarded unchanged so native answers its own 400', async () => {
    // Coercing these to {} would apply the OPEN policy and answer 200 — a
    // client that sent the wrong shape would silently lose its lockdown.
    for (const body of [['1.2.3.4/32'], 'foo', 42]) {
      networkPostBodies = [];
      await post('/abc123/network-settings', body);
      expect(networkPostBodies).toEqual([body]);
    }
  });
});

// ── telemetry/metrics ──────────────────────────────────────────────────────
// The client pivots this by metric NAME and ignores everything else, so the
// names below are the contract — a flat object of the same numbers pivots to an
// empty metrics array and the caller sees no error at all.
const seriesOf = (b: any) =>
  Object.fromEntries((b.series ?? []).map((s: any) => [s.metricName, s.dataPoints?.[0]?.value]));

describe('GET /:id/telemetry/metrics', () => {
  it('answers a MetricsResponse series, not a flat object', async () => {
    metricsBody = {
      ts: '2026-08-01T00:00:00.000Z', state: 'running',
      cpu_count: 2, mem_total_mb: 2048, disk_total_gb: 10, gpus: 0,
      cpu_pct: 12.5, mem_used_mb: 512, disk_used_mb: 1024, age_seconds: 90,
    };
    const res = await daytonaCompatRoute.request('/abc123/telemetry/metrics');
    expect(res.status).toBe(200);
    const b: any = await res.json();
    expect(Array.isArray(b.series)).toBe(true);
    const s = seriesOf(b);
    expect(s['daytona.sandbox.cpu.limit']).toBe(2);
    expect(s['daytona.sandbox.cpu.utilization']).toBe(12.5);
    expect(s['daytona.sandbox.memory.limit']).toBe(2048 * 1024 * 1024);
    expect(s['daytona.sandbox.memory.usage']).toBe(512 * 1024 * 1024);
    expect(s['daytona.sandbox.filesystem.total']).toBe(10 * 1024 * 1024 * 1024);
    expect(s['daytona.sandbox.filesystem.usage']).toBe(1024 * 1024 * 1024);
  });

  it('every point carries the sample timestamp the client buckets on', async () => {
    metricsBody = { ts: '2026-08-01T00:00:00.000Z', state: 'running', cpu_count: 2, cpu_pct: 1 };
    const b: any = await (await daytonaCompatRoute.request('/abc123/telemetry/metrics')).json();
    for (const s of b.series) {
      expect(s.dataPoints.length).toBe(1);
      expect(s.dataPoints[0].timestamp).toBe('2026-08-01T00:00:00.000Z');
    }
  });

  it('OMITS an unsampled metric rather than zero-filling it', async () => {
    // The client coalesces a missing field with `?? 0`, so emitting a 0 here
    // would render a busy sandbox as idle for the ~30s before the first sample.
    metricsBody = {
      ts: '2026-08-01T00:00:00.000Z', state: 'running',
      cpu_count: 2, mem_total_mb: 2048, disk_total_gb: 10,
      cpu_pct: null, mem_used_mb: null, disk_used_mb: null,
    };
    const s = seriesOf(await (await daytonaCompatRoute.request('/abc123/telemetry/metrics')).json());
    expect(s['daytona.sandbox.cpu.limit']).toBe(2);          // allocation is known
    expect('daytona.sandbox.cpu.utilization' in s).toBe(false);
    expect('daytona.sandbox.memory.usage' in s).toBe(false);
    expect('daytona.sandbox.filesystem.usage' in s).toBe(false);
  });

  it('tolerates a metrics body with every optional field missing', async () => {
    metricsBody = { state: 'stopped' };
    const res = await daytonaCompatRoute.request('/abc123/telemetry/metrics');
    expect(res.status).toBe(200);
    const b: any = await res.json();
    expect(b.series).toEqual([]);
  });
});

// ── create gate ────────────────────────────────────────────────────────────
describe('POST / create gate', () => {
  it('still refuses inline image builds, and names only buildInfo', async () => {
    const res = await post('/', { snapshot: 'pt-base', buildInfo: { dockerfileContent: 'FROM x' } });
    expect(res.status).toBe(501);
    const b: any = await res.json();
    expect(b.message).toContain('buildInfo');
    expect(b.message).not.toContain('volumes');
    expect(b.message).not.toContain('network');
    expect(createSpecs.length).toBe(0);
  });

  // The egress mapping lives in adapters.toNeutralCreate; the fold in router.ts
  // only fires if that mapper ever stops carrying these fields. Both spellings
  // are equivalent to native: normalizeNetwork turns allow_internet_access:false
  // into deny_out ['0.0.0.0/0'] itself (api/network.ts), so a default-deny can be
  // expressed either way. These assert the shape actually sent today.
  it('networkBlockAll reaches the create as a default-deny policy', async () => {
    const res = await post('/', { snapshot: 'pt-base', networkBlockAll: true });
    expect(res.status).toBe(200);
    expect(createSpecs.length).toBe(1);
    // Accepting the field and then booting an OPEN box is the one outcome this
    // must never produce.
    expect(createSpecs[0].network).toEqual({ deny_out: ['0.0.0.0/0'] });
  });

  it('the allow lists reach the create, CIDRs and domains together', async () => {
    await post('/', {
      snapshot: 'pt-base',
      networkAllowList: '10.0.0.0/8,192.168.0.0/16',
      domainAllowList: 'example.com, api.example.com',
    });
    // Domains in allow_out are only legal alongside a deny-all; native rejects
    // the pair otherwise, so deny_out must ride along.
    expect(createSpecs[0].network).toEqual({
      allow_out: ['10.0.0.0/8', '192.168.0.0/16', 'example.com', 'api.example.com'],
      deny_out: ['0.0.0.0/0'],
    });
  });

  it('networkBlockAll wins over an allow list rather than widening itself', async () => {
    await post('/', { snapshot: 'pt-base', networkBlockAll: true, domainAllowList: 'example.com' });
    expect(createSpecs[0].network).toEqual({ deny_out: ['0.0.0.0/0'] });
  });

  it('a create with no egress fields is left unrestricted', async () => {
    await post('/', { snapshot: 'pt-base' });
    expect(createSpecs[0].network).toBeUndefined();
    expect(createSpecs[0].allowInternetAccess).toBeUndefined();
  });

  it('501s volumes with a clear reason when the namespace is feature-gated off', async () => {
    volumesOn = false;
    const res = await post('/', { snapshot: 'pt-base', volumes: [{ volumeId: 'vol_1', mountPath: '/mnt/data' }] });
    expect(res.status).toBe(501);
    expect((await res.json() as any).message).toContain('volumes');
    expect(createSpecs.length).toBe(0);     // no create attempted → no dangling-reference failure
  });

  it('explicit descriptors reach the create once the flag is on', async () => {
    volumesOn = true;
    const res = await post('/', {
      snapshot: 'pt-base',
      volumes: [{ volumeId: 'vol_1', mountPath: '/mnt/data', subpath: 'alice', mode: 'ro' }],
    });
    expect(res.status).toBe(200);
    expect(createSpecs[0].volumeIds).toBeUndefined();
    expect(createSpecs[0].volumeAttachments).toEqual([{ volumeId: 'vol_1', mountPath: '/mnt/data', subpath: 'alice', mode: 'ro' }]);
  });

  it('refuses a bare volume id with a validation error, before any create', async () => {
    volumesOn = true;
    const res = await post('/', { snapshot: 'pt-base', volumes: ['vol_2'] });
    expect(res.status).toBe(400);
    expect(createSpecs).toHaveLength(0);
  });

  it('forwards a subpath mount instead of silently widening it', async () => {
    volumesOn = true;
    const res = await post('/', {
      snapshot: 'pt-base',
      volumes: [{ volumeId: 'vol_1', mountPath: '/mnt/data', subpath: 'tenant-a' }],
    });
    expect(res.status).toBe(200);
    expect(createSpecs[0].volumeAttachments).toEqual([{ volumeId: 'vol_1', mountPath: '/mnt/data', subpath: 'tenant-a' }]);
  });

  it('accepts the snake_case spelling of subpath too', async () => {
    volumesOn = true;
    const res = await post('/', {
      snapshot: 'pt-base', volumes: [{ volumeId: 'vol_1', mountPath: '/mnt/data', sub_path: 'x' }],
    });
    expect(res.status).toBe(200);
    expect(createSpecs[0].volumeAttachments).toEqual([{ volumeId: 'vol_1', mountPath: '/mnt/data', subpath: 'x' }]);
  });

  it('forwards a per-attachment mountPath instead of silently using a volume default', async () => {
    volumesOn = true;
    volumeMountPaths = { vol_1: '/mnt/data' };
    const res = await post('/', {
      snapshot: 'pt-base', volumes: [{ volumeId: 'vol_1', mountPath: '/somewhere/else' }],
    });
    expect(res.status).toBe(200);
    expect(createSpecs[0].volumeAttachments).toEqual([{ volumeId: 'vol_1', mountPath: '/somewhere/else' }]);
  });

  it('requires mountPath on an explicit descriptor rather than dropping it', async () => {
    volumesOn = true;
    const res = await post('/', {
      snapshot: 'pt-base', volumes: [{ volumeId: 'vol_1' }],
    });
    expect(res.status).toBe(400);
    expect(createSpecs.length).toBe(0);
  });

  it('leaves an invisible explicit volume to native create to reject', async () => {
    volumesOn = true;
    volumeMountPaths = {};        // wrong org / deleted / never existed
    const res = await post('/', {
      snapshot: 'pt-base', volumes: [{ volumeId: 'vol_gone', mountPath: '/mnt/data' }],
    });
    expect(res.status).toBe(200); // the attach fails downstream with its own error
    expect(createSpecs[0].volumeAttachments).toEqual([{ volumeId: 'vol_gone', mountPath: '/mnt/data' }]);
  });

  it('an empty volumes array is not a volumes request', async () => {
    volumesOn = false;
    const res = await post('/', { snapshot: 'pt-base', volumes: [] });
    expect(res.status).toBe(200);
    expect(createSpecs[0].volumeIds).toBeUndefined();
  });
});
