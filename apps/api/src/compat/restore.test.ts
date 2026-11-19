// A start/resume answer on the vendor surfaces says what the start restored
// (startRestore.ts): `ramRestored: false` is a cold boot of the kept disk, every
// process from before the stop gone. Any other answer carries nothing.
import { describe, it, expect } from 'bun:test';
import { rowToNeutral } from './core/sandboxService';
import * as e2b from './e2b/map';
import * as dt from './daytona/adapters';
import type { NeutralSandbox } from './core/types';

const row = {
  id: 'sbx_01KZRESTORE00000000000000AB', name: 'r', template_id: 'pt-base', state: 'running',
  cpu: 1, ram_mb: 1024, disk_gb: 10, metadata: {}, env_vars: {}, created_at: '2026-10-16T00:00:00.000Z',
};
const base = () => rowToNeutral(row) as NeutralSandbox;
const cold = () => ({ ...base(), lastRestore: { restore: 'disk_only', ramRestored: false } });
const auth: any = { role: 'user', orgId: 'org_t', orgRole: 'owner', apiKeyId: null, userId: null };

describe('the vendor answers carry the restore of a start', () => {
  it('daytona: present on a start answer, absent otherwise', () => {
    const map = (n: NeutralSandbox) => dt.toDaytonaSandbox(n as any, 'sbx.example.dev', 'https://toolbox.example.dev', 'org_t');
    expect(map(cold())).toMatchObject({ restore: 'disk_only', ramRestored: false });
    expect('restore' in map(base())).toBe(false);
    expect('ramRestored' in map(base())).toBe(false);
  });

  it('e2b: sandbox detail and connect answer', () => {
    expect(e2b.toE2bSandbox(cold())).toMatchObject({ restore: 'disk_only', ramRestored: false });
    expect('restore' in e2b.toE2bSandbox(base())).toBe(false);
    const prev = process.env.PT_COMPAT_TOKEN_SECRET;
    process.env.PT_COMPAT_TOKEN_SECRET = 'test-compat-secret';
    try {
      expect(e2b.toE2bCreateResponse(cold(), 'e2b.example.dev', auth)).toMatchObject({ restore: 'disk_only', ramRestored: false });
      expect('restore' in e2b.toE2bCreateResponse(base(), 'e2b.example.dev', auth)).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.PT_COMPAT_TOKEN_SECRET; else process.env.PT_COMPAT_TOKEN_SECRET = prev;
    }
  });
});
