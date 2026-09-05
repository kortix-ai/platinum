// The Workers drawer's two pure decisions, claimed: how versions are ordered
// (newest first, the active one never buried on a tie) and what an activation
// tells the operator about running cells. node:test like the other web tests —
// the web tsconfig has no bun types (CI typecheck failed on `bun:test`).
import test from 'node:test';
import assert from 'node:assert/strict';
import { orderVersions, activationHint } from '../app/dashboard/WorkersTab';

test('versions list newest first; on equal timestamps the active version comes first', () => {
  const out = orderVersions([
    { version: 'aaaaaaaaaaaaaaaa', uploaded_at: '2026-09-05T01:00:00Z', active: false },
    { version: 'bbbbbbbbbbbbbbbb', uploaded_at: '2026-09-05T03:00:00Z', active: false },
    { version: 'cccccccccccccccc', uploaded_at: '2026-09-05T03:00:00Z', active: true },   // alphabetically LAST — only the tie-break puts it first
    { version: 'dddddddddddddddd', uploaded_at: null, active: false },
  ]);
  assert.deepEqual(out.map((v) => v.version), ['cccccccccccccccc', 'bbbbbbbbbbbbbbbb', 'aaaaaaaaaaaaaaaa', 'dddddddddddddddd']);
});

test('an activation with running cells says how many to restart; without any, just the version', () => {
  assert.equal(activationHint('shop', { version: '5e515fcb2b5f8958', restart_required: true, cells: [{ id: 'a' }, { id: 'b' }] }),
    'shop → 5e515fcb2b5f8958 — restart 2 cells to load it (celld reads the version at boot)');
  assert.match(activationHint('shop', { version: '5e515fcb2b5f8958', restart_required: true, cells: [{ id: 'a' }] }), /restart 1 cell to/);
  assert.equal(activationHint('shop', { version: '5e515fcb2b5f8958', restart_required: false, cells: [] }), 'shop → 5e515fcb2b5f8958');
});
