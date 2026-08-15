import { describe, expect, test } from 'bun:test';
import { deriveEdgeControlToken, edgeSecretIsSafe } from './edgeControlAuth';

describe('edge control credential', () => {
  test('is domain-separated and deterministic', () => {
    expect(deriveEdgeControlToken('unit-test-edge-secret')).toBe(
      'pt_edge_-egLLmdXi6zmuFdCpZPJTrnsjXKsZV_yfu65q-lGkaU',
    );
  });

  test('published or missing secrets are never safe', () => {
    expect(edgeSecretIsSafe('')).toBe(false);
    expect(edgeSecretIsSafe('dev-hmac-secret-change-in-production-please')).toBe(false);
    expect(edgeSecretIsSafe('unit-test-edge-secret')).toBe(true);
  });
});
