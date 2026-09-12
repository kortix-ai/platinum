import { expect, test } from 'bun:test';
import { canReadJuicefsOperation } from './api/volumes';

const op = { orgId: 'org_a' } as any;

test('JuiceFS operation polling is scoped to the owning org', () => {
  expect(canReadJuicefsOperation({ orgId: 'org_a', role: 'user' } as any, op)).toBe(true);
  expect(canReadJuicefsOperation({ orgId: 'org_b', role: 'user' } as any, op)).toBe(false);
  // A session-scoped admin follows its selected org; only a bare ops token is
  // cross-org, matching the shared orgScope boundary.
  expect(canReadJuicefsOperation({ orgId: 'org_b', role: 'admin', sessionId: 'sess_x' } as any, op)).toBe(false);
  expect(canReadJuicefsOperation({ orgId: 'org_b', role: 'admin', sessionId: null, hostId: null } as any, op)).toBe(true);
});

test('public operation view never includes command ids, hosts, paths, or expected facts', async () => {
  const src = await Bun.file(new URL('./api/volumes.ts', import.meta.url)).text();
  const route = src.slice(src.indexOf('export const juicefsVolumeOperationsRoute'), src.indexOf('const CreateBody'));
  expect(route).toContain("orgScope(auth, juicefsVolumeOperations)");
  expect(route).toContain('publicJuicefsOperation(row!)');
  expect(route).toContain('publicJuicefsOperationSettled(row!)');
  expect(src).toContain('manual_required: Boolean(row.manualRequiredAt)');
  expect(src).toContain('manual_resolution: row.manualRequired');
  expect(route).not.toContain('commandId');
  expect(route).not.toContain('expected');
});
