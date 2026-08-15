import { describe, expect, test } from 'bun:test';
import { deriveEdgeControlToken } from './edgeControlAuth';

describe('edge control credential', () => {
  test('matches the control-plane contract', () => {
    expect(deriveEdgeControlToken('unit-test-edge-secret')).toBe(
      'pt_edge_-egLLmdXi6zmuFdCpZPJTrnsjXKsZV_yfu65q-lGkaU',
    );
  });
});
