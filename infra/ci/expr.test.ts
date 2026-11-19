import { expect, test } from 'bun:test';
import { evaluate, interpolate } from './expr.ts';

const readiness = "contains(github.event.pull_request.labels.*.name, 'ready-for-test')";
const context = (action: string, labels: string[], runId = 42, label = '') => ({
  github: { run_id: runId, event: { action, label: { name: label },
    pull_request: { labels: labels.map((name) => ({ name })) } } },
});

test('label projection matches whole case-insensitive names, not prefixes or unrelated fields', () => {
  expect(evaluate(readiness, context('opened', []))).toBe(false);
  expect(evaluate(readiness, context('opened', ['other', 'READY-FOR-TEST']))).toBe(true);
  expect(evaluate(readiness, context('opened', ['ready-for-test-extra']))).toBe(false);
  expect(evaluate(readiness, { github: { event: { pull_request: {
    labels: [{ description: 'ready-for-test' }, { name: 'other' }],
  } } } })).toBe(false);
  expect(evaluate(readiness, {})).toBe(false);
});

test('wildcard object projection excludes inherited properties', () => {
  const labels = Object.assign(Object.create({ hidden: { name: 'ready-for-test' } }), {
    visible: { name: 'other' },
  });
  expect(evaluate('contains(labels.*.name, target)', { labels, target: 'ready-for-test' })).toBe(false);
  labels.visible.name = 'ready-for-test';
  expect(evaluate('contains(labels.*.name, target)', { labels, target: 'ready-for-test' })).toBe(true);
});

test('contains preserves primitive substring and collection membership distinctions', () => {
  expect(evaluate("contains('AlphaBeta', 'HAB')", {})).toBe(true);
  expect(evaluate("contains('AlphaBeta', 'gamma')", {})).toBe(false);
  expect(evaluate("contains('value', null)", {})).toBe(true);
  expect(evaluate("contains(null, 'value')", {})).toBe(false);
  expect(evaluate("contains(null, '')", {})).toBe(true);
  expect(evaluate('contains(values, target)', { values: ['AlphaBeta'], target: 'Alpha' })).toBe(false);
  expect(evaluate('contains(values, target)', { values: ['AlphaBeta'], target: 'alphabeta' })).toBe(true);
  expect(evaluate('contains(values, target)', { values: { name: 'Alpha' }, target: 'Alpha' })).toBe(false);
});

test('opening no-ops cannot alias admission, while stop and synchronization retain their group', () => {
  const expression = `(((github.event.action == 'labeled' || github.event.action == 'unlabeled') &&
    github.event.label.name != 'ready-for-test') ||
    (github.event.action == 'opened' && !${readiness})) && github.run_id || 'checks'`;
  expect(evaluate(expression, context('opened', [], 41))).toBe(41);
  expect(evaluate(expression, context('opened', [], 42))).toBe(42);
  expect(evaluate(expression, context('labeled', ['ready-for-test'], 43, 'ready-for-test'))).toBe('checks');
  expect(evaluate(expression, context('opened', ['ready-for-test'], 44))).toBe('checks');
  expect(evaluate(expression, context('synchronize', ['ready-for-test'], 45))).toBe('checks');
  expect(evaluate(expression, context('unlabeled', [], 46, 'ready-for-test'))).toBe('checks');
  expect(evaluate(expression, context('converted_to_draft', ['ready-for-test'], 47))).toBe('checks');
  expect(evaluate(expression, context('labeled', ['ready-for-test', 'docs'], 48, 'docs'))).toBe(48);
});

test('interpolation retains projected operand identity instead of reducing it to a boolean', () => {
  expect(interpolate(`quality-\${{ !${readiness} && github.run_id || 'checks' }}`,
    context('opened', [], 173))).toBe('quality-173');
  expect(interpolate(`quality-\${{ !${readiness} && github.run_id || 'checks' }}`,
    context('labeled', ['ready-for-test'], 174))).toBe('quality-checks');
});

test('unsupported calls, trailing input and malformed contains cannot silently produce a group', () => {
  for (const expression of ["unknown('x')", 'true false', "contains('x')",
    "contains('x', 'x'", "contains('x', 'x', 'x')"]) {
    expect(() => evaluate(expression, {})).toThrow();
  }
});
