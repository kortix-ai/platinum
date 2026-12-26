import { afterAll, expect, test } from 'bun:test';
import { traceToken, traceTokenVm } from './traceToken';

const was = process.env.EDGE_HINT_SECRET;
process.env.EDGE_HINT_SECRET = 'trace-token-test-secret';
afterAll(() => { if (was === undefined) delete process.env.EDGE_HINT_SECRET; else process.env.EDGE_HINT_SECRET = was; });
const VM = 'avm_01MATQ0000000000000000000A', OTHER = 'avm_01MATQ0000000000000000000B';

test('a token names the VM it was made for, the same one each time', () => {
  expect(traceToken(VM)).toBe(traceToken(VM));
  expect(traceTokenVm(traceToken(VM))).toBe(VM);
  // It has to survive being one value of OTEL_EXPORTER_OTLP_TRACES_HEADERS: no comma, no "=", nothing to encode.
  expect(traceToken(VM)).toMatch(/^[A-Za-z0-9_]+$/);
});

test('one we did not make names nothing', () => {
  const good = traceToken(VM);
  const forged = [
    '', 'pttr_', good.slice(0, -1), `${good}0`, ` ${good}`, `${good}\n`, good.toUpperCase(), good.replace(/^pttr_/, 'ptt_'),
    // Another VM's name with this one's signature, and the last digit changed.
    good.replace(VM, OTHER), `${good.slice(0, -1)}${good.endsWith('0') ? '1' : '0'}`,
    `pttr_${VM}_${'0'.repeat(64)}`, `pttr_${VM}_`, `pttr_${VM}`,
  ];
  for (const t of forged) expect([t, traceTokenVm(t)]).toEqual([t, null]);
  process.env.EDGE_HINT_SECRET = 'another-secret';
  expect(traceTokenVm(good)).toBeNull();
  process.env.EDGE_HINT_SECRET = 'trace-token-test-secret';
  expect(traceTokenVm(good)).toBe(VM);
});
