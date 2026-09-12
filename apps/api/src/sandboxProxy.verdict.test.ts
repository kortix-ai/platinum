import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { EDGE_VERDICT_HEADER } from './sandboxProxy';

// The control plane and the host edge are separate packages; the header that
// says "the edge answered this itself" is spelled in both. If they drift, every
// rejected probe is billed again — silently.
test('the edge verdict header is spelled the same in apps/edge/src/verdict.ts', () => {
  const edgeSrc = readFileSync(new URL('../../edge/src/verdict.ts', import.meta.url), 'utf8');
  const m = edgeSrc.match(/export const EDGE_VERDICT_HEADER = '([^']+)'/);
  expect(m?.[1]).toBe(EDGE_VERDICT_HEADER);
});
