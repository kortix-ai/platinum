import { beforeEach, expect, test } from 'bun:test';
import {
  PROC_IO_AUDIT_MAX_KEYS, PROC_IO_AUDIT_WINDOW_MS, procIoAuditRow,
  __procIoAuditFoldSizeForTests, __resetProcIoAuditFoldForTests,
} from './procIoAuditFold';

beforeEach(() => __resetProcIoAuditFoldForTests());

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
