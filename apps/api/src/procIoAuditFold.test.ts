import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { audit, auditSafetyNet, _test } from './audit';
import type { AuthCtx } from './auth';
import {
  PROC_IO_AUDIT_MAX_KEYS, PROC_IO_AUDIT_WINDOW_MS, procIoAuditRow, procIoAuditRowFor,
  __procIoAuditFoldSizeForTests, __resetProcIoAuditFoldForTests,
} from './procIoAuditFold';

beforeEach(() => __resetProcIoAuditFoldForTests());
afterEach(() => { _test.drain(); _test.stop(); });

test('a keystroke flood writes one row per window, carrying the calls it folded', () => {
  const t0 = 1_000_000;
  expect(procIoAuditRow('sandbox.proc_stdin', 'sbx_a', 'p_1', t0)).toEqual({ callsSinceLastRow: 0 });
  for (let i = 1; i <= 199; i++) expect(procIoAuditRow('sandbox.proc_stdin', 'sbx_a', 'p_1', t0 + i)).toBeNull();
  expect(procIoAuditRow('sandbox.proc_stdin', 'sbx_a', 'p_1', t0 + PROC_IO_AUDIT_WINDOW_MS)).toEqual({ callsSinceLastRow: 199 });
});

test('each process, sandbox and action has its own window', () => {
  const t = 5_000_000;
  expect(procIoAuditRow('sandbox.proc_stdin', 'sbx_a', 'p_1', t)).not.toBeNull();
  expect(procIoAuditRow('sandbox.proc_stdin', 'sbx_a', 'p_2', t)).not.toBeNull();
  expect(procIoAuditRow('sandbox.proc_stdin', 'sbx_b', 'p_1', t)).not.toBeNull();
  expect(procIoAuditRow('sandbox.proc_resize', 'sbx_a', 'p_1', t)).not.toBeNull();
  expect(procIoAuditRow('sandbox.proc_stdin', 'sbx_a', 'p_1', t + 1)).toBeNull();
});

test('the fold map is bounded', () => {
  const t = 9_000_000;
  for (let i = 0; i < PROC_IO_AUDIT_MAX_KEYS + 10; i++) procIoAuditRow('sandbox.proc_stdin', `sbx_${i}`, 'p_1', t);
  expect(__procIoAuditFoldSizeForTests()).toBeLessThanOrEqual(PROC_IO_AUDIT_MAX_KEYS);
});

// The first cut folded the row but not the request: every folded call then fell
// through to auditSafetyNet and came back as an unaudited_mutation row. Prod
// wrote 124k of them from one org in the 9 minutes after it shipped.
test('a folded call is not an unaudited mutation', async () => {
  const app = new Hono();
  app.use('*', async (c, next) => { (c as any).set('auth', { orgId: 'org_1', apiKeyId: 'key_1', role: 'org' } as AuthCtx); await next(); });
  app.use('*', auditSafetyNet);
  app.post('/v1/sandboxes/:id/processes/:handle/stdin', async (c) => {
    const row = procIoAuditRowFor(c as any, 'sandbox.proc_stdin', c.req.param('id'), c.req.param('handle'));
    if (row) await audit(c, 'sandbox.proc_stdin', { resourceType: 'sandbox', resourceId: c.req.param('id') });
    return c.json({ ok: true });
  });
  for (let i = 0; i < 200; i++) await app.request('/v1/sandboxes/sbx_a/processes/p_1/stdin', { method: 'POST' });
  const rows = _test.drain();
  expect(rows.map((r) => r.action)).toEqual(['sandbox.proc_stdin']);
});
