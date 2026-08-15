import { describe, expect, test } from 'bun:test';
import { createPollGate } from '../app/admin/polling';

describe('admin polling gate', () => {
  test('suppresses interval ticks while the same response is in flight', () => {
    const gate = createPollGate(() => 'visible');
    const first = gate.begin('GET /internal/admin/overview.json');

    expect(first).not.toBeNull();
    expect(gate.begin('GET /internal/admin/overview.json')).toBeNull();

    gate.finish(first);
    expect(gate.begin('GET /internal/admin/overview.json')).not.toBeNull();
  });

  test('background tabs allocate nothing until visible again', () => {
    let visibility = 'hidden';
    const gate = createPollGate(() => visibility);

    expect(gate.begin('GET /internal/admin/overview.json')).toBeNull();
    visibility = 'visible';
    expect(gate.begin('GET /internal/admin/overview.json')).not.toBeNull();
  });

  test('manual reload may run while hidden but still cannot overlap', () => {
    const gate = createPollGate(() => 'hidden');
    const forced = gate.begin('GET /internal/admin/overview.json', true);

    expect(forced).not.toBeNull();
    expect(gate.begin('GET /internal/admin/overview.json', true)).toBeNull();
  });

  test('an invalidated late response cannot overwrite the new URL', () => {
    const gate = createPollGate(() => 'visible');
    const old = gate.begin('GET /internal/admin/sandboxes.json?offset=0');
    gate.invalidate();
    const current = gate.begin('GET /internal/admin/sandboxes.json?offset=50');

    expect(gate.isCurrent(old)).toBe(false);
    expect(gate.isCurrent(current)).toBe(true);
    gate.finish(old);
    expect(gate.isCurrent(current)).toBe(true);
  });
});
