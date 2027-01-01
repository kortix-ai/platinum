// Unit tests for the centralized producing-op allow-list + safe env parsing
// (provider-migration hardening). No DB — pure logic. Guards the three ways the
// old `op LIKE 'template.build_%'` pattern was wrong, and the NaN-config bug.

import { expect, test, describe } from 'bun:test';
import {
  BUILD_PRODUCING_OPS,
  BUILD_CANCEL_OP,
  BUILD_PRODUCING_OPS_SQL,
  BUILD_SECRET_PAYLOAD_FIELDS,
  isBuildProducingOp,
  safeIntEnv,
  safeFloatEnv,
  safeBoolEnv,
} from './buildOps';

describe('producing-op allow-list', () => {
  test('template.build_cancel is NEVER a producing op (must be excluded)', () => {
    expect(isBuildProducingOp(BUILD_CANCEL_OP)).toBe(false);
    expect((BUILD_PRODUCING_OPS as readonly string[]).includes(BUILD_CANCEL_OP)).toBe(false);
    expect(BUILD_CANCEL_OP).toBe('template.build_cancel');
  });

  test('template.patch IS a producing op (was missed by LIKE template.build_%)', () => {
    expect(isBuildProducingOp('template.patch')).toBe(true);
  });

  test('all four build_from_* ops are producing', () => {
    for (const op of [
      'template.build_from_image',
      'template.build_from_spec',
      'template.build_from_context',
      'template.build_from_git',
    ]) {
      expect(isBuildProducingOp(op)).toBe(true);
    }
  });

  test('template.snapshot is NOT in the build-producing list (separate lifecycle)', () => {
    expect(isBuildProducingOp('template.snapshot')).toBe(false);
  });

  test('unrelated ops are not producing', () => {
    for (const op of ['sandbox.create', 'sandbox.exec', 'template.buildx', 'template.build', 'template.build_']) {
      expect(isBuildProducingOp(op)).toBe(false);
    }
  });

  test('exact equality, not a wildcard — a hypothetical template.buildx never matches', () => {
    // The old LIKE 'template.build_%' would have matched 'template.buildx' (the
    // `_` is a single-char wildcard, and `%` matches the rest). The IN-list can't.
    expect(isBuildProducingOp('template.buildx')).toBe(false);
  });

  test('SQL fragment carries the ops as bound PARAMETERS, not inlined SQL text', () => {
    // Walk the (nested) drizzle SQL tree, collecting raw SQL text (StringChunk)
    // separately from bound param values (Param).
    const rawText: string[] = [];
    const paramValues: unknown[] = [];
    const walk = (node: any) => {
      if (node == null) return;
      if (typeof node === 'string') { paramValues.push(node); return; }        // bound param (primitive)
      if (Array.isArray(node?.queryChunks)) { node.queryChunks.forEach(walk); return; }
      if (Array.isArray(node?.value)) { rawText.push(...node.value); return; }  // StringChunk (raw SQL)
      if (typeof node === 'object' && 'value' in node) { paramValues.push(node.value); return; } // Param object
    };
    walk(BUILD_PRODUCING_OPS_SQL);
    const raw = rawText.join('');
    for (const op of BUILD_PRODUCING_OPS) {
      expect(paramValues).toContain(op);       // present as a bound parameter
      expect(raw.includes(op)).toBe(false);    // never inlined into raw SQL text
    }
  });

  test('the repo token and the build variables are scrubbed secret fields', () => {
    expect([...BUILD_SECRET_PAYLOAD_FIELDS]).toEqual(['token', 'tokenSealed', 'buildEnv']);
  });
});

describe('safeIntEnv — NaN / unsafe config rejection', () => {
  const KEY = 'PT_TEST_SAFE_INT_ENV';
  const withEnv = (v: string | undefined, fn: () => void) => {
    const prev = process.env[KEY];
    if (v === undefined) delete process.env[KEY];
    else process.env[KEY] = v;
    try { fn(); } finally {
      if (prev === undefined) delete process.env[KEY];
      else process.env[KEY] = prev;
    }
  };

  test('garbage (NaN) falls back to default, never returns NaN', () => {
    withEnv('abc', () => {
      const v = safeIntEnv(KEY, 600_000, { min: 60_000 });
      expect(Number.isNaN(v)).toBe(false);
      expect(v).toBe(600_000);
    });
  });

  test('empty string falls back to default', () => {
    withEnv('', () => expect(safeIntEnv(KEY, 42)).toBe(42));
  });

  test('below-min clamps to min (not NaN, not negative budget)', () => {
    withEnv('-5', () => expect(safeIntEnv(KEY, 2, { min: 0, max: 20 })).toBe(0));
  });

  test('above-max clamps to max', () => {
    withEnv('9999', () => expect(safeIntEnv(KEY, 2, { min: 0, max: 20 })).toBe(20));
  });

  test('a valid in-range value is used verbatim', () => {
    withEnv('123456', () => expect(safeIntEnv(KEY, 600_000, { min: 60_000, max: 6_000_000 })).toBe(123456));
  });

  test('Infinity string is rejected', () => {
    withEnv('Infinity', () => expect(safeIntEnv(KEY, 7)).toBe(7));
  });

  test('float ratio: NaN rejected, clamped, valid used', () => {
    withEnv('notanum', () => expect(safeFloatEnv(KEY, 0.05, { min: 0, max: 1 })).toBe(0.05));
    withEnv('2.5', () => expect(safeFloatEnv(KEY, 0.05, { min: 0, max: 1 })).toBe(1));
    withEnv('0.3', () => expect(safeFloatEnv(KEY, 0.05, { min: 0, max: 1 })).toBe(0.3));
  });
});

describe('safeBoolEnv — a kill-switch never fails toward the dangerous side', () => {
  const KEY = 'PT_TEST_SAFE_BOOL_ENV';
  const withEnv = (v: string | undefined, fn: () => void) => {
    const prev = process.env[KEY];
    if (v === undefined) delete process.env[KEY];
    else process.env[KEY] = v;
    try { fn(); } finally {
      if (prev === undefined) delete process.env[KEY];
      else process.env[KEY] = prev;
    }
  };

  // The bug this closes: `off`/`false`/`no` used to parse (via safeIntEnv) to NaN
  // → fall back to the numeric default (1 = enforce), so typing `=off` to DISABLE
  // a kill-switch silently KEPT it enforcing — the dangerous direction.
  test('explicit-disable spellings reliably DISABLE (def=true, onUnknown=false)', () => {
    for (const v of ['0', 'off', 'false', 'no', 'disabled', 'OFF', 'False', 'No', 'DISABLED', ' off ']) {
      withEnv(v, () => expect(safeBoolEnv(KEY, true, false), `"${v}" must disable`).toBe(false));
    }
  });

  test('explicit-enable spellings reliably ENABLE', () => {
    for (const v of ['1', 'on', 'true', 'yes', 'enabled', 'ON', 'True', 'Yes', 'ENABLED', ' 1 ']) {
      withEnv(v, () => expect(safeBoolEnv(KEY, false, false), `"${v}" must enable`).toBe(true));
    }
  });

  test('UNSET / empty falls back to the default (config-absent)', () => {
    withEnv(undefined, () => expect(safeBoolEnv(KEY, true, false)).toBe(true));
    withEnv('', () => expect(safeBoolEnv(KEY, true, false)).toBe(true));
    withEnv('   ', () => expect(safeBoolEnv(KEY, false, true)).toBe(false));
  });

  test('a TYPO / unrecognized value fails to onUnknown, NEVER silently to the default', () => {
    // The safety property: an operator who fat-fingers a DISABLE spelling must not
    // be silently re-enabled. onUnknown is the safe side, distinct from def.
    for (const v of ['offf', 'flase', 'disabledd', 'nope', 'garbage', '2', '-1']) {
      withEnv(v, () => {
        expect(safeBoolEnv(KEY, true, false), `"${v}" (typo) must fail to onUnknown, not def`).toBe(false);
      });
    }
  });
});
