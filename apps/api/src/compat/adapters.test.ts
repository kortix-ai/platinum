// P1 unit tests — pure vendor <-> neutral translation. No DB, no network.
import { describe, it, expect } from 'bun:test';
import { toNeutralState } from './core/state';
import { rowToNeutral } from './core/sandboxService';
import * as e2b from './e2b/map';
import * as dt from './daytona/adapters';
import { normalizeNetwork } from '../api/network';
import type { NeutralSandbox } from './core/types';

const sampleRow = {
  id: 'sbx_01ABCXYZ',
  name: 'my-box',
  state: 'running',
  templateName: 'pt-base',
  cpu: 2,
  ramMb: 2048,
  diskGb: 10,
  metadata: { team: 'infra' },
  envVars: { FOO: 'bar' },
  autoStopMinutes: 30,
  autoArchiveDays: 7,
  autoDeleteDays: 30,
  region: 'eu-west',
  createdAt: '2026-07-16T00:00:00Z',
};

describe('state mapping', () => {
  it('maps platinum states to neutral', () => {
    expect(toNeutralState('running')).toBe('running');
    expect(toNeutralState('paused')).toBe('stopped');
    expect(toNeutralState('provisioning')).toBe('provisioning');
    expect(toNeutralState('failed')).toBe('error');
    expect(toNeutralState('weird-unknown')).toBe('provisioning');
  });
});

describe('rowToNeutral', () => {
  it('strips sbx_ prefix into a DNS-safe short id and keeps fullId', () => {
    const n = rowToNeutral(sampleRow);
    expect(n.id).toBe('01abcxyz');            // lowercase, DNS-safe
    expect(n.fullId).toBe('sbx_01ABCXYZ');    // real stored ULID case preserved
    expect(n.template).toBe('pt-base');
    expect(n.ramMb).toBe(2048);
    expect(n.state).toBe('running');
  });
});

describe('e2b adapters', () => {
  it('resolves template aliases', () => {
    expect(e2b.resolveTemplate('base')).toBe('pt-base');
    expect(e2b.resolveTemplate('code-interpreter-v1')).toBe('code-interpreter');
    expect(e2b.resolveTemplate('my-own-template')).toBe('my-own-template');
    expect(e2b.resolveTemplate(undefined)).toBe('pt-base');
  });

  it('maps create body: timeout seconds -> auto_stop minutes', () => {
    const spec = e2b.toNeutralCreate({ templateID: 'base', timeout: 300, metadata: { a: '1' }, envs: { K: 'v' } });
    expect(spec.template).toBe('pt-base');
    expect(spec.autoStopMinutes).toBe(5);
    expect(spec.metadata).toEqual({ a: '1' });
    expect(spec.envVars).toEqual({ K: 'v' });
    expect(spec.wait).toBe(true);
  });

  it('maps neutral sandbox -> e2b Sandbox with running/paused vocab', () => {
    const n = rowToNeutral(sampleRow) as NeutralSandbox;
    const s = e2b.toE2bSandbox(n);
    expect(s.sandboxID).toBe('01abcxyz');
    expect(s.state).toBe('running');
    expect(s.cpuCount).toBe(2);
    expect(s.memoryMB).toBe(2048);
    expect(e2b.toE2bSandbox({ ...n, state: 'archived' }).state).toBe('paused');
  });
});

describe('daytona adapters', () => {
  it('maps create body: memory GiB -> ram_mb, intervals min->day', () => {
    const spec = dt.toNeutralCreate({ snapshot: 'pt-base', memory: 4, disk: 20, cpu: 2, autoStopInterval: 15, autoArchiveInterval: 2880, env: { X: 'y' } });
    expect(spec.template).toBe('pt-base');
    expect(spec.ramMb).toBe(4096);
    expect(spec.diskGb).toBe(20);
    expect(spec.autoStopMinutes).toBe(15);
    expect(spec.autoArchiveDays).toBe(2); // 2880 min / 1440 = 2 days
  });

  it('maps neutral sandbox -> daytona Sandbox with started state + GiB memory', () => {
    const n = rowToNeutral(sampleRow) as NeutralSandbox;
    const s = dt.toDaytonaSandbox(n, 'sbx.example.dev', 'https://toolbox.example.dev', 'org_test');
    expect(s.id).toBe('01abcxyz');
    expect(s.state).toBe('started');
    expect(s.memory).toBe(2);          // 2048 MB -> 2 GiB
    expect(s.autoArchiveInterval).toBe(7 * 1440); // days -> minutes
    expect(s.runnerDomain).toBe('sbx.example.dev');
    // required-by-SDK fields that must always be present & non-null
    expect(s.user).toBe('root');
    expect(s.gpu).toBe(0);
    expect(s.networkBlockAll).toBe(false);
    expect(s.organizationId).toBe('org_test');
    expect(s.toolboxProxyUrl).toBe('https://toolbox.example.dev');
  });
});

// Every field below used to be a hardcoded constant on the response. These
// assert each one now tracks the row it claims to describe.
describe('daytona response fields track real state', () => {
  const base = () => rowToNeutral(sampleRow) as NeutralSandbox;
  const map = (n: any) => dt.toDaytonaSandbox(n, 'sbx.example.dev', 'https://toolbox.example.dev', 'org_test');
  const withMeta = (metadata: Record<string, unknown>) => ({ ...base(), metadata });
  const denyAll = { v: 2, allow: [], deny: ['0.0.0.0/0'], domains: [], allowDns: [], rules: [], proxy: false };

  it('public is true only when a port is exposed without a token', () => {
    expect(map(base()).public).toBe(false);
    expect(map(withMeta({ exposures: { '3000': { public: false, has_token: true, generation: 0 } } })).public).toBe(false);
    expect(map(withMeta({ exposures: { '3000': { public: true, has_token: false, generation: 0 } } })).public).toBe(true);
    // one public port among token-gated ones still makes the sandbox public
    expect(map(withMeta({
      exposures: { '3000': { public: false, has_token: true }, '8080': { public: true, has_token: false } },
    })).public).toBe(true);
    // the create response carries `exposed[]` rather than metadata.exposures
    expect(map({ ...base(), exposed: [{ port: 80, url: 'https://x/', public: true }] }).public).toBe(true);
    expect(map({ ...base(), exposed: [{ port: 80, url: 'https://x/', public: false }] }).public).toBe(false);
  });

  it('networkBlockAll is derived from the stored egress policy', () => {
    expect(map(base()).networkBlockAll).toBe(false);              // no policy ⇒ open
    expect(map(withMeta({ network: denyAll })).networkBlockAll).toBe(true);
    // an allow-list under default-deny is NOT block-all
    expect(map(withMeta({ network: { ...denyAll, allow: ['10.0.0.0/8'] } })).networkBlockAll).toBe(false);
    expect(map(withMeta({
      network: { ...denyAll, domains: ['example.com'], allowDns: ['1.1.1.1/32'], proxy: true },
    })).networkBlockAll).toBe(false);
    // default-allow with a few blocked CIDRs is not block-all either
    expect(map(withMeta({ network: { ...denyAll, deny: ['10.0.0.0/8'] } })).networkBlockAll).toBe(false);
    // legacy metadata.egress rows are read too
    expect(map(withMeta({ egress: { mode: 'deny', cidrs: [] } })).networkBlockAll).toBe(true);
    expect(map(withMeta({ egress: { mode: 'allow', cidrs: ['10.0.0.0/8'] } })).networkBlockAll).toBe(false);
  });

  it('survives a malformed policy on caller-writable metadata', () => {
    // metadata is caller-writable, so a hand-planted metadata.network must not
    // throw and take the whole list page down with it.
    for (const network of [{ v: 2, rules: 'nope' }, { v: 2, rules: [null] }, { v: 2 }, 'not-an-object']) {
      expect(map(withMeta({ network })).networkBlockAll).toBe(false);
    }
    expect(map({ ...base(), metadata: undefined }).networkBlockAll).toBe(false);
  });

  it('does not report the org-secret bootstrap lockdown as block-all', () => {
    // CP-authored default-deny half; the policy in force also carries the
    // derived domains that make the credential's host reachable.
    expect(map(withMeta({ network: { ...denyAll, source: 'org-secrets-create-v1' } })).networkBlockAll).toBe(false);
    // the same lockdown WITHOUT the marker is a real tenant block-all
    expect(map(withMeta({ network: denyAll })).networkBlockAll).toBe(true);
  });

  it('gpu reports the allocation on the row', () => {
    expect(map(base()).gpu).toBe(0);                              // no GPU allocated
    expect(map({ ...base(), gpus: 2 }).gpu).toBe(2);
  });

  it('never invents a toolbox language label', () => {
    expect((map(base()).labels as Record<string, string>)['daytona.code.toolbox.language']).toBeUndefined();
    // a label the caller actually supplied is preserved verbatim
    const supplied = map(withMeta({ 'daytona.code.toolbox.language': 'node' })).labels as Record<string, string>;
    expect(supplied['daytona.code.toolbox.language']).toBe('node');
  });

  it('user is the guest user every sandbox actually runs as', () => {
    expect(map(base()).user).toBe('root');
  });
});

describe('daytona create mapping: network', () => {
  it('maps networkBlockAll onto a deny-all policy', () => {
    expect(dt.toNeutralCreate({ snapshot: 'pt-base', networkBlockAll: true }).network)
      .toEqual({ deny_out: ['0.0.0.0/0'] });
  });

  it('maps both allow-lists onto allow_out under default-deny', () => {
    expect(dt.toNeutralCreate({ networkAllowList: '10.0.0.0/8, 1.2.3.4/32', domainAllowList: 'example.com' }).network)
      .toEqual({ allow_out: ['10.0.0.0/8', '1.2.3.4/32', 'example.com'], deny_out: ['0.0.0.0/0'] });
    // array form (client versions differ) maps identically
    expect(dt.toNeutralCreate({ networkAllowList: ['10.0.0.0/8'] }).network)
      .toEqual({ allow_out: ['10.0.0.0/8'], deny_out: ['0.0.0.0/0'] });
  });

  it('block-all wins over a contradictory allow-list', () => {
    expect(dt.toNeutralCreate({ networkBlockAll: true, networkAllowList: '10.0.0.0/8' }).network)
      .toEqual({ deny_out: ['0.0.0.0/0'] });
  });

  it('emits no policy when none was requested', () => {
    expect(dt.toNeutralCreate({ snapshot: 'pt-base' }).network).toBeUndefined();
    expect(dt.toNeutralCreate({ networkBlockAll: false }).network).toBeUndefined();
    expect(dt.toNeutralCreate({ networkAllowList: '' }).network).toBeUndefined();
  });

  // The two halves have to agree: what create stores must read back as what the
  // caller asked for. normalizeNetwork is the real validator the native route runs.
  it('round-trips create policy -> stored policy -> response flag', () => {
    const stored = (body: any) => normalizeNetwork({ network: dt.toNeutralCreate(body).network });
    const flag = (metadata: Record<string, unknown>) =>
      dt.toDaytonaSandbox({ ...(rowToNeutral(sampleRow) as NeutralSandbox), metadata } as any, 'd', 't', 'o').networkBlockAll;

    expect(flag({ network: stored({ networkBlockAll: true }) })).toBe(true);
    expect(flag({ network: stored({ networkAllowList: '10.0.0.0/8' }) })).toBe(false);
    expect(flag({ network: stored({ domainAllowList: 'example.com' }) })).toBe(false);
  });
});

// giga C5 / C2 (2026-10-16): labels and e2b metadata are what the CALLER set,
// as Dict[str, str]; the Python Daytona SDK requires `kvm`.
describe('caller metadata only, and the fields the SDK models require', () => {
  const bookkeeping = {
    team: 'giga', giga_run: 'r1', batch: 4,
    agent: { ready: true }, res: { cpuPct: 1.1 }, vmDisk: { usedPct: 3 },
    exposures: { '3000': { public: false, has_token: true, generation: 0 } },
    network: { deny: [], allow: [] }, revoked_generations: { '3000': [1] },
    forkedFrom: 'sbx_PARENT', snapshotId: 'snap_1', diskGrow: { at: 1 },
    // giga compat.metadata_roundtrip, Dev 2026-10-31: the heartbeat's live-resize
    // range showed up in labels once hosts reported it.
    liveResizeRange: { maxCpu: 4, minRamMb: 1024, maxRamMb: 4096 }, liveResize: { claim: 'c1' },
    last_start: { at: 1 }, last_stop: { at: 1 },
  };
  // NeutralSandbox types metadata as str→str; real rows hold objects, which is the point.
  const n = () => ({ ...rowToNeutral(sampleRow), metadata: bookkeeping } as unknown as NeutralSandbox);
  const want = { team: 'giga', giga_run: 'r1', batch: '4' };

  it('daytona labels carry no platform key, and every value is a string', () => {
    const d = dt.toDaytonaSandbox(n(), 'sbx.example.dev', 'https://toolbox.example.dev', 'org_test');
    expect(d.labels).toEqual(want);
  });

  it('e2b metadata carries no platform key, and every value is a string', () => {
    expect(e2b.toE2bSandbox(n()).metadata).toEqual(want);
  });

  it('platform keys still drive the fields derived from them', () => {
    const d = dt.toDaytonaSandbox(n(), 'sbx.example.dev', 'https://toolbox.example.dev', 'org_test');
    expect(d.public).toBe(false);   // read from metadata.exposures, which is not a label
  });

  it('daytona Sandbox has kvm=false (microVM guests have no /dev/kvm)', () => {
    const d = dt.toDaytonaSandbox(n(), 'sbx.example.dev', 'https://toolbox.example.dev', 'org_test');
    expect(d.kvm).toBe(false);
  });
});
