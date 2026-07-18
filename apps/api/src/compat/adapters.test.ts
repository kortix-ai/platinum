// P1 unit tests — pure vendor <-> neutral translation. No DB, no network.
import { describe, it, expect } from 'bun:test';
import { toNeutralState } from './core/state';
import { rowToNeutral } from './core/sandboxService';
import * as e2b from './e2b/map';
import * as dt from './daytona/adapters';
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
